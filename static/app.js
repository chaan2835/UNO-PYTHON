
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

    // Voice chat state (details in the VOICE section)
    let voiceActive = false;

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

            // Voice frames arrive as binary messages.
            ws.binaryType = "arraybuffer";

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
                    sendAction("voice_join");
                }
            };

            ws.onmessage = event => {
                if (ws !== socket) return;

                if (event.data instanceof ArrayBuffer) {
                    handleVoiceFrame(event.data);
                    return;
                }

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
                // Sent to us when we join: everyone already in voice.
                voiceMembers.clear();
                if (voiceActive) voiceMembers.add(playerId);
                (message.peers || []).forEach(peer => {
                    voiceMembers.add(peer.player_id);
                });
                updateVoiceUi();
                renderState();
                break;

            case "voice_peer_joined":
                voiceMembers.add(message.player_id);
                if (voiceActive) {
                    notify(`${playerNameById(message.player_id)} joined voice.`);
                }
                updateVoiceUi();
                renderState();
                break;

            case "voice_peer_left":
                voiceMembers.delete(data.player_id);
                remoteVoices.delete(data.player_id);
                updateVoiceUi();
                renderState();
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
            wasMyTurn = false;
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
        const unoPending = new Set((game.uno_pending || []).map(String));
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

        // Announce the moment the turn becomes yours.
        if (isMyTurn && !wasMyTurn) {
            announceMyTurn();
        }

        wasMyTurn = isMyTurn;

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
                if (voiceMembers.has(player.id)) item.classList.add("in-voice");
                if (isSpeaking(player.id)) item.classList.add("speaking");

                const avatar = makeSpan(
                    "player-avatar",
                    (player.name || "?").trim().charAt(0).toUpperCase()
                );

                if (voiceMembers.has(player.id)) {
                    const mic = makeSpan("voice-badge", "\uD83C\uDFA4"); // 🎤
                    mic.title = "In voice chat";
                    avatar.appendChild(mic);
                }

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
                } else if (unoPending.has(String(player.id))) {
                    const pending = document.createElement("span");
                    pending.className = "uno-called uno-pending";
                    pending.textContent = "Must call UNO!";
                    item.appendChild(pending);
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

            const mustCall = unoPending.has(String(playerId));

            $("unoBtn").disabled = alreadyCalled || !canCall;
            $("unoBtn").textContent = alreadyCalled
                ? "UNO called"
                : mustCall ? "SAY UNO!" : "UNO!";

            // Just dropped to one card: call UNO now or pick a card.
            // (Calling with two cards on your turn also counts.)
            $("unoBtn").classList.toggle(
                "uno-ready",
                !alreadyCalled && (mustCall || (isMyTurn && myHand.length === 2))
            );

            if (mustCall && !unoPromptShown) {
                notify("Say UNO! Press the UNO button now, or you pick 1 card.");
            }

            unoPromptShown = mustCall;
        }

        renderHand();
    }

    // --------------------------------------------------
    // TOP CARD
    // --------------------------------------------------

    // --------------------------------------------------
    // YOUR-TURN ANNOUNCEMENT
    // --------------------------------------------------

    let wasMyTurn = false;
    let unoPromptShown = false;
    let splashTimer = null;
    let chimeCtx = null;

    function announceMyTurn() {
        const splash = $("turnSplash");

        if (splash) {
            splash.hidden = false;
            splash.classList.remove("show");
            void splash.offsetWidth; // restart the animation
            splash.classList.add("show");

            clearTimeout(splashTimer);
            splashTimer = setTimeout(() => {
                splash.hidden = true;
                splash.classList.remove("show");
            }, 1700);
        }

        playTurnChime();

        if (navigator.vibrate) {
            navigator.vibrate([120, 60, 120]);
        }
    }

    // Short two-note chime. Browsers only allow sound after the player
    // has clicked something on the page, which they will have by now.
    function playTurnChime() {
        try {
            const AudioCtx = window.AudioContext || window.webkitAudioContext;

            if (!AudioCtx) return;

            chimeCtx = chimeCtx || new AudioCtx();

            if (chimeCtx.state === "suspended") {
                chimeCtx.resume().catch(() => {});
            }

            const start = chimeCtx.currentTime + 0.02;

            [[880, 0], [1318.5, 0.14]].forEach(([frequency, offset]) => {
                const osc = chimeCtx.createOscillator();
                const gain = chimeCtx.createGain();

                osc.type = "sine";
                osc.frequency.value = frequency;

                gain.gain.setValueAtTime(0.0001, start + offset);
                gain.gain.exponentialRampToValueAtTime(0.25, start + offset + 0.02);
                gain.gain.exponentialRampToValueAtTime(0.0001, start + offset + 0.35);

                osc.connect(gain);
                gain.connect(chimeCtx.destination);
                osc.start(start + offset);
                osc.stop(start + offset + 0.4);
            });
        } catch {
            // Sound is optional.
        }
    }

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
        wasMyTurn = false;
        voiceMembers.clear();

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
    // VOICE
    // Audio goes through the game server on the same WebSocket as the
    // game, so it works on any network that can play the game (no
    // peer-to-peer connection or TURN relay needed).
    //
    // Frame format: 40 ms of 16 kHz mono audio, 8-bit mu-law (640 bytes).
    // The server prefixes each frame with the sender's 36-char player id.
    // --------------------------------------------------

    const VOICE_RATE = 16000;
    const VOICE_ID_BYTES = 36;
    const VOICE_JITTER_SECONDS = 0.12;  // buffer to smooth network jitter
    const VOICE_MAX_DELAY_SECONDS = 0.6; // drop backlog beyond this
    const VOICE_SILENCE_RMS = 0.012;    // below this we don't send
    const VOICE_HANGOVER_MS = 350;      // keep sending briefly after speech

    const MULAW_DECODE = (() => {
        const table = new Float32Array(256);

        for (let i = 0; i < 256; i++) {
            const u = ~i & 0xff;
            const sign = u & 0x80;
            const exponent = (u >> 4) & 0x07;
            const mantissa = u & 0x0f;
            const magnitude = (((mantissa << 3) + 0x84) << exponent) - 0x84;
            table[i] = (sign ? -magnitude : magnitude) / 32768;
        }

        return table;
    })();

    function muLawEncode(sample) {
        let value = Math.round(Math.max(-1, Math.min(1, sample)) * 32767);
        const sign = value < 0 ? 0x80 : 0;

        if (sign) value = -value;
        value = Math.min(value, 32635) + 0x84;

        let exponent = 7;
        for (let mask = 0x4000; (value & mask) === 0 && exponent > 0; mask >>= 1) {
            exponent -= 1;
        }

        const mantissa = (value >> (exponent + 3)) & 0x0f;
        return ~(sign | (exponent << 4) | mantissa) & 0xff;
    }

    let voiceCtx = null;
    let micStream = null;
    let micSource = null;
    let captureNode = null;
    let captureSink = null;
    let lastSpeechAt = 0;
    const voiceMembers = new Set();       // player ids currently in voice
    const remoteVoices = new Map();       // player id -> { nextTime }
    const speakingUntil = new Map();      // player id -> timestamp (ms)
    const voiceTextDecoder = new TextDecoder();

    function updateVoiceUi() {
        const button = $("voiceToggleBtn");
        const status = $("voiceStatus");

        if (button) {
            button.textContent = voiceActive ? "Leave Voice" : "Join Voice";
            button.classList.toggle("voice-on", voiceActive);
        }

        if (!status) return;

        const others = [...voiceMembers]
            .filter(id => String(id) !== String(playerId))
            .map(playerNameById);

        if (!voiceActive) {
            status.textContent = others.length
                ? `In voice: ${others.join(", ")}. Press Join Voice to talk.`
                : "Voice chat is off";
            return;
        }

        status.textContent = others.length
            ? `Voice on with ${others.join(", ")}. Use headphones to avoid echo.`
            : "Voice on: waiting for others to join voice";
    }

    async function startVoice() {
        if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
            notify("Voice chat needs HTTPS and a browser with microphone support.");
            return;
        }

        const AudioCtx = window.AudioContext || window.webkitAudioContext;

        if (!AudioCtx || !window.AudioWorkletNode) {
            notify("This browser does not support voice chat. Try Chrome, Edge, Firefox or Safari.");
            return;
        }

        // Create the audio context inside the click so browsers allow sound.
        voiceCtx = new AudioCtx();

        try {
            micStream = await navigator.mediaDevices.getUserMedia({
                audio: {
                    echoCancellation: true,
                    noiseSuppression: true,
                    autoGainControl: true,
                    channelCount: 1
                },
                video: false
            });

            await voiceCtx.audioWorklet.addModule("/static/voice-worklet.js?v=1");

            if (voiceCtx.state === "suspended") {
                await voiceCtx.resume();
            }
        } catch (error) {
            console.error("Voice start failed:", error);
            notify(
                error && error.name === "NotAllowedError"
                    ? "Microphone access was blocked. Allow the microphone and try again."
                    : "Could not start voice chat on this device."
            );
            stopVoice(false);
            return;
        }

        micSource = voiceCtx.createMediaStreamSource(micStream);
        captureNode = new AudioWorkletNode(voiceCtx, "voice-capture");
        captureNode.port.onmessage = event => sendVoiceFrame(event.data);

        // The worklet must be connected to run; a muted sink keeps the
        // microphone from playing back through the speakers.
        captureSink = voiceCtx.createGain();
        captureSink.gain.value = 0;

        micSource.connect(captureNode);
        captureNode.connect(captureSink);
        captureSink.connect(voiceCtx.destination);

        voiceActive = true;

        if (!sendAction("voice_join")) {
            stopVoice(false);
            return;
        }

        voiceMembers.add(playerId);
        updateVoiceUi();
    }

    function stopVoice(notifyServer = true) {
        if (notifyServer && voiceActive) {
            sendAction("voice_leave");
        }

        if (captureNode) {
            captureNode.port.onmessage = null;
            captureNode.disconnect();
            captureNode = null;
        }

        if (micSource) {
            micSource.disconnect();
            micSource = null;
        }

        if (captureSink) {
            captureSink.disconnect();
            captureSink = null;
        }

        if (micStream) {
            micStream.getTracks().forEach(track => track.stop());
            micStream = null;
        }

        if (voiceCtx) {
            voiceCtx.close().catch(() => {});
            voiceCtx = null;
        }

        remoteVoices.clear();
        voiceMembers.delete(playerId);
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

    function sendVoiceFrame(samples) {
        if (!voiceActive || !socket || socket.readyState !== WebSocket.OPEN) {
            return;
        }

        // Skip silence to save bandwidth, with a short hangover so
        // word endings aren't clipped.
        let energy = 0;
        for (let i = 0; i < samples.length; i++) {
            energy += samples[i] * samples[i];
        }

        const rms = Math.sqrt(energy / samples.length);
        const now = performance.now();

        if (rms >= VOICE_SILENCE_RMS) {
            lastSpeechAt = now;
        } else if (now - lastSpeechAt > VOICE_HANGOVER_MS) {
            return;
        }

        const encoded = new Uint8Array(samples.length);
        for (let i = 0; i < samples.length; i++) {
            encoded[i] = muLawEncode(samples[i]);
        }

        socket.send(encoded.buffer);
        markSpeaking(playerId);
    }

    function handleVoiceFrame(buffer) {
        if (!voiceActive || !voiceCtx || buffer.byteLength <= VOICE_ID_BYTES) {
            return;
        }

        const bytes = new Uint8Array(buffer);
        const senderId = voiceTextDecoder.decode(bytes.subarray(0, VOICE_ID_BYTES));
        const payload = bytes.subarray(VOICE_ID_BYTES);

        const audioBuffer = voiceCtx.createBuffer(1, payload.length, VOICE_RATE);
        const channel = audioBuffer.getChannelData(0);

        for (let i = 0; i < payload.length; i++) {
            channel[i] = MULAW_DECODE[payload[i]];
        }

        // Schedule frames back-to-back per speaker, with a small jitter
        // buffer; reset if we fall behind or build up too much delay.
        const now = voiceCtx.currentTime;
        const speaker = remoteVoices.get(senderId) || { nextTime: 0 };

        if (
            speaker.nextTime < now + 0.02 ||
            speaker.nextTime > now + VOICE_MAX_DELAY_SECONDS
        ) {
            speaker.nextTime = now + VOICE_JITTER_SECONDS;
        }

        const source = voiceCtx.createBufferSource();
        source.buffer = audioBuffer;
        source.connect(voiceCtx.destination);
        source.start(speaker.nextTime);

        speaker.nextTime += audioBuffer.duration;
        remoteVoices.set(senderId, speaker);

        markSpeaking(senderId);
    }

    // Light up a player's seat while they talk.
    function markSpeaking(id) {
        const until = performance.now() + 400;
        const wasSpeaking = (speakingUntil.get(id) || 0) > performance.now();

        speakingUntil.set(id, until);

        if (!wasSpeaking) {
            applySpeakingClass(id, true);
        }

        setTimeout(() => {
            if ((speakingUntil.get(id) || 0) <= performance.now()) {
                applySpeakingClass(id, false);
            }
        }, 450);
    }

    function applySpeakingClass(id, speaking) {
        const seat = document.querySelector(
            `.game-player[data-player-id="${CSS.escape(String(id))}"]`
        );

        if (seat) {
            seat.classList.toggle("speaking", speaking);
        }
    }

    function isSpeaking(id) {
        return (speakingUntil.get(id) || 0) > performance.now();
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
