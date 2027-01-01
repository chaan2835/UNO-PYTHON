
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

    const SESSION_KEY = "uno-session";
    const MAX_RECONNECT_ATTEMPTS = 10;
    const ICE_SERVERS = [{ urls: "stun:stun.l.google.com:19302" }];

    let socket = null;
    let roomCode = null;
    let playerId = null;
    let playerName = null;
    let roomState = null;
    let myHand = [];
    let myDrawnCardId = null;
    let pendingWildCardId = null;
    let notificationTimer = null;

    let intentionalClose = false;
    let reconnectAttempts = 0;
    let reconnectTimer = null;
    let leaveResolver = null;
    let settingsDirty = false;

    const BASE_TITLE = document.title;

    // Voice chat state
    let iceServers = ICE_SERVERS;
    let hasTurnRelay = false;
    let voiceActive = false;
    let localStream = null;
    const voicePeers = new Map(); // player id -> { pc, audio, pendingCandidates }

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

    function setConnectionStatus(connected, text) {
        const element = $("connectionStatus");

        if (!element) return;

        element.textContent = text || (connected ? "Connected" : "Disconnected");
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

    function playerNameById(id) {
        const player = (roomState?.players || []).find(
            item => String(item.id) === String(id)
        );

        return player ? player.name : "A player";
    }

    // --------------------------------------------------
    // SESSION (survives a page refresh in the same tab)
    // --------------------------------------------------

    function saveSession() {
        try {
            sessionStorage.setItem(
                SESSION_KEY,
                JSON.stringify({ roomCode, playerId, playerName })
            );
        } catch {
            // Storage can be unavailable (private mode); refresh won't restore.
        }
    }

    function loadSession() {
        try {
            const saved = JSON.parse(sessionStorage.getItem(SESSION_KEY) || "null");

            if (saved && saved.roomCode && saved.playerId) {
                return saved;
            }
        } catch {
            // Ignore corrupt data.
        }

        return null;
    }

    function clearSession() {
        try {
            sessionStorage.removeItem(SESSION_KEY);
        } catch {
            // Ignore.
        }
    }

    async function restoreSession() {
        const saved = loadSession();

        if (!saved) return false;

        // An invite link for a different room wins over the old session.
        const invited = (
            new URLSearchParams(window.location.search).get("room") || ""
        ).trim().toUpperCase();

        if (invited && invited !== saved.roomCode) {
            clearSession();
            return false;
        }

        try {
            const room = await apiRequest(
                `/api/rooms/${encodeURIComponent(saved.roomCode)}`
            );

            const stillSeated = (room.players || []).some(
                player => player.id === saved.playerId
            );

            if (!stillSeated) {
                throw new Error("Seat no longer exists.");
            }
        } catch {
            clearSession();
            notify("Your previous game is no longer available.");
            return false;
        }

        roomCode = saved.roomCode;
        playerId = saved.playerId;
        playerName = saved.playerName;

        try {
            await connectWebSocket();
            notify("Reconnected to your game.");
            return true;
        } catch (error) {
            notify(error.message);
            return false;
        }
    }

    // --------------------------------------------------
    // WEBSOCKET CONNECTION
    // --------------------------------------------------

    function connectWebSocket() {
        return new Promise((resolve, reject) => {
            clearTimeout(reconnectTimer);
            intentionalClose = false;

            if (socket) {
                const old = socket;
                socket = null;
                old.close();
            }

            const protocol =
                location.protocol === "https:" ? "wss:" : "ws:";

            const ws = new WebSocket(
                `${protocol}//${location.host}/ws/${roomCode}/${playerId}`
            );

            socket = ws;

            let settled = false;

            ws.onopen = () => {
                if (ws !== socket) return;

                setConnectionStatus(true);
                reconnectAttempts = 0;
                settled = true;
                resolve();

                // The server drops voice membership on disconnect,
                // so rejoin voice after a reconnect.
                if (voiceActive) {
                    closeAllVoicePeers();
                    sendAction("voice_join");
                }
            };

            ws.onmessage = event => {
                if (ws !== socket) return;

                let message;

                try {
                    message = JSON.parse(event.data);
                } catch (error) {
                    console.error("Invalid server message:", error);
                    return;
                }

                handleServerMessage(message);
            };

            ws.onclose = event => {
                if (ws !== socket) return;

                socket = null;
                setConnectionStatus(false);

                if (!settled) {
                    settled = true;
                    reject(new Error("Could not connect to the game server."));
                }

                if (intentionalClose || !roomCode) return;

                // 1008: the room or seat no longer exists on the server.
                if (event.code === 1008) {
                    notify(
                        "This game no longer exists. The server may have restarted."
                    );
                    resetSession();
                    return;
                }

                scheduleReconnect();
            };
        });
    }

    function scheduleReconnect() {
        if (reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
            setConnectionStatus(false, "Disconnected");
            notify("Lost connection to the game. Refresh the page to try again.");
            return;
        }

        const delay = Math.min(1000 * 2 ** reconnectAttempts, 15000);
        reconnectAttempts += 1;

        setConnectionStatus(false, "Reconnecting...");

        reconnectTimer = setTimeout(() => {
            if (!roomCode || intentionalClose) return;

            connectWebSocket().catch(() => {
                // onclose schedules the next attempt.
            });
        }, delay);
    }

    function sendAction(action, data = {}) {
        if (!socket || socket.readyState !== WebSocket.OPEN) {
            notify("Not connected to the game server.");
            return false;
        }

        socket.send(JSON.stringify({ action, data }));
        return true;
    }

    function handleServerMessage(message) {
        const data = message.data || {};

        switch (message.type) {
            case "game_state":
                roomState = message.room;
                myHand = message.your_hand || [];
                myDrawnCardId = message.your_drawn_card_id || null;
                renderState();
                break;

            case "error":
                notify(message.message || "Something went wrong.");
                break;

            case "draw_result":
                handleDrawResult(data);
                break;

            case "action_result":
                if (message.action === "keep_drawn_card") {
                    notify("You kept the card.");
                }
                break;

            case "card_played":
                break;

            case "room_left":
                if (leaveResolver) {
                    leaveResolver();
                    leaveResolver = null;
                } else {
                    resetSession();
                }
                break;

            case "player_left":
                notify(`${data.player_name || "A player"} left the game.`);
                break;

            case "turn_skipped":
                notify(
                    `${data.player_name || "A player"} is offline. Their turn was skipped.`
                );
                break;

            case "uno_declared":
                notify(
                    String(data.player_id) === String(playerId)
                        ? "You called UNO!"
                        : `${data.player_name || "A player"} called UNO!`
                );
                break;

            case "uno_penalty":
                notify(
                    String(data.player_id) === String(playerId)
                        ? `You didn't call UNO! You drew ${data.penalty_cards} cards.`
                        : `${data.player_name || "A player"} didn't call UNO ` +
                          `and drew ${data.penalty_cards} cards.`
                );
                break;

            case "uno_caught":
                if (String(data.caught_player_id) === String(playerId)) {
                    notify(
                        `${data.catcher_name} caught you without UNO! ` +
                        `You drew ${data.penalty_cards} cards.`
                    );
                } else {
                    notify(
                        `${data.catcher_name} caught ${data.caught_player_name} ` +
                        `without UNO! +${data.penalty_cards} cards.`
                    );
                }
                break;

            case "voice_peers":
                (message.peers || []).forEach(peer => {
                    callVoicePeer(peer.player_id);
                });
                updateVoiceUi();
                break;

            case "voice_peer_joined":
                // The new member sends us an offer; nothing to do yet.
                break;

            case "voice_peer_left":
                closeVoicePeer(data.player_id);
                updateVoiceUi();
                break;

            case "voice_signal":
                handleVoiceSignal(message.player_id, message.signal);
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
            notify("You drew a playable card. Play it or press Keep Card.");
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

        // Fallbacks match the server defaults.
        const payload = {
            name,
            max_players: Number($("maxPlayers")?.value || 10),
            starting_cards: Number($("startingCards")?.value || 7),
            match_mode: $("matchMode")?.value || "points",
            target_points: Number($("targetPoints")?.value || 500),
            total_rounds: Number($("totalRounds")?.value || 5)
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
            saveSession();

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
            saveSession();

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

        if (roomState.status !== "playing") {
            document.title = BASE_TITLE;
        }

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

        fillLobbySettings(settings);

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

    // Don't overwrite the host's unsaved edits when someone joins.
    function fillLobbySettings(settings) {
        if (settingsDirty) return;

        const fields = {
            lobbyMaxPlayers: settings.max_players,
            lobbyStartingCards: settings.starting_cards,
            lobbyMatchMode: settings.match_mode,
            lobbyTargetPoints: settings.target_points,
            lobbyTotalRounds: settings.total_rounds
        };

        Object.entries(fields).forEach(([id, value]) => {
            if ($(id) && value !== undefined && value !== null) {
                $(id).value = String(value);
            }
        });

        updateLobbyMatchMode();
    }

    function updateLobbyMatchMode() {
        if (!$("lobbyMatchMode")) return;

        const pointsMode = $("lobbyMatchMode").value === "points";

        if ($("lobbyTargetPointsGroup")) {
            $("lobbyTargetPointsGroup").hidden = !pointsMode;
        }

        if ($("lobbyTotalRoundsGroup")) {
            $("lobbyTotalRoundsGroup").hidden = pointsMode;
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
        const declared = new Set((game.uno_declared || []).map(String));
        const currentPlayer = players.find(
            player => String(player.id) === String(game.current_player_id)
        );
        const isMyTurn =
            String(game.current_player_id) === String(playerId);
        const awaitingDecision = isMyTurn && Boolean(myDrawnCardId);

        if ($("turnMessage")) {
            let text = "Waiting for turn...";

            if (currentPlayer && isMyTurn) {
                if (awaitingDecision) {
                    text = "You drew a playable card. Play it or keep it.";
                } else if (game.pending_draw_amount) {
                    text = `YOUR TURN! Stack or draw ${game.pending_draw_amount} cards.`;
                } else {
                    text = "YOUR TURN! Play a card or draw.";
                }
            } else if (currentPlayer) {
                text = `${currentPlayer.name}'s turn` +
                    (currentPlayer.connected ? "" : " (offline, will be skipped)");
            }

            $("turnMessage").textContent = text;
            $("turnMessage").classList.toggle("my-turn", isMyTurn);
        }

        // Whole-screen turn state drives the highlight styling.
        if ($("gameScreen")) {
            $("gameScreen").classList.toggle("my-turn", isMyTurn);
        }

        if ($("handTitle")) {
            $("handTitle").textContent = isMyTurn
                ? (awaitingDecision ? "Play the card you drew or keep it" : "Your turn: pick a card")
                : "Your Cards";
        }

        // Show the turn in the browser tab too.
        document.title = isMyTurn ? "\u25B6 Your turn \u00B7 UNO" : BASE_TITLE;

        if ($("deckCount")) {
            $("deckCount").textContent =
                typeof game.deck_count === "number" ? `(${game.deck_count})` : "";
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
                if (!player.connected) item.classList.add("offline");
                if (isCurrentTurn) item.setAttribute("aria-current", "true");

                const avatar = makeSpan(
                    "player-avatar",
                    (player.name || "?").trim().charAt(0).toUpperCase()
                );
                item.appendChild(avatar);

                const name = document.createElement("strong");
                name.textContent =
                    player.name +
                    (isMe ? " (You)" : "") +
                    (player.connected ? "" : " (offline)");

                const gamePlayer = (game.players || []).find(
                    entry => String(entry.id) === String(player.id)
                );

                const cardCount = gamePlayer?.card_count ?? 0;

                const count = document.createElement("small");
                count.textContent = `${cardCount} ${cardCount === 1 ? "card" : "cards"}`;

                item.append(name, count);

                if (isCurrentTurn) {
                    const badge = document.createElement("span");
                    badge.className = "turn-badge";
                    badge.textContent = isMe ? "YOUR TURN" : "PLAYING";
                    item.appendChild(badge);
                }

                if (cardCount === 1 && declared.has(String(player.id))) {
                    const called = document.createElement("span");
                    called.className = "uno-called";
                    called.textContent = "UNO!";
                    item.appendChild(called);
                }

                playersContainer.appendChild(item);
            });
        }

        renderTopCard(game.top_card, game.current_color);
        renderCurrentColor(game.current_color, game.top_card);

        if ($("pendingDrawMessage")) {
            $("pendingDrawMessage").hidden = !game.pending_draw_amount;

            if (game.pending_draw_amount) {
                $("pendingDrawMessage").textContent =
                    `Draw penalty: ${game.pending_draw_amount} cards`;
            }
        }

        if ($("drawCardBtn")) {
            $("drawCardBtn").disabled = !isMyTurn || awaitingDecision;
        }

        if ($("keepCardBtn")) {
            $("keepCardBtn").hidden = !awaitingDecision;
        }

        if ($("unoBtn")) {
            const alreadyCalled = declared.has(String(playerId));
            const canCall =
                myHand.length === 1 || (isMyTurn && myHand.length === 2);

            $("unoBtn").disabled = alreadyCalled || !canCall;
            $("unoBtn").textContent = alreadyCalled ? "UNO called" : "UNO!";

            // Two cards on your turn: call UNO before playing, or draw 2.
            $("unoBtn").classList.toggle(
                "uno-ready",
                !alreadyCalled && isMyTurn && myHand.length === 2
            );
        }

        renderHand();
    }

    // --------------------------------------------------
    // TOP CARD
    // --------------------------------------------------

    let lastTopCardId = null;

    function renderTopCard(card, currentColor) {
        const element = $("topCard");

        if (!element) return;

        if (!card) {
            element.className = "uno-card";
            element.textContent = "--";
            return;
        }

        element.className = `uno-card face ${cardColorClass(card)}`;
        fillCardFace(element, card);

        // Small "slap" animation when a new card lands.
        if (lastTopCardId && lastTopCardId !== card.id) {
            element.classList.remove("just-played");
            void element.offsetWidth;
            element.classList.add("just-played");
        }

        lastTopCardId = card.id;

        const glow = $("discardGlow");

        if (glow) {
            const color = String(currentColor || card.color || "").toLowerCase();
            glow.className = "discard-glow";

            if (["red", "blue", "green", "yellow"].includes(color)) {
                glow.classList.add(`glow-${color}`);
            }
        }
    }

    // --------------------------------------------------
    // CARD FACES
    // --------------------------------------------------

    const CARD_SYMBOLS = {
        skip: "\u2298",    // ⊘
        reverse: "\u21C4", // ⇄
        draw2: "+2",
        wild: "W",
        wild4: "+4"
    };

    const CARD_NAMES = {
        skip: "skip",
        reverse: "reverse",
        draw2: "draw two",
        wild: "wild",
        wild4: "wild draw four"
    };

    function isWild(card) {
        return card.value === "wild" || card.value === "wild4";
    }

    function cardColorClass(card) {
        return isWild(card) ? "wild" : (card.color || "");
    }

    function describeCard(card) {
        const name = CARD_NAMES[card.value] || card.value;
        return isWild(card) ? name : `${card.color} ${name}`;
    }

    function makeSpan(className, text) {
        const span = document.createElement("span");
        span.className = className;

        if (text !== undefined) {
            span.textContent = text;
        }

        return span;
    }

    // Builds a UNO-style face: corner marks and a tilted white oval.
    function fillCardFace(element, card) {
        const symbol = CARD_SYMBOLS[card.value] || card.value;

        const oval = makeSpan("card-oval");
        oval.appendChild(makeSpan("card-center", symbol));

        element.replaceChildren(
            makeSpan("card-corner top", symbol),
            oval,
            makeSpan("card-corner bottom", symbol)
        );

        element.setAttribute("aria-label", describeCard(card));
        element.title = describeCard(card);
    }

    // Mirrors the server rule in engine.UnoGame._is_playable.
    function canPlayCard(card, game) {
        if (!game) return false;

        if (game.pending_draw_amount) {
            return card.value === game.pending_draw_type;
        }

        if (isWild(card)) return true;

        return (
            card.color === game.current_color ||
            card.value === game.top_card?.value
        );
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

        const game = roomState?.game;
        const isMyTurn =
            Boolean(game) && String(game.current_player_id) === String(playerId);

        myHand.forEach(card => {
            const button = document.createElement("button");

            button.type = "button";
            button.className = `uno-player-card face ${cardColorClass(card)}`;

            if (myDrawnCardId && card.id === myDrawnCardId) {
                button.classList.add("just-drawn");
            }

            fillCardFace(button, card);

            button.addEventListener("click", () => playCard(card));

            // After drawing a playable card, only that card can be played.
            const playable =
                isMyTurn &&
                canPlayCard(card, game) &&
                !(myDrawnCardId && card.id !== myDrawnCardId);

            button.disabled = !playable;
            button.classList.toggle("playable", playable);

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

        // Always available, so players can leave between rounds too.
        if ($("backToHomeBtn")) {
            $("backToHomeBtn").hidden = false;
            $("backToHomeBtn").textContent =
                roomState.match_over ? "Back to Home" : "Leave Room";
        }
    }

    // --------------------------------------------------
    // RESET AND LEAVE ROOM
    // --------------------------------------------------

    function resetSession() {
        intentionalClose = true;
        clearTimeout(reconnectTimer);
        reconnectAttempts = 0;

        stopVoice(false);

        if (socket) {
            const old = socket;
            socket = null;
            old.close();
        }

        roomCode = null;
        playerId = null;
        playerName = null;
        roomState = null;
        myHand = [];
        myDrawnCardId = null;
        pendingWildCardId = null;
        settingsDirty = false;

        clearSession();
        setConnectionStatus(false);
        showScreen("homeScreen");
        document.title = BASE_TITLE;
        lastTopCardId = null;

        if ($("colorModal")) {
            $("colorModal").hidden = true;
        }

        // Restore both panels when returning home.
        const createPanel = $("createRoomForm")?.closest(".panel");
        const joinPanel = $("joinRoomForm")?.closest(".panel");
        const homeGrid = document.querySelector(".home-grid");

        if (createPanel) {
            createPanel.hidden = false;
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

    async function leaveRoom({ confirmFirst = false } = {}) {
        if (
            confirmFirst &&
            !window.confirm("Leave this game? Your cards will be removed from the round.")
        ) {
            return;
        }

        if (socket && socket.readyState === WebSocket.OPEN) {
            // Wait for the server to confirm, so the leave is
            // processed before the socket closes.
            await new Promise(resolve => {
                leaveResolver = resolve;
                sendAction("leave_room");
                setTimeout(resolve, 1500);
            });
            leaveResolver = null;
        }

        resetSession();
    }

    // --------------------------------------------------
    // HOST SETTINGS
    // --------------------------------------------------

    function saveSettings() {
        const ids = [
            "lobbyMaxPlayers",
            "lobbyStartingCards",
            "lobbyMatchMode",
            "lobbyTargetPoints",
            "lobbyTotalRounds"
        ];

        if (ids.some(id => !$(id))) {
            notify("Settings fields are missing.");
            return;
        }

        const sent = sendAction("update_settings", {
            max_players: Number($("lobbyMaxPlayers").value),
            starting_cards: Number($("lobbyStartingCards").value),
            match_mode: $("lobbyMatchMode").value,
            target_points: Number($("lobbyTargetPoints").value),
            total_rounds: Number($("lobbyTotalRounds").value)
        });

        if (sent) {
            settingsDirty = false;
            notify("Settings saved.");
        }
    }

    // --------------------------------------------------
    // INVITATION LINK
    // --------------------------------------------------

    function getInviteUrl() {
        if (!roomCode) return "";

        return `${window.location.origin}/?room=${encodeURIComponent(roomCode)}`;
    }

    // Links from a local server (127.0.0.1 / localhost) don't work for others.
    function isLocalOnlyAddress() {
        return ["localhost", "127.0.0.1", "::1", "[::1]"].includes(
            window.location.hostname
        );
    }

    function confirmLocalShare() {
        if (!isLocalOnlyAddress()) return true;

        return window.confirm(
            "This game is running on your own computer, so this link only " +
            "works on this computer. Friends need the room from the online site. " +
            "Share anyway?"
        );
    }

    async function copyRoomCode() {
        if (!roomCode) {
            notify("Room code is not available.");
            return;
        }

        if (!confirmLocalShare()) return;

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

        if (!confirmLocalShare()) return;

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
    // VOICE (WebRTC audio, one connection per other player)
    // --------------------------------------------------

    function updateVoiceUi() {
        const button = $("voiceToggleBtn");
        const status = $("voiceStatus");

        if (button) {
            button.textContent = voiceActive ? "Leave Voice" : "Join Voice";
        }

        if (!status) return;

        if (!voiceActive) {
            status.textContent = "Voice chat is off";
            return;
        }

        const connected = [...voicePeers.values()].filter(
            entry => entry.pc.connectionState === "connected"
        ).length;

        status.textContent = voicePeers.size
            ? `Voice on: ${connected} of ${voicePeers.size} connected`
            : "Voice on: waiting for others to join voice";
    }

    async function startVoice() {
        if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
            notify("Voice chat needs HTTPS (or localhost) and a browser with microphone support.");
            return;
        }

        // Load STUN/TURN servers configured on the server.
        try {
            const config = await apiRequest("/api/ice-servers");

            if (Array.isArray(config.ice_servers) && config.ice_servers.length) {
                iceServers = config.ice_servers;
                hasTurnRelay = Boolean(config.has_turn);
            }
        } catch {
            iceServers = ICE_SERVERS;
            hasTurnRelay = false;
        }

        try {
            localStream = await navigator.mediaDevices.getUserMedia({
                audio: { echoCancellation: true, noiseSuppression: true },
                video: false
            });
        } catch {
            notify("Microphone access was blocked.");
            return;
        }

        voiceActive = true;

        if (!sendAction("voice_join")) {
            stopVoice(false);
            return;
        }

        updateVoiceUi();
    }

    function stopVoice(notifyServer = true) {
        if (notifyServer && voiceActive) {
            sendAction("voice_leave");
        }

        closeAllVoicePeers();

        if (localStream) {
            localStream.getTracks().forEach(track => track.stop());
            localStream = null;
        }

        voiceActive = false;
        updateVoiceUi();
    }

    function toggleVoice() {
        if (voiceActive) {
            stopVoice(true);
        } else {
            startVoice();
        }
    }

    function sendVoiceSignal(targetId, signal) {
        sendAction("voice_signal", { target_id: targetId, signal });
    }

    function createVoicePeer(peerId) {
        closeVoicePeer(peerId);

        const pc = new RTCPeerConnection({ iceServers });
        const audio = document.createElement("audio");

        audio.autoplay = true;
        audio.playsInline = true;
        audio.hidden = true;
        document.body.appendChild(audio);

        const entry = { pc, audio, pendingCandidates: [] };
        voicePeers.set(peerId, entry);

        localStream.getTracks().forEach(track => {
            pc.addTrack(track, localStream);
        });

        pc.onicecandidate = event => {
            if (event.candidate) {
                sendVoiceSignal(peerId, {
                    type: "candidate",
                    candidate: event.candidate.toJSON()
                });
            }
        };

        pc.ontrack = event => {
            audio.srcObject = event.streams[0];
            audio.play().catch(() => {
                // Autoplay can be blocked until the user interacts.
            });
        };

        pc.onconnectionstatechange = () => {
            if (pc.connectionState === "failed") {
                notify(
                    hasTurnRelay
                        ? `Voice connection to ${playerNameById(peerId)} failed.`
                        : `Voice connection to ${playerNameById(peerId)} failed. ` +
                          "Your networks block direct audio; a TURN relay server is needed."
                );
            }

            updateVoiceUi();
        };

        return entry;
    }

    function closeVoicePeer(peerId) {
        const entry = voicePeers.get(peerId);

        if (!entry) return;

        entry.pc.onicecandidate = null;
        entry.pc.ontrack = null;
        entry.pc.onconnectionstatechange = null;
        entry.pc.close();
        entry.audio.srcObject = null;
        entry.audio.remove();

        voicePeers.delete(peerId);
    }

    function closeAllVoicePeers() {
        [...voicePeers.keys()].forEach(closeVoicePeer);
    }

    // The player who joins voice calls everyone already in it.
    async function callVoicePeer(peerId) {
        if (!voiceActive || !localStream) return;

        try {
            const { pc } = createVoicePeer(peerId);
            const offer = await pc.createOffer();
            await pc.setLocalDescription(offer);

            sendVoiceSignal(peerId, {
                type: "offer",
                sdp: pc.localDescription.sdp
            });
        } catch (error) {
            console.error("Voice offer failed:", error);
            closeVoicePeer(peerId);
        }
    }

    async function flushCandidates(entry) {
        const queued = entry.pendingCandidates.splice(0);

        for (const candidate of queued) {
            try {
                await entry.pc.addIceCandidate(candidate);
            } catch (error) {
                console.warn("Could not add ICE candidate:", error);
            }
        }
    }

    async function handleVoiceSignal(fromId, signal) {
        if (!voiceActive || !localStream || !signal) return;

        try {
            if (signal.type === "offer") {
                const entry = createVoicePeer(fromId);

                await entry.pc.setRemoteDescription({
                    type: "offer",
                    sdp: signal.sdp
                });
                await flushCandidates(entry);

                const answer = await entry.pc.createAnswer();
                await entry.pc.setLocalDescription(answer);

                sendVoiceSignal(fromId, {
                    type: "answer",
                    sdp: entry.pc.localDescription.sdp
                });
                updateVoiceUi();
                return;
            }

            const entry = voicePeers.get(fromId);

            if (!entry) return;

            if (signal.type === "answer") {
                await entry.pc.setRemoteDescription({
                    type: "answer",
                    sdp: signal.sdp
                });
                await flushCandidates(entry);
                return;
            }

            if (signal.type === "candidate" && signal.candidate) {
                if (entry.pc.remoteDescription) {
                    await entry.pc.addIceCandidate(signal.candidate);
                } else {
                    entry.pendingCandidates.push(signal.candidate);
                }
            }
        } catch (error) {
            console.error("Voice signal failed:", error);
        }
    }

    // --------------------------------------------------
    // INITIALIZATION
    // --------------------------------------------------

    function initializeApp() {
        updateMatchMode();
        showScreen("homeScreen");
        setConnectionStatus(false);
        updateVoiceUi();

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

        [
            "lobbyMaxPlayers",
            "lobbyStartingCards",
            "lobbyMatchMode",
            "lobbyTargetPoints",
            "lobbyTotalRounds"
        ].forEach(id => {
            on(id, "change", () => {
                settingsDirty = true;
                updateLobbyMatchMode();
            });
        });

        on("saveSettingsBtn", "click", saveSettings);
        on("copyRoomCodeBtn", "click", copyRoomCode);
        on("whatsappShareBtn", "click", shareOnWhatsApp);
        on("leaveRoomBtn", "click", () => leaveRoom());

        // Game
        on("drawCardBtn", "click", () => {
            sendAction("draw_card");
        });

        on("keepCardBtn", "click", () => {
            sendAction("keep_drawn_card");
        });

        on("unoBtn", "click", () => {
            sendAction("declare_uno");
        });

        on("gameLeaveBtn", "click", () => leaveRoom({ confirmFirst: true }));

        // Results
        on("nextRoundBtn", "click", () => {
            sendAction("next_round");
        });

        on("backToHomeBtn", "click", () => leaveRoom());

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

        // Rejoin the game after a page refresh.
        restoreSession();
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
