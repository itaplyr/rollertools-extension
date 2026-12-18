/*
 * Rollertools page controller (runs in the content-script context on
 * rollercoin.com/game#rollertools). Builds the feature hub inside the mounted
 * #rollertools-page fragment: account linking + RollerCoin verification,
 * sidebar customization and settings (including marketplace feature toggles).
 */
(function () {
  "use strict";

  const core = globalThis.RollertoolsCore;
  if (!core) return;
  const api = globalThis.RollertoolsApi;
  const catalog = globalThis.RollertoolsCatalog;
  const market = globalThis.RollertoolsMarket;
  const session = globalThis.RollertoolsSession;
  // content.js is listed after this file in the manifest, so resolve the
  // bridge lazily when the page is mounted.
  let contentApi = null;

  const OAUTH_POLL_MS = 2000;
  const OAUTH_TIMEOUT_MS = 5 * 60 * 1000;
  const API_TEST_COOLDOWN_MS = 10 * 1000;
  const CATALOG_REFRESH_COOLDOWN_MS = 60 * 1000;

  let root = null;
  let unmounted = true;
  let oauthTimer = null;
  let ageTimer = null;
  let meInFlight = null;
  let restoreInFlight = false;
  let sidebarDragKey = null;
  let cooldownTimer = null;
  let lastApiTestAt = 0;
  let lastCatalogRefreshAt = 0;
  const cleanups = [];
  const MARKET_SETTINGS_DEFAULTS = Object.freeze({
    livePriceUpdates: true,
    ratioBadges: true,
    serverSort: true,
    liveItemUpdates: true,
  });
  const INTERFACE_SETTINGS_DEFAULTS = Object.freeze({
    rewardPowerFormatting: true,
  });
  const pageState = {
    apiBase: core.DEFAULT_API_BASE,
    linkToken: "",
    linkProfile: {},
    linkStatus: {},
    pendingRestore: null,
    lastRestore: null,
    verifying: false,
    oauthNonce: null,
    hintsApplied: false,
    marketSettings: { ...MARKET_SETTINGS_DEFAULTS },
    interfaceSettings: { ...INTERFACE_SETTINGS_DEFAULTS },
  };

  /* ------------------------------ DOM utils ----------------------------- */

  function $(id) {
    return root ? root.querySelector(`#${id}`) : null;
  }

  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    if (attrs) {
      for (const [key, value] of Object.entries(attrs)) {
        if (value === undefined || value === null || value === false) continue;
        if (key === "class") el.className = value;
        else if (key === "text") el.textContent = value;
        else if (key.startsWith("on") && typeof value === "function") el.addEventListener(key.slice(2).toLowerCase(), value);
        else if (key === "dataset") Object.assign(el.dataset, value);
        else el.setAttribute(key, value === true ? "" : String(value));
      }
    }
    for (const child of children.flat()) {
      if (child === null || child === undefined || child === false) continue;
      el.append(child && child.nodeType ? child : document.createTextNode(String(child)));
    }
    return el;
  }

  function setText(el, text) {
    if (el && el.textContent !== text) el.textContent = text;
  }

  function setStatus(el, text, kind) {
    if (!el) return;
    el.textContent = text || "";
    el.classList.toggle("is-ok", kind === "ok");
    el.classList.toggle("is-error", kind === "error");
    el.classList.toggle("is-info", kind === "info");
  }

  function safeHttpUrl(value) {
    if (typeof value !== "string" || !value) return null;
    try {
      const url = new URL(value, "https://rollercoin.com");
      return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
    } catch (_error) {
      return null;
    }
  }

  function randomState() {
    const bytes = new Uint8Array(16);
    if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === "function") {
      globalThis.crypto.getRandomValues(bytes);
    } else {
      for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }

  function timeAgo(ts) {
    const value = Number(ts);
    if (!Number.isFinite(value) || value <= 0) return "never";
    const diff = Date.now() - value;
    if (diff < 5000) return "just now";
    if (diff < 60000) return `${Math.floor(diff / 1000)}s ago`;
    if (diff < 3600000) return `${Math.floor(diff / 60000)}m ago`;
    if (diff < 86400000) return `${Math.floor(diff / 3600000)}h ago`;
    return `${Math.floor(diff / 86400000)}d ago`;
  }

  /* ------------------------------- Tabs --------------------------------- */

  function activateTab(name) {
    const tabs = Array.from(root.querySelectorAll(".rt-tab"));
    const known = tabs.some((button) => button.getAttribute("data-rt-tab") === name);
    if (!known) return;
    for (const button of tabs) {
      const active = button.getAttribute("data-rt-tab") === name;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-selected", active ? "true" : "false");
      button.tabIndex = active ? 0 : -1;
    }
    for (const panel of root.querySelectorAll(".rt-tab-panel")) {
      panel.hidden = panel.getAttribute("data-rt-panel") !== name;
    }
    if (name === "sidebar") renderSidebar();
    if (name === "interface") renderInterfaceSettings();
    if (name === "settings") {
      renderMarketSettings();
      renderCatalogStatus();
      renderMarketStatus();
    }
  }

  function handleTabKeydown(event) {
    const tabs = Array.from(root.querySelectorAll(".rt-tab"));
    if (!tabs.length) return;
    const current = tabs.indexOf(event.target);
    if (current === -1) return;
    let next = current;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") next = (current + 1) % tabs.length;
    else if (event.key === "ArrowLeft" || event.key === "ArrowUp") next = (current - 1 + tabs.length) % tabs.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = tabs.length - 1;
    else return;
    event.preventDefault();
    const button = tabs[next];
    activateTab(button.getAttribute("data-rt-tab"));
    button.focus();
  }

  /* --------------------------- Account: helpers ------------------------- */

  function discordProfileFromPayload(data) {
    if (!data || typeof data !== "object") return {};
    const nested = [data.discord, data.user, data.profile].filter((value) => value && typeof value === "object");
    const sources = [...nested, data];
    const pick = (...keys) => {
      for (const src of sources) {
        for (const key of keys) {
          const value = src[key];
          if (value !== undefined && value !== null && value !== "") return value;
        }
      }
      return null;
    };
    const fields = {};
    const id = pick("discordUserId", "discord_user_id", "discordId", "discord_id");
    if (id !== null) fields.discordUserId = String(id);
    else if (data.discord && data.discord.id !== undefined && data.discord.id !== null) fields.discordUserId = String(data.discord.id);

    const username = pick("discordUsername", "discord_username", "discordName", "discord_name");
    if (typeof username === "string" && username) fields.discordUsername = username;
    else if (data.discord && typeof data.discord.username === "string" && data.discord.username) fields.discordUsername = data.discord.username;

    const avatarUrl = pick("discordAvatarUrl", "discord_avatar_url", "discordPfpUrl", "discord_pfp_url");
    if (typeof avatarUrl === "string" && avatarUrl) fields.discordAvatarUrl = avatarUrl;
    else if (data.discord && typeof data.discord.avatar === "string" && safeHttpUrl(data.discord.avatar)) fields.discordAvatarUrl = data.discord.avatar;

    const avatarHash = pick("discordAvatarHash", "discord_avatar_hash");
    if (typeof avatarHash === "string" && avatarHash) fields.discordAvatarHash = avatarHash;
    else {
      const rawAvatar = pick("discordAvatar", "discord_avatar", "discordPfp", "discord_pfp") ||
        (data.discord && typeof data.discord.avatar === "string" ? data.discord.avatar : null);
      if (typeof rawAvatar === "string" && rawAvatar) {
        if (safeHttpUrl(rawAvatar)) {
          if (!fields.discordAvatarUrl) fields.discordAvatarUrl = rawAvatar;
        } else if (/^[A-Za-z0-9_]+$/.test(rawAvatar)) {
          if (!fields.discordAvatarHash) fields.discordAvatarHash = rawAvatar;
        }
      }
    }
    return fields;
  }

  function normalizeMe(data) {
    const outer = data && typeof data === "object" ? data : {};
    const inner =
      outer.profile && typeof outer.profile === "object"
        ? outer.profile
        : outer.user && typeof outer.user === "object"
          ? outer.user
          : {};
    const get = (...keys) => {
      for (const src of [inner, outer]) {
        for (const key of keys) {
          const value = src[key];
          if (value !== undefined && value !== null && value !== "") return value;
        }
      }
      return null;
    };
    const getBool = (...keys) => {
      for (const src of [inner, outer]) {
        for (const key of keys) {
          if (typeof src[key] === "boolean") return src[key];
        }
      }
      return null;
    };
    let leagueTitle = get("leagueTitle", "league_title");
    if (leagueTitle && typeof leagueTitle === "object") {
      leagueTitle = leagueTitle.en || leagueTitle.title || Object.values(leagueTitle).find((v) => typeof v === "string" && v) || null;
    }
    const rawProfile = {
      discordUserId: get("discordUserId", "discord_user_id", "discordId", "discord_id"),
      discordUsername: get("discordUsername", "discord_username", "discordName", "discord_name"),
      discordAvatarUrl: get("discordAvatarUrl", "discord_avatar_url", "discordPfpUrl", "discord_pfp_url"),
      discordAvatarHash: get("discordAvatarHash", "discord_avatar_hash"),
      rollercoinUserId: get("rollercoinUserId", "rollercoin_user_id", "rollercoinId", "rollercoin_id"),
      profileCode: get("profileCode", "profile_code"),
      displayName: get("displayName", "display_name", "fullName", "full_name", "rollercoinName", "rollercoin_name"),
      avatarUrl: get("avatarUrl", "avatar_url"),
      leagueId: get("leagueId", "league_id"),
      leagueTitle,
      leagueImageUrl: get("leagueImageUrl", "league_image_url"),
    };
    const discordAvatar = get("discordAvatar", "discord_avatar", "discordPfp", "discord_pfp");
    if (typeof discordAvatar === "string" && discordAvatar) {
      if (safeHttpUrl(discordAvatar)) {
        if (!rawProfile.discordAvatarUrl) rawProfile.discordAvatarUrl = discordAvatar;
      } else if (/^[A-Za-z0-9_]+$/.test(discordAvatar)) {
        if (!rawProfile.discordAvatarHash) rawProfile.discordAvatarHash = discordAvatar;
      }
    }
    const profile = {};
    for (const [key, value] of Object.entries(rawProfile)) {
      if (value !== null && value !== undefined && value !== "") profile[key] = String(value);
    }
    let verified = getBool("verified", "isVerified", "is_verified", "profileVerified", "profile_verified", "usernameVerified");
    const statusRaw = get("status", "linkStatus", "link_status", "verificationStatus");
    const status = typeof statusRaw === "string" ? statusRaw : null;
    if (verified === null && status) {
      if (/verified|linked/i.test(status) && !/unverified|not[_ -]?verified|pending/i.test(status)) verified = true;
      else if (/pending|unverified|not[_ -]?verified/i.test(status)) verified = false;
    }
    return { profile, verified, status };
  }

  function isVerified() {
    const p = pageState.linkProfile || {};
    const s = pageState.linkStatus || {};
    if (s.verified === true) return true;
    if (s.verified === false) return false;
    if (typeof p.verified === "boolean") return p.verified;
    return Boolean(p.rollercoinUserId && p.profileCode);
  }

  function mergeProfileFields(fields) {
    if (!fields) return;
    const next = { ...(pageState.linkProfile || {}) };
    for (const [key, value] of Object.entries(fields)) {
      if (value !== null && value !== undefined && value !== "") next[key] = value;
    }
    pageState.linkProfile = next;
  }

  let failedDiscordAvatarUrl = "";

  function discordAvatarUrl(profile) {
    if (!profile) return null;
    const direct = safeHttpUrl(profile.discordAvatarUrl);
    if (direct) return direct;
    const userId = typeof profile.discordUserId === "string" ? profile.discordUserId.trim() : "";
    if (!/^\d+$/.test(userId)) return null;
    const hash = typeof profile.discordAvatarHash === "string" ? profile.discordAvatarHash.trim() : "";
    if (/^[A-Za-z0-9_]+$/.test(hash)) {
      const ext = hash.startsWith("a_") ? "gif" : "webp";
      return `https://cdn.discordapp.com/avatars/${userId}/${hash}.${ext}?size=128`;
    }
    // Discord's default avatar for migrated usernames: (user_id >> 22) % 6.
    let index = 0;
    try {
      index = Number((BigInt(userId) >> 22n) % 6n);
    } catch (_error) {
      index = 0;
    }
    return `https://cdn.discordapp.com/embed/avatars/${index}.png`;
  }

  function renderDiscordAvatar(profile) {
    const avatar = $("rt-discord-avatar");
    if (!avatar) return;
    const initial = (profile.discordUsername || "D").trim().charAt(0).toUpperCase() || "D";
    const url = discordAvatarUrl(profile);
    if (!url || url === failedDiscordAvatarUrl) {
      delete avatar.dataset.rtAvatarUrl;
      avatar.textContent = initial;
      return;
    }
    if (avatar.dataset.rtAvatarUrl === url && avatar.firstElementChild) return;
    avatar.dataset.rtAvatarUrl = url;
    avatar.textContent = "";
    const img = h("img", { src: url, alt: "", referrerpolicy: "no-referrer" });
    img.addEventListener(
      "error",
      () => {
        failedDiscordAvatarUrl = url;
        if (avatar.dataset.rtAvatarUrl === url) {
          delete avatar.dataset.rtAvatarUrl;
          avatar.textContent = initial;
        }
      },
      { once: true }
    );
    avatar.appendChild(img);
  }

  async function persistLinkState() {
    try {
      await api.storageSet({ linkProfile: pageState.linkProfile, linkStatus: pageState.linkStatus });
    } catch (_error) {
      /* UI still reflects in-memory state */
    }
  }

  async function fetchMe() {
    if (!pageState.linkToken) return;
    if (meInFlight) return meInFlight;
    meInFlight = (async () => {
      const res = await api.api("/api/extension/me", { auth: true });
      if (unmounted) return;
      if (res.status === 401 || (!res.ok && /unauthorized|invalid extension token/i.test(String(res.error || "")))) {
        // Server link no longer exists (e.g. account removed): clear stale local link state.
        pageState.linkToken = "";
        pageState.linkProfile = {};
        pageState.linkStatus = {};
        await api.storageRemove(["linkToken", "linkProfile", "linkStatus"]).catch(() => {});
        setOauthStatus("Your previous link is no longer valid. Connect Discord again.", "info");
        renderAccount();
        return;
      }
      if (res.ok && res.data) {
        const norm = normalizeMe(res.data);
        mergeProfileFields(norm.profile);
        const nextStatus = { ...(pageState.linkStatus || {}) };
        if (norm.verified !== null) nextStatus.verified = norm.verified;
        if (norm.status) nextStatus.status = norm.status;
        nextStatus.meFetchedAt = Date.now();
        pageState.linkStatus = nextStatus;
        await persistLinkState();
      }
      renderAccount();
    })();
    try {
      return await meInFlight;
    } finally {
      meInFlight = null;
    }
  }

  /* --------------------------- Account: rendering ----------------------- */

  function renderAccount() {
    if (!root) return;
    const linked = Boolean(pageState.linkToken);
    const verified = isVerified();
    const pill = $("rt-account-pill");
    setText(pill, !linked ? "Not connected" : verified ? "Linked & verified" : "Discord linked · verify RollerCoin");

    const unlinked = $("rt-account-unlinked");
    const linkedBlock = $("rt-account-linked");
    if (unlinked) unlinked.hidden = linked;
    if (linkedBlock) linkedBlock.hidden = !linked;
    renderOauthButton(Boolean(pageState.oauthNonce));

    if (!linked) return;

    const profile = pageState.linkProfile || {};
    const username = profile.discordUsername || (profile.discordUserId ? `Discord user ${profile.discordUserId}` : "Discord linked");
    setText($("rt-discord-name"), username);
    renderDiscordAvatar(profile);
    const metaParts = [];
    if (profile.discordUserId) metaParts.push(`Discord ID ${profile.discordUserId}`);
    if (pageState.linkStatus && pageState.linkStatus.linkedAt) metaParts.push(`linked ${timeAgo(pageState.linkStatus.linkedAt)}`);
    setText($("rt-discord-meta"), metaParts.length ? metaParts.join(" · ") : "Connected via Discord OAuth");

    // Pending name restore banner.
    const pending = pageState.pendingRestore;
    const banner = $("rt-pending-restore");
    if (banner) {
      const hasPending = Boolean(pending && typeof pending.originalName === "string" && pending.originalName.trim());
      banner.hidden = !hasPending;
      if (hasPending) {
        setText(
          $("rt-pending-restore-text"),
          `Your RollerCoin display name may still be the temporary verification code. Original name to restore: "${pending.originalName}".${
            pending.lastError ? ` Last error: ${pending.lastError}` : ""
          }`
        );
        const btn = $("rt-restore-now");
        if (btn) {
          btn.disabled = restoreInFlight;
          btn.textContent = restoreInFlight ? "Restoring…" : "Restore name now";
        }
      }
    }

    const verifySection = $("rt-verify-section");
    if (verifySection) verifySection.hidden = verified;

    const verifiedBlock = $("rt-verified-profile");
    if (verifiedBlock) verifiedBlock.hidden = !verified;
    if (verified) {
      const name = profile.displayName || profile.rollercoinName || "RollerCoin profile";
      setText($("rt-profile-name"), name);
      const avatar = $("rt-profile-avatar");
      const avatarUrl = safeHttpUrl(profile.avatarUrl);
      if (avatar) {
        if (avatarUrl) {
          if (avatar.src !== avatarUrl) avatar.src = avatarUrl;
          avatar.alt = `${name} avatar`;
          avatar.hidden = false;
          avatar.addEventListener("error", () => {
            avatar.hidden = true;
          }, { once: true });
        } else {
          avatar.hidden = true;
        }
      }
      const league = $("rt-profile-league");
      if (league) {
        league.textContent = "";
        const leagueImg = safeHttpUrl(profile.leagueImageUrl);
        if (leagueImg) {
          const img = h("img", { src: leagueImg, alt: "" });
          img.addEventListener("error", () => img.remove(), { once: true });
          league.appendChild(img);
        }
        league.append(document.createTextNode(profile.leagueTitle ? `League: ${profile.leagueTitle}` : "League: —"));
      }
      const idParts = [];
      if (profile.profileCode) idParts.push(`Profile code: ${profile.profileCode}`);
      if (profile.rollercoinUserId) idParts.push(`User ID: ${profile.rollercoinUserId}`);
      setText($("rt-profile-ids"), idParts.join(" · ") || "Verified RollerCoin profile");
    }

    renderVerifyBusy();
  }

  function renderOauthButton(busy) {
    const btn = $("rt-connect-discord");
    if (!btn) return;
    btn.disabled = busy;
    btn.textContent = busy ? "Waiting for Discord…" : "Connect Discord";
  }

  function renderVerifyBusy() {
    const btn = $("rt-verify-submit");
    if (!btn) return;
    btn.disabled = pageState.verifying;
    btn.textContent = pageState.verifying ? "Connecting…" : "Connect RollerCoin account";
  }

  function setOauthStatus(text, kind) {
    setStatus($("rt-oauth-status"), text, kind);
  }

  function setVerifyStatus(text, kind) {
    setStatus($("rt-verify-status"), text, kind);
  }

  /* --------------------------- Account: actions ------------------------- */

  async function connectDiscord() {
    if (pageState.oauthNonce) return;
    const nonce = randomState();
    pageState.oauthNonce = nonce;
    renderOauthButton(true);
    setOauthStatus("Opening Discord…", "info");
    const url = `${core.normalizeApiBase(pageState.apiBase)}/api/extension/auth/discord/start?state=${encodeURIComponent(nonce)}`;
    let opened;
    try {
      opened = await api.openTab(url);
    } catch (error) {
      opened = { ok: false, error: String((error && error.message) || error) };
    }
    if (unmounted || pageState.oauthNonce !== nonce) return;
    if (!opened || !opened.ok) {
      pageState.oauthNonce = null;
      renderOauthButton(false);
      setOauthStatus(`Could not open Discord: ${(opened && opened.error) || "unknown error"}`, "error");
      return;
    }
    setOauthStatus("Waiting for Discord authorization… Finish in the new tab; this page updates automatically.", "info");
    pollOAuth(nonce, Date.now() + OAUTH_TIMEOUT_MS);
  }

  function pollOAuth(nonce, deadline) {
    if (oauthTimer) {
      clearTimeout(oauthTimer);
      oauthTimer = null;
    }
    const tick = async () => {
      oauthTimer = null;
      if (unmounted || pageState.oauthNonce !== nonce) return;
      if (Date.now() > deadline) {
        pageState.oauthNonce = null;
        renderOauthButton(false);
        setOauthStatus("Discord login timed out. Click Connect Discord to try again.", "error");
        return;
      }
      const res = await api.api(`/api/extension/auth/discord/poll?state=${encodeURIComponent(nonce)}`);
      if (unmounted || pageState.oauthNonce !== nonce) return;
      const data = res && res.data && typeof res.data === "object" ? res.data : {};
      if (res.ok && (data.status === "authorized" || (typeof data.token === "string" && data.token))) {
        if (typeof data.token !== "string" || !data.token) {
          pageState.oauthNonce = null;
          renderOauthButton(false);
          setOauthStatus("Discord authorized but the server returned no link token. Please try again.", "error");
          return;
        }
        pageState.oauthNonce = null;
        await completeDiscordLink(data);
        return;
      }
      if (res.status === 400 || res.status === 401 || res.status === 403) {
        pageState.oauthNonce = null;
        renderOauthButton(false);
        setOauthStatus(`Discord link failed: ${res.error || "request rejected"}`, "error");
        return;
      }
      if (!res.ok && res.error) {
        setOauthStatus(`Waiting for the API at ${pageState.apiBase}… (${res.error})`, "info");
      } else {
        setOauthStatus("Waiting for Discord authorization… Finish in the new tab; this page updates automatically.", "info");
      }
      oauthTimer = setTimeout(tick, OAUTH_POLL_MS);
    };
    tick();
  }

  async function completeDiscordLink(data) {
    // Never log or render `data.token`.
    pageState.linkToken = data.token;
    mergeProfileFields(discordProfileFromPayload(data));
    pageState.linkStatus = { ...(pageState.linkStatus || {}), discordConnected: true, linkedAt: Date.now() };
    try {
      await api.storageSet({
        linkToken: pageState.linkToken,
        linkProfile: pageState.linkProfile,
        linkStatus: pageState.linkStatus,
      });
    } catch (error) {
      setOauthStatus(`Could not save the link locally: ${String((error && error.message) || error)}`, "error");
      renderOauthButton(false);
      return;
    }
    renderOauthButton(false);
    setOauthStatus("Discord connected. Fetching your Rollergods status…", "info");
    renderAccount();
    await fetchMe();
    if (unmounted) return;
    setOauthStatus("Discord connected. Verify your RollerCoin account below to finish linking.", "ok");
  }

  async function startVerification() {
    if (pageState.verifying) return;
    if (!pageState.linkToken) {
      setVerifyStatus("Connect Discord first.", "error");
      return;
    }
    if (!session) {
      setVerifyStatus("RollerCoin session helper is unavailable. Reload a RollerCoin page and try again.", "error");
      return;
    }
    let identity;
    try {
      identity = await session.fetchMyProfile();
    } catch (error) {
      setVerifyStatus(
        `Could not read your RollerCoin profile automatically: ${String((error && error.message) || error)}. Make sure you are logged in to RollerCoin and reload the page.`,
        "error"
      );
      return;
    }
    const code = identity.profileCode;
    const userId = identity.rollercoinUserId;
    const originalName = identity.fullName;
    if (!code || !userId || !originalName) {
      setVerifyStatus("Could not read your RollerCoin profile automatically. Make sure you are logged in and try again.", "error");
      return;
    }

    pageState.verifying = true;
    renderVerifyBusy();
    let verifyError = null;
    let confirmData = null;
    let restoreResult = { ok: false, error: "not attempted" };

    try {
      setVerifyStatus("Requesting a one-time verification code…", "info");
      const start = await api.api("/api/extension/verify/start", {
        method: "POST",
        auth: true,
        body: { rollercoinUserId: userId, profileCode: code, originalName },
      });
      const verificationCode = start.ok && start.data ? start.data.code : null;
      if (!verificationCode) throw new Error(start.error || "Verification could not be started");
      const codeText = String(verificationCode);

      // Save the original name locally before touching RollerCoin.
      const pending = { originalName, at: Date.now(), attempts: 0 };
      pageState.pendingRestore = pending;
      await api.storageSet({ rtOriginalName: originalName, rtPendingRestore: pending });

      setVerifyStatus("Temporarily changing your RollerCoin display name to the verification code…", "info");
      const change = await session.changeFullName(codeText);
      if (!change.ok) throw new Error(`RollerCoin name change failed: ${change.error || "unknown error"}`);

      setVerifyStatus("Name changed. Confirming verification with the server…", "info");
      const confirm = await api.api("/api/extension/verify/confirm", { method: "POST", auth: true, body: {} });
      if (!confirm.ok || !confirm.data) throw new Error(confirm.error || "Verification confirm failed");
      confirmData = confirm.data;
      const norm = normalizeMe(confirmData);
      mergeProfileFields(norm.profile);
      pageState.linkStatus = {
        ...(pageState.linkStatus || {}),
        verified: norm.verified !== null ? norm.verified : true,
        verifiedAt: Date.now(),
      };
      if (confirmData.restore === false) {
        pageState.linkStatus.serverRestoreFalse = true;
      }
    } catch (error) {
      verifyError = String((error && error.message) || error || "Verification failed");
    } finally {
      // ALWAYS restore the original name, even when start/change/confirm failed.
      setVerifyStatus("Restoring your original RollerCoin display name…", "info");
      try {
        restoreResult = await session.restoreFullNameWithRetry(originalName, { attempts: 3, delays: [0, 800, 2200] });
      } catch (error) {
        restoreResult = { ok: false, error: String((error && error.message) || error) };
      }
      if (restoreResult.ok) {
        pageState.pendingRestore = null;
        pageState.lastRestore = { ok: true, at: Date.now(), originalName };
        await api.storageRemove("rtPendingRestore").catch(() => {});
        await api.storageSet({ rtLastRestore: pageState.lastRestore }).catch(() => {});
      } else {
        const pending = {
          originalName,
          at: Date.now(),
          attempts: 1,
          lastAttemptAt: Date.now(),
          lastError: restoreResult.error || "restore failed",
        };
        pageState.pendingRestore = pending;
        await api.storageSet({ rtPendingRestore: pending }).catch(() => {});
      }
      pageState.verifying = false;
    }

    renderAccount();
    if (verifyError) {
      setVerifyStatus(
        `Verification failed: ${verifyError}. ${
          restoreResult.ok ? "Your original RollerCoin name was restored." : "Automatic name restore failed — use “Restore name now”."
        }`,
        "error"
      );
      if (confirmData) await persistLinkState();
      return;
    }
    if (!restoreResult.ok) {
      setVerifyStatus(
        `Verification succeeded, but restoring your RollerCoin name failed (${restoreResult.error || "unknown error"}). Use “Restore name now” above.`,
        "error"
      );
      await persistLinkState();
      return;
    }
    const note =
      confirmData && confirmData.restore === false
        ? " (The server reported restore:false; your name was still restored locally.)"
        : "";
    setVerifyStatus(`Verified! Your original RollerCoin name was restored.${note}`, "ok");
    await persistLinkState();
    await fetchMe();
  }

  async function restorePendingNow() {
    if (restoreInFlight) return;
    const pending = pageState.pendingRestore;
    if (!pending || typeof pending.originalName !== "string" || !pending.originalName.trim()) return;
    if (!session) {
      setVerifyStatus("RollerCoin session helpers are unavailable.", "error");
      return;
    }
    restoreInFlight = true;
    renderAccount();
    try {
      const result = await session.restoreFullNameWithRetry(pending.originalName, { attempts: 3, delays: [0, 800, 2200] });
      if (result.ok) {
        pageState.pendingRestore = null;
        pageState.lastRestore = { ok: true, at: Date.now(), originalName: pending.originalName };
        await api.storageRemove("rtPendingRestore").catch(() => {});
        await api.storageSet({ rtLastRestore: pageState.lastRestore }).catch(() => {});
        setVerifyStatus("Your original RollerCoin display name was restored.", "ok");
      } else {
        const next = {
          ...pending,
          attempts: (Number(pending.attempts) || 0) + 1,
          lastAttemptAt: Date.now(),
          lastError: result.error || "restore failed",
        };
        pageState.pendingRestore = next;
        await api.storageSet({ rtPendingRestore: next }).catch(() => {});
        setVerifyStatus(`Restore failed: ${result.error || "unknown error"}`, "error");
      }
    } finally {
      restoreInFlight = false;
      renderAccount();
    }
  }

  async function disconnect() {
    if (!pageState.linkToken) return;
    pageState.oauthNonce = null;
    if (oauthTimer) {
      clearTimeout(oauthTimer);
      oauthTimer = null;
    }
    pageState.linkToken = "";
    pageState.linkProfile = {};
    pageState.linkStatus = {};
    try {
      await api.storageRemove(["linkToken", "linkProfile", "linkStatus"]);
    } catch (_error) {
      /* ignore */
    }
    renderOauthButton(false);
    setOauthStatus("Disconnected. The local link token was removed from this browser.", "info");
    renderAccount();
  }

  /* ------------------------------ Sidebar ------------------------------- */

  function sidebarKeysFromDom(items) {
    return items.map((item) => item.key);
  }

  async function persistSidebarOrder(moveKey, targetKey, placeAfter) {
    if (!contentApi) return;
    const items = contentApi.getSidebarItems();
    const keys = sidebarKeysFromDom(items).filter((key) => key !== moveKey);
    let index = keys.indexOf(targetKey);
    if (index === -1) {
      keys.push(moveKey);
    } else {
      if (placeAfter) index += 1;
      keys.splice(index, 0, moveKey);
    }
    await contentApi.setSidebarOrder(keys);
    renderSidebar();
    setStatus($("rt-sidebar-status"), "Layout saved and applied to the RollerCoin sidebar.", "ok");
  }

  async function moveSidebarItem(key, direction) {
    if (!contentApi) return;
    const items = contentApi.getSidebarItems();
    const keys = sidebarKeysFromDom(items);
    const index = keys.indexOf(key);
    const target = index + direction;
    if (index === -1 || target < 0 || target >= keys.length) return;
    [keys[index], keys[target]] = [keys[target], keys[index]];
    await contentApi.setSidebarOrder(keys);
    renderSidebar();
    setStatus($("rt-sidebar-status"), "Layout saved and applied to the RollerCoin sidebar.", "ok");
  }

  function clearDragClasses() {
    if (!root) return;
    for (const el of root.querySelectorAll(".rt-sidebar-item")) {
      el.classList.remove("is-dragging", "drag-over-top", "drag-over-bottom");
    }
  }

  function renderSidebar() {
    if (!root) return;
    const list = $("rt-sidebar-list");
    const empty = $("rt-sidebar-empty");
    if (!list) return;
    let items = [];
    if (contentApi) {
      try {
        items = contentApi.getSidebarItems();
      } catch (_error) {
        items = [];
      }
    }
    const hiddenCount = items.filter((item) => item.hidden).length;
    setText($("rt-sidebar-pill"), items.length ? `${items.length} items · ${hiddenCount} hidden` : "No items");
    if (empty) empty.hidden = items.length > 0;
    list.textContent = "";
    if (items.length === 0) return;

    items.forEach((item, index) => {
      const li = h("li", {
        class: `rt-sidebar-item${item.hidden ? " is-hidden" : ""}${item.isRollertools ? " is-rollertools" : ""}`,
        draggable: "true",
        "data-key": item.key,
      });

      const handle = h("span", { class: "rt-sidebar-handle", "aria-hidden": "true", title: "Drag to reorder", text: "⋮⋮" });

      const iconWrap = h("span", { class: "rt-sidebar-icon" });
      const iconSrc = item.icon && (item.icon.startsWith("http") || item.icon.includes("://") || item.icon.startsWith("/")) ? item.icon : "";
      if (iconSrc) {
        const img = h("img", { src: iconSrc, alt: "" });
        img.addEventListener("error", () => img.remove(), { once: true });
        iconWrap.appendChild(img);
      }

      const label = h("span", { class: "rt-sidebar-label" });
      label.append(document.createTextNode(item.label));
      if (item.isRollertools) label.appendChild(h("small", { text: "always visible" }));

      const controls = h("span", { class: "rt-sidebar-controls" });
      const toggle = h("input", { type: "checkbox", checked: !item.hidden, disabled: item.isRollertools, "aria-label": `Show ${item.label}` });
      toggle.addEventListener("change", async () => {
        if (!contentApi) return;
        await contentApi.setSidebarItemHidden(item.key, !toggle.checked);
        renderSidebar();
        setStatus($("rt-sidebar-status"), `${item.label} ${toggle.checked ? "shown" : "hidden"}.`, "ok");
      });
      const toggleLabel = h("label", { class: "rt-check", title: item.isRollertools ? "Rollertools is always visible" : `Show or hide ${item.label}` }, toggle, "Show");

      const up = h("button", { type: "button", class: "rt-icon-btn", title: `Move ${item.label} up`, "aria-label": `Move ${item.label} up`, text: "↑" });
      up.disabled = index === 0;
      up.addEventListener("click", () => moveSidebarItem(item.key, -1));
      const down = h("button", { type: "button", class: "rt-icon-btn", title: `Move ${item.label} down`, "aria-label": `Move ${item.label} down`, text: "↓" });
      down.disabled = index === items.length - 1;
      down.addEventListener("click", () => moveSidebarItem(item.key, 1));
      controls.append(toggleLabel, up, down);

      li.addEventListener("dragstart", (event) => {
        sidebarDragKey = item.key;
        li.classList.add("is-dragging");
        try {
          event.dataTransfer.effectAllowed = "move";
          event.dataTransfer.setData("text/plain", item.key);
        } catch (_error) {
          /* ignore */
        }
      });
      li.addEventListener("dragend", () => {
        sidebarDragKey = null;
        clearDragClasses();
      });
      li.addEventListener("dragover", (event) => {
        if (!sidebarDragKey || sidebarDragKey === item.key) return;
        event.preventDefault();
        try {
          event.dataTransfer.dropEffect = "move";
        } catch (_error) {
          /* ignore */
        }
        const rect = li.getBoundingClientRect();
        const after = event.clientY > rect.top + rect.height / 2;
        for (const other of list.querySelectorAll(".rt-sidebar-item")) {
          if (other !== li) other.classList.remove("drag-over-top", "drag-over-bottom");
        }
        li.classList.toggle("drag-over-bottom", after);
        li.classList.toggle("drag-over-top", !after);
      });
      li.addEventListener("dragleave", () => {
        li.classList.remove("drag-over-top", "drag-over-bottom");
      });
      li.addEventListener("drop", (event) => {
        event.preventDefault();
        if (!sidebarDragKey || sidebarDragKey === item.key) return;
        const rect = li.getBoundingClientRect();
        const after = event.clientY > rect.top + rect.height / 2;
        const moveKey = sidebarDragKey;
        sidebarDragKey = null;
        clearDragClasses();
        persistSidebarOrder(moveKey, item.key, after);
      });

      li.append(handle, iconWrap, label, controls);
      list.appendChild(li);
    });
  }

  /* ------------------------------ Settings ------------------------------ */

  function syncApiInput(force) {
    const input = $("rt-api-base");
    if (!input) return;
    if (force || document.activeElement !== input) input.value = pageState.apiBase;
  }

  function renderCatalogStatus() {
    const el = $("rt-catalog-status");
    if (!el || !catalog) return;
    const s = catalog.getState();
    let text;
    if (!s.loaded && !s.error) text = s.refreshing ? "Loading catalog…" : "No catalog cached yet — loading…";
    else if (s.loaded) {
      const version = s.version !== null && s.version !== undefined ? `v${s.version}` : "version unknown";
      const parts = [
        `${s.count} items`,
        version,
        s.source === "cache" ? "IndexedDB cache" : "fresh from server",
        `updated ${timeAgo(s.fetchedAt)}`,
      ];
      if (s.error) parts.push(`refresh failed: ${s.error}`);
      if (s.refreshing) parts.push("refreshing…");
      text = parts.join(" · ");
    } else {
      text = `Not available: ${s.error || "unknown error"}`;
    }
    setText(el, text);
    const btn = $("rt-catalog-refresh");
    if (btn) {
      const cooldownSec = cooldownSeconds(lastCatalogRefreshAt, CATALOG_REFRESH_COOLDOWN_MS);
      btn.disabled = Boolean(s.refreshing) || cooldownSec > 0;
      btn.textContent = s.refreshing
        ? "Refreshing…"
        : cooldownSec > 0
          ? `Refresh catalog (${cooldownSec}s)`
          : "Refresh catalog";
    }
  }

  function cooldownSeconds(lastAt, cooldownMs) {
    if (!lastAt) return 0;
    const remaining = lastAt + cooldownMs - Date.now();
    return remaining > 0 ? Math.ceil(remaining / 1000) : 0;
  }

  function renderApiTestButton() {
    const btn = $("rt-api-test");
    if (!btn) return;
    const cooldownSec = cooldownSeconds(lastApiTestAt, API_TEST_COOLDOWN_MS);
    btn.disabled = cooldownSec > 0;
    btn.textContent = cooldownSec > 0 ? `Test connection (${cooldownSec}s)` : "Test connection";
  }

  function renderMarketStatus() {
    const el = $("rt-market-status");
    if (!el || !market) return;
    const s = market.getStatus();
    let text;
    switch (s.status) {
      case "connected":
        text = `Connected · ${s.bookCount} order book${s.bookCount === 1 ? "" : "s"} in memory · last update ${timeAgo(s.lastMessageAt)}`;
        break;
      case "connecting":
        text = "Connecting to the local RollerCoin live feed…";
        break;
      case "reconnecting":
        text = `${s.detail || "Reconnecting to the local RollerCoin live feed…"} · ${s.bookCount} order books cached in memory`;
        break;
      case "no-token":
        text = "Not connected: log in to RollerCoin in this browser to receive live best asks.";
        break;
      case "auth-error":
        text = `RollerCoin session refresh failed: ${s.detail || "unknown error"}`;
        break;
      case "stopped":
        text = "Live feed stopped.";
        break;
      default:
        text = `Idle · ${s.bookCount} order books in memory`;
    }
    setText(el, text);
  }

  async function testConnection({ quiet = false } = {}) {
    const statusEl = $("rt-api-status");
    const pill = $("rt-api-pill");
    if (!quiet) setStatus(statusEl, `Testing ${pageState.apiBase}…`, "info");
    setText(pill, "Checking…");
    const res = await api.api("/health", { timeoutMs: 8000 });
    if (unmounted) return false;
    if (res.ok && res.data) {
      const collector = res.data.collector;
      const collectorText = collector && typeof collector === "object" ? (collector.connected ? "collector connected" : "collector offline") : "collector status unknown";
      setText(pill, "API connected");
      if (!quiet) setStatus(statusEl, `Connected to ${pageState.apiBase} ✓ (${collectorText}).`, "ok");
      return true;
    }
    setText(pill, "API unreachable");
    if (!quiet) setStatus(statusEl, `Could not reach ${pageState.apiBase}: ${res.error || `HTTP ${res.status || "?"}`}`, "error");
    return false;
  }

  async function saveApiBase() {
    const input = $("rt-api-base");
    const statusEl = $("rt-api-status");
    const raw = input ? input.value : "";
    if (!core.isValidApiBase(raw)) {
      setStatus(statusEl, "Enter a valid http(s) URL, e.g. https://55efe773.sslip.io", "error");
      return;
    }
    const normalized = core.normalizeApiBase(raw);
    try {
      await api.setApiBase(normalized);
    } catch (error) {
      setStatus(statusEl, `Could not save the API base: ${String((error && error.message) || error)}`, "error");
      return;
    }
    pageState.apiBase = normalized;
    if (input) input.value = normalized;
    setStatus(statusEl, `Saved. Testing ${normalized} and refreshing data…`, "info");
    const connected = await testConnection({ quiet: true });
    if (unmounted) return;
    if (catalog) {
      lastCatalogRefreshAt = Date.now();
      catalog.refresh({ force: true }).catch(() => {});
      renderCatalogStatus();
    }
    if (pageState.linkToken) fetchMe();
    if (connected) {
      setStatus(statusEl, `Saved. Connected to ${normalized} ✓.`, "ok");
    } else {
      setStatus(
        statusEl,
        `Saved API base ${normalized}, but the connection test failed. Check the URL and that the API is running.`,
        "error"
      );
    }
  }

  async function resetApiBase() {
    const input = $("rt-api-base");
    const statusEl = $("rt-api-status");
    const normalized = core.DEFAULT_API_BASE;
    try {
      await api.setApiBase(normalized);
    } catch (error) {
      setStatus(statusEl, `Could not reset the API base: ${String((error && error.message) || error)}`, "error");
      return;
    }
    pageState.apiBase = normalized;
    if (input) input.value = normalized;
    setStatus(statusEl, `Reset to ${normalized}. Testing connection…`, "info");
    const connected = await testConnection({ quiet: true });
    if (unmounted) return;
    if (catalog) {
      lastCatalogRefreshAt = Date.now();
      catalog.refresh({ force: true }).catch(() => {});
      renderCatalogStatus();
    }
    if (pageState.linkToken) fetchMe();
    if (connected) {
      setStatus(statusEl, `API base reset to ${normalized} ✓.`, "ok");
    } else {
      setStatus(
        statusEl,
        `API base reset to ${normalized}, but the connection test failed. Check that the API is running.`,
        "error"
      );
    }
  }

  /* ------------------------------ Storage ------------------------------- */

  function normalizeMarketSettings(raw) {
    const src = raw && typeof raw === "object" ? raw : {};
    const next = {};
    for (const [key, fallback] of Object.entries(MARKET_SETTINGS_DEFAULTS)) {
      next[key] = typeof src[key] === "boolean" ? src[key] : fallback;
    }
    return next;
  }

  const MARKET_SETTING_INPUTS = [
    ["rt-market-live-price", "livePriceUpdates"],
    ["rt-market-ratio-badges", "ratioBadges"],
    ["rt-market-server-sort", "serverSort"],
    ["rt-market-live-items", "liveItemUpdates"],
  ];

  function renderMarketSettings() {
    for (const [id, key] of MARKET_SETTING_INPUTS) {
      const input = $(id);
      if (input) input.checked = Boolean(pageState.marketSettings[key]);
    }
  }

  async function updateMarketSetting(key, value) {
    if (!(key in MARKET_SETTINGS_DEFAULTS)) return;
    const previous = pageState.marketSettings;
    const next = normalizeMarketSettings({ ...previous, [key]: Boolean(value) });
    pageState.marketSettings = next;
    const statusEl = $("rt-market-settings-status");
    try {
      await api.storageSet({ marketSettings: next });
      if (unmounted) return;
      setStatus(statusEl, "Saved. Changes apply live on RollerCoin pages.", "ok");
    } catch (error) {
      if (unmounted) return;
      pageState.marketSettings = normalizeMarketSettings(previous);
      renderMarketSettings();
      setStatus(statusEl, `Could not save market settings: ${String((error && error.message) || error)}`, "error");
    }
  }

  function normalizeInterfaceSettings(raw) {
    const src = raw && typeof raw === "object" ? raw : {};
    const next = {};
    for (const [key, fallback] of Object.entries(INTERFACE_SETTINGS_DEFAULTS)) {
      next[key] = typeof src[key] === "boolean" ? src[key] : fallback;
    }
    return next;
  }

  const INTERFACE_SETTING_INPUTS = [
    ["rt-interface-reward-power", "rewardPowerFormatting"],
  ];

  function renderInterfaceSettings() {
    for (const [id, key] of INTERFACE_SETTING_INPUTS) {
      const input = $(id);
      if (input) input.checked = Boolean(pageState.interfaceSettings[key]);
    }
  }

  async function updateInterfaceSetting(key, value) {
    if (!(key in INTERFACE_SETTINGS_DEFAULTS)) return;
    const previous = pageState.interfaceSettings;
    const next = normalizeInterfaceSettings({ ...previous, [key]: Boolean(value) });
    pageState.interfaceSettings = next;
    const statusEl = $("rt-interface-settings-status");
    try {
      await api.storageSet({ interfaceSettings: next });
      if (unmounted) return;
      setStatus(statusEl, "Saved. Changes apply live on RollerCoin pages.", "ok");
    } catch (error) {
      if (unmounted) return;
      pageState.interfaceSettings = normalizeInterfaceSettings(previous);
      renderInterfaceSettings();
      setStatus(statusEl, `Could not save interface settings: ${String((error && error.message) || error)}`, "error");
    }
  }

  async function loadStoredState() {
    let stored = {};
    try {
      stored = await api.storageGet([
        "apiBase",
        "marketSettings",
        "interfaceSettings",
        "linkToken",
        "linkProfile",
        "linkStatus",
        "rtPendingRestore",
        "rtLastRestore",
      ]);
    } catch (_error) {
      stored = {};
    }
    if (unmounted) return;
    pageState.apiBase = core.normalizeApiBase(stored.apiBase);
    pageState.marketSettings = normalizeMarketSettings(stored.marketSettings);
    pageState.interfaceSettings = normalizeInterfaceSettings(stored.interfaceSettings);
    pageState.linkToken = typeof stored.linkToken === "string" ? stored.linkToken : "";
    pageState.linkProfile = stored.linkProfile && typeof stored.linkProfile === "object" ? stored.linkProfile : {};
    pageState.linkStatus = stored.linkStatus && typeof stored.linkStatus === "object" ? stored.linkStatus : {};
    pageState.pendingRestore = stored.rtPendingRestore || null;
    pageState.lastRestore = stored.rtLastRestore || null;
    syncApiInput(true);
    renderAccount();
    renderSettings();
    if (pageState.linkToken) fetchMe();
  }

  function handleStorageChange(changes) {
    let accountDirty = false;
    if (changes.linkToken) {
      pageState.linkToken = typeof changes.linkToken.newValue === "string" ? changes.linkToken.newValue : "";
      accountDirty = true;
    }
    if (changes.linkProfile) {
      pageState.linkProfile = changes.linkProfile.newValue && typeof changes.linkProfile.newValue === "object" ? changes.linkProfile.newValue : {};
      accountDirty = true;
    }
    if (changes.linkStatus) {
      pageState.linkStatus = changes.linkStatus.newValue && typeof changes.linkStatus.newValue === "object" ? changes.linkStatus.newValue : {};
      accountDirty = true;
    }
    if (changes.rtPendingRestore) {
      pageState.pendingRestore = changes.rtPendingRestore.newValue || null;
      accountDirty = true;
    }
    if (changes.rtLastRestore) {
      pageState.lastRestore = changes.rtLastRestore.newValue || null;
      accountDirty = true;
    }
    if (changes.apiBase) {
      pageState.apiBase = core.normalizeApiBase(changes.apiBase.newValue);
      syncApiInput(false);
    }
    if (changes.marketSettings) {
      pageState.marketSettings = normalizeMarketSettings(changes.marketSettings.newValue);
      renderMarketSettings();
    }
    if (changes.interfaceSettings) {
      pageState.interfaceSettings = normalizeInterfaceSettings(changes.interfaceSettings.newValue);
      renderInterfaceSettings();
    }
    if (accountDirty) renderAccount();
  }

  function renderSettings() {
    syncApiInput(false);
    renderMarketSettings();
    renderInterfaceSettings();
    renderCatalogStatus();
    renderMarketStatus();
    renderApiTestButton();
  }

  /* ------------------------------- Wiring ------------------------------- */

  function bindEvents() {
    for (const button of root.querySelectorAll(".rt-tab")) {
      button.addEventListener("click", () => activateTab(button.getAttribute("data-rt-tab")));
    }
    const tabBar = root.querySelector(".rt-tabs");
    if (tabBar) tabBar.addEventListener("keydown", handleTabKeydown);

    const connectBtn = $("rt-connect-discord");
    if (connectBtn) connectBtn.addEventListener("click", connectDiscord);
    const verifyForm = $("rt-verify-form");
    if (verifyForm) {
      verifyForm.addEventListener("submit", (event) => {
        event.preventDefault();
        startVerification();
      });
    }
    const restoreBtn = $("rt-restore-now");
    if (restoreBtn) restoreBtn.addEventListener("click", restorePendingNow);
    const refreshMe = $("rt-refresh-me");
    if (refreshMe) {
      refreshMe.addEventListener("click", async () => {
        refreshMe.disabled = true;
        try {
          await fetchMe();
        } finally {
          if (!unmounted) refreshMe.disabled = false;
        }
      });
    }
    const disconnectBtn = $("rt-disconnect");
    if (disconnectBtn) disconnectBtn.addEventListener("click", disconnect);

    const sidebarReset = $("rt-sidebar-reset");
    if (sidebarReset) {
      sidebarReset.addEventListener("click", async () => {
        if (!contentApi) return;
        await contentApi.resetSidebar();
        renderSidebar();
        setStatus($("rt-sidebar-status"), "Sidebar layout reset to RollerCoin defaults.", "ok");
      });
    }
    const sidebarRefresh = $("rt-sidebar-refresh");
    if (sidebarRefresh) {
      sidebarRefresh.addEventListener("click", () => {
        if (contentApi) contentApi.refreshSidebar();
        renderSidebar();
        setStatus($("rt-sidebar-status"), "Sidebar list reloaded from the page.", "info");
      });
    }

    const apiForm = $("rt-api-form");
    if (apiForm) {
      apiForm.addEventListener("submit", (event) => {
        event.preventDefault();
        saveApiBase();
      });
    }
    const apiReset = $("rt-api-reset");
    if (apiReset) apiReset.addEventListener("click", () => resetApiBase());
    const apiTest = $("rt-api-test");
    if (apiTest) {
      apiTest.addEventListener("click", async () => {
        if (cooldownSeconds(lastApiTestAt, API_TEST_COOLDOWN_MS) > 0) return;
        lastApiTestAt = Date.now();
        renderApiTestButton();
        try {
          await testConnection();
        } finally {
          if (!unmounted) renderApiTestButton();
        }
      });
    }
    const openOptions = $("rt-open-options");
    if (openOptions) {
      openOptions.addEventListener("click", () => {
        try {
          api.openTab(api.runtime.getURL("options.html"));
        } catch (_error) {
          /* ignore */
        }
      });
    }
    for (const [id, key] of MARKET_SETTING_INPUTS) {
      const input = $(id);
      if (!input) continue;
      input.addEventListener("change", () => updateMarketSetting(key, input.checked));
    }
    for (const [id, key] of INTERFACE_SETTING_INPUTS) {
      const input = $(id);
      if (!input) continue;
      input.addEventListener("change", () => updateInterfaceSetting(key, input.checked));
    }
    const catalogRefresh = $("rt-catalog-refresh");
    if (catalogRefresh) {
      catalogRefresh.addEventListener("click", () => {
        if (cooldownSeconds(lastCatalogRefreshAt, CATALOG_REFRESH_COOLDOWN_MS) > 0) return;
        lastCatalogRefreshAt = Date.now();
        if (catalog) catalog.refresh({ force: true }).catch(() => {});
        renderCatalogStatus();
      });
    }
    const marketReconnect = $("rt-market-reconnect");
    if (marketReconnect) {
      marketReconnect.addEventListener("click", () => {
        if (market) market.reconnectNow();
        renderMarketStatus();
      });
    }
  }

  /* ------------------------------- Mount -------------------------------- */

  function mount(rootEl) {
    root = rootEl;
    unmounted = false;
    contentApi = globalThis.RollertoolsContent || null;
    bindEvents();
    syncApiInput(true);
    renderAccount();
    renderSettings();
    renderSidebar();

    if (catalog) {
      const unsub = catalog.subscribe(renderCatalogStatus);
      if (typeof unsub === "function") cleanups.push(unsub);
      catalog.load().catch(() => {});
    }
    if (market) {
      const unsub = market.subscribe(() => {
        if (!unmounted) renderMarketStatus();
      });
      if (typeof unsub === "function") cleanups.push(unsub);
    }
    cleanups.push(api.onStorageChanged(handleStorageChange));

    // Keep relative times ("34s ago") on the settings tab fresh.
    ageTimer = setInterval(() => {
      if (unmounted) return;
      if (root && root.querySelector('[data-rt-panel="settings"]') && !root.querySelector('[data-rt-panel="settings"]').hidden) {
        renderCatalogStatus();
        renderMarketStatus();
      }
    }, 15000);

    // Update button cooldown countdowns (API test 10s, catalog refresh 60s).
    if (cooldownTimer) clearInterval(cooldownTimer);
    cooldownTimer = setInterval(() => {
      if (unmounted) return;
      renderApiTestButton();
      if (lastCatalogRefreshAt && Date.now() <= lastCatalogRefreshAt + CATALOG_REFRESH_COOLDOWN_MS + 1000) {
        const btn = $("rt-catalog-refresh");
        if (btn && (btn.disabled || /Refresh catalog \(/.test(btn.textContent || ""))) renderCatalogStatus();
      }
    }, 500);

    loadStoredState().then(() => {
      if (unmounted || !root) return;
      renderSidebar();
    });

    return function unmount() {
      unmounted = true;
      pageState.oauthNonce = null;
      if (oauthTimer) {
        clearTimeout(oauthTimer);
        oauthTimer = null;
      }
      if (ageTimer) {
        clearInterval(ageTimer);
        ageTimer = null;
      }
      if (cooldownTimer) {
        clearInterval(cooldownTimer);
        cooldownTimer = null;
      }
      for (const fn of cleanups.splice(0)) {
        try {
          if (typeof fn === "function") fn();
        } catch (_error) {
          /* ignore */
        }
      }
      root = null;
    };
  }

  globalThis.RollertoolsPage = { mount };
})();
