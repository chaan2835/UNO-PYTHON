
(() => {
    "use strict";

    // --------------------------------------------------
    // ELEMENT REFERENCES
    // --------------------------------------------------

    const ID_ALIASES = {
        lobbyMessage: "lobbyPlayerCount",
        roundDisplay: "currentRoundDisplay",
        turnMessage: "turnIndicator",
        pendingDrawMessage: "gameMessage",
        unoBtn: "declareUnoBtn",
        topCard: "topDiscardCard",
        handCount: "handCardCount",
        colorModal: "wildColorModal",
        roundResultTitle: "resultsTitle",
        roundResultMessage: "roundWinnerMessage",
        backToHomeBtn: "backHomeBtn"
    };

    const $ = id =>
        document.getElementById(id) ||
        document.getElementById(ID_ALIASES[id] || "");

    // Safe event listener registration.
    // Missing HTML elements will not stop the application.
    function on(id, event, handler) {
        const element = $(id);

        if (element) {
            element.addEventListener(event, handler);
        } else {
            console.warn(`Optional element not found: ${id}`);
        }
    }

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

    // --------------------------------------------------
    // GENERAL HELPERS
    // --------------------------------------------------

    function showScreen(screenId) {
        screens.forEach(id => {
            const element = $(id);

            if (element) {
                element.hidden = id !== screenId;
            }
        });
    }

    function notify(message) {
        const element = $("notification");

        if (!element) {
            console.log(message);
            return;
        }

        element.textContent = message;
        element.hidden = false;

        clearTimeout(notificationTimer);

        notificationTimer = setTimeout(() => {
            element.hidden = true;
        }, 3500);
    }

    function setConnectionStatus(connected) {
        const element = $("connectionStatus");

        if (!element) return;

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

    // --------------------------------------------------
    // WEBSOCKET CONNECTION
    // --------------------------------------------------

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
                } catch (error) {
                    console.error("Invalid server message:", error);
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

    // --------------------------------------------------
    // DRAW CARD RESULT
    // --------------------------------------------------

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

    // --------------------------------------------------
    // CREATE ROOM
    // --------------------------------------------------

    async function createRoom(event) {
        event.preventDefault();

        const name = $("createPlayerName")?.value.trim();

        if (!name) {
            notify("Enter your name.");
            return;
        }

        const payload = {
            name,
            max_players: Number($("maxPlayers")?.value || 4),
            starting_cards: Number($("startingCards")?.value || 7),
            match_mode: $("matchMode")?.value || "points",
            target_points: Number($("targetPoints")?.value || 500),
            total_rounds: Number($("totalRounds")?.value || 3)
        };

        try {
            if ($("createRoomBtn")) {
                $("createRoomBtn").disabled = true;
            }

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
            if ($("createRoomBtn")) {
                $("createRoomBtn").disabled = false;
            }
        }
    }

    // --------------------------------------------------
    // JOIN ROOM
    // --------------------------------------------------

    async function joinRoom(event) {
        event.preventDefault();

        const name = $("joinPlayerName")?.value.trim();
        const code = $("joinRoomCode")?.value.trim().toUpperCase();

        if (!name || !code) {
            notify("Enter your name and room code.");
            return;
        }

        try {
            if ($("joinRoomBtn")) {
                $("joinRoomBtn").disabled = true;
            }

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
            if ($("joinRoomBtn")) {
                $("joinRoomBtn").disabled = false;
            }
        }
    }

    // --------------------------------------------------
    // RENDER ROOM STATE
    // --------------------------------------------------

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

    // --------------------------------------------------
    // LOBBY
    // --------------------------------------------------

    function renderLobby() {
        if (!roomState) return;

        if ($("roomCodeDisplay")) {
            $("roomCodeDisplay").textContent = roomState.room_code;
        }

        const host = roomState.host_id === playerId;
        const settings = roomState.settings || {};

        if ($("hostSettings")) {
            $("hostSettings").hidden = !host;
        }

        if ($("startGameBtn")) {
            $("startGameBtn").hidden = !host;
        }

        if ($("lobbyMaxPlayers")) {
            $("lobbyMaxPlayers").value = settings.max_players;
        }

        if ($("lobbyStartingCards")) {
            $("lobbyStartingCards").value = settings.starting_cards;
        }

        const playersContainer = $("lobbyPlayers");

        if (playersContainer) {
            playersContainer.innerHTML = "";

            (roomState.players || []).forEach(player => {
                const item = document.createElement("div");
                item.className = "player-item";

                const name = document.createElement("strong");
                name.textContent = player.name;

                const role = document.createElement("span");
                role.className = "player-role";

                role.textContent =
                    player.id === roomState.host_id
                        ? "HOST"
                        : player.connected ? "CONNECTED" : "OFFLINE";

                item.append(name, role);
                playersContainer.appendChild(item);
            });
        }

        if ($("lobbyMessage")) {
            $("lobbyMessage").textContent =
                `${(roomState.players || []).length} / ${settings.max_players} players joined`;
        }
    }

    // --------------------------------------------------
    // GAME SCREEN
    // --------------------------------------------------

    function renderGame() {
        const game = roomState?.game;

        if (!game) return;

        if ($("roundDisplay")) {
            $("roundDisplay").textContent =
                `Round ${roomState.current_round ?? 1}`;
        }

        if ($("gameRoomCode")) {
            $("gameRoomCode").textContent = roomState.room_code || roomCode || "";
        }

        const players = Array.isArray(roomState.players) ? roomState.players : [];
        const currentPlayer = players.find(
            player => String(player.id) === String(game.current_player_id)
        );
        const isMyTurn =
            String(game.current_player_id) === String(playerId);

        if ($("turnMessage")) {
            $("turnMessage").textContent = currentPlayer
                ? (isMyTurn ? "YOUR TURN! Play a card or draw." : `${currentPlayer.name}'s turn`)
                : "Waiting for turn...";
            $("turnMessage").classList.toggle("my-turn", isMyTurn);
        }

        const playersContainer = $("gamePlayers");

        if (playersContainer) {
            playersContainer.innerHTML = "";

            players.forEach(player => {
                const item = document.createElement("div");
                const isCurrentTurn =
                    String(player.id) === String(game.current_player_id);
                const isMe = String(player.id) === String(playerId);

                item.className = "game-player";
                item.dataset.playerId = player.id;

                if (isCurrentTurn) item.classList.add("current-turn");
                if (isMe) item.classList.add("my-player");
                if (isCurrentTurn) item.setAttribute("aria-current", "true");

                const name = document.createElement("strong");
                name.textContent = player.name + (isMe ? " (You)" : "");

                const gamePlayer = (game.players || []).find(
                    entry => String(entry.id) === String(player.id)
                );

                const count = document.createElement("small");
                count.textContent = `${gamePlayer?.card_count ?? 0} cards`;

                item.append(name, count);

                if (isCurrentTurn) {
                    const badge = document.createElement("span");
                    badge.className = "turn-badge";
                    badge.textContent = isMe ? "YOUR TURN" : "PLAYING";
                    item.appendChild(badge);
                }

                playersContainer.appendChild(item);
            });
        }

        renderTopCard(game.top_card);
        renderCurrentColor(game.current_color, game.top_card);

        if ($("pendingDrawMessage")) {
            $("pendingDrawMessage").hidden = !game.pending_draw_amount;

            if (game.pending_draw_amount) {
                $("pendingDrawMessage").textContent =
                    `Draw penalty: ${game.pending_draw_amount} cards`;
            }
        }

        if ($("drawCardBtn")) {
            $("drawCardBtn").disabled = !isMyTurn;
        }

        if ($("unoBtn")) {
            $("unoBtn").disabled = !isMyTurn || myHand.length !== 1;
        }

        renderHand();
    }

    // --------------------------------------------------
    // TOP CARD
    // --------------------------------------------------

    function renderTopCard(card) {
        const element = $("topCard");

        if (!element) return;

        if (!card) {
            element.className = "uno-card";
            element.textContent = "--";
            return;
        }

        const wild = card.value === "wild" || card.value === "wild4";
        element.className = `uno-card ${wild ? card.value : (card.color || "")}`;
        element.textContent = formatCardValue(card.value);
    }

    function renderCurrentColor(currentColor, topCard) {
        const element = $("currentColorDisplay");
        if (!element) return;

        // The engine's current_color is authoritative. The top-card colour
        // is a safe fallback for ordinary coloured cards.
        const color = String(
            currentColor || topCard?.color || ""
        ).trim().toLowerCase();

        const validColors = ["red", "blue", "green", "yellow"];

        element.className = "current-color-badge";
        if (validColors.includes(color)) {
            element.textContent = color.toUpperCase();
            element.classList.add(color);
            element.setAttribute("aria-label", `Current colour: ${color}`);
        } else {
            element.textContent = "--";
            element.setAttribute("aria-label", "Current colour unavailable");
        }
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

    // --------------------------------------------------
    // PLAYER HAND
    // --------------------------------------------------

    function renderHand() {
        const container = $("playerHand");

        if (!container) return;

        container.innerHTML = "";

        if ($("handCount")) {
            $("handCount").textContent = `${myHand.length} cards`;
        }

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

            const game = roomState?.game;

            button.disabled =
                !game || String(game.current_player_id) !== String(playerId);

            container.appendChild(button);
        });
    }

    // --------------------------------------------------
    // PLAY CARD
    // --------------------------------------------------

    function playCard(card) {
        if (!roomState || !roomState.game) return;

        if (roomState.game.current_player_id !== playerId) {
            notify("It is not your turn.");
            return;
        }

        if (card.value === "wild" || card.value === "wild4") {
            pendingWildCardId = card.id;

            if ($("colorModal")) {
                $("colorModal").hidden = false;
            }

            return;
        }

        sendAction("play_card", {
            card_id: card.id
        });
    }

    function chooseWildColor(color) {
        if (!pendingWildCardId) return;

        sendAction("play_card", {
            card_id: pendingWildCardId,
            chosen_color: color
        });

        pendingWildCardId = null;

        if ($("colorModal")) {
            $("colorModal").hidden = true;
        }
    }

    // --------------------------------------------------
    // RESULTS
    // --------------------------------------------------

    function renderResults() {
        const winner = (roomState.players || []).find(
            player => player.id === roomState.game?.winner_id
        );

        if ($("roundResultTitle")) {
            $("roundResultTitle").textContent =
                roomState.match_over ? "Match Finished!" : "Round Finished!";
        }

        if ($("roundResultMessage")) {
            $("roundResultMessage").textContent =
                winner ? `${winner.name} won the round!` : "Round completed.";
        }

        if ($("remainingCards")) {
            $("remainingCards").innerHTML = "";
        }

        const leaderboard = $("leaderboard");

        if (leaderboard) {
            leaderboard.innerHTML = "";

            (roomState.leaderboard || []).forEach((player, index) => {
                const row = document.createElement("div");
                row.className = "leaderboard-row";

                const rank = document.createElement("strong");
                rank.textContent = `#${index + 1} ${player.name}`;

                const score = document.createElement("span");
                score.textContent = `${player.score} points`;

                row.append(rank, score);
                leaderboard.appendChild(row);
            });
        }

        if ($("nextRoundBtn")) {
            $("nextRoundBtn").hidden =
                roomState.match_over || roomState.host_id !== playerId;
        }

        if ($("backToHomeBtn")) {
            $("backToHomeBtn").hidden = !roomState.match_over;
        }
    }

    // --------------------------------------------------
    // RESET AND LEAVE ROOM
    // --------------------------------------------------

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
        pendingWildCardId = null;

        setConnectionStatus(false);
        showScreen("homeScreen");

        // Restore both panels when returning home.
        const createPanel = $("createRoomForm")?.closest(".panel");
        const joinPanel = $("joinRoomForm")?.closest(".panel");
        const homeGrid = document.querySelector(".home-grid");

        if (createPanel) {
            createPanel.style.display = "";
        }

        if (joinPanel) {
            joinPanel.style.display = "";
        }

        if (homeGrid) {
            homeGrid.style.gridTemplateColumns = "";
            homeGrid.style.justifyContent = "";
        }

        // Remove invitation query parameter.
        if (window.location.search) {
            history.replaceState(
                {},
                document.title,
                window.location.pathname
            );
        }
    }

    function leaveRoom() {
        if (socket && socket.readyState === WebSocket.OPEN) {
            sendAction("leave_room");
        }

        resetSession();
    }

    // --------------------------------------------------
    // HOST SETTINGS
    // --------------------------------------------------

    function saveSettings() {
        if (!$("lobbyMaxPlayers") || !$("lobbyStartingCards")) {
            notify("Settings fields are missing.");
            return;
        }

        sendAction("update_settings", {
            max_players: Number($("lobbyMaxPlayers").value),
            starting_cards: Number($("lobbyStartingCards").value)
        });
    }

    // --------------------------------------------------
    // INVITATION LINK
    // --------------------------------------------------

    function getInviteUrl() {
        if (!roomCode) return "";

        return `${window.location.origin}/?room=${encodeURIComponent(roomCode)}`;
    }

    async function copyRoomCode() {
        if (!roomCode) {
            notify("Room code is not available.");
            return;
        }

        const inviteUrl = getInviteUrl();

        try {
            await navigator.clipboard.writeText(inviteUrl);
            notify("Invitation link copied.");
        } catch {
            notify(`Room code: ${roomCode}`);
        }
    }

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

        window.open(whatsappUrl, "_blank", "noopener,noreferrer");
    }

    // --------------------------------------------------
    // INVITATION PAGE DISPLAY
    // --------------------------------------------------

    function handleInviteLink() {
        const params = new URLSearchParams(window.location.search);
        const invitedRoomCode =
            (params.get("room") || "").trim().toUpperCase();

        console.log("Invitation URL:", window.location.href);
        console.log("Room parameter:", invitedRoomCode);

        if (!invitedRoomCode) return;

        const codeInput = $("joinRoomCode");
        const nameInput = $("joinPlayerName");

        if (!codeInput) {
            console.error("Join room code input not found.");
            return;
        }

        // Fill the room code automatically.
        codeInput.value = invitedRoomCode;

        // Find the panels containing the forms.
        const createPanel = $("createRoomForm")?.closest(".panel");
        const joinPanel = $("joinRoomForm")?.closest(".panel");

        if (!createPanel || !joinPanel) {
            console.error("Could not find both room panels.");
            return;
        }

        // Hide Create Room.
        createPanel.hidden = true;
        createPanel.style.setProperty("display", "none", "important");

        // Show Join Room.
        joinPanel.hidden = false;
        joinPanel.style.setProperty("display", "block", "important");

        // Center the Join Room panel.
        const homeGrid = document.querySelector(".home-grid");

        if (homeGrid) {
            homeGrid.style.gridTemplateColumns = "minmax(0, 520px)";
            homeGrid.style.justifyContent = "center";
        }

        console.log("Invitation mode activated.");
        console.log("Room code filled:", codeInput.value);
        console.log("Create panel hidden:", getComputedStyle(createPanel).display === "none");
        console.log("Join panel visible:", getComputedStyle(joinPanel).display !== "none");

        if (nameInput) {
            nameInput.focus();
        }
    }

    // --------------------------------------------------
    // MATCH MODE
    // --------------------------------------------------

    function updateMatchMode() {
        if (!$("matchMode")) return;

        const pointsMode = $("matchMode").value === "points";

        if ($("targetPointsGroup")) {
            $("targetPointsGroup").hidden = !pointsMode;
        }

        if ($("totalRoundsGroup")) {
            $("totalRoundsGroup").hidden = pointsMode;
        }
    }

    // --------------------------------------------------
    // VOICE
    // --------------------------------------------------

    function toggleVoice() {
        const button = $("voiceToggleBtn");

        if (!button) return;

        const status = $("voiceStatus");

        if (!button.dataset.joined) {
            sendAction("voice_join");

            button.dataset.joined = "true";
            button.textContent = "Leave Voice";

            if (status) {
                status.textContent =
                    "Voice signaling requested. Audio connection is not implemented yet.";
            }
        } else {
            sendAction("voice_leave");

            delete button.dataset.joined;
            button.textContent = "Join Voice";

            if (status) {
                status.textContent = "Voice chat is off";
            }
        }
    }

    // --------------------------------------------------
    // INITIALIZATION
    // --------------------------------------------------

    function initializeApp() {
        updateMatchMode();
        showScreen("homeScreen");
        setConnectionStatus(false);

        // Process invitation before attaching event listeners.
        handleInviteLink();

        // Home screen
        on("createRoomForm", "submit", createRoom);
        on("joinRoomForm", "submit", joinRoom);
        on("matchMode", "change", updateMatchMode);

        // Lobby
        on("startGameBtn", "click", () => {
            sendAction("start_game");
        });

        on("saveSettingsBtn", "click", saveSettings);
        on("copyRoomCodeBtn", "click", copyRoomCode);
        on("whatsappShareBtn", "click", shareOnWhatsApp);
        on("leaveRoomBtn", "click", leaveRoom);

        // Game
        on("drawCardBtn", "click", () => {
            sendAction("draw_card");
        });

        on("unoBtn", "click", () => {
            sendAction("declare_uno");
        });

        on("gameLeaveBtn", "click", leaveRoom);

        // Results
        on("nextRoundBtn", "click", () => {
            sendAction("next_round");
        });

        on("backToHomeBtn", "click", resetSession);

        // Voice
        on("voiceToggleBtn", "click", toggleVoice);

        // Wild card color selection
        on("cancelColorBtn", "click", () => {
            pendingWildCardId = null;

            if ($("colorModal")) {
                $("colorModal").hidden = true;
            }
        });

        document.querySelectorAll(".color-choice").forEach(button => {
            button.addEventListener("click", () => {
                chooseWildColor(button.dataset.color);
            });
        });

        console.log("UNO application initialized.");
    }

    // Wait until the HTML document is fully loaded.
    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", initializeApp, {
            once: true
        });
    } else {
        initializeApp();
    }

})();
