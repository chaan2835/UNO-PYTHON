
import os
from contextlib import asynccontextmanager

from fastapi import FastAPI, WebSocket, WebSocketDisconnect, HTTPException
from fastapi.responses import HTMLResponse
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates
from starlette.requests import Request

from game.rooms import create_room, get_room, ROOMS
from game.websocket import manager


BASE_DIR = os.path.dirname(os.path.abspath(__file__))

templates = Jinja2Templates(
    directory=os.path.join(BASE_DIR, "templates")
)

app = FastAPI(title="UNO Multiplayer Game")

app.mount(
    "/static",
    StaticFiles(directory=os.path.join(BASE_DIR, "static")),
    name="static",
)

# Players currently participating in voice chat.
voice_members = {}


@app.get("/", response_class=HTMLResponse)
async def home(request: Request):
    return templates.TemplateResponse(
        request=request,
        name="index.html",
        context={},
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


async def send_error(websocket: WebSocket, message: str):
    await manager.send_personal(
        websocket,
        {
            "type": "error",
            "message": message,
        },
    )


async def update_room(room):
    await manager.broadcast_game_state(room)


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

        result = room.game.keep_drawn_card(
            player_id,
            data.get("card_id"),
        )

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
            {"player_id": player_id},
        )
        return

    if action == "catch_uno":
        if not room.game:
            raise ValueError("The game has not started.")

        result = room.game.catch_uno(
            catcher_id=player_id,
            target_id=data.get("target_id"),
        )

        await manager.broadcast_event(
            room.code,
            "uno_caught",
            result,
        )
        return

    if action == "next_round":
        room.next_round(player_id)
        await update_room(room)
        return

    if action == "leave_room":
        room.remove_player(player_id)
        await manager.broadcast_game_state(room)

        await manager.send_personal(
            websocket,
            {"type": "room_left"},
        )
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
        members = voice_members.get(room.code, set())
        members.discard(player_id)

        await manager.broadcast_event(
            room.code,
            "voice_peer_left",
            {"player_id": player_id},
        )
        return

    if action == "voice_signal":
        target_id = data.get("target_id")
        signal = data.get("signal")

        if not target_id or not isinstance(signal, dict):
            raise ValueError("Invalid voice signal.")

        members = voice_members.get(room.code, set())

        if player_id not in members or target_id not in members:
            raise ValueError("Voice participant is not connected.")

        await manager.send_to_player(
            room.code,
            target_id,
            {
                "type": "voice_signal",
                "player_id": player_id,
                "signal": signal,
            },
        )
        return

    await send_error(websocket, "Unknown action.")


@app.websocket("/ws/{room_code}/{player_id}")
async def websocket_endpoint(
    websocket: WebSocket,
    room_code: str,
    player_id: str,
):
    try:
        room = get_room(room_code)
        player = room.reconnect_player(player_id)

    except ValueError:
        await websocket.close(code=1008)
        return

    await manager.connect(
        websocket,
        room.code,
        player_id,
    )

    await manager.broadcast_game_state(room)

    try:
        while True:
            message = await websocket.receive_json()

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
                await send_error(
                    websocket,
                    "Something went wrong processing that action.",
                )

    except WebSocketDisconnect:
        pass

    finally:
        info = manager.disconnect(websocket)

        if info:
            members = voice_members.get(room.code, set())

            if player_id in members:
                members.discard(player_id)

                await manager.broadcast_event(
                    room.code,
                    "voice_peer_left",
                    {"player_id": player_id},
                )

            # Mark disconnected only if no other socket
            # is connected for this player.
            still_connected = any(
                item["room_code"] == room.code
                and item["player_id"] == player_id
                for item in manager.connection_info.values()
            )

            if not still_connected:
                try:
                    room.disconnect_player(player_id)
                    await manager.broadcast_game_state(room)
                except ValueError:
                    pass
