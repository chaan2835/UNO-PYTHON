
import asyncio
import json
import logging
import os
import re
import time
from contextlib import asynccontextmanager

from fastapi import FastAPI, WebSocket, WebSocketDisconnect, HTTPException
from fastapi.responses import HTMLResponse
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates
from starlette.requests import Request

from game.rooms import create_room, get_room, delete_room, ROOMS
from game.websocket import manager


logger = logging.getLogger("uno")

BASE_DIR = os.path.dirname(os.path.abspath(__file__))

# How long an offline player's turn waits before it is auto-played.
OFFLINE_TURN_GRACE_SECONDS = 20

# Rooms with nobody connected are deleted after this long.
ROOM_IDLE_SECONDS = 30 * 60
ROOM_CLEANUP_INTERVAL_SECONDS = 60

templates = Jinja2Templates(
    directory=os.path.join(BASE_DIR, "templates")
)

# Players currently participating in voice chat.
voice_members = {}

# Room code -> pending offline-turn timer.
offline_turn_tasks = {}


# --------------------------------------------------
# ROOM LIFECYCLE
# --------------------------------------------------

def discard_room(room_code):
    """Delete a room and everything the server keeps for it."""
    delete_room(room_code)
    voice_members.pop(room_code, None)

    task = offline_turn_tasks.pop(room_code, None)
    if task:
        task.cancel()


async def cleanup_idle_rooms():
    while True:
        await asyncio.sleep(ROOM_CLEANUP_INTERVAL_SECONDS)

        now = time.monotonic()

        for code, room in list(ROOMS.items()):
            has_connections = bool(manager.active_connections.get(code))

            if has_connections:
                continue

            if room.is_empty() or now - room.last_active > ROOM_IDLE_SECONDS:
                discard_room(code)
                logger.info("Deleted idle room %s", code)


@asynccontextmanager
async def lifespan(app):
    cleanup_task = asyncio.create_task(cleanup_idle_rooms())
    try:
        yield
    finally:
        cleanup_task.cancel()


app = FastAPI(title="UNO Multiplayer Game", lifespan=lifespan)

app.mount(
    "/static",
    StaticFiles(directory=os.path.join(BASE_DIR, "static")),
    name="static",
)


# --------------------------------------------------
# HTTP ROUTES
# --------------------------------------------------

ROOM_CODE_PATTERN = re.compile(r"^[A-Z0-9]{6}$")


def public_base_url(request: Request):
    """
    The site's public address. Render terminates HTTPS at its proxy,
    so the app itself sees http; X-Forwarded-Proto has the real scheme.
    """
    scheme = request.headers.get("x-forwarded-proto", request.url.scheme)
    scheme = scheme.split(",")[0].strip() or "http"
    host = request.headers.get("host", request.url.netloc)
    return f"{scheme}://{host}"


@app.get("/", response_class=HTMLResponse)
async def home(request: Request):
    base_url = public_base_url(request)

    room_code = request.query_params.get("room", "").strip().upper()
    if not ROOM_CODE_PATTERN.match(room_code):
        room_code = ""

    # Open Graph tags give invite links a preview card in WhatsApp etc.
    if room_code:
        share_title = f"Join my UNO game \u2022 Room {room_code}"
        share_description = "Tap to join the room and play UNO with friends online."
        page_url = f"{base_url}/?room={room_code}"
    else:
        share_title = "UNO Multiplayer"
        share_description = "Create a room and play UNO with friends online."
        page_url = f"{base_url}/"

    return templates.TemplateResponse(
        request=request,
        name="index.html",
        context={
            "share_title": share_title,
            "share_description": share_description,
            "share_image": f"{base_url}/static/og-image.jpg",
            "page_url": page_url,
        },
    )


@app.get("/health")
async def health():
    return {
        "status": "online",
        "application": "UNO Python",
        "active_rooms": len(ROOMS),
    }


