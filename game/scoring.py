
def calculate_player_hand_points(hand):
    """Calculate the points in a player's remaining hand."""
    total = 0

    for card in hand:
        value = card["value"]

        if value.isdigit():
            total += int(value)

        elif value in ("skip", "reverse", "draw2"):
            total += 20

        elif value in ("wild", "wild4"):
            total += 50

    return total


def calculate_round_scores(players, winner_id):
    """
    Calculate traditional UNO round scoring.

    The round winner receives the sum of all
    opponents' remaining card points.
    """
    scores = {}

    total_points = 0

    for player in players:
        if player["id"] == winner_id:
            continue

        points = calculate_player_hand_points(player["hand"])
        total_points += points

    scores[winner_id] = total_points

    return scores


def update_leaderboard(players, round_scores):
    """Add round points to cumulative player scores."""
    for player in players:
        player.setdefault("score", 0)

        earned_points = round_scores.get(player["id"], 0)
        player["score"] += earned_points

    return sorted(
        players,
        key=lambda player: player["score"],
        reverse=True,
    )


def get_match_winner(players):
    """Return the player with the highest cumulative score."""
    if not players:
        return None

    return max(
        players,
        key=lambda player: player["score"],
    )


def get_leaderboard(players):
    """Return a clean leaderboard."""
    return sorted(
        [
            {
                "id": player["id"],
                "name": player["name"],
                "score": player.get("score", 0),
                "rounds_won": player.get("rounds_won", 0),
            }
            for player in players
        ],
        key=lambda player: player["score"],
        reverse=True,
    )
