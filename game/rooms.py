
import random
import string
import time
import uuid

from game.engine import UnoGame


# Active rooms are stored here.
# Persistent storage will be added later.
ROOMS = {}


def generate_room_code():
    """Generate a unique six-character room code."""
    while True:
        code = "".join(
            random.choices(string.ascii_uppercase + string.digits, k=6)
        )

        if code not in ROOMS:
            return code


class Room:
    def __init__(
        self,
        host_name,
        max_players=10,
        starting_cards=7,
        match_mode="points",
        target_points=500,
        total_rounds=5,
    ):
        self.code = generate_room_code()

        self.host_id = str(uuid.uuid4())

        self.players = [
            {
                "id": self.host_id,
                "name": self._clean_name(host_name),
                "connected": True,
                "score": 0,
                "rounds_won": 0,
                "ready": False,
            }
        ]

        self.max_players = max_players
        self.starting_cards = starting_cards

        self.match_mode = match_mode
        self.target_points = target_points
        self.total_rounds = total_rounds

        self.current_round = 0
        self.game = None

        self.status = "waiting"
        self.match_over = False
        self.match_winner_id = None

        # Used to clean up abandoned rooms.
        self.last_active = time.monotonic()

    def touch(self):
        self.last_active = time.monotonic()

    def is_empty(self):
        return not self.players

    @staticmethod
    def _clean_name(name):
        name = str(name).strip()

        if not name:
            raise ValueError("Player name is required.")

        if len(name) > 20:
            raise ValueError("Player name cannot exceed 20 characters.")

        return name

    def get_player(self, player_id):
        for player in self.players:
            if player["id"] == player_id:
                return player

        raise ValueError("Player not found in this room.")

    def get_player_by_name(self, name):
        normalized = name.strip().lower()

        for player in self.players:
            if player["name"].lower() == normalized:
                return player

        return None

    def add_player(self, name):
        if self.status != "waiting":
            raise ValueError("This game has already started.")

        if len(self.players) >= self.max_players:
            raise ValueError("This room is full.")

        name = self._clean_name(name)

        if self.get_player_by_name(name):
            raise ValueError("This player name is already taken.")

        player = {
            "id": str(uuid.uuid4()),
            "name": name,
            "connected": True,
            "score": 0,
            "rounds_won": 0,
            "ready": False,
        }

        self.players.append(player)

        return player

    def reconnect_player(self, player_id):
        player = self.get_player(player_id)
        player["connected"] = True

        return player

    def disconnect_player(self, player_id):
        player = self.get_player(player_id)
        player["connected"] = False

    def remove_player(self, player_id):
        """
        Remove a player at any stage. During a round their cards
        leave the game; if only one player is left, that player
        wins the round.
        """
        player = self.get_player(player_id)

        self.players.remove(player)

        if player_id == self.host_id and self.players:
            self.host_id = self.players[0]["id"]

        if self.game and self.game.has_player(player_id):
            self.game.remove_player(player_id)

            if (
                self.status == "playing"
                and self.game.round_over
                and self.players
            ):
                self.finish_round()

        return player

    def skip_offline_turn(self):
        """
        Auto-play the turn of the current player if they are offline.
        Returns (player, result) when a turn was skipped, else None.
        """
        if self.status != "playing" or not self.game:
            return None

        if self.game.round_over:
            return None

        current_id = self.game.get_current_player()["id"]

        try:
            player = self.get_player(current_id)
        except ValueError:
            return None

        if player["connected"]:
            return None

        # Don't play on if nobody is left online to watch.
        if not any(item["connected"] for item in self.players):
            return None

        result = self.game.auto_pass(current_id)

        if result is None:
            return None

        return player, result

    def update_settings(
        self,
        player_id,
        max_players=None,
        starting_cards=None,
        match_mode=None,
        target_points=None,
        total_rounds=None,
    ):
        if player_id != self.host_id:
            raise ValueError("Only the host can change settings.")

        if self.status != "waiting":
            raise ValueError("Settings cannot be changed after starting.")

        if max_players is not None:
            if not 2 <= max_players <= 10:
                raise ValueError("Player limit must be between 2 and 10.")

            if max_players < len(self.players):
                raise ValueError(
                    "Player limit cannot be lower than current player count."
                )

            self.max_players = max_players

        if starting_cards is not None:
            if not 7 <= starting_cards <= 20:
                raise ValueError("Starting cards must be between 7 and 20.")

            self.starting_cards = starting_cards

        if match_mode is not None:
            if match_mode not in ("points", "rounds"):
                raise ValueError("Invalid match mode.")

            self.match_mode = match_mode

        if target_points is not None:
            if not 100 <= target_points <= 1000:
                raise ValueError("Target points must be between 100 and 1000.")

            self.target_points = target_points

        if total_rounds is not None:
            if total_rounds not in (1, 2, 3, 5, 10):
                raise ValueError("Invalid number of rounds.")

            self.total_rounds = total_rounds

        return self.get_public_state()

    def start_game(self, player_id):
        if player_id != self.host_id:
            raise ValueError("Only the host can start the game.")

        if self.status != "waiting":
            raise ValueError("The game has already started.")

        if len(self.players) < 2:
            raise ValueError("At least two players are required.")

        if len(self.players) > self.max_players:
            raise ValueError("Player limit exceeded.")

        self.current_round = 1
        self._start_new_round()

        return self.get_public_state()

    def _start_new_round(self):
        game_players = [
            {
                "id": player["id"],
                "name": player["name"],
            }
            for player in self.players
        ]

        self.game = UnoGame(
            players=game_players,
            starting_cards=self.starting_cards,
        )

        self.status = "playing"

    def finish_round(self):
        if self.status != "playing" or not self.game:
            raise ValueError("There is no active round.")

        if not self.game.round_over:
            raise ValueError("The round has not finished.")

        winner_id = self.game.winner_id
        points = self.game.calculate_round_points()

        winner = self.get_player(winner_id)

        winner["score"] += points
        winner["rounds_won"] += 1

        if self.match_mode == "points":
            if winner["score"] >= self.target_points:
                self.match_over = True

        elif self.current_round >= self.total_rounds:
            self.match_over = True

        if self.match_over:
            highest_score = max(
                player["score"] for player in self.players
            )

            winners = [
                player for player in self.players
                if player["score"] == highest_score
            ]

            # Traditional UNO match scoring:
            # highest cumulative score wins.
            self.match_winner_id = winners[0]["id"]

        self.status = "finished"

        return {
            "round_winner_id": winner_id,
            "round_points": points,
            "match_over": self.match_over,
            "match_winner_id": self.match_winner_id,
            "leaderboard": self.get_leaderboard(),
        }

    def next_round(self, player_id):
        if player_id != self.host_id:
            raise ValueError("Only the host can start the next round.")

        if self.status != "finished":
            raise ValueError("The current round has not finished.")

        if self.match_over:
            raise ValueError("The match has already finished.")

        if len(self.players) < 2:
            raise ValueError("At least two players are required.")

        self.current_round += 1
        self._start_new_round()

        return self.get_public_state()

    def get_leaderboard(self):
        return sorted(
            [
                {
                    "id": player["id"],
                    "name": player["name"],
                    "score": player["score"],
                    "rounds_won": player["rounds_won"],
                }
                for player in self.players
            ],
            key=lambda player: player["score"],
            reverse=True,
        )

    def get_public_state(self):
        state = {
            "room_code": self.code,
            "host_id": self.host_id,
            "players": [
                {
                    "id": player["id"],
                    "name": player["name"],
                    "connected": player["connected"],
                    "score": player["score"],
                    "rounds_won": player["rounds_won"],
                }
                for player in self.players
            ],
            "settings": {
                "max_players": self.max_players,
                "starting_cards": self.starting_cards,
                "match_mode": self.match_mode,
                "target_points": self.target_points,
                "total_rounds": self.total_rounds,
            },
            "current_round": self.current_round,
            "status": self.status,
            "match_over": self.match_over,
            "match_winner_id": self.match_winner_id,
            "leaderboard": self.get_leaderboard(),
        }

        if self.game:
            state["game"] = self.game.get_public_state()

        return state


def create_room(
    host_name,
    max_players=10,
    starting_cards=7,
    match_mode="points",
    target_points=500,
    total_rounds=5,
):
    room = Room(
        host_name=host_name,
        max_players=max_players,
        starting_cards=starting_cards,
        match_mode=match_mode,
        target_points=target_points,
        total_rounds=total_rounds,
    )

    ROOMS[room.code] = room

    return room


def get_room(room_code):
    room_code = str(room_code).strip().upper()

    room = ROOMS.get(room_code)

    if not room:
        raise ValueError("Room not found. Check the room code.")

    return room


def delete_room(room_code):
    room_code = str(room_code).strip().upper()

    if room_code in ROOMS:
        del ROOMS[room_code]
        return True

    return False