@app.post("/api/rooms")
async def api_create_room(data: dict):
    try:
        room = create_room(
            host_name=data.get("name", ""),
            max_players=int(data.get("max_players", 10)),
            starting_cards=int(data.get("starting_cards", 7)),
            match_mode=data.get("match_mode", "points"),
            target_points=int(data.get("target_points", 500)),
            total_rounds=int(data.get("total_rounds", 5)),
        )

        host = room.players[0]

        return {
            "success": True,
            "room_code": room.code,
            "player_id": host["id"],
            "player_name": host["name"],
            "room": room.get_public_state(),
        }

    except (ValueError, TypeError) as error:
        raise HTTPException(status_code=400, detail=str(error))


@app.post("/api/rooms/{room_code}/join")
async def api_join_room(room_code: str, data: dict):
    try:
        room = get_room(room_code)
        player = room.add_player(data.get("name", ""))
        room.touch()

        return {
            "success": True,
            "room_code": room.code,
            "player_id": player["id"],
            "player_name": player["name"],
            "room": room.get_public_state(),
        }

    except (ValueError, TypeError) as error:
        raise HTTPException(status_code=400, detail=str(error))


@app.get("/api/rooms/{room_code}")
async def api_room_details(room_code: str):
    try:
        room = get_room(room_code)
        return room.get_public_state()

    except ValueError as error:
        raise HTTPException(status_code=404, detail=str(error))


# --------------------------------------------------
# OFFLINE TURN HANDLING
# --------------------------------------------------

def schedule_offline_turn_check(room):
    """
    If the current player is offline, auto-play their turn after a
    grace period so the game does not freeze. Reconnecting in time
    cancels it.
    """
    existing = offline_turn_tasks.pop(room.code, None)
    if existing and existing is not asyncio.current_task():
        existing.cancel()

    if room.status != "playing" or not room.game or room.game.round_over:
        return

    current_id = room.game.get_current_player()["id"]

    try:
        current = room.get_player(current_id)
    except ValueError:
        return

    if current["connected"]:
        return

    offline_turn_tasks[room.code] = asyncio.create_task(
        run_offline_turn(room, current_id)
    )


async def run_offline_turn(room, player_id):
    try:
        await asyncio.sleep(OFFLINE_TURN_GRACE_SECONDS)
    except asyncio.CancelledError:
        return

    if offline_turn_tasks.get(room.code) is asyncio.current_task():
        offline_turn_tasks.pop(room.code, None)

    if room.code not in ROOMS or not room.game:
        return

    if room.game.get_current_player()["id"] != player_id:
        return

    skipped = room.skip_offline_turn()

    if not skipped:
        return

    player, _result = skipped

    await manager.broadcast_event(
        room.code,
        "turn_skipped",
        {"player_id": player["id"], "player_name": player["name"]},
    )

    await update_room(room)


# --------------------------------------------------
# UNO CALL WINDOW
# --------------------------------------------------

# After playing down to one card, a player has this long to press UNO
# before they automatically pick a card.
UNO_CALL_SECONDS = 4

# Keep references so pending timers aren't garbage-collected.
uno_call_tasks = set()


def start_uno_call_window(room, player_id):
    task = asyncio.create_task(enforce_uno_call(room, room.game, player_id))
    uno_call_tasks.add(task)
    task.add_done_callback(uno_call_tasks.discard)


async def enforce_uno_call(room, game, player_id):
    await asyncio.sleep(UNO_CALL_SECONDS)

    # The room may be gone or a new round may have started.
    if room.code not in ROOMS or room.game is not game:
        return

    drawn = game.apply_uno_penalty(player_id)

    if not drawn:
        return

    await manager.broadcast_event(
        room.code,
        "uno_penalty",
        {
            "player_id": player_id,
            "player_name": player_name(room, player_id),
            "penalty_cards": drawn,
        },
    )

    await update_room(room)


