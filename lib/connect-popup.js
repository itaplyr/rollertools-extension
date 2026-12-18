/*
 * RoliTools Discord connect popup.
 *
 * Shown once per browser tab session on RollerCoin pages when the extension
 * has no linked Discord account yet. Styled with RollerCoin's own modal /
 * button classes (plus minimal fallback CSS) so it looks like a native
 * RollerCoin popup. Clicking "Connect Discord" runs Discord OAuth and then
 * automatically verifies/links the logged-in RollerCoin profile.
 */
(function () {
  "use strict";

  const api = globalThis.RollertoolsApi;
  const verify = globalThis.RollertoolsVerify;
  const session = globalThis.RollertoolsSession;
  const core = globalThis.RollertoolsCore;
  if (!api || !core || !verify) return;

  const POPUP_ID = "rt-connect-popup";
  const DISMISS_KEY = "rtDiscordPopupDismissed";
  const OAUTH_POLL_MS = 2000;
  const OAUTH_TIMEOUT_MS = 5 * 60 * 1000;
  const SHOW_DELAY_MS = 1200;

  let popupRoot = null;
  let backdrop = null;
  let statusEl = null;
  let connectBtn = null;
  let connectBtnText = null;
  let closeTimer = null;
  let oauthTimer = null;
  let oauthNonce = null;
  let inFlight = false;
  let addedModalOpen = false;
  let active = false;

  function isRoliToolsRoute() {
    const path = location.pathname.replace(/\/+$/, "") || "";
    const hash = String(location.hash || "").toLowerCase();
    return path === "/game" && (hash === "#rollertools" || hash === "#rolitools");
  }

  function randomState() {
    const bytes = new Uint8Array(16);
    if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === "function") {
      globalThis.crypto.getRandomValues(bytes);
    } else {
      for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
    }
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }

  function setButton(label, disabled) {
    if (!connectBtn) return;
    connectBtn.disabled = Boolean(disabled);
    if (connectBtnText) connectBtnText.textContent = label;
  }

  function setStatus(text, kind) {
    if (!statusEl) return;
    const value = String(text || "");
    statusEl.textContent = value;
    statusEl.hidden = !value;
    statusEl.classList.toggle("is-ok", kind === "ok");
    statusEl.classList.toggle("is-error", kind === "error");
    statusEl.classList.toggle("is-info", kind === "info");
  }

  function clearTimers() {
    if (oauthTimer) {
      clearTimeout(oauthTimer);
      oauthTimer = null;
    }
    if (closeTimer) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
  }

  function closePopup({ dismissed = true } = {}) {
    const wasActive = active;
    active = false;
    clearTimers();
    oauthNonce = null;
    inFlight = false;
    if (dismissed) {
      try {
        sessionStorage.setItem(DISMISS_KEY, "1");
      } catch (_error) {
        /* ignore */
      }
    }
    if (popupRoot && popupRoot.parentNode) popupRoot.remove();
    if (backdrop && backdrop.parentNode) backdrop.remove();
    popupRoot = null;
    backdrop = null;
    statusEl = null;
    connectBtn = null;
    connectBtnText = null;
    if (wasActive && addedModalOpen) {
      try {
        document.body.classList.remove("modal-open");
      } catch (_error) {
        /* ignore */
      }
    }
    addedModalOpen = false;
  }

  function buildPopup() {
    const root = document.createElement("div");
    root.id = POPUP_ID;
    root.className = "modal fade show rt-connect-modal";
    root.setAttribute("role", "dialog");
    root.setAttribute("aria-modal", "true");
    root.setAttribute("aria-labelledby", "rt-connect-modal-title");
    root.style.display = "block";
    root.tabIndex = -1;

    const iconUrl = api.runtime && typeof api.runtime.getURL === "function"
      ? api.runtime.getURL("icons/icon-48.png")
      : "";

    root.innerHTML = `
      <div class="modal-dialog modal-dialog-centered" role="document">
        <div class="modal-content">
          <div class="modal-header rt-connect-modal__header">
            <h5 class="modal-title rt-connect-modal__title" id="rt-connect-modal-title">
              <img class="rt-connect-modal__logo" alt="" src="${iconUrl}">
              <span>Connect Rollertools</span>
            </h5>
            <button type="button" class="close-menu-btn btn-default rt-connect-modal__close" aria-label="Close">
              <span aria-hidden="true">×</span>
            </button>
          </div>
          <div class="modal-body rt-connect-modal__body">
            <p class="rt-connect-modal__text">Connect your Discord account to unlock Rollertools features and link your RollerCoin account automatically.</p>
            <p class="rt-connect-modal__status" id="rt-connect-modal-status" hidden aria-live="polite"></p>
            <div class="rt-connect-modal__actions">
              <button type="button" class="roller-button default cyan rt-connect-modal__connect">
                <span class="shadow-3d"></span>
                <div class="roller-button-text-wrapper">
                  <span class="roller-button-text">Connect Discord</span>
                </div>
              </button>
            </div>
          </div>
        </div>
      </div>
    `;

    const bg = document.createElement("div");
    bg.className = "modal-backdrop fade show rt-connect-backdrop";

    const closeBtn = root.querySelector(".rt-connect-modal__close");
    const connect = root.querySelector(".rt-connect-modal__connect");
    const text = root.querySelector(".roller-button-text");

    closeBtn?.addEventListener("click", () => closePopup({ dismissed: true }));
    bg.addEventListener("click", () => closePopup({ dismissed: true }));
    root.addEventListener("click", (event) => {
      if (event.target === root) closePopup({ dismissed: true });
    });
    connect?.addEventListener("click", () => {
      if (inFlight) return;
      if (currentToken) {
        // Verification failed earlier; clicking now closes the popup.
        closePopup({ dismissed: true });
        return;
      }
      startConnect();
    });

    popupRoot = root;
    backdrop = bg;
    statusEl = root.querySelector("#rt-connect-modal-status");
    connectBtn = connect;
    connectBtnText = text;
  }

  let currentToken = "";

  function showPopup() {
    if (active || document.getElementById(POPUP_ID)) return;
    if (!document.body) return;
    active = true;
    buildPopup();
    addedModalOpen = !document.body.classList.contains("modal-open");
    if (addedModalOpen) document.body.classList.add("modal-open");
    document.body.appendChild(popupRoot);
    document.body.appendChild(backdrop);
  }

  async function storeLinkedProfile(data, profileOverride = null) {
    const profile = { ...(profileOverride || {}) };
    if (!profile.discordUserId && data.discordUserId) profile.discordUserId = String(data.discordUserId);
    if (!profile.discordUsername && data.discordUsername) profile.discordUsername = String(data.discordUsername);
    if (!profile.discordAvatarUrl && data.discordAvatarUrl) profile.discordAvatarUrl = String(data.discordAvatarUrl);
    const stored = await api.storageGet(["linkProfile", "linkStatus"]).catch(() => ({}));
    const existingProfile = stored && stored.linkProfile && typeof stored.linkProfile === "object" ? stored.linkProfile : {};
    const existingStatus = stored && stored.linkStatus && typeof stored.linkStatus === "object" ? stored.linkStatus : {};
    const mergedProfile = { ...existingProfile, ...profile };
    const mergedStatus = { ...existingStatus, discordConnected: true };
    return { mergedProfile, mergedStatus };
  }

  async function completeDiscordLink(data) {
    if (!data || typeof data.token !== "string" || !data.token) {
      throw new Error("Discord authorized but the server returned no link token.");
    }
    currentToken = data.token;
    setStatus("Discord connected. Verifying your RollerCoin account automatically…", "info");
    setButton("Verifying RollerCoin…", true);
    const { mergedProfile, mergedStatus } = await storeLinkedProfile(data);
    mergedStatus.linkedAt = Date.now();
    await api.storageSet({
      linkToken: currentToken,
      linkProfile: mergedProfile,
      linkStatus: mergedStatus,
    });

    const result = await verify.verifyRollerCoinAccount({
      api,
      session,
      onStatus: (text, kind) => {
        if (active && text) setStatus(text, kind);
      },
    });
    if (!active) return;

    if (result.confirmData && result.confirmData.profile) {
      const confirmProfile = result.confirmData.profile;
      const next = await storeLinkedProfile(data, confirmProfile);
      next.mergedStatus.verified = true;
      next.mergedStatus.verifiedAt = Date.now();
      if (result.confirmData.restore === false) next.mergedStatus.serverRestoreFalse = true;
      await api.storageSet({
        linkProfile: next.mergedProfile,
        linkStatus: next.mergedStatus,
      });
    }

    if (result.ok) {
      setStatus("Connected and verified! Your RollerCoin account is linked.", "ok");
      setButton("Connected", true);
      closeTimer = setTimeout(() => closePopup({ dismissed: false }), 1500);
      return;
    }
    if (result.precheckFailed) {
      // onStatus already displayed the precheck error.
      setButton("Close", false);
      return;
    }
    const restoreNote =
      result.restoreResult && result.restoreResult.ok
        ? "Your original RollerCoin name was restored."
        : "Automatic name restore failed — open Rollertools → Account to restore it.";
    setStatus(`Verification failed: ${result.verifyError || "unknown error"}. ${restoreNote}`, "error");
    setButton("Close", false);
  }

  function pollOAuth(nonce, deadline) {
    if (oauthTimer) {
      clearTimeout(oauthTimer);
      oauthTimer = null;
    }
    const tick = async () => {
      oauthTimer = null;
      if (!active || oauthNonce !== nonce) return;
      if (Date.now() > deadline) {
        oauthNonce = null;
        inFlight = false;
        setStatus("Discord login timed out. Click Connect Discord to try again.", "error");
        setButton("Connect Discord", false);
        return;
      }
      const res = await api.api(`/api/extension/auth/discord/poll?state=${encodeURIComponent(nonce)}`);
      if (!active || oauthNonce !== nonce) return;
      const payload = res && res.data && typeof res.data === "object" ? res.data : {};
      if (res.ok && (payload.status === "authorized" || (typeof payload.token === "string" && payload.token))) {
        oauthNonce = null;
        try {
          await completeDiscordLink(payload);
        } catch (error) {
          if (!active) return;
          setStatus(`Discord link failed: ${String((error && error.message) || error)}`, "error");
          setButton("Close", false);
        } finally {
          inFlight = false;
        }
        return;
      }
      if (res.status === 400 || res.status === 401 || res.status === 403) {
        oauthNonce = null;
        inFlight = false;
        setStatus(`Discord link failed: ${res.error || "request rejected"}`, "error");
        setButton("Connect Discord", false);
        return;
      }
      if (!res.ok && res.error) {
        setStatus(`Waiting for the API… (${res.error})`, "info");
      } else {
        setStatus("Waiting for Discord authorization… Finish in the new tab.", "info");
      }
      oauthTimer = setTimeout(tick, OAUTH_POLL_MS);
    };
    tick();
  }

  async function startConnect() {
    if (inFlight) return;
    inFlight = true;
    const nonce = randomState();
    oauthNonce = nonce;
    setStatus("Opening Discord…", "info");
    setButton("Opening Discord…", true);
    let apiBase = core.DEFAULT_API_BASE;
    try {
      apiBase = await api.getApiBase();
    } catch (_error) {
      apiBase = core.DEFAULT_API_BASE;
    }
    const url = `${core.normalizeApiBase(apiBase)}/api/extension/auth/discord/start?state=${encodeURIComponent(nonce)}`;
    let opened;
    try {
      opened = await api.openTab(url);
    } catch (error) {
      opened = { ok: false, error: String((error && error.message) || error) };
    }
    if (!active || oauthNonce !== nonce) return;
    if (!opened || !opened.ok) {
      oauthNonce = null;
      inFlight = false;
      setStatus(`Could not open Discord: ${(opened && opened.error) || "unknown error"}`, "error");
      setButton("Connect Discord", false);
      return;
    }
    setStatus("Waiting for Discord authorization… Finish in the new tab.", "info");
    setButton("Waiting for Discord…", true);
    pollOAuth(nonce, Date.now() + OAUTH_TIMEOUT_MS);
  }

  async function maybeShowPopup() {
    if (active || document.getElementById(POPUP_ID)) return;
    if (isRoliToolsRoute()) return;
    try {
      if (sessionStorage.getItem(DISMISS_KEY) === "1") return;
    } catch (_error) {
      /* sessionStorage may be unavailable */
    }
    let stored = {};
    try {
      stored = await api.storageGet("linkToken");
    } catch (_error) {
      return;
    }
    if (stored && typeof stored.linkToken === "string" && stored.linkToken) return;
    showPopup();
  }

  // Close/hide immediately if the user links Discord through the RoliTools Account tab.
  try {
    api.onStorageChanged((changes) => {
      if (!changes || !changes.linkToken) return;
      const token = changes.linkToken.newValue;
      if (typeof token === "string" && token) {
        currentToken = token;
        if (active && !inFlight) closePopup({ dismissed: false });
      }
    });
  } catch (_error) {
    /* ignore */
  }

  const scheduleShow = () => {
    setTimeout(() => {
      maybeShowPopup().catch(() => {});
    }, SHOW_DELAY_MS);
  };
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", scheduleShow, { once: true });
  } else {
    scheduleShow();
  }
})();
