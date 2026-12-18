/*
 * RollerCoin local session helpers (content-script context, rollercoin.com).
 *
 * Tokens and cookies NEVER leave the browser: this module only talks to
 * rollercoin.com itself (same-origin, credentials included) and writes back
 * to RollerCoin's own localStorage. Nothing here is sent to our API.
 */
(function () {
  "use strict";

  const core = globalThis.RollertoolsCore;
  const ORIGIN = "https://rollercoin.com";
  const REFRESH_URL = `${ORIGIN}/api/auth/refresh`;
  const PIXEL_URL = `${ORIGIN}/api/common/get-pixel`;
  const CHANGE_FULLNAME_URL = `${ORIGIN}/api/profile/change-fullname`;
  const PUBLIC_PROFILE_URL = `${ORIGIN}/api/profile/public-user-profile-data/`;

  let refreshInFlight = null;
  let lastRefreshAt = 0;

  function readTokenPair() {
    try {
      return {
        token: localStorage.getItem("token") || "",
        refreshToken: localStorage.getItem("refreshToken") || "",
      };
    } catch (_error) {
      return { token: "", refreshToken: "" };
    }
  }

  function writeTokenPair({ token, refreshToken }) {
    try {
      const oldToken = localStorage.getItem("token");
      if (token) localStorage.setItem("token", token);
      if (refreshToken) {
        const oldRefresh = localStorage.getItem("refreshToken");
        if (oldRefresh !== refreshToken) {
          localStorage.setItem("refreshToken", refreshToken);
          try {
            window.dispatchEvent(new StorageEvent("storage", { key: "refreshToken", oldValue: oldRefresh, newValue: refreshToken }));
          } catch (_error) {
            /* StorageEvent constructor may be unavailable; the site still sees the value */
          }
        }
      }
      if (token && oldToken !== token) {
        try {
          window.dispatchEvent(new StorageEvent("storage", { key: "token", oldValue: oldToken, newValue: token }));
        } catch (_error) {
          /* ignore */
        }
      }
    } catch (_error) {
      /* localStorage may be unavailable */
    }
  }

  function tokenNeedsRefresh(token, skewSeconds = 90) {
    if (!token) return true;
    const exp = core.jwtExpiresAt(token);
    if (exp === null) return false;
    return exp - Date.now() / 1000 <= skewSeconds;
  }

  function extractRefreshPayload(json) {
    if (!json || typeof json !== "object") return null;
    if (json.success === false) return null;
    const data = json.data && typeof json.data === "object" ? json.data : json;
    const token = data.access_token || data.accessToken || data.token || null;
    if (typeof token !== "string" || !token) return null;
    const refreshToken = data.refresh_token || data.refreshToken || null;
    return { token, refreshToken: typeof refreshToken === "string" && refreshToken ? refreshToken : null };
  }

  /**
   * Refresh the local RollerCoin access token via the site's own refresh
   * endpoint and persist the rotated pair in localStorage.
   */
  function refreshAccessToken({ force = false } = {}) {
    if (refreshInFlight) return refreshInFlight;
    const pair = readTokenPair();
    if (!force && pair.token && !tokenNeedsRefresh(pair.token)) {
      return Promise.resolve({ token: pair.token, refreshed: false });
    }
    if (!pair.refreshToken) {
      return Promise.reject(new Error("No RollerCoin refresh token in localStorage (not logged in?)"));
    }
    if (!force && lastRefreshAt && Date.now() - lastRefreshAt < 5000 && pair.token) {
      return Promise.resolve({ token: pair.token, refreshed: false });
    }
    refreshInFlight = (async () => {
      try {
        const res = await fetch(REFRESH_URL, {
          method: "POST",
          credentials: "include",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            Origin: ORIGIN,
            Referer: `${ORIGIN}/game`,
          },
          body: JSON.stringify({ refresh_token: pair.refreshToken, platform: "web" }),
        });
        let json = null;
        try {
          json = await res.json();
        } catch (_error) {
          json = null;
        }
        const next = extractRefreshPayload(json);
        if (!res.ok || !next) {
          const reason = json && json.error ? `: ${json.error}` : "";
          throw new Error(`RollerCoin token refresh failed (HTTP ${res.status}${reason})`);
        }
        writeTokenPair({ token: next.token, refreshToken: next.refreshToken || "" });
        lastRefreshAt = Date.now();
        return { token: next.token, refreshed: true };
      } finally {
        refreshInFlight = null;
      }
    })();
    return refreshInFlight;
  }

  async function ensureAccessToken({ minValiditySec = 90 } = {}) {
    const pair = readTokenPair();
    if (pair.token && !tokenNeedsRefresh(pair.token, minValiditySec)) return pair.token;
    if (!pair.token && !pair.refreshToken) throw new Error("RollerCoin is not logged in (no local token)");
    try {
      const refreshed = await refreshAccessToken({ force: true });
      if (refreshed.token) return refreshed.token;
    } catch (error) {
      if (pair.token) return pair.token;
      throw error;
    }
    const fallback = readTokenPair();
    if (!fallback.token) throw new Error("RollerCoin is not logged in (no local token)");
    return fallback.token;
  }

  /* -------------------------------- CSRF -------------------------------- */

  function readCsrfCookie() {
    try {
      const cookies = document.cookie ? document.cookie.split(/;\s*/) : [];
      for (const cookie of cookies) {
        if (!cookie.startsWith("x-csrf=")) continue;
        const raw = decodeURIComponent(cookie.slice("x-csrf=".length));
        try {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed.token === "string") return parsed.token;
        } catch (_error) {
          return raw;
        }
      }
    } catch (_error) {
      /* document.cookie unavailable */
    }
    return "";
  }

  async function ensureCsrfToken({ force = false } = {}) {
    if (!force) {
      const existing = readCsrfCookie();
      if (existing) return existing;
    }
    try {
      await fetch(`${PIXEL_URL}?_=${Date.now()}`, {
        method: "GET",
        credentials: "include",
        headers: { Accept: "application/json", "X-KL-Ajax-Request": "Ajax_Request", Referer: `${ORIGIN}/marketplace` },
      });
    } catch (_error) {
      /* fall through to cookie read */
    }
    return readCsrfCookie();
  }

  /* ------------------------- RollerCoin API calls ----------------------- */

  /**
   * Same-origin authenticated call to RollerCoin (Bearer token + CSRF token +
   * cookies are all local). Retries once after refreshing the token on 401/403.
   */
  async function rollercoinRequest(path, { method = "POST", body, headers = {}, referrer, _retried = false } = {}) {
    const token = await ensureAccessToken();
    let csrf = await ensureCsrfToken();
    const requestHeaders = {
      Accept: "application/json",
      Origin: ORIGIN,
      ...headers,
    };
    if (csrf) requestHeaders["CSRF-Token"] = csrf;
    if (body !== undefined) requestHeaders["Content-Type"] = "application/json";
    requestHeaders.Authorization = `Bearer ${token}`;
    const init = {
      method,
      credentials: "include",
      headers: requestHeaders,
      body: body === undefined ? undefined : JSON.stringify(body),
    };
    // `Referer` is a forbidden header name in fetch, so use the RequestInit
    // `referrer` option (same-origin) to make RollerCoin see the expected page.
    if (referrer) {
      try {
        init.referrer = referrer;
      } catch (_error) {
        /* ignore */
      }
    }
    const res = await fetch(`${ORIGIN}${path}`, init);
    let json = null;
    try {
      json = await res.json();
    } catch (_error) {
      json = null;
    }
    if ((res.status === 401 || res.status === 403) && !_retried && path !== "/api/auth/refresh") {
      try {
        await refreshAccessToken({ force: true });
      } catch (_error) {
        /* fall through to report the original response */
      }
      await ensureCsrfToken({ force: true });
      return rollercoinRequest(path, { method, body, headers, referrer, _retried: true });
    }
    const ok = res.ok && (!json || json.success !== false);
    let error = null;
    if (!ok) {
      const parts = [];
      if (json && json.error) parts.push(String(json.error));
      if (json && json.message) parts.push(String(json.message));
      error = parts.length ? parts.join(": ") : `RollerCoin request failed (HTTP ${res.status})`;
    }
    return { ok, status: res.status, data: json && json.data !== undefined ? json.data : json, error };
  }

  /** Change the RollerCoin display name using the local session only. */
  async function changeFullName(fullName) {
    const name = String(fullName || "").trim();
    if (!name) return { ok: false, status: 0, error: "Full name is empty" };
    if (name.length > 64) return { ok: false, status: 0, error: "Full name is too long" };
    try {
      const result = await rollercoinRequest("/api/profile/change-fullname", {
        method: "POST",
        body: { full_name: name },
        headers: {
          "X-KL-Ajax-Request": "Ajax_Request",
        },
        referrer: `${ORIGIN}/profile/personal-profile`,
      });
      return result;
    } catch (error) {
      return { ok: false, status: 0, error: String((error && error.message) || error) };
    }
  }

  /** Restore the original RollerCoin name with retries; never throws. */
  async function restoreFullNameWithRetry(originalName, { attempts = 3, delays = [0, 800, 2200] } = {}) {
    let lastError = null;
    const total = Math.max(1, attempts);
    for (let attempt = 0; attempt < total; attempt++) {
      const delay = delays[Math.min(attempt, delays.length - 1)] || 0;
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      const result = await changeFullName(originalName);
      if (result.ok) return { ok: true, attempts: attempt + 1 };
      lastError = result.error || "restore failed";
    }
    return { ok: false, attempts: total, error: lastError || "restore failed" };
  }

  /** Fetch the logged-in RollerCoin account's own profile data locally (id, profile code, display name). */
  async function fetchMyProfile() {
    let result;
    try {
      result = await rollercoinRequest("/api/profile/user-profile-data", {
        method: "GET",
        headers: { "X-KL-Ajax-Request": "Ajax_Request" },
        referrer: `${ORIGIN}/profile/personal-profile`,
      });
    } catch (error) {
      throw new Error(String((error && error.message) || error || "Could not read RollerCoin profile"));
    }
    if (!result.ok || !result.data || typeof result.data !== "object") {
      throw new Error(result.error || "Could not read RollerCoin profile");
    }
    const d = result.data;
    const id = typeof d.id === "string" && d.id ? d.id : typeof d._id === "string" && d._id ? d._id : null;
    const profileCode = core.parseProfileCodeInput(d.public_profile_link || d.profile_code || "");
    const fullName = typeof d.name === "string" ? d.name.trim() : "";
    if (!id || !profileCode || !fullName) {
      throw new Error("RollerCoin profile data is missing id, profile code or display name");
    }
    return { rollercoinUserId: id, profileCode, fullName };
  }

  /** Public RollerCoin profile lookup (no auth, public endpoint). */
  async function fetchPublicProfile(profileCode) {
    const code = core.parseProfileCodeInput(profileCode);
    if (!code) throw new Error("Invalid RollerCoin profile code");
    const res = await fetch(`${PUBLIC_PROFILE_URL}${encodeURIComponent(code)}`, {
      method: "GET",
      credentials: "omit",
      headers: { Accept: "application/json", Referer: `${ORIGIN}/p/${encodeURIComponent(code)}/` },
    });
    let json = null;
    try {
      json = await res.json();
    } catch (_error) {
      json = null;
    }
    if (!res.ok || !json || json.success !== true || !json.data) {
      const reason = json && json.error ? `: ${json.error}` : "";
      throw new Error(`Profile lookup failed (HTTP ${res.status}${reason})`);
    }
    const d = json.data;
    const league = d.league && typeof d.league === "object" ? d.league : {};
    const leagueTitle =
      typeof league.title === "string"
        ? league.title
        : league.title && typeof league.title === "object"
          ? league.title.en || Object.values(league.title).find((v) => typeof v === "string" && v)
          : null;
    return {
      profileCode: code,
      name: typeof d.name === "string" && d.name ? d.name : null,
      avatarId: typeof d.avatar_id === "string" ? d.avatar_id : null,
      avatarVersion: d.avatar_version !== undefined && d.avatar_version !== null ? d.avatar_version : null,
      avatarUrl:
        typeof d.avatar_id === "string" && /^[A-Za-z0-9_-]+$/.test(d.avatar_id)
          ? `https://avatars.rollercoin.com/static/avatars/thumbnails/145/${d.avatar_id}.png?v=${encodeURIComponent(
              String(d.avatar_version !== undefined && d.avatar_version !== null ? d.avatar_version : Date.now())
            )}`
          : null,
      leagueId: typeof d.league_id === "string" ? d.league_id : null,
      leagueTitle: leagueTitle || null,
      leagueImageUrl: typeof league.main_img_url === "string" ? league.main_img_url : null,
    };
  }

  /**
   * Best-effort local hints for the verification form (JWT claims and a few
   * known localStorage keys). These are only used to prefill inputs the user
   * reviews; no guessed RollerCoin endpoints are called.
   */
  function discoverIdentityFromSession() {
    const pair = readTokenPair();
    const payloads = [
      core.decodeJwtPayload(pair.token),
      core.decodeJwtPayload(pair.refreshToken),
    ].filter(Boolean);
    const ids = [];
    let profileCode = null;
    let fullName = null;
    const idKeys = ["_id", "id", "userId", "user_id", "uid", "sub", "accountId", "account_id"];
    const codeKeys = ["profileCode", "profile_code", "userCode", "user_code"];
    const nameKeys = ["full_name", "fullName", "name", "username", "nickname"];

    function scanObject(obj) {
      if (!obj || typeof obj !== "object") return;
      for (const key of idKeys) {
        const value = obj[key];
        if (typeof value === "string" || typeof value === "number") {
          const text = String(value).trim();
          if (/^[A-Za-z0-9_-]{6,64}$/.test(text) && !ids.includes(text)) ids.push(text);
        }
      }
      for (const key of codeKeys) {
        if (typeof obj[key] === "string") {
          const code = core.parseProfileCodeInput(obj[key]);
          if (!profileCode && code) profileCode = code;
        }
      }
      for (const key of nameKeys) {
        if (typeof obj[key] === "string" && obj[key].trim() && !fullName) fullName = obj[key].trim();
      }
      for (const nested of ["user", "profile", "account", "data"]) {
        if (obj[nested] && typeof obj[nested] === "object") scanObject(obj[nested]);
      }
    }

    for (const payload of payloads) scanObject(payload);

    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key || /^(token|refreshToken)$/i.test(key)) continue;
        if (!/^(user|userInfo|user_info|profile|account)$/i.test(key)) continue;
        const raw = localStorage.getItem(key);
        if (!raw || raw.length > 20000) continue;
        try {
          scanObject(JSON.parse(raw));
        } catch (_error) {
          /* not JSON */
        }
      }
    } catch (_error) {
      /* localStorage unavailable */
    }

    return {
      rollercoinUserId: ids[0] || null,
      profileCode,
      fullName,
      candidates: { ids, profileCode, fullName },
    };
  }

  globalThis.RollertoolsSession = {
    readTokenPair,
    tokenNeedsRefresh,
    refreshAccessToken,
    ensureAccessToken,
    readCsrfCookie,
    ensureCsrfToken,
    rollercoinRequest,
    changeFullName,
    restoreFullNameWithRetry,
    fetchMyProfile,
    fetchPublicProfile,
    discoverIdentityFromSession,
  };
})();