# --------------------------------------------------
# WEBSOCKET ACTIONS
# --------------------------------------------------

async def send_error(websocket: WebSocket, message: str):
    await manager.send_personal(
        websocket,
        {
            "type": "error",
            "message": message,
        },
    )


async def update_room(room):
    room.touch()
    await manager.broadcast_game_state(room)
    schedule_offline_turn_check(room)


def player_name(room, player_id):
    try:
        return room.get_player(player_id)["name"]
    except ValueError:
        return "A player"


async def leave_voice(room, player_id):
    members = voice_members.get(room.code, set())

    if player_id in members:
        members.discard(player_id)

        await manager.broadcast_event(
            room.code,
            "voice_peer_left",
            {"player_id": player_id},
        )


async def handle_action(websocket, room, player_id, message):
    action = message.get("action")
    data = message.get("data", {})

    if not isinstance(data, dict):
        await send_error(websocket, "Invalid action data.")
        return

    if action == "get_state":
        await manager.broadcast_game_state(room)
        return

    if action == "start_game":
        room.start_game(player_id)
        await update_room(room)
        return

    if action == "update_settings":
        room.update_settings(
            player_id=player_id,
            max_players=data.get("max_players"),
            starting_cards=data.get("starting_cards"),
            match_mode=data.get("match_mode"),
            target_points=data.get("target_points"),
            total_rounds=data.get("total_rounds"),
        )
        await update_room(room)
        return

    if action == "play_card":
        if not room.game:
            raise ValueError("The game has not started.")

        result = room.game.play_card(
            player_id=player_id,
            card_id=data.get("card_id"),
            chosen_color=data.get("chosen_color"),
        )

        if result["round_over"]:
            room.finish_round()

        await update_room(room)

        await manager.broadcast_event(
            room.code,
            "card_played",
            {
                "player_id": player_id,
                "card": result["played_card"],
            },
        )

        if result.get("uno_required"):
            start_uno_call_window(room, player_id)
        return

    if action == "draw_card":
        if not room.game:
            raise ValueError("The game has not started.")

        result = room.game.draw_card(player_id)

        # Send the drawn cards only to the player who drew them.
        await manager.send_personal(
            websocket,
            {
                "type": "draw_result",
                "data": result,
            },
        )

        await update_room(room)
        return

    if action == "keep_drawn_card":
        if not room.game:
            raise ValueError("The game has not started.")

        result = room.game.keep_drawn_card(player_id)

        await manager.send_personal(
            websocket,
            {
                "type": "action_result",
                "action": action,
                "data": result,
            },
        )

        await update_room(room)
        return

    if action == "declare_uno":
        if not room.game:
            raise ValueError("The game has not started.")

        room.game.declare_uno(player_id)

        await manager.broadcast_event(
            room.code,
            "uno_declared",
            {
                "player_id": player_id,
                "player_name": player_name(room, player_id),
            },
        )

        await update_room(room)
        return

    if action == "catch_uno":
        if not room.game:
            raise ValueError("The game has not started.")

        target_id = data.get("target_id")

        result = room.game.catch_uno(
            catcher_id=player_id,
            target_id=target_id,
        )

        result["catcher_name"] = player_name(room, player_id)
        result["caught_player_name"] = player_name(room, target_id)

        await manager.broadcast_event(
            room.code,
            "uno_caught",
            result,
        )

        await update_room(room)
        return

    if action == "next_round":
        room.next_round(player_id)
        await update_room(room)
        return

    if action == "leave_room":
        name = player_name(room, player_id)

        await leave_voice(room, player_id)
        room.remove_player(player_id)

        await manager.send_personal(
            websocket,
            {"type": "room_left"},
        )

        if room.is_empty():
            discard_room(room.code)
            return

        await manager.broadcast_event(
            room.code,
            "player_left",
            {"player_id": player_id, "player_name": name},
        )

        await update_room(room)
        return

    if action == "voice_join":
        members = voice_members.setdefault(room.code, set())

        existing_peers = [
            peer_id for peer_id in members
            if peer_id != player_id
        ]

        members.add(player_id)

        await manager.send_personal(
            websocket,
            {
                "type": "voice_peers",
                "peers": [
                    {"player_id": peer_id}
                    for peer_id in existing_peers
                ],
            },
        )

        await manager.broadcast(
            room.code,
            {
                "type": "voice_peer_joined",
                "player_id": player_id,
            },
            exclude=websocket,
        )
        return

    if action == "voice_leave":
        await leave_voice(room, player_id)
        return

    await send_error(websocket, "Unknown action.")


