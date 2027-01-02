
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
                animateCardPlay(data.player_id, data.card);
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
                showSeatBubble(data.player_id, "UNO!", "uno");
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

    // Status seen on the previous render; null right after page load,
    // so a refresh mid-game doesn't replay the intro or celebration.
    let lastStatus = null;

    function renderState() {
        if (!roomState) return;

        const status = roomState.status;
        const previous = lastStatus;
        lastStatus = status;

        // Round just ended: celebrate the winning card, then show results.
        if (status === "finished" && previous === "playing" && roomState.game) {
            startWinCelebration();
            return;
        }

        if (fx.celebrating) return;

        if (status !== "playing") {
            document.title = BASE_TITLE;
            wasMyTurn = false;
        }

        if (status === "waiting") {
            showScreen("lobbyScreen");
            renderLobby();
            return;
        }

        if (status === "playing") {
            // New round (from the lobby or the results screen).
            const newRound = previous !== null && previous !== "playing";

            if (newRound) {
                fx.intro = true;
            }

            showScreen("gameScreen");
            renderGame();

            if (newRound) {
                startDealIntro();
            }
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

        renderSeats(players, game, declared, unoPending);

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
            // UNO is called once you're down to your last card.
            const canCall = myHand.length === 1;

            const mustCall = unoPending.has(String(playerId));

            $("unoBtn").disabled = alreadyCalled || !canCall;
            $("unoBtn").textContent = alreadyCalled
                ? "UNO called"
                : mustCall ? "SAY UNO!" : "UNO!";

            // Highlight only when the player is down to their last card
            // and still has to call UNO.
            $("unoBtn").classList.toggle(
                "uno-ready",
                !alreadyCalled && (mustCall || myHand.length === 1)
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
    // SEATED PLAYERS (cartoon people sitting at the table)
    // --------------------------------------------------

    const SKIN_TONES = ["#ffdbac", "#f1c27d", "#e0ac69", "#c68642", "#8d5524"];
    const HAIR_COLORS = ["#1c1c1c", "#2b1b0f", "#4a2f1a", "#8b5a2b", "#d4a017", "#a0522d"];
    const SHIRT_COLORS = ["#e3242b", "#0b5bd3", "#2e9e3e", "#f59e0b", "#8b5cf6", "#ec4899", "#14b8a6"];

    const seatEls = new Map();          // player id -> seat element
    const lastCardCounts = new Map();   // player id -> card count last render

    function hashString(text) {
        let hash = 2166136261;

        for (let i = 0; i < text.length; i++) {
            hash ^= text.charCodeAt(i);
            hash = Math.imul(hash, 16777619);
        }

        return hash >>> 0;
    }

    // Same look for a player on every screen (derived from their id).
    function avatarLook(id) {
        const h = hashString(String(id));

        return {
            skin: SKIN_TONES[h % SKIN_TONES.length],
            hair: HAIR_COLORS[(h >>> 4) % HAIR_COLORS.length],
            shirt: SHIRT_COLORS[(h >>> 8) % SHIRT_COLORS.length],
            style: (h >>> 12) % 3
        };
    }

    // Colours come only from the constant palettes above, never from
    // player input, so building the SVG as a string is safe.
    function avatarSvg(look) {
        const { skin, hair, shirt, style } = look;

        const hairBack = style === 2
            ? `<path d="M36 58 C32 26 88 26 84 58 L88 88 Q60 96 32 88 Z" fill="${hair}"/>`
            : "";

        const hairTop = [
            // short
            `<path d="M37 54 C36 30 84 30 83 54 C78 42 68 37 60 39 C51 37 42 42 37 54 Z" fill="${hair}"/>`,
            // spiky
            `<path d="M36 55 L38 38 L45 44 L48 30 L55 40 L60 27 L65 40 L72 30 L75 44 L82 38 L84 55 C76 44 44 44 36 55 Z" fill="${hair}"/>`,
            // long with fringe
            `<path d="M37 56 C35 30 85 30 83 56 C80 46 74 41 66 43 C60 39 48 42 37 56 Z" fill="${hair}"/>`
        ][style];

        return `
<svg class="avatar-svg" viewBox="0 0 120 130" aria-hidden="true" focusable="false">
  <rect class="chair" x="20" y="30" width="80" height="100" rx="20" fill="#5b3a1e"/>
  <rect x="26" y="36" width="68" height="90" rx="16" fill="#7a4e2a"/>
  <g class="avatar-figure">
    <g class="avatar-body">
      <path d="M26 132 C26 102 38 88 60 88 C82 88 94 102 94 132 Z" fill="${shirt}"/>
      <path d="M50 88 L60 100 L70 88 Z" fill="#ffffff" opacity="0.35"/>
      <rect x="53" y="72" width="14" height="18" rx="6" fill="${skin}"/>
      <path class="arm arm-left" d="M36 98 Q36 112 47 113" stroke="${shirt}" stroke-width="10" fill="none" stroke-linecap="round"/>
      <path class="arm arm-right" d="M84 98 Q84 112 73 113" stroke="${shirt}" stroke-width="10" fill="none" stroke-linecap="round"/>
    </g>
    <g class="avatar-head">
      ${hairBack}
      <circle cx="38" cy="57" r="4.5" fill="${skin}"/>
      <circle cx="82" cy="57" r="4.5" fill="${skin}"/>
      <circle cx="60" cy="55" r="22" fill="${skin}"/>
      ${hairTop}
      <path d="M48 50 Q52 48 56 50 M64 50 Q68 48 72 50" stroke="#3b2414" stroke-width="1.8" fill="none" stroke-linecap="round"/>
      <g class="eyes">
        <ellipse cx="52" cy="57" rx="2.7" ry="3.2" fill="#1f2937"/>
        <ellipse cx="68" cy="57" rx="2.7" ry="3.2" fill="#1f2937"/>
        <circle cx="53" cy="56" r="0.9" fill="#fff"/>
        <circle cx="69" cy="56" r="0.9" fill="#fff"/>
      </g>
      <circle cx="46" cy="64" r="3.2" fill="#f87171" opacity="0.3"/>
      <circle cx="74" cy="64" r="3.2" fill="#f87171" opacity="0.3"/>
      <path class="mouth mouth-closed" d="M53 66 Q60 72 67 66" stroke="#7c2d12" stroke-width="2.4" fill="none" stroke-linecap="round"/>
      <ellipse class="mouth mouth-open" cx="60" cy="68" rx="4.5" ry="3.6" fill="#7c2d12"/>
    </g>
    <g class="fan"></g>
    <circle class="hand" cx="47" cy="113" r="6" fill="${skin}"/>
    <circle class="hand" cx="73" cy="113" r="6" fill="${skin}"/>
  </g>
</svg>`;
    }

    // Small card backs fanned in the player's hands (max 7 drawn).
    function renderFan(fan, count) {
        const shown = Math.min(count, 7);
        const spread = shown > 1 ? 56 / (shown - 1) : 0;
        let cards = "";

        for (let i = 0; i < shown; i++) {
            const angle = shown > 1 ? -28 + i * spread : 0;
            cards +=
                `<g transform="rotate(${angle.toFixed(1)} 60 122)">` +
                `<rect x="53" y="88" width="14" height="21" rx="2.5" fill="#111" stroke="#fff" stroke-width="1.4"/>` +
                `<ellipse cx="60" cy="98.5" rx="3.6" ry="6" fill="#e3242b" transform="rotate(-28 60 98.5)"/>` +
                `</g>`;
        }

        fan.innerHTML = cards;
    }

    function createSeat(player) {
        const seat = document.createElement("div");
        seat.className = "game-player";
        seat.dataset.playerId = player.id;

        // Each person breathes and blinks on their own rhythm.
        const h = hashString(String(player.id));
        seat.style.setProperty("--idle-delay", `${-(h % 3000) / 1000}s`);
        seat.style.setProperty("--blink-delay", `${-(h % 4500) / 1000}s`);

        const avatar = document.createElement("div");
        avatar.className = "seat-avatar";
        avatar.innerHTML = avatarSvg(avatarLook(player.id));

        const thinking = makeSpan("seat-bubble thinking");
        thinking.append(makeSpan("dot"), makeSpan("dot"), makeSpan("dot"));

        const sleeping = makeSpan("seat-bubble sleep", "\uD83D\uDCA4"); // 💤

        avatar.append(thinking, sleeping);

        const name = document.createElement("strong");
        name.className = "seat-name";

        const count = document.createElement("small");
        count.className = "seat-count";

        const status = makeSpan("seat-status");

        seat.append(avatar, name, count, status);
        return seat;
    }

    function renderSeats(players, game, declared, unoPending) {
        const container = $("gamePlayers");

        if (!container) return;

        const ids = players.map(player => String(player.id));

        // Remove seats of players who left.
        for (const [id, seat] of seatEls) {
            if (!ids.includes(id)) {
                seat.remove();
                seatEls.delete(id);
                lastCardCounts.delete(id);
            }
        }

        players.forEach(player => {
            const id = String(player.id);
            let seat = seatEls.get(id);

            if (!seat) {
                seat = createSeat(player);
                seatEls.set(id, seat);
            }

            const isCurrentTurn = id === String(game.current_player_id);
            const isMe = id === String(playerId);
            const gamePlayer = (game.players || []).find(entry => String(entry.id) === id);
            const cardCount = gamePlayer?.card_count ?? 0;

            seat.classList.toggle("current-turn", isCurrentTurn);
            seat.classList.toggle("my-player", isMe);
            seat.classList.toggle("offline", !player.connected);
            seat.classList.toggle("in-voice", voiceMembers.has(player.id));
            seat.classList.toggle("speaking", isSpeaking(player.id));

            if (isCurrentTurn) {
                seat.setAttribute("aria-current", "true");
            } else {
                seat.removeAttribute("aria-current");
            }

            seat.querySelector(".seat-name").textContent =
                (voiceMembers.has(player.id) ? "\uD83C\uDFA4 " : "") +
                player.name +
                (isMe ? " (You)" : "");

            seat.querySelector(".seat-count").textContent =
                `${cardCount} ${cardCount === 1 ? "card" : "cards"}` +
                (player.connected ? "" : " \u00B7 offline");

            const fan = seat.querySelector(".fan");
            if (fan.dataset.count !== String(cardCount)) {
                renderFan(fan, cardCount);
                fan.dataset.count = String(cardCount);
            }

            // Turn / UNO badges.
            const status = seat.querySelector(".seat-status");
            status.replaceChildren();

            if (isCurrentTurn) {
                status.appendChild(makeSpan("turn-badge", isMe ? "YOUR TURN" : "PLAYING"));
            }

            if (cardCount === 1 && declared.has(id)) {
                status.appendChild(makeSpan("uno-called", "UNO!"));
            } else if (unoPending.has(id)) {
                status.appendChild(makeSpan("uno-called uno-pending", "Must call UNO!"));
            }

            // Cards flying in when someone draws (not during the deal).
            const previous = lastCardCounts.get(id);
            if (previous !== undefined && cardCount > previous && !fx.intro) {
                animateDraw(id, cardCount - previous);
            }
            lastCardCounts.set(id, cardCount);
        });

        // Keep seat order in sync without re-inserting (which would
        // restart the idle animations).
        const current = [...container.children].map(el => el.dataset.playerId);
        if (current.join("|") !== ids.join("|")) {
            ids.forEach(id => container.appendChild(seatEls.get(id)));
        }

        positionSeats(ids);
    }

    // Seat everyone around the oval table, facing each other: you at the
    // bottom, the others spread evenly around the rest of the table in
    // play order (the next player sits to your left).
    function positionSeats(ids) {
        const count = ids.length;
        const mine = ids.indexOf(String(playerId));
        const base = mine >= 0 ? mine : 0;
        const compact = window.innerWidth <= 600;
        const radiusX = compact ? 41 : 43;   // % of the table area
        const radiusY = compact ? 41 : 40;

        ids.forEach((id, index) => {
            const seat = seatEls.get(id);

            if (!seat) return;

            const offset = (index - base + count) % count;
            const angle = ((90 + (offset * 360) / count) * Math.PI) / 180;
            const sin = Math.sin(angle);

            seat.style.left = `${50 + radiusX * Math.cos(angle)}%`;
            seat.style.top = `${50 + radiusY * sin}%`;
            seat.classList.toggle("seat-top", sin < -0.5);
            seat.classList.toggle("seat-bottom", sin > 0.5);
        });
    }

    function showSeatBubble(id, text, kind) {
        const avatar = seatEls.get(String(id))?.querySelector(".seat-avatar");

        if (!avatar) return;

        const bubble = makeSpan(`seat-bubble ${kind} pop`, text);
        avatar.appendChild(bubble);
        setTimeout(() => bubble.remove(), 2200);
    }

    function seatFanRect(id) {
        if (String(id) === String(playerId)) {
            const hand = $("playerHand");
            if (hand) return hand.getBoundingClientRect();
        }

        const seat = seatEls.get(String(id));
        return (seat?.querySelector(".fan") || seat)?.getBoundingClientRect() || null;
    }

    // The player swings their arm and the card flies onto the pile.
    function animateCardPlay(id, card) {
        if (!card || fx.intro || fx.celebrating || reducedMotion()) return;

        const target = $("topCard");
        const fromRect = seatFanRect(id);

        if (!target || !fromRect) return;

        const seat = seatEls.get(String(id));
        if (seat) {
            seat.classList.remove("throwing");
            void seat.offsetWidth;
            seat.classList.add("throwing");
            setTimeout(() => seat.classList.remove("throwing"), 600);
        }

        const to = target.getBoundingClientRect();
        const from = centerOf(fromRect);
        const end = centerOf(to);

        const flyer = document.createElement("div");
        flyer.className = `uno-card face ${cardColorClass(card)} fx-play-card`;
        flyer.style.left = `${to.left}px`;
        flyer.style.top = `${to.top}px`;
        flyer.style.width = `${to.width}px`;
        flyer.style.height = `${to.height}px`;
        fillCardFace(flyer, card);
        $("gameScreen").appendChild(flyer);

        target.style.visibility = "hidden";
        sfxDeal();

        const flight = flyer.animate(
            [
                { transform: `translate(${from.x - end.x}px, ${from.y - end.y}px) scale(0.3) rotate(-30deg)`, opacity: 0.9 },
                { transform: `translate(${(from.x - end.x) * 0.35}px, ${(from.y - end.y) * 0.35 - 40}px) scale(0.8) rotate(160deg)`, offset: 0.6 },
                { transform: "translate(0, 0) scale(1) rotate(364deg)", opacity: 1 }
            ],
            { duration: 520, easing: "cubic-bezier(0.3, 0.7, 0.4, 1)" }
        );

        const done = () => {
            flyer.remove();
            target.style.visibility = "";
        };

        flight.finished.then(done).catch(done);
    }

    // Card backs fly from the draw pile to whoever drew.
    function animateDraw(id, amount) {
        if (fx.celebrating || reducedMotion()) return;

        const deck = $("drawCardBtn");
        const toRect = seatFanRect(id);

        if (!deck || !toRect) return;

        const from = centerOf(deck.getBoundingClientRect());
        const to = centerOf(toRect);

        for (let i = 0; i < Math.min(amount, 4); i++) {
            setTimeout(() => {
                const card = makeCardBack("fx-fly");
                card.style.left = `${from.x - 35}px`;
                card.style.top = `${from.y - 51}px`;
                card.style.zIndex = "140";
                $("gameScreen").appendChild(card);

                const flight = card.animate(
                    [
                        { transform: "translate(0, 0) rotate(0deg) scale(1)", opacity: 1 },
                        { transform: `translate(${to.x - from.x}px, ${to.y - from.y}px) rotate(${i % 2 ? 25 : -25}deg) scale(0.45)`, opacity: 0.2 }
                    ],
                    { duration: 450, easing: "cubic-bezier(0.3, 0.7, 0.4, 1)" }
                );

                sfxDeal();
                flight.finished.then(() => card.remove()).catch(() => card.remove());
            }, i * 130);
        }
    }

    // --------------------------------------------------
    // YOUR-TURN ANNOUNCEMENT
    // --------------------------------------------------

    let wasMyTurn = false;
    let unoPromptShown = false;
    let splashTimer = null;

    function announceMyTurn() {
        // Wait until the shuffle/deal intro has finished.
        if (fx.intro) {
            fx.turnAnnouncePending = true;
            return;
        }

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

    // Short two-note chime.
    function playTurnChime() {
        const ctx = sfxContext();

        if (!ctx) return;

        const start = ctx.currentTime + 0.02;
        playTone(ctx, start, 880, 0.35, "sine", 0.25);
        playTone(ctx, start + 0.14, 1318.5, 0.35, "sine", 0.25);
    }

    // --------------------------------------------------
    // SOUND EFFECTS (generated with Web Audio, no files)
    // --------------------------------------------------

    const SOUND_KEY = "uno-sound";
    let sfxCtx = null;
    let noiseBuffer = null;

    function soundEnabled() {
        try {
            return localStorage.getItem(SOUND_KEY) !== "off";
        } catch {
            return true;
        }
    }

    function setSoundEnabled(enabled) {
        try {
            localStorage.setItem(SOUND_KEY, enabled ? "on" : "off");
        } catch {
            // Ignore storage errors.
        }

        updateSoundButton();
    }

    function updateSoundButton() {
        const button = $("soundToggleBtn");

        if (!button) return;

        const on = soundEnabled();
        button.textContent = on ? "\uD83D\uDD0A" : "\uD83D\uDD07"; // 🔊 / 🔇
        button.title = on ? "Sound on (click to mute)" : "Sound off (click to unmute)";
        button.setAttribute("aria-label", button.title);
    }

    // Browsers only allow sound after the player has clicked something,
    // which everyone has done by the time a game starts.
    function sfxContext() {
        if (!soundEnabled()) return null;

        try {
            const AudioCtx = window.AudioContext || window.webkitAudioContext;

            if (!AudioCtx) return null;

            sfxCtx = sfxCtx || new AudioCtx();

            if (sfxCtx.state === "suspended") {
                sfxCtx.resume().catch(() => {});
            }

            return sfxCtx;
        } catch {
            return null;
        }
    }

    function getNoise(ctx) {
        if (!noiseBuffer || noiseBuffer.sampleRate !== ctx.sampleRate) {
            noiseBuffer = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
            const data = noiseBuffer.getChannelData(0);

            for (let i = 0; i < data.length; i++) {
                data[i] = Math.random() * 2 - 1;
            }
        }

        return noiseBuffer;
    }

    function playTone(ctx, time, frequency, duration, type, volume, endFrequency) {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();

        osc.type = type;
        osc.frequency.setValueAtTime(frequency, time);

        if (endFrequency) {
            osc.frequency.exponentialRampToValueAtTime(endFrequency, time + duration);
        }

        gain.gain.setValueAtTime(0.0001, time);
        gain.gain.exponentialRampToValueAtTime(volume, time + 0.015);
        gain.gain.exponentialRampToValueAtTime(0.0001, time + duration);

        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(time);
        osc.stop(time + duration + 0.05);
    }

    // Filtered noise burst: card flicks, riffles, whooshes.
    function playNoise(ctx, time, duration, frequency, volume, endFrequency, q = 1) {
        const source = ctx.createBufferSource();
        const filter = ctx.createBiquadFilter();
        const gain = ctx.createGain();

        source.buffer = getNoise(ctx);
        filter.type = "bandpass";
        filter.Q.value = q;
        filter.frequency.setValueAtTime(frequency, time);

        if (endFrequency) {
            filter.frequency.exponentialRampToValueAtTime(endFrequency, time + duration);
        }

        gain.gain.setValueAtTime(0.0001, time);
        gain.gain.exponentialRampToValueAtTime(volume, time + 0.005);
        gain.gain.exponentialRampToValueAtTime(0.0001, time + duration);

        source.connect(filter);
        filter.connect(gain);
        gain.connect(ctx.destination);
        source.start(time, Math.random() * 0.5, duration + 0.05);
    }

    // A riffle: many quick card clicks that speed up, then a soft "bridge".
    function sfxRiffle(duration = 0.7) {
        const ctx = sfxContext();

        if (!ctx) return;

        const start = ctx.currentTime + 0.02;
        const clicks = 34;

        for (let i = 0; i < clicks; i++) {
            const progress = i / clicks;
            const time = start + duration * Math.sqrt(progress) + Math.random() * 0.008;
            playNoise(ctx, time, 0.02, 2200 + Math.random() * 2600, 0.28, null, 1.4);
        }

        playNoise(ctx, start + duration + 0.05, 0.22, 900, 0.18, 2400, 0.7);
    }

    function sfxDeal() {
        const ctx = sfxContext();

        if (!ctx) return;

        const time = ctx.currentTime + 0.01;
        playNoise(ctx, time, 0.06, 2600, 0.3, 1200, 0.9);
    }

    function sfxWhoosh() {
        const ctx = sfxContext();

        if (!ctx) return;

        playNoise(ctx, ctx.currentTime + 0.01, 0.9, 300, 0.25, 3200, 0.6);
    }

    function sfxSlam() {
        const ctx = sfxContext();

        if (!ctx) return;

        const time = ctx.currentTime + 0.01;
        playTone(ctx, time, 140, 0.45, "sine", 0.7, 45);
        playNoise(ctx, time, 0.18, 500, 0.45, 150, 0.8);
    }

    function sfxFanfare() {
        const ctx = sfxContext();

        if (!ctx) return;

        const start = ctx.currentTime + 0.05;
        const notes = [523.25, 659.25, 783.99, 1046.5];

        notes.forEach((frequency, i) => {
            playTone(ctx, start + i * 0.13, frequency, 0.45, "triangle", 0.22);
        });

        // Final chord.
        notes.forEach(frequency => {
            playTone(ctx, start + 0.62, frequency, 1.4, "triangle", 0.11);
            playTone(ctx, start + 0.62, frequency * 2, 1.0, "sine", 0.04);
        });
    }

    // --------------------------------------------------
    // ANIMATIONS: shuffle + deal at round start, win celebration at end
    // --------------------------------------------------

    const fx = {
        intro: false,
        celebrating: false,
        turnAnnouncePending: false,
        runId: 0
    };

    const SHUFFLE_SECONDS_MIN = 5;
    const UNO_COLORS = ["#e3242b", "#0b5bd3", "#2e9e3e", "#f5c400"];

    function reducedMotion() {
        return window.matchMedia &&
            window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    }

    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

    // Animate between two transforms and keep the end state.
    async function move(element, from, to, options) {
        const animation = element.animate(
            [{ transform: from }, { transform: to }],
            { fill: "forwards", ...options }
        );

        try {
            await animation.finished;
        } catch {
            // Animation cancelled (e.g. player left).
        }

        element.style.transform = to;
        animation.cancel();
    }

    function createFxLayer(extraClass) {
        const layer = document.createElement("div");
        layer.className = `fx-layer ${extraClass || ""}`;
        ($("gameScreen") || document.body).appendChild(layer);
        return layer;
    }

    function clearFx() {
        fx.runId += 1;
        fx.intro = false;
        fx.celebrating = false;
        fx.turnAnnouncePending = false;

        document.querySelectorAll(".fx-layer").forEach(el => el.remove());
        $("gameScreen")?.classList.remove("fx-dealing");
    }

    function makeCardBack(className) {
        const card = document.createElement("div");
        card.className = className;

        const face = document.createElement("span");
        face.className = "card-back-face";

        const oval = document.createElement("span");
        oval.className = "card-back-oval";
        oval.textContent = "UNO";

        face.appendChild(oval);
        card.appendChild(face);
        return card;
    }

    function centerOf(rect) {
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    }

    // ---------- Round start: shuffle then deal ----------

    async function startDealIntro() {
        const runId = ++fx.runId;
        const gameScreen = $("gameScreen");

        fx.intro = true;
        gameScreen?.classList.add("fx-dealing");

        try {
            if (!reducedMotion()) {
                await playShuffle(runId);

                if (runId === fx.runId) {
                    await playDeal(runId);
                }
            }
        } finally {
            if (runId === fx.runId) {
                finishDealIntro();
            }
        }
    }

    function finishDealIntro() {
        document.querySelectorAll(".fx-deal-layer").forEach(el => el.remove());
        $("gameScreen")?.classList.remove("fx-dealing");
        fx.intro = false;

        // Cards flip into the hand one by one.
        document.querySelectorAll("#playerHand .uno-player-card").forEach((card, i) => {
            card.animate(
                [
                    { transform: "translateY(60px) rotateY(90deg) scale(0.7)", opacity: 0 },
                    { transform: "none", opacity: 1 }
                ],
                { duration: 380, delay: i * 70, easing: "cubic-bezier(0.2, 0.9, 0.3, 1.2)", fill: "backwards" }
            );
        });

        // The first discard card flips over.
        $("discardGlow")?.animate(
            [
                { transform: "rotateY(180deg) scale(0.6)", opacity: 0 },
                { transform: "none", opacity: 1 }
            ],
            { duration: 500, easing: "ease-out" }
        );

        const game = roomState?.game;
        const firstIsMe = game && String(game.current_player_id) === String(playerId);

        if (fx.turnAnnouncePending) {
            fx.turnAnnouncePending = false;

            if (firstIsMe) {
                setTimeout(announceMyTurn, 450);
            }
        }

        // Tell everyone who was picked to go first.
        if (game && !firstIsMe) {
            notify(`${playerNameById(game.current_player_id)} plays first!`);
        }
    }

    // Deck squared up: a slightly offset stack so its thickness shows.
    function stackPose(i) {
        return `translate(${i * 0.6}px, ${-i * 1.4}px) rotate(0deg)`;
    }

    // Deck split in two halves for a riffle; each half fanned a little.
    function splitPose(i) {
        const side = i % 2 === 0 ? -1 : 1;
        const depth = i >> 1;
        return `translate(${side * (82 + depth * 5)}px, ${10 - depth * 3}px) ` +
            `rotate(${side * (8 + depth * 1.6)}deg)`;
    }

    async function playShuffle(runId) {
        const layer = createFxLayer("fx-deal-layer");
        const title = document.createElement("div");
        title.className = "fx-title";
        title.textContent = "Shuffling the deck\u2026";

        const deck = document.createElement("div");
        deck.className = "fx-deck";

        const cards = [];
        for (let i = 0; i < 12; i++) {
            const card = makeCardBack("fx-card");
            card.style.transform = stackPose(i);
            card.style.zIndex = String(i);
            deck.appendChild(card);
            cards.push(card);
        }

        layer.append(title, deck);

        const started = performance.now();

        // Deck drops onto the table.
        await move(deck, "translateY(-60px) scale(0.6)", "none", { duration: 500, easing: "cubic-bezier(0.2, 1.3, 0.4, 1)" });

        // Three riffle shuffles, then a cut; at least 5 seconds in total.
        for (let round = 0; round < 3 && runId === fx.runId; round++) {
            await Promise.all(cards.map((card, i) =>
                move(card, stackPose(i), splitPose(i), { duration: 320, easing: "ease-out" })
            ));

            sfxRiffle(0.6);

            await Promise.all(cards.map((card, i) =>
                move(card, splitPose(i), stackPose(i), {
                    duration: 380,
                    delay: i * 35,
                    easing: "cubic-bezier(0.3, 0.7, 0.4, 1)"
                })
            ));

            // Square up the deck.
            await move(deck, "scale(1)", "scale(1.04)", { duration: 110 });
            await move(deck, "scale(1.04)", "scale(1)", { duration: 130 });
        }

        if (runId !== fx.runId) return;

        // Cut: top half lifts off and goes underneath.
        const top = cards.slice(6);
        sfxWhoosh();
        await Promise.all(top.map((card, j) =>
            move(card, card.style.transform, `translate(0px, ${-140 - j}px) rotate(-4deg)`, { duration: 300, easing: "ease-out" })
        ));
        await Promise.all(top.map((card, j) =>
            move(card, card.style.transform, stackPose(6 + j), { duration: 320, easing: "ease-in" })
        ));

        // Make sure the shuffle lasts at least 5 seconds.
        const elapsed = performance.now() - started;
        if (elapsed < SHUFFLE_SECONDS_MIN * 1000) {
            await wait(SHUFFLE_SECONDS_MIN * 1000 - elapsed);
        }

        title.textContent = "Dealing cards\u2026";
    }

    async function playDeal(runId) {
        const layer = document.querySelector(".fx-deal-layer");
        const deck = layer?.querySelector(".fx-deck");
        const game = roomState?.game;

        if (!layer || !deck || !game) return;

        // Let players see the table while cards fly to them.
        layer.classList.add("fx-see-through");

        const players = (roomState.players || []).filter(player =>
            (game.players || []).some(p => String(p.id) === String(player.id))
        );

        const from = centerOf(deck.getBoundingClientRect());

        const targetFor = player => {
            if (String(player.id) === String(playerId)) {
                const hand = $("playerHand");
                if (hand) return centerOf(hand.getBoundingClientRect());
            }

            const seat = document.querySelector(
                `.game-player[data-player-id="${CSS.escape(String(player.id))}"]`
            );

            return seat ? centerOf(seat.getBoundingClientRect()) : from;
        };

        // Deal a few rounds visibly (capped so it stays snappy).
        const startingCards = roomState.settings?.starting_cards || 7;
        const rounds = Math.max(3, Math.min(startingCards, Math.floor(36 / Math.max(players.length, 1))));
        const flights = [];

        for (let r = 0; r < rounds && runId === fx.runId; r++) {
            for (const player of players) {
                if (runId !== fx.runId) break;

                const to = targetFor(player);
                const card = makeCardBack("fx-fly");
                card.style.left = `${from.x - 35}px`;
                card.style.top = `${from.y - 51}px`;
                layer.appendChild(card);

                const spin = (Math.random() * 2 - 1) * 200;
                const flight = card.animate(
                    [
                        { transform: "translate(0, 0) rotate(0deg) scale(1)", opacity: 1 },
                        {
                            transform: `translate(${to.x - from.x}px, ${to.y - from.y}px) rotate(${spin}deg) scale(0.55)`,
                            opacity: 0.15
                        }
                    ],
                    { duration: 430, easing: "cubic-bezier(0.25, 0.8, 0.3, 1)", fill: "forwards" }
                );

                flight.finished.then(() => card.remove()).catch(() => card.remove());
                flights.push(flight.finished.catch(() => {}));

                sfxDeal();

                const seat = document.querySelector(
                    `.game-player[data-player-id="${CSS.escape(String(player.id))}"]`
                );
                if (seat) {
                    setTimeout(() => {
                        // Bounce the figure, not the seat (the seat's own
                        // transform positions it around the table).
                        (seat.querySelector(".seat-avatar") || seat).animate(
                            [{ transform: "scale(1)" }, { transform: "scale(1.08)" }, { transform: "scale(1)" }],
                            { duration: 220 }
                        );
                    }, 380);
                }

                await wait(75);
            }
        }

        await Promise.all(flights);
        await wait(150);
    }

    // ---------- Round end: celebrate the winning card ----------

    async function startWinCelebration() {
        const runId = ++fx.runId;
        fx.intro = false;
        fx.turnAnnouncePending = false;
        fx.celebrating = true;

        // In case a deal intro was still running.
        document.querySelectorAll(".fx-deal-layer").forEach(el => el.remove());
        $("gameScreen")?.classList.remove("fx-dealing");

        try {
            if (!reducedMotion()) {
                await playWinAnimation(runId);
            }
        } finally {
            if (runId === fx.runId) {
                fx.celebrating = false;
                document.querySelectorAll(".fx-win-layer").forEach(el => el.remove());
                renderState();
            }
        }
    }

    const GLOW_BY_COLOR = {
        red: "#ff3b3b",
        blue: "#3b82f6",
        green: "#4ade80",
        yellow: "#fde047",
        wild: "#fde047"
    };

    async function playWinAnimation(runId) {
        const game = roomState?.game;
        const card = game?.top_card;

        if (!card) return;

        const winner = (roomState.players || []).find(
            player => String(player.id) === String(game.winner_id)
        );
        const iWon = winner && String(winner.id) === String(playerId);

        const layer = createFxLayer("fx-win-layer");

        // The winning card starts on the discard pile.
        const startRect = $("topCard")?.getBoundingClientRect();
        const width = startRect?.width || 112;
        const height = startRect?.height || 164;
        const startX = startRect ? startRect.left : window.innerWidth / 2 - width / 2;
        const startY = startRect ? startRect.top : window.innerHeight / 2 - height / 2;

        const winCard = document.createElement("div");
        winCard.className = `uno-card face ${cardColorClass(card)} fx-win-card`;
        winCard.style.left = `${startX}px`;
        winCard.style.top = `${startY}px`;
        winCard.style.width = `${width}px`;
        winCard.style.height = `${height}px`;
        winCard.style.setProperty("--win-glow", GLOW_BY_COLOR[cardColorClass(card)] || "#fde047");
        fillCardFace(winCard, card);
        layer.appendChild(winCard);

        const dx = window.innerWidth / 2 - (startX + width / 2);
        const dy = window.innerHeight * 0.4 - (startY + height / 2);
        const scale = Math.min(2.4, (window.innerHeight * 0.42) / height);

        sfxWhoosh();

        // Fly to the centre with a double flip.
        await move(
            winCard,
            "translate(0px, 0px) scale(1) rotateY(0deg) rotate(4deg)",
            `translate(${dx}px, ${dy}px) scale(${scale}) rotateY(720deg) rotate(0deg)`,
            { duration: 1150, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" }
        );

        if (runId !== fx.runId) return;

        sfxSlam();
        winCard.classList.add("fx-glowing");
        layer.classList.add("fx-flash");

        // Shockwave ring.
        const ring = document.createElement("div");
        ring.className = "fx-shock";
        layer.appendChild(ring);
        ring.animate(
            [{ transform: "translate(-50%, -50%) scale(0.2)", opacity: 1 },
             { transform: "translate(-50%, -50%) scale(7)", opacity: 0 }],
            { duration: 800, easing: "ease-out", fill: "forwards" }
        );

        launchConfetti(layer, 110);
        sfxFanfare();

        const title = document.createElement("div");
        title.className = "fx-win-title";
        title.textContent = "UNO!";
        layer.appendChild(title);
        title.animate(
            [{ transform: "translate(-50%, 0) scale(0.2) rotate(-12deg)", opacity: 0 },
             { transform: "translate(-50%, 0) scale(1.25) rotate(3deg)", opacity: 1, offset: 0.6 },
             { transform: "translate(-50%, 0) scale(1) rotate(0deg)", opacity: 1 }],
            { duration: 650, easing: "ease-out", fill: "forwards" }
        );

        await wait(650);

        if (runId !== fx.runId) return;

        const subtitle = document.createElement("div");
        subtitle.className = "fx-win-subtitle";
        const who = iWon ? "You win" : `${winner ? winner.name : "A player"} wins`;
        subtitle.textContent = `${who} the ${roomState.match_over ? "match" : "round"}!`;
        layer.appendChild(subtitle);
        subtitle.animate(
            [{ transform: "translate(-50%, 20px)", opacity: 0 },
             { transform: "translate(-50%, 0)", opacity: 1 }],
            { duration: 400, easing: "ease-out", fill: "forwards" }
        );

        // A second confetti wave for a match win.
        if (roomState.match_over) {
            setTimeout(() => launchConfetti(layer, 90), 900);
        }

        await wait(2700);

        if (runId !== fx.runId) return;

        const fade = layer.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 450, fill: "forwards" });
        await fade.finished.catch(() => {});
    }

    function launchConfetti(layer, count) {
        const originX = window.innerWidth / 2;
        const originY = window.innerHeight * 0.4;

        for (let i = 0; i < count; i++) {
            const piece = document.createElement("div");
            piece.className = "fx-confetti";
            piece.style.left = `${originX}px`;
            piece.style.top = `${originY}px`;
            piece.style.background = UNO_COLORS[i % UNO_COLORS.length];
            piece.style.width = `${6 + Math.random() * 7}px`;
            piece.style.height = `${10 + Math.random() * 10}px`;
            layer.appendChild(piece);

            const angle = Math.random() * Math.PI * 2;
            const power = 180 + Math.random() * 420;
            const x = Math.cos(angle) * power;
            const y = Math.sin(angle) * power * 0.7 - 160;
            const fall = 500 + Math.random() * 500;
            const spin = (Math.random() * 2 - 1) * 900;

            piece.animate(
                [
                    { transform: "translate(0, 0) rotate(0deg)", opacity: 1 },
                    { transform: `translate(${x}px, ${y}px) rotate(${spin / 2}deg)`, opacity: 1, offset: 0.35 },
                    { transform: `translate(${x * 1.15}px, ${y + fall}px) rotate(${spin}deg)`, opacity: 0 }
                ],
                { duration: 2200 + Math.random() * 1200, easing: "cubic-bezier(0.15, 0.6, 0.35, 1)", fill: "forwards" }
            );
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
        lastStatus = null;
        voiceMembers.clear();
        clearFx();
        seatEls.forEach(seat => seat.remove());
        seatEls.clear();
        lastCardCounts.clear();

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
    const VOICE_SILENCE_RMS = 0.004;    // below this we don't send (quiet mics still pass)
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

    // One audio context for voice (mic capture + playback).
    let voiceCtx = null;
    let voiceBus = null;          // gain -> compressor -> speakers
    let silentLoopEl = null;      // keeps iPhones playing in silent mode
    let voiceWorkletReady = null; // promise for the capture worklet
    let voicePlaybackErrorShown = false;

    // Counters for troubleshooting (open the browser console and type
    // unoVoiceStats to see them).
    const voiceStats = { framesSent: 0, framesReceived: 0, framesPlayed: 0, lastError: null };
    window.unoVoiceStats = voiceStats;

    // A tiny silent WAV. Playing it (looped) through an <audio> element
    // switches iPhones to "playback" audio, so Web Audio isn't muted by
    // the silent switch.
    function silentWavUrl() {
        const samples = 800;
        const buffer = new ArrayBuffer(44 + samples);
        const view = new DataView(buffer);
        const text = (offset, value) => [...value].forEach((c, i) => view.setUint8(offset + i, c.charCodeAt(0)));

        text(0, "RIFF");
        view.setUint32(4, 36 + samples, true);
        text(8, "WAVE");
        text(12, "fmt ");
        view.setUint32(16, 16, true);
        view.setUint16(20, 1, true);      // PCM
        view.setUint16(22, 1, true);      // mono
        view.setUint32(24, 8000, true);   // sample rate
        view.setUint32(28, 8000, true);   // byte rate
        view.setUint16(32, 1, true);      // block align
        view.setUint16(34, 8, true);      // 8-bit
        text(36, "data");
        view.setUint32(40, samples, true);

        for (let i = 0; i < samples; i++) {
            view.setUint8(44 + i, 128);   // 8-bit silence
        }

        return URL.createObjectURL(new Blob([buffer], { type: "audio/wav" }));
    }
    let micStream = null;
    let micSource = null;
    let captureNode = null;
    let captureSink = null;
    let lastSpeechAt = 0;
    const voiceMembers = new Set();       // player ids with their mic on
    const remoteVoices = new Map();       // player id -> { nextTime }
    const speakingUntil = new Map();      // player id -> timestamp (ms)
    const voiceTextDecoder = new TextDecoder();

    function ensureVoiceAudio() {
        if (voiceCtx) return voiceCtx;

        const AudioCtx = window.AudioContext || window.webkitAudioContext;

        if (!AudioCtx) return null;

        try {
            voiceCtx = new AudioCtx();

            // Slight boost with a compressor so phone speakers are loud
            // enough without clipping.
            const gain = voiceCtx.createGain();
            gain.gain.value = 1.8;

            const compressor = voiceCtx.createDynamicsCompressor();
            compressor.threshold.value = -12;
            compressor.ratio.value = 6;

            gain.connect(compressor);
            compressor.connect(voiceCtx.destination);
            voiceBus = gain;

            voiceCtx.onstatechange = updateVoiceUi;

            silentLoopEl = document.createElement("audio");
            silentLoopEl.src = silentWavUrl();
            silentLoopEl.loop = true;
            silentLoopEl.setAttribute("playsinline", "");
            silentLoopEl.hidden = true;
            document.body.appendChild(silentLoopEl);
        } catch (error) {
            console.error("Audio setup failed:", error);
            voiceStats.lastError = String(error);
            voiceCtx = null;
        }

        return voiceCtx;
    }

    function voiceAudioReady() {
        return Boolean(voiceCtx && voiceCtx.state === "running");
    }

    // Browsers only allow audio after the player taps or clicks, so
    // unlock it on any interaction with the page.
    function unlockVoiceAudio() {
        const ctx = ensureVoiceAudio();

        if (!ctx) return;

        if (ctx.state !== "running") {
            ctx.resume().then(updateVoiceUi).catch(() => {});
        }

        if (silentLoopEl && silentLoopEl.paused) {
            silentLoopEl.play().catch(() => {});
        }
    }

    function voiceUnsupportedMessage() {
        const ua = navigator.userAgent || "";

        if (/WhatsApp|FBAN|FBAV|Instagram|Line\//i.test(ua) || /; wv\)/.test(ua)) {
            return "Voice chat doesn't work inside the WhatsApp/in-app browser. " +
                "Open the game link in Chrome or Safari.";
        }

        return "Voice chat needs Chrome, Edge, Firefox or Safari with a microphone.";
    }

    function updateVoiceUi() {
        const button = $("voiceToggleBtn");
        const status = $("voiceStatus");
        const meter = $("micLevel");

        if (button) {
            button.textContent = voiceActive ? "Turn Off Mic" : "Turn On Mic";
            button.classList.toggle("voice-on", voiceActive);
        }

        if (meter) {
            meter.hidden = !voiceActive;
        }

        if (!status) return;

        const others = [...voiceMembers]
            .filter(id => String(id) !== String(playerId))
            .map(playerNameById);

        if (others.length && !voiceAudioReady()) {
            status.textContent = `${others.join(", ")} ${others.length === 1 ? "has" : "have"} the mic on. ` +
                "Tap anywhere to hear voice chat.";
            return;
        }

        if (!voiceActive) {
            status.textContent = others.length
                ? `You can hear ${others.join(", ")}. Press Turn On Mic to talk.`
                : "Press Turn On Mic to talk with everyone.";
            return;
        }

        status.textContent = others.length
            ? `Your mic is on. Also talking: ${others.join(", ")}. Use headphones to avoid echo.`
            : "Your mic is on. Everyone in the room can hear you.";
    }

    async function startVoice() {
        if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
            notify(voiceUnsupportedMessage());
            return;
        }

        // Create/resume audio inside the click so browsers allow sound.
        const ctx = ensureVoiceAudio();

        if (!ctx || !window.AudioWorkletNode) {
            notify(voiceUnsupportedMessage());
            return;
        }

        unlockVoiceAudio();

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

            voiceWorkletReady = voiceWorkletReady ||
                ctx.audioWorklet.addModule("/static/voice-worklet.js?v=1");

            try {
                await voiceWorkletReady;
            } catch (error) {
                voiceWorkletReady = null; // allow a retry
                throw error;
            }

            if (ctx.state !== "running") {
                await ctx.resume();
            }
        } catch (error) {
            console.error("Voice start failed:", error);

            const name = error && error.name;
            notify(
                name === "NotAllowedError" || name === "SecurityError"
                    ? "Microphone access was blocked. Allow the microphone for this site " +
                      "(tap the lock icon next to the address) and try again."
                    : name === "NotFoundError" || name === "OverconstrainedError"
                        ? "No microphone was found on this device."
                        : name === "NotReadableError"
                            ? "Your microphone is being used by another app. Close it and try again."
                            : "Could not start the microphone on this device."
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

        // Keep the audio context: the player still hears others.
        voiceMembers.delete(playerId);
        voiceActive = false;
        setMicLevel(0);
        updateVoiceUi();
    }

    function setMicLevel(rms) {
        const bar = $("micLevel")?.firstElementChild;

        if (bar) {
            // Speech is roughly 0.01-0.2 RMS; scale so normal talking fills most of it.
            bar.style.width = `${Math.min(100, Math.round(Math.sqrt(rms) * 220))}%`;
        }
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

        setMicLevel(rms);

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
        voiceStats.framesSent += 1;
        markSpeaking(playerId);
    }

    // Everyone hears players whose mic is on; your own mic doesn't need
    // to be on to listen.
    function handleVoiceFrame(buffer) {
        if (buffer.byteLength <= VOICE_ID_BYTES) return;

        const bytes = new Uint8Array(buffer);
        const senderId = voiceTextDecoder.decode(bytes.subarray(0, VOICE_ID_BYTES));
        const payload = bytes.subarray(VOICE_ID_BYTES);

        markSpeaking(senderId);

        if (!voiceMembers.has(senderId)) {
            voiceMembers.add(senderId);
            updateVoiceUi();
            renderState();
        }

        voiceStats.framesReceived += 1;

        const ctx = ensureVoiceAudio();

        // Audio is still locked until the player taps the page.
        if (!ctx || ctx.state !== "running") {
            if (ctx && ctx.state !== "closed") {
                ctx.resume().catch(() => {});
            }
            updateVoiceUi();
            return;
        }

        try {
            playVoiceFrame(ctx, senderId, payload);
            voiceStats.framesPlayed += 1;
        } catch (error) {
            voiceStats.lastError = `${error && error.name}: ${error && error.message}`;
            console.error("Voice playback failed:", error);

            if (!voicePlaybackErrorShown) {
                voicePlaybackErrorShown = true;
                notify(`Voice can't play on this device (${voiceStats.lastError}). Try Chrome or Safari.`);
            }
        }
    }

    // Decode mu-law, convert 16 kHz to the device's own sample rate
    // (some browsers refuse 16 kHz buffers), and schedule it.
    function playVoiceFrame(ctx, senderId, payload) {
        const ratio = ctx.sampleRate / VOICE_RATE;
        const length = Math.max(1, Math.round(payload.length * ratio));
        const audioBuffer = ctx.createBuffer(1, length, ctx.sampleRate);
        const channel = audioBuffer.getChannelData(0);
        const last = payload.length - 1;

        for (let i = 0; i < length; i++) {
            const position = i / ratio;
            const index = Math.floor(position);
            const next = index < last ? index + 1 : last;
            const fraction = position - index;

            channel[i] =
                MULAW_DECODE[payload[index]] * (1 - fraction) +
                MULAW_DECODE[payload[next]] * fraction;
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

        const source = ctx.createBufferSource();
        source.buffer = audioBuffer;
        source.connect(voiceBus || ctx.destination);
        source.start(speaker.nextTime);

        speaker.nextTime += audioBuffer.duration;
        remoteVoices.set(senderId, speaker);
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

        // Re-seat players when the screen size changes (e.g. phone rotated).
        window.addEventListener("resize", () => {
            const container = $("gamePlayers");
            if (container) {
                positionSeats([...container.children].map(el => el.dataset.playerId));
            }
        });

        // Unlock audio on the first tap/click/key so voice can be heard.
        ["pointerdown", "touchend", "keydown"].forEach(type => {
            document.addEventListener(type, unlockVoiceAudio, { capture: true, passive: true });
        });

        // Sound effects on/off (remembered on this device)
        updateSoundButton();
        on("soundToggleBtn", "click", () => {
            setSoundEnabled(!soundEnabled());

            if (soundEnabled()) {
                playTurnChime();
            }
        });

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
