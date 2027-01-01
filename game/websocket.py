
from fastapi import WebSocket
from typing import Dict, Set
import json


class ConnectionManager:
    def __init__(self):
        # Room code -> connected WebSocket connections
        self.active_connections: Dict[str, Set[WebSocket]] = {}

        # WebSocket -> player information
        self.connection_info = {}

    async def connect(
        self,
        websocket: WebSocket,
        room_code: str,
        player_id: str,
    ):
        await websocket.accept()

        room_code = room_code.upper()

        if room_code not in self.active_connections:
            self.active_connections[room_code] = set()

        self.active_connections[room_code].add(websocket)

        self.connection_info[websocket] = {
            "room_code": room_code,
            "player_id": player_id,
        }

    def disconnect(self, websocket: WebSocket):
        info = self.connection_info.pop(websocket, None)

        if not info:
            return None

        room_code = info["room_code"]

        connections = self.active_connections.get(room_code)

        if connections:
            connections.discard(websocket)

            if not connections:
                self.active_connections.pop(room_code, None)

        return info

    async def send_personal(
        self,
        websocket: WebSocket,
        message: dict,
    ):
        # The socket may already be closing (e.g. right after "leave").
        try:
            await websocket.send_json(message)
        except Exception:
            self.disconnect(websocket)

    async def broadcast(
        self,
        room_code: str,
        message: dict,
        exclude: WebSocket = None,
    ):
        room_code = room_code.upper()

        connections = list(
            self.active_connections.get(room_code, set())
        )

        disconnected = []

        for connection in connections:
            if connection == exclude:
                continue

            try:
                await connection.send_json(message)
            except Exception:
                disconnected.append(connection)

        for connection in disconnected:
            self.disconnect(connection)

    async def send_to_player(
        self,
        room_code: str,
        player_id: str,
        message: dict,
    ):
        room_code = room_code.upper()

        for connection, info in list(self.connection_info.items()):
            if (
                info["room_code"] == room_code
                and info["player_id"] == player_id
            ):
                try:
                    await connection.send_json(message)
                except Exception:
                    self.disconnect(connection)

    async def broadcast_game_state(self, room):
        """Send public state and each player's own hand."""
        room_code = room.code

        for connection, info in list(self.connection_info.items()):
            if info["room_code"] != room_code:
                continue

            player_id = info["player_id"]

            try:
                room.get_player(player_id)

                in_game = bool(room.game) and room.game.has_player(player_id)

                drawn_card_id = None
                if (
                    in_game
                    and room.game.drawn_card_id
                    and room.game.get_current_player()["id"] == player_id
                ):
                    drawn_card_id = room.game.drawn_card_id

                message = {
                    "type": "game_state",
                    "room": room.get_public_state(),
                    "your_player_id": player_id,
                    "your_hand": (
                        room.game.get_player_hand(player_id)
                        if in_game else []
                    ),
                    "your_drawn_card_id": drawn_card_id,
                }

                await connection.send_json(message)

            except Exception:
                self.disconnect(connection)

    async def send_bytes_to_players(self, room_code, player_ids, data):
        """Send a binary message (voice audio) to the given players."""
        room_code = room_code.upper()

        for connection, info in list(self.connection_info.items()):
            if (
                info["room_code"] == room_code
                and info["player_id"] in player_ids
            ):
                try:
                    await connection.send_bytes(data)
                except Exception:
                    self.disconnect(connection)

    async def broadcast_event(self, room_code, event, data=None):
        await self.broadcast(
            room_code,
            {
                "type": event,
                "data": data or {},
            },
        )


manager = ConnectionManager()
