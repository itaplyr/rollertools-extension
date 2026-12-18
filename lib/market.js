/*
 * Rollertools live market feed (content-script context, RollerCoin pages).
 *
 * Opens the same local notification WebSocket the RollerCoin page uses
 * (`wss://nws.rollercoin.com/?token=<local access token>`), decodes
 * `marketplace_orders_update` order books locally and keeps the latest best
 * ask per (itemType, itemId, currency) in memory. The token is only used for
 * this RollerCoin WebSocket and is never sent to our API.
 */
(function () {
  "use strict";

  const core = globalThis.RollertoolsCore;
  const session = globalThis.RollertoolsSession;
  const WS_BASE = "wss://nws.rollercoin.com/?token=";
  const EMIT_DELAY_MS = 150;
  const TOKEN_WATCH_MS = 15000;
  const TOKEN_REFRESH_LEAD_SEC = 60;

  const books = new Map();
  const listeners = new Set();
  const rxSeq = { value: 0 };

  const state = {
    started: false,
    status: "idle", // idle | connecting | connected | reconnecting | no-token | auth-error | stopped
    detail: "",
    socket: null,
    token: "",
    connectedAt: 0,
    lastMessageAt: 0,
    attempts: 0,
    reconnectTimer: null,
    tokenTimer: null,
    intentionalClose: false,
    lastRefreshAttempt: 0,
  };

  let pendingChanges = null;
  let emitTimer = null;

  function bookKey(itemType, itemId, currency) {
    return `${itemType}:${itemId}:${currency || "RLT"}`;
  }

  function getStatus() {
    let hasToken = false;
    let tokenExpiresAt = null;
    try {
      const pair = session.readTokenPair();
      hasToken = Boolean(pair.token || pair.refreshToken);
      tokenExpiresAt = pair.token ? core.jwtExpiresAt(pair.token) : null;
    } catch (_error) {
      /* ignore */
    }
    return {
      started: state.started,
      status: state.status,
      detail: state.detail,
      bookCount: books.size,
      connectedAt: state.connectedAt,
      lastMessageAt: state.lastMessageAt,
      attempts: state.attempts,
      hasToken,
      tokenExpiresAt,
    };
  }

  function notify(type, extra) {
    const payload = { type, ...extra, status: getStatus() };
    for (const fn of listeners) {
      try {
        fn(payload);
      } catch (_error) {
        /* listener errors must not break the socket */
      }
    }
  }

  function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function scheduleEmit(change) {
    if (!pendingChanges) pendingChanges = [];
    pendingChanges.push(change);
    if (emitTimer) return;
    emitTimer = setTimeout(() => {
      emitTimer = null;
      const changes = pendingChanges || [];
      pendingChanges = null;
      notify("books", { changes });
    }, EMIT_DELAY_MS);
  }

  function setStatus(status, detail) {
    if (state.status === status && state.detail === detail) return;
    state.status = status;
    state.detail = detail || "";
    notify("status", {});
  }

  /* ------------------------------- Books -------------------------------- */

  function applyBook(update, seq) {
    const key = bookKey(update.itemType, update.itemId, update.currency);
    const existing = books.get(key);
    if (existing && existing.seq > seq) return false;
    const book = { ...update, seq };
    books.set(key, book);
    return true;
  }

  function getBook(itemType, itemId, currency = "RLT") {
    if (!itemType || !itemId) return null;
    const direct = books.get(bookKey(itemType, itemId, currency));
    if (direct) return direct;
    if (currency === "RLT") {
      const prefix = `${itemType}:${itemId}:`;
      for (const [key, book] of books) {
        if (key.startsWith(prefix)) return book;
      }
    }
    return null;
  }

  /**
   * Latest local best ask for an item. Returns
   * { priceMicro, priceRlt, qty, currency, updatedAt, totalCount } or null.
   */
  function getBestAsk(itemType, itemId, currency = "RLT") {
    let book = null;
    if (currency) {
      book = books.get(bookKey(itemType, itemId, currency));
    }
    if (!book) {
      // Prefer RLT, then any currency with a live ask.
      book = books.get(bookKey(itemType, itemId, "RLT")) || null;
      if (!book || book.bestAsk === null) {
        const prefix = `${itemType}:${itemId}:`;
        for (const [key, candidate] of books) {
          if (!key.startsWith(prefix)) continue;
          if (candidate.bestAsk !== null && (!book || book.bestAsk === null)) book = candidate;
        }
      }
    }
    if (!book || book.bestAsk === null || book.bestAsk === undefined) return null;
    return {
      priceMicro: book.bestAsk,
      priceRlt: book.bestAsk / core.MICRO_PER_RLT,
      qty: book.bestAskQty,
      currency: book.currency || "RLT",
      updatedAt: book.updatedAt || 0,
      totalCount: book.totalCount || 0,
    };
  }

  /* ------------------------------ Messages ------------------------------ */

  async function handleFrame(raw) {
    let text = raw;
    if (typeof Blob !== "undefined" && raw instanceof Blob) {
      try {
        text = await raw.text();
      } catch (_error) {
        return;
      }
    } else if (raw instanceof ArrayBuffer) {
      try {
        text = new TextDecoder().decode(raw);
      } catch (_error) {
        return;
      }
    }
    if (typeof text !== "string") return;
    let message;
    try {
      message = JSON.parse(text);
    } catch (_error) {
      return;
    }
    if (!message || typeof message !== "object") return;
    if (message.cmd === "ping") {
      // Answer application-level pings if the server sends one; socket-level
      // ping/pong frames are handled by the browser automatically.
      try {
        if (state.socket && state.socket.readyState === 1) state.socket.send(JSON.stringify({ cmd: "pong" }));
      } catch (_error) {
        /* ignore */
      }
      return;
    }
    if (message.cmd !== "marketplace_orders_update") return;
    const seq = ++rxSeq.value;
    let update;
    try {
      update = await core.parseMarketMessage(message);
    } catch (_error) {
      return;
    }
    if (!update) return;
    if (applyBook(update, seq)) {
      state.lastMessageAt = Date.now();
      scheduleEmit({
        itemType: update.itemType,
        itemId: update.itemId,
        currency: update.currency,
        bestAsk: update.bestAsk,
      });
    }
  }

  /* ------------------------------ Socket -------------------------------- */

  function clearReconnectTimer() {
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }
  }

  function scheduleReconnect(delayMs) {
    if (!state.started) return;
    clearReconnectTimer();
    const attempts = Math.min(state.attempts, 5);
    const base = delayMs !== undefined ? delayMs : 1500 * 2 ** attempts;
    const jitter = Math.floor(Math.random() * 500);
    state.reconnectTimer = setTimeout(() => {
      state.reconnectTimer = null;
      connect();
    }, base + jitter);
  }

  function detachSocket() {
    const ws = state.socket;
    state.socket = null;
    if (!ws) return;
    state.intentionalClose = true;
    try {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      if (ws.readyState === 0 || ws.readyState === 1) ws.close(1000, "Rollertools reconnect");
    } catch (_error) {
      /* ignore */
    }
  }

  async function connect() {
    if (!state.started) return;
    if (state.socket && (state.socket.readyState === 0 || state.socket.readyState === 1)) return;
    clearReconnectTimer();
    setStatus(state.token ? "reconnecting" : "connecting", state.token ? "Reconnecting…" : "Connecting…");

    let token = "";
    try {
      token = await session.ensureAccessToken({ minValiditySec: TOKEN_REFRESH_LEAD_SEC });
    } catch (error) {
      state.attempts += 1;
      const pair = session.readTokenPair();
      if (!pair.token && !pair.refreshToken) {
        setStatus("no-token", "Log in to RollerCoin to receive live market updates.");
      } else {
        setStatus("auth-error", String((error && error.message) || error || "RollerCoin session refresh failed"));
      }
      scheduleReconnect(15000);
      return;
    }
    if (!token) {
      setStatus("no-token", "Log in to RollerCoin to receive live market updates.");
      scheduleReconnect(15000);
      return;
    }
    if (!state.started) return;
    state.token = token;

    let ws;
    try {
      ws = new WebSocket(`${WS_BASE}${encodeURIComponent(token)}`);
    } catch (error) {
      state.attempts += 1;
      setStatus("reconnecting", `Could not open live socket: ${String((error && error.message) || error)}`);
      scheduleReconnect();
      return;
    }
    state.socket = ws;
    state.intentionalClose = false;

    ws.onopen = () => {
      if (state.socket !== ws) return;
      state.attempts = 0;
      state.connectedAt = Date.now();
      state.detail = "";
      setStatus("connected", "");
    };
    ws.onmessage = (event) => {
      if (state.socket !== ws) return;
      state.lastMessageAt = Date.now();
      handleFrame(event.data).catch(() => {});
    };
    ws.onerror = () => {
      if (state.socket !== ws) return;
      state.detail = "Live socket error";
      notify("status", {});
    };
    ws.onclose = (event) => {
      if (state.socket !== ws) return;
      state.socket = null;
      state.connectedAt = 0;
      if (state.intentionalClose || !state.started) return;
      state.attempts += 1;
      const code = event && event.code ? event.code : 0;
      setStatus("reconnecting", code ? `Live socket closed (${code}); reconnecting…` : "Live socket closed; reconnecting…");
      // Auth-style closes: force a token refresh before reconnecting.
      if ([1008, 4001, 4003, 4401, 4403].includes(code)) {
        const now = Date.now();
        if (now - state.lastRefreshAttempt > 10000) {
          state.lastRefreshAttempt = now;
          session.refreshAccessToken({ force: true }).catch(() => {});
        }
      }
      scheduleReconnect();
    };
  }

  function reconnectNow() {
    detachSocket();
    state.token = "";
    connect();
  }

  /* --------------------------- Token watching --------------------------- */

  async function tokenWatch() {
    if (!state.started) return;
    let pair;
    try {
      pair = session.readTokenPair();
    } catch (_error) {
      return;
    }
    if (!pair.token && !pair.refreshToken) {
      if (state.socket) {
        detachSocket();
        setStatus("no-token", "Log in to RollerCoin to receive live market updates.");
      } else if (state.status !== "no-token") {
        setStatus("no-token", "Log in to RollerCoin to receive live market updates.");
      }
      return;
    }
    // The site (or our own refresh) rotated the access token: reconnect with it.
    if (pair.token && pair.token !== state.token) {
      if (state.status === "no-token" || state.status === "auth-error") state.attempts = 0;
      reconnectNow();
      return;
    }
    if (state.status === "no-token" || state.status === "auth-error") {
      if (!state.socket && !state.reconnectTimer) connect();
      return;
    }
    // Refresh slightly before the access token expires so the socket can be
    // re-established without waiting for a failed handshake.
    if (pair.token && session.tokenNeedsRefresh(pair.token, TOKEN_REFRESH_LEAD_SEC)) {
      const now = Date.now();
      if (now - state.lastRefreshAttempt > 20000) {
        state.lastRefreshAttempt = now;
        try {
          const result = await session.refreshAccessToken({ force: true });
          if (result && result.token && result.token !== state.token) reconnectNow();
        } catch (_error) {
          /* keep the existing socket until it closes */
        }
      }
    }
  }

  function start() {
    if (state.started) return;
    state.started = true;
    state.intentionalClose = false;
    connect();
    if (state.tokenTimer) clearInterval(state.tokenTimer);
    state.tokenTimer = setInterval(() => {
      tokenWatch().catch(() => {});
    }, TOKEN_WATCH_MS);
  }

  function stop() {
    state.started = false;
    state.intentionalClose = true;
    clearReconnectTimer();
    if (state.tokenTimer) {
      clearInterval(state.tokenTimer);
      state.tokenTimer = null;
    }
    detachSocket();
    state.token = "";
    state.connectedAt = 0;
    setStatus("stopped", "");
  }

  // Refresh books immediately when the page becomes visible again after the
  // browser throttled timers in a background tab.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && state.started) {
      if (!state.socket && !state.reconnectTimer) connect();
      else tokenWatch().catch(() => {});
    }
  });

  globalThis.RollertoolsMarket = {
    start,
    stop,
    reconnectNow,
    subscribe,
    getStatus,
    getBook,
    getBestAsk,
    bookCount: () => books.size,
  };
})();
