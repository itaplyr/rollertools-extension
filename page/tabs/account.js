/*
 * Rollertools hub — Account tab controller (Discord linking + RollerCoin
 * verification/profile). Registered as a built-in tab module.
 */
(function () {
  "use strict";

  function createAccountTab(ctx) {
    const ui = globalThis.RollertoolsUI;
    const { api, core, session } = ctx;
    const pageState = ctx.state;
    const $ = (id) => ui.$(root, id);
    const h = ui.h;
    const setText = ui.setText;
    const setStatus = ui.setStatus;
    const safeHttpUrl = ui.safeHttpUrl;
    const randomState = ui.randomState;
    const timeAgo = ui.timeAgo;

    const OAUTH_POLL_MS = 2000;
    const OAUTH_TIMEOUT_MS = 5 * 60 * 1000;
    let root = ctx.root;
    let unmounted = false;
    let oauthTimer = null;
    let meInFlight = null;
    let restoreInFlight = false;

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
        if (!isVerified()) {
          setOauthStatus("Discord connected. Verifying your RollerCoin account automatically…", "info");
          await startVerification();
          if (unmounted) return;
          if (isVerified()) {
            setOauthStatus("Discord connected and RollerCoin account verified.", "ok");
          }
          return;
        }
        setOauthStatus("Discord connected.", "ok");
      }

      async function startVerification() {
        if (pageState.verifying) return;
        if (!pageState.linkToken) {
          setVerifyStatus("Connect Discord first.", "error");
          return;
        }
        const verifier = globalThis.RollertoolsVerify;
        if (!verifier || typeof verifier.verifyRollerCoinAccount !== "function") {
          setVerifyStatus("Verification helper is unavailable. Reload the RollerCoin page and try again.", "error");
          return;
        }

        pageState.verifying = true;
        renderVerifyBusy();
        let result;
        try {
          result = await verifier.verifyRollerCoinAccount({
            api,
            session,
            onStatus: (text, kind) => {
              if (!unmounted) setVerifyStatus(text, kind);
            },
            onPending: (pending) => {
              if (!unmounted) pageState.pendingRestore = pending;
            },
          });
        } finally {
          pageState.verifying = false;
        }
        if (unmounted) return;

        if (result.confirmData) {
          const confirmData = result.confirmData;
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
        }
        if (result.restoreResult && result.restoreResult.ok) {
          pageState.pendingRestore = null;
          pageState.lastRestore = { ok: true, at: Date.now(), originalName: result.originalName };
        } else if (result.pendingRestore) {
          pageState.pendingRestore = result.pendingRestore;
        }
        renderAccount();

        if (result.precheckFailed) return;

        if (result.verifyError) {
          const restored = result.restoreResult && result.restoreResult.ok;
          setVerifyStatus(
            `Verification failed: ${result.verifyError}. ${
              restored ? "Your original RollerCoin name was restored." : "Automatic name restore failed — use “Restore name now”."
            }`,
            "error"
          );
          if (result.confirmData) await persistLinkState();
          return;
        }
        if (!result.restoreResult || !result.restoreResult.ok) {
          const restoreError = (result.restoreResult && result.restoreResult.error) || "unknown error";
          setVerifyStatus(
            `Verification succeeded, but restoring your RollerCoin name failed (${restoreError}). Use “Restore name now” above.`,
            "error"
          );
          await persistLinkState();
          return;
        }
        const note =
          result.confirmData && result.confirmData.restore === false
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

    function bind() {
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
    }

    function onStorageChange(changes) {
      let dirty = false;
      if (changes.linkToken) {
        pageState.linkToken = typeof changes.linkToken.newValue === "string" ? changes.linkToken.newValue : "";
        dirty = true;
      }
      if (changes.linkProfile) {
        pageState.linkProfile = changes.linkProfile.newValue && typeof changes.linkProfile.newValue === "object" ? changes.linkProfile.newValue : {};
        dirty = true;
      }
      if (changes.linkStatus) {
        pageState.linkStatus = changes.linkStatus.newValue && typeof changes.linkStatus.newValue === "object" ? changes.linkStatus.newValue : {};
        dirty = true;
      }
      if (changes.rtPendingRestore) {
        pageState.pendingRestore = changes.rtPendingRestore.newValue || null;
        dirty = true;
      }
      if (changes.rtLastRestore) {
        pageState.lastRestore = changes.rtLastRestore.newValue || null;
        dirty = true;
      }
      if (dirty) renderAccount();
    }

    function unmount() {
      unmounted = true;
      pageState.oauthNonce = null;
      if (oauthTimer) {
        clearTimeout(oauthTimer);
        oauthTimer = null;
      }
    }

    return {
      bind,
      render: renderAccount,
      fetchMe,
      onStorageChange,
      unmount,
    };
  }

  globalThis.RollertoolsBuiltinTabs = globalThis.RollertoolsBuiltinTabs || {};
  globalThis.RollertoolsBuiltinTabs.account = createAccountTab;
})();
