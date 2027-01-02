
import random
import uuid


COLORS = ["red", "blue", "green", "yellow"]

CARD_VALUES = (
    ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"]
    + ["skip", "reverse", "draw2"]
)

UNO_PENALTY_CARDS = 1

CARD_POINTS = {
    "skip": 20,
    "reverse": 20,
    "draw2": 20,
    "wild": 50,
    "wild4": 50,
}


def create_card(color, value):
    return {
        "id": str(uuid.uuid4()),
        "color": color,
        "value": value,
    }


def create_deck():
    """Create a standard 108-card UNO deck."""
    deck = []

    for color in COLORS:
        deck.append(create_card(color, "0"))

        for value in CARD_VALUES[1:]:
            deck.append(create_card(color, value))
            deck.append(create_card(color, value))

    for _ in range(4):
        deck.append(create_card("wild", "wild"))
        deck.append(create_card("wild", "wild4"))

    random.shuffle(deck)
    return deck


def card_points(card):
    value = card["value"]

    if value.isdigit():
        return int(value)

    return CARD_POINTS.get(value, 0)


class UnoGame:
    def __init__(self, players, starting_cards=7):
        if not 2 <= len(players) <= 10:
            raise ValueError("UNO requires between 2 and 10 players.")

        if not 7 <= starting_cards <= 20:
            raise ValueError("Starting cards must be between 7 and 20.")

        self.players = [
            {
                "id": player["id"],
                "name": player["name"],
                "hand": [],
            }
            for player in players
        ]

        self.starting_cards = starting_cards
        self.deck = create_deck()
        self.discard_pile = []

        # A random player starts each round (not always the host).
        self.current_index = random.randrange(len(self.players))
        self.direction = 1
        self.current_color = None

        self.pending_draw_type = None
        self.pending_draw_amount = 0

        self.round_over = False
        self.winner_id = None

        # Id of a playable card the current player just drew.
        # While set, that player must play this card or keep it.
        self.drawn_card_id = None

        # Players who have called UNO for their current one-card hand.
        self.uno_declared = set()

        # Players who just played down to one card without calling UNO.
        # They get a short window to call it before the penalty applies.
        self.uno_pending = set()

        self._deal_cards()
        self._start_discard_pile()

    def _deal_cards(self):
        for _ in range(self.starting_cards):
            for player in self.players:
                player["hand"].append(self.deck.pop())

    def _start_discard_pile(self):
        # Start with a number card to avoid an opening action card.
        index = next(
            (
                i for i, card in enumerate(self.deck)
                if card["value"].isdigit()
            ),
            None,
        )

        if index is None:
            raise RuntimeError("Could not find a starting number card.")

        card = self.deck.pop(index)
        self.discard_pile.append(card)
        self.current_color = card["color"]

    def get_player(self, player_id):
        for player in self.players:
            if player["id"] == player_id:
                return player

        raise ValueError("Player not found.")

    def get_current_player(self):
        return self.players[self.current_index]

    def get_top_card(self):
        return self.discard_pile[-1]

    def get_public_state(self):
        return {
            "players": [
                {
                    "id": player["id"],
                    "name": player["name"],
                    "card_count": len(player["hand"]),
                }
                for player in self.players
            ],
            "current_player_id": self.get_current_player()["id"],
            "current_color": self.current_color,
            "top_card": self.get_top_card(),
            "direction": self.direction,
            "pending_draw_type": self.pending_draw_type,
            "pending_draw_amount": self.pending_draw_amount,
            "round_over": self.round_over,
            "winner_id": self.winner_id,
            "awaiting_draw_decision": self.drawn_card_id is not None,
            "deck_count": len(self.deck),
            "uno_declared": sorted(self.uno_declared),
            "uno_pending": sorted(self.uno_pending),
        }

    def has_player(self, player_id):
        return any(player["id"] == player_id for player in self.players)

    def get_player_hand(self, player_id):
        return list(self.get_player(player_id)["hand"])

    def _reshuffle_if_needed(self):
        if self.deck:
            return

        if len(self.discard_pile) <= 1:
            raise RuntimeError("No cards available to draw.")

        top_card = self.discard_pile[-1]
        remaining = self.discard_pile[:-1]

        random.shuffle(remaining)

        self.deck = remaining
        self.discard_pile = [top_card]

    def _draw_cards(self, player, amount):
        drawn = []

        for _ in range(amount):
            self._reshuffle_if_needed()

            if not self.deck:
                break

            card = self.deck.pop()
            player["hand"].append(card)
            drawn.append(card)

        # A player holding more than one card is no longer "on UNO".
        if len(player["hand"]) > 1:
            self.uno_declared.discard(player["id"])

        return drawn

    def _next_index(self, index=None):
        if index is None:
            index = self.current_index

        return (
            index + self.direction
        ) % len(self.players)

    def _advance_turn(self):
        self.drawn_card_id = None
        self.current_index = self._next_index()

    def _is_draw_card(self, card):
        return card["value"] in ("draw2", "wild4")

    def _is_playable(self, card):
        if self.pending_draw_amount:
            return card["value"] == self.pending_draw_type

        if card["value"] in ("wild", "wild4"):
            return True

        top_card = self.get_top_card()

        return (
            card["color"] == self.current_color
            or card["value"] == top_card["value"]
        )

    def playable_cards(self, player_id):
        player = self.get_player(player_id)

        if player_id != self.get_current_player()["id"]:
            return []

        return [
            card for card in player["hand"]
            if self._is_playable(card)
        ]

    def play_card(self, player_id, card_id, chosen_color=None):
        if self.round_over:
            raise ValueError("This round has already ended.")

        player = self.get_player(player_id)

        if player_id != self.get_current_player()["id"]:
            raise ValueError("It is not your turn.")

        card = next(
            (item for item in player["hand"] if item["id"] == card_id),
            None,
        )

        if card is None:
            raise ValueError("Card not found in your hand.")

        if self.drawn_card_id and card_id != self.drawn_card_id:
            raise ValueError(
                "You already drew. Play the card you drew or keep it."
            )

        if not self._is_playable(card):
            raise ValueError("That card cannot be played.")

        if card["value"] in ("wild", "wild4"):
            if chosen_color not in COLORS:
                raise ValueError("Choose a valid color for a Wild card.")

        # Remove the card from the player's hand.
        player["hand"].remove(card)
        self.discard_pile.append(card)

        # A call made with two cards carries over to the last card.
        if len(player["hand"]) != 1:
            self.uno_declared.discard(player_id)

        # Down to one card without calling UNO: the player must call it
        # now (see apply_uno_penalty), otherwise they pick a card.
        uno_required = (
            len(player["hand"]) == 1
            and player_id not in self.uno_declared
        )
        if uno_required:
            self.uno_pending.add(player_id)

        if card["value"] in ("wild", "wild4"):
            self.current_color = chosen_color
        else:
            self.current_color = card["color"]

        # Check for a round winner.
        if not player["hand"]:
            self.round_over = True
            self.winner_id = player_id

            self.pending_draw_type = None
            self.pending_draw_amount = 0
            self.drawn_card_id = None

            return {
                "played_card": card,
                "round_over": True,
                "winner_id": player_id,
            }

        self._apply_card_effect(card)

        return {
            "played_card": card,
            "round_over": self.round_over,
            "winner_id": self.winner_id,
            "uno_required": uno_required,
        }

    def _apply_card_effect(self, card):
        value = card["value"]

        # Custom stacking rule:
        # +2 can stack only on +2.
        # +4 can stack only on +4.
        if value in ("draw2", "wild4"):
            if self.pending_draw_amount == 0:
                self.pending_draw_type = value

            self.pending_draw_amount += (
                2 if value == "draw2" else 4
            )

            self._advance_turn()
            return

        if value == "reverse":
            if len(self.players) == 2:
                # In a two-player game, Reverse acts like Skip.
                self._advance_turn()
                self._advance_turn()
            else:
                self.direction *= -1
                self._advance_turn()
            return

        if value == "skip":
            self._advance_turn()
            self._advance_turn()
            return

        self._advance_turn()

    def draw_card(self, player_id):
        if self.round_over:
            raise ValueError("This round has already ended.")

        player = self.get_player(player_id)

        if player_id != self.get_current_player()["id"]:
            raise ValueError("It is not your turn.")

        if self.drawn_card_id:
            raise ValueError(
                "You already drew a card. Play it or keep it."
            )

        # If a stacking penalty is active, the player must
        # draw the full penalty and lose their turn.
        if self.pending_draw_amount:
            amount = self.pending_draw_amount
            drawn = self._draw_cards(player, amount)

            self.pending_draw_type = None
            self.pending_draw_amount = 0

            self._advance_turn()

            return {
                "cards": drawn,
                "penalty": amount,
                "turn_ended": True,
            }

        # Normal turn: draw exactly one card.
        drawn = self._draw_cards(player, 1)

        if not drawn:
            raise RuntimeError("No cards available to draw.")

        card = drawn[0]

        # If the drawn card is playable, the caller can
        # offer the player the choice to play or keep it.
        playable = self._is_playable(card)

        if playable:
            self.drawn_card_id = card["id"]
        else:
            self._advance_turn()

        return {
            "cards": drawn,
            "penalty": 0,
            "playable": playable,
            "turn_ended": not playable,
        }

    def keep_drawn_card(self, player_id):
        """End the turn without playing the playable card just drawn."""
        if self.round_over:
            raise ValueError("This round has already ended.")

        if player_id != self.get_current_player()["id"]:
            raise ValueError("It is not your turn.")

        if not self.drawn_card_id:
            raise ValueError("You have not drawn a playable card.")

        self._advance_turn()

        return {"turn_ended": True}

    def declare_uno(self, player_id):
        """
        Call UNO. Allowed with one card, or with two cards
        on your own turn (just before playing the second-last card).
        """
        if self.round_over:
            raise ValueError("This round has already ended.")

        player = self.get_player(player_id)
        hand_size = len(player["hand"])
        is_turn = player_id == self.get_current_player()["id"]

        if hand_size == 1 or (hand_size == 2 and is_turn):
            self.uno_declared.add(player_id)
            self.uno_pending.discard(player_id)
            return True

        raise ValueError(
            "You can call UNO only when you are down to your last card."
        )

    def catch_uno(self, catcher_id, target_id):
        """Penalise a player who has one card and has not called UNO."""
        if self.round_over:
            raise ValueError("This round has already ended.")

        if catcher_id == target_id:
            raise ValueError("You cannot catch yourself.")

        self.get_player(catcher_id)
        target = self.get_player(target_id)

        if len(target["hand"]) != 1:
            raise ValueError("That player does not have one card.")

        if target_id in self.uno_declared:
            raise ValueError("That player already called UNO.")

        drawn = self._draw_cards(target, UNO_PENALTY_CARDS)

        return {
            "catcher_id": catcher_id,
            "caught_player_id": target_id,
            "penalty_cards": len(drawn),
        }

    def apply_uno_penalty(self, player_id):
        """
        Called when the UNO-call window closes. If the player still
        hasn't called UNO and still holds one card, they pick a card.
        Returns the number of cards drawn (0 if no penalty).
        """
        if player_id not in self.uno_pending:
            return 0

        self.uno_pending.discard(player_id)

        if self.round_over or player_id in self.uno_declared:
            return 0

        try:
            player = self.get_player(player_id)
        except ValueError:
            return 0

        if len(player["hand"]) != 1:
            return 0

        return len(self._draw_cards(player, UNO_PENALTY_CARDS))

    def auto_pass(self, player_id):
        """
        Take the current turn for a player who is offline:
        keep a pending drawn card, accept a stacked penalty,
        or draw one card, and always end the turn.
        """
        if self.round_over:
            return None

        if player_id != self.get_current_player()["id"]:
            return None

        if self.drawn_card_id:
            self._advance_turn()
            return {"action": "kept_drawn_card"}

        if self.pending_draw_amount:
            result = self.draw_card(player_id)
            return {"action": "penalty", "cards": len(result["cards"])}

        player = self.get_player(player_id)
        try:
            drawn = self._draw_cards(player, 1)
        except RuntimeError:
            drawn = []

        self._advance_turn()
        return {"action": "drew", "cards": len(drawn)}

    def remove_player(self, player_id):
        """
        Remove a player from the round. Their cards go to the bottom
        of the draw pile. If one player remains, they win the round.
        """
        index = next(
            (
                i for i, player in enumerate(self.players)
                if player["id"] == player_id
            ),
            None,
        )

        if index is None:
            return

        was_current = index == self.current_index
        player = self.players.pop(index)

        self.deck[:0] = player["hand"]
        self.uno_declared.discard(player_id)
        self.uno_pending.discard(player_id)

        if self.round_over:
            self.current_index %= max(len(self.players), 1)
            return

        if len(self.players) == 1:
            self.round_over = True
            self.winner_id = self.players[0]["id"]
            self.current_index = 0
            self.pending_draw_type = None
            self.pending_draw_amount = 0
            self.drawn_card_id = None
            return

        if was_current:
            # Pass the turn to whoever was next, and drop any
            # penalty or draw decision that belonged to the leaver.
            self.pending_draw_type = None
            self.pending_draw_amount = 0
            self.drawn_card_id = None

            if self.direction == 1:
                self.current_index = index % len(self.players)
            else:
                self.current_index = (index - 1) % len(self.players)

        elif index < self.current_index:
            self.current_index -= 1

    def calculate_round_points(self):
        if not self.round_over or not self.winner_id:
            raise ValueError("The round has not finished.")

        total = 0

        for player in self.players:
            if player["id"] == self.winner_id:
                continue

            total += sum(
                card_points(card)
                for card in player["hand"]
            )

        return total
