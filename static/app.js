
(() => {
    "use strict";

    const $ = id => document.getElementById(id);

    let socket = null;
    let roomCode = null;
    let playerId = null;
    let playerName = null;
    let roomState = null;
    let myHand = [];
    let pendingWildCardId = null;
    let notificationTimer = null;

    const screens = [
        "homeScreen",
        "lobbyScreen",
        "gameScreen",
        "resultsScreen"
    ];

    function showScreen(screenId) {
        screens.forEach(id => {
            $(id).hidden = id !== screenId;
        });
    }

    function notify(message) {
        const element = $("notification");
        element.textContent = message;
        element.hidden = false;

        clearTimeout(notificationTimer);

        notificationTimer = setTimeout(() => {
            element.hidden = true;
        }, 3500);
    }

    function setConnectionStatus(connected) {
        const element = $("connectionStatus");

        element.textContent = connected ? "Connected" : "Disconnected";
        element.classList.toggle("connected", connected);
    }

    async function apiRequest(url, options = {}) {
        const response = await fetch(url, {
            ...options,
            headers: {
                "Content-Type": "application/json",
                ...(options.headers || {})
            }
        });

        const result = await response.json();

        if (!response.ok) {
            throw new Error(result.detail || "Request failed.");
        }

        return result;
    }

    function connectWebSocket() {
        return new Promise((resolve, reject) => {
            if (socket) {
                socket.close();
                socket = null;
            }

            const protocol =
                location.protocol === "https:" ? "wss:" : "ws:";

            socket = new WebSocket(
                `${protocol}//${location.host}/ws/${roomCode}/${playerId}`
            );

            let settled = false;

            socket.onopen = () => {
                setConnectionStatus(true);
                settled = true;
                resolve();
            };

            socket.onmessage = event => {
                let message;

                try {
                    message = JSON.parse(event.data);
                } catch {
                    return;
                }

                handleServerMessage(message);
            };

            socket.onerror = () => {
                if (!settled) {
                    settled = true;
                    reject(
                        new Error("Could not connect to the game server.")
                    );
                }
            };

            socket.onclose = () => {
                setConnectionStatus(false);
            };
        });
    }

    function sendAction(action, data = {}) {
        if (!socket || socket.readyState !== WebSocket.OPEN) {
            notify("Not connected to the game server.");
            return;
        }

        socket.send(JSON.stringify({ action, data }));
    }

    function handleServerMessage(message) {
        switch (message.type) {
            case "game_state":
                roomState = message.room;
                myHand = message.your_hand || [];
                renderState();
                break;

            case "error":
                notify(message.message || "Something went wrong.");
                break;

            case "draw_result":
                handleDrawResult(message.data);
                break;

            case "action_result":
                notify("Action completed.");
                break;

            case "card_played":
                break;

            case "room_left":
                resetSession();
                break;

            case "uno_declared":
                notify("UNO!");
                break;

            case "uno_caught":
                notify("A player was caught missing UNO.");
                break;

            case "voice_peers":
                notify("Voice signaling received. Audio is not implemented yet.");
                break;

            case "voice_peer_joined":
            case "voice_peer_left":
            case "voice_signal":
                break;

            default:
                console.log("Unknown server message:", message);
        }
    }

    function handleDrawResult(result) {
        if (!result) return;

        if (result.penalty > 0) {
            notify(
                `You drew ${result.penalty} penalty cards. Your turn has ended.`
            );
            return;
        }

        if (result.playable) {
            notify("You drew a playable card. You can play it or keep it.");
            renderHand();
        } else {
            notify("You drew a card. Your turn has ended.");
        }
    }

    async function createRoom(event) {
        event.preventDefault();

        const name = $("createPlayerName").value.trim();

        if (!name) {
            notify("Enter your name.");
            return;
        }

        const payload = {
            name,
            max_players: Number($("maxPlayers").value),
            starting_cards: Number($("startingCards").value),
            match_mode: $("matchMode").value,
            target_points: Number($("targetPoints").value),
            total_rounds: Number($("totalRounds").value)
        };

        try {
            $("createRoomBtn").disabled = true;

            const result = await apiRequest("/api/rooms", {
                method: "POST",
                body: JSON.stringify(payload)
            });

            roomCode = result.room_code;
            playerId = result.player_id;
            playerName = result.player_name;

            await connectWebSocket();

            notify("Room created successfully.");
        } catch (error) {
            notify(error.message);
        } finally {
            $("createRoomBtn").disabled = false;
        }
    }

    async function joinRoom(event) {
        event.preventDefault();

        const name = $("joinPlayerName").value.trim();
        const code = $("joinRoomCode").value.trim().toUpperCase();

        if (!name || !code) {
            notify("Enter your name and room code.");
            return;
        }

        try {
            $("joinRoomBtn").disabled = true;

            const result = await apiRequest(
                `/api/rooms/${encodeURIComponent(code)}/join`,
                {
                    method: "POST",
                    body: JSON.stringify({ name })
                }
            );

            roomCode = result.room_code;
            playerId = result.player_id;
            playerName = result.player_name;

            await connectWebSocket();

            notify("Joined room successfully.");
        } catch (error) {
            notify(error.message);
        } finally {
            $("joinRoomBtn").disabled = false;
        }
    }

    function renderState() {
        if (!roomState) return;

        if (roomState.status === "waiting") {
            showScreen("lobbyScreen");
            renderLobby();
            return;
        }

        if (roomState.status === "playing") {
            showScreen("gameScreen");
            renderGame();
            return;
        }

        if (roomState.status === "finished") {
            showScreen("resultsScreen");
            renderResults();
        }
    }

    function renderLobby() {
        $("roomCodeDisplay").textContent = roomState.room_code;

        const host = roomState.host_id === playerId;
        const settings = roomState.settings;

        $("hostSettings").hidden = !host;
        $("startGameBtn").hidden = !host;

        $("lobbyMaxPlayers").value = settings.max_players;
        $("lobbyStartingCards").value = settings.starting_cards;

        $("lobbyPlayers").innerHTML = "";

        roomState.players.forEach(player => {
            const item = document.createElement("div");
            item.className = "player-item";

            const name = document.createElement("strong");
            name.textContent = player.name;

            const role = document.createElement("span");
            role.className = "player-role";

            if (player.id === roomState.host_id) {
                role.textContent = "HOST";
            } else {
                role.textContent =
                    player.connected ? "CONNECTED" : "OFFLINE";
            }

            item.append(name, role);
            $("lobbyPlayers").appendChild(item);
        });

        $("lobbyMessage").textContent =
            `${roomState.players.length} / ${settings.max_players} players joined`;
    }

    function renderGame() {
        const game = roomState.game;

        if (!game) return;

        $("roundDisplay").textContent =
            `Round ${roomState.current_round}`;

        const currentPlayer = roomState.players.find(
            player => player.id === game.current_player_id
        );

        $("turnMessage").textContent =
            currentPlayer
                ? currentPlayer.id === playerId
                    ? "Your turn!"
                    : `${currentPlayer.name}'s turn`
                : "Waiting for turn...";

        $("gamePlayers").innerHTML = "";

        roomState.players.forEach(player => {
            const item = document.createElement("div");
            item.className = "game-player";

            if (player.id === game.current_player_id) {
                item.classList.add("current-turn");
            }

            const name = document.createElement("strong");
            name.textContent =
                player.name + (player.id === playerId ? " (You)" : "");

            const count = document.createElement("small");

            const gamePlayer = game.players.find(
                item => item.id === player.id
            );

            count.textContent =
                `${gamePlayer ? gamePlayer.card_count : 0} cards`;

            item.append(name, count);
            $("gamePlayers").appendChild(item);
        });

        renderTopCard(game.top_card);

        $("pendingDrawMessage").hidden = !game.pending_draw_amount;

        if (game.pending_draw_amount) {
            $("pendingDrawMessage").textContent =
                `Draw penalty: ${game.pending_draw_amount} cards`;
        }

        const isMyTurn = game.current_player_id === playerId;

        $("drawCardBtn").disabled = !isMyTurn;
        $("unoBtn").disabled = myHand.length !== 1;

        renderHand();
    }

    function renderTopCard(card) {
        const element = $("topCard");

        if (!card) return;

        element.className =
            `uno-card ${
                card.value === "wild" || card.value === "wild4"
                    ? card.value
                    : card.color
            }`;

        element.textContent = formatCardValue(card.value);
    }

    function formatCardValue(value) {
        const names = {
            skip: "SKIP",
            reverse: "REV",
            draw2: "+2",
            wild: "WILD",
            wild4: "+4"
        };

        return names[value] || value;
    }

    function renderHand() {
        const container = $("playerHand");
        container.innerHTML = "";

        $("handCount").textContent = `${myHand.length} cards`;

        myHand.forEach(card => {
            const button = document.createElement("button");

            button.type = "button";
            button.className =
                `uno-player-card ${
                    card.value === "wild" || card.value === "wild4"
                        ? card.value
                        : card.color
                }`;

            const value = document.createElement("span");
            value.textContent = formatCardValue(card.value);

            const color = document.createElement("small");
            color.textContent = card.color;

            button.append(value, color);

            button.addEventListener("click", () => playCard(card));

            const game = roomState && roomState.game;

            button.disabled =
                !game || game.current_player_id !== playerId;

            container.appendChild(button);
        });
    }

    function playCard(card) {
        if (!roomState || !roomState.game) return;

        if (roomState.game.current_player_id !== playerId) {
            notify("It is not your turn.");
            return;
        }

        if (card.value === "wild" || card.value === "wild4") {
            pendingWildCardId = card.id;
            $("colorModal").hidden = false;
            return;
        }

        sendAction("play_card", { card_id: card.id });
    }

    function chooseWildColor(color) {
        if (!pendingWildCardId) return;

        sendAction("play_card", {
            card_id: pendingWildCardId,
            chosen_color: color
        });

        pendingWildCardId = null;
        $("colorModal").hidden = true;
    }

    function renderResults() {
        const winner = roomState.players.find(
            player => player.id === roomState.game?.winner_id
        );

        $("roundResultTitle").textContent =
            roomState.match_over ? "Match Finished!" : "Round Finished!";

        $("roundResultMessage").textContent =
            winner ? `${winner.name} won the round!` : "Round completed.";

        $("remainingCards").innerHTML = "";
        $("leaderboard").innerHTML = "";

        roomState.leaderboard.forEach((player, index) => {
            const row = document.createElement("div");
            row.className = "leaderboard-row";

            const rank = document.createElement("strong");
            rank.textContent = `#${index + 1} ${player.name}`;

            const score = document.createElement("span");
            score.textContent = `${player.score} points`;

            row.append(rank, score);
            $("leaderboard").appendChild(row);
        });

        $("nextRoundBtn").hidden =
            roomState.match_over || roomState.host_id !== playerId;

        $("backToHomeBtn").hidden = !roomState.match_over;
    }

    function resetSession() {
        if (socket) {
            socket.close();
            socket = null;
        }

        roomCode = null;
        playerId = null;
        playerName = null;
        roomState = null;
        myHand = [];

        setConnectionStatus(false);
        showScreen("homeScreen");
    }

    function leaveRoom() {
        if (socket && socket.readyState === WebSocket.OPEN) {
            sendAction("leave_room");
        }

        resetSession();
    }

    function saveSettings() {
        sendAction("update_settings", {
            max_players: Number($("lobbyMaxPlayers").value),
            starting_cards: Number($("lobbyStartingCards").value)
        });
    }

    // Copy invitation link

    function getInviteUrl() {
        const baseUrl = window.location.origin;
        return `${baseUrl}/?room=${encodeURIComponent(roomCode)}`;
    }

    async function copyRoomCode() {
        if (!roomCode) return;

        const inviteUrl = getInviteUrl();

        try {
            await navigator.clipboard.writeText(inviteUrl);
            notify("Invitation link copied.");
        } catch {
            notify(`Room code: ${roomCode}`);
        }
    }

    // Share invitation through WhatsApp

    function shareOnWhatsApp() {
        if (!roomCode) {
            notify("Room code is not available.");
            return;
        }

        const inviteUrl = getInviteUrl();

        const message =
            `Join my UNO Multiplayer game!\n\n` +
            `Room Code: ${roomCode}\n\n` +
            `Click this link to join:\n` +
            `${inviteUrl}`;

        const whatsappUrl =
            `https://api.whatsapp.com/send?text=${encodeURIComponent(message)}`;

        window.open(whatsappUrl, "_blank");
    }
        

    function updateMatchMode() {
        const pointsMode = $("matchMode").value === "points";

        $("targetPointsGroup").hidden = !pointsMode;
        $("totalRoundsGroup").hidden = pointsMode;
    }

    function toggleVoice() {
        if (!$("voiceToggleBtn").dataset.joined) {
            sendAction("voice_join");

            $("voiceToggleBtn").dataset.joined = "true";
            $("voiceToggleBtn").textContent = "Leave Voice";

            $("voiceStatus").textContent =
                "Voice signaling requested. Audio connection is not implemented yet.";
        } else {
            sendAction("voice_leave");

            delete $("voiceToggleBtn").dataset.joined;
            $("voiceToggleBtn").textContent = "Join Voice";
            $("voiceStatus").textContent = "Voice chat is off";
        }
    }

    function handleInviteLink() {
        const params = new URLSearchParams(location.search);
        const code = params.get("room");

        if (code) {
            $("joinRoomCode").value = code.toUpperCase();
            $("joinPlayerName").focus();
        }
    }

    // Event listeners

    $("createRoomForm").addEventListener("submit", createRoom);
    $("joinRoomForm").addEventListener("submit", joinRoom);

    $("matchMode").addEventListener("change", updateMatchMode);

    $("startGameBtn").addEventListener("click", () => {
        sendAction("start_game");
    });

    $("saveSettingsBtn").addEventListener("click", saveSettings);

    $("copyRoomCodeBtn").addEventListener("click", copyRoomCode);

    $("whatsappShareBtn").addEventListener("click", shareOnWhatsApp);

    $("drawCardBtn").addEventListener("click", () => {
        sendAction("draw_card");
    });

    $("unoBtn").addEventListener("click", () => {
        sendAction("declare_uno");
    });

    $("nextRoundBtn").addEventListener("click", () => {
        sendAction("next_round");
    });

    $("leaveRoomBtn").addEventListener("click", leaveRoom);
    $("gameLeaveBtn").addEventListener("click", leaveRoom);

    $("backToHomeBtn").addEventListener("click", resetSession);

    $("voiceToggleBtn").addEventListener("click", toggleVoice);

    $("cancelColorBtn").addEventListener("click", () => {
        pendingWildCardId = null;
        $("colorModal").hidden = true;
    });

    document.querySelectorAll(".color-choice").forEach(button => {
        button.addEventListener("click", () => {
            chooseWildColor(button.dataset.color);
        });
    });

    updateMatchMode();
    handleInviteLink();
    showScreen("homeScreen");
    setConnectionStatus(false);
})();