# Largest voice frame accepted (40 ms of 16 kHz mu-law is 640 bytes).
MAX_VOICE_FRAME_BYTES = 2048


async def relay_voice(room, player_id, frame):
    """
    Forward a voice frame to everyone else in the room's voice chat,
    prefixed with the sender's player id so clients can mix speakers.
    """
    if not frame or len(frame) > MAX_VOICE_FRAME_BYTES:
        return

    members = voice_members.get(room.code)

    # Only players who turned their mic on can talk...
    if not members or player_id not in members:
        return

    # ...but everyone else in the room hears them, mic on or not.
    listeners = {player["id"] for player in room.players} - {player_id}

    if not listeners:
        return

    sender = player_id.encode("ascii", "ignore")

    # Player ids are 36-character UUID strings.
    if len(sender) != 36:
        return

    await manager.send_bytes_to_players(room.code, listeners, sender + frame)


@app.websocket("/ws/{room_code}/{player_id}")
async def websocket_endpoint(
    websocket: WebSocket,
    room_code: str,
    player_id: str,
):
    try:
        room = get_room(room_code)
        room.reconnect_player(player_id)

    except ValueError:
        # Accept first: closing before accept becomes an HTTP 403,
        # which browsers report as 1006 instead of our 1008.
        # 1008 tells the browser the room or seat no longer exists.
        await websocket.accept()
        await websocket.close(code=1008)
        return

    await manager.connect(
        websocket,
        room.code,
        player_id,
    )

    await update_room(room)

    # Tell the (re)connecting player who currently has their mic on.
    await manager.send_personal(
        websocket,
        {
            "type": "voice_peers",
            "peers": [
                {"player_id": peer_id}
                for peer_id in voice_members.get(room.code, set())
                if peer_id != player_id
            ],
        },
    )

    try:
        while True:
            event = await websocket.receive()

            if event["type"] == "websocket.disconnect":
                break

            # Binary messages are voice audio; text messages are actions.
            if event.get("bytes") is not None:
                await relay_voice(room, player_id, event["bytes"])
                continue

            try:
                message = json.loads(event.get("text") or "")
            except ValueError:
                await send_error(websocket, "Invalid message.")
                continue

            if not isinstance(message, dict):
                await send_error(websocket, "Invalid message.")
                continue

            try:
                await handle_action(
                    websocket,
                    room,
                    player_id,
                    message,
                )

            except (ValueError, TypeError) as error:
                await send_error(websocket, str(error))

            except Exception:
                logger.exception(
                    "Error handling %r in room %s",
                    message.get("action"),
                    room.code,
                )
                await send_error(
                    websocket,
                    "Something went wrong processing that action.",
                )

    except WebSocketDisconnect:
        pass

    finally:
        info = manager.disconnect(websocket)

        if info:
            # Mark disconnected only if no other socket
            # is connected for this player.
            still_connected = any(
                item["room_code"] == room.code
                and item["player_id"] == player_id
                for item in manager.connection_info.values()
            )

            if not still_connected:
                await leave_voice(room, player_id)

                try:
                    room.disconnect_player(player_id)
                except ValueError:
                    # The player already left the room.
                    pass
                else:
                    if room.code in ROOMS:
                        await update_room(room)
