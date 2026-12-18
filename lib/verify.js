/*
 * Shared RollerCoin account verification flow (used by the RoliTools Account
 * tab and by the automatic post-Discord-link popup on any RollerCoin page).
 *
 * Reads the logged-in RollerCoin profile locally, requests a one-time code
 * from the API, temporarily changes the display name, confirms verification
 * and ALWAYS restores the original display name in a finally block.
 */
(function () {
  "use strict";

  /**
   * Run the full RollerCoin ownership verification.
   * Returns {
   *   ok, precheckFailed, verifyError, confirmData, restoreResult,
   *   pendingRestore, originalName
   * }
   */
  async function verifyRollerCoinAccount({ api, session, onStatus, onPending } = {}) {
    const report = (text, kind) => {
      try {
        onStatus?.(text, kind);
      } catch (_error) {
        /* status callbacks must never break verification */
      }
    };
    const notifyPending = (pending) => {
      try {
        onPending?.(pending);
      } catch (_error) {
        /* ignore */
      }
    };
    const precheckFailure = (message) => {
      report(message, "error");
      return {
        ok: false,
        precheckFailed: true,
        verifyError: message,
        confirmData: null,
        restoreResult: { ok: false, error: "not attempted" },
        pendingRestore: null,
        originalName: null,
      };
    };

    if (!api) return precheckFailure("API bridge is unavailable. Reload the RollerCoin page and try again.");
    if (!session) {
      return precheckFailure(
        "RollerCoin session helper is unavailable. Reload a RollerCoin page and try again."
      );
    }

    let identity;
    try {
      identity = await session.fetchMyProfile();
    } catch (error) {
      return precheckFailure(
        `Could not read your RollerCoin profile automatically: ${String(
          (error && error.message) || error
        )}. Make sure you are logged in to RollerCoin and reload the page.`
      );
    }
    const code = identity && identity.profileCode;
    const userId = identity && identity.rollercoinUserId;
    const originalName = identity && identity.fullName;
    if (!code || !userId || !originalName) {
      return precheckFailure(
        "Could not read your RollerCoin profile automatically. Make sure you are logged in and try again."
      );
    }

    let verifyError = null;
    let confirmData = null;
    let restoreResult = { ok: false, error: "not attempted" };
    let pendingRestore = null;

    try {
      report("Requesting a one-time verification code…", "info");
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
      pendingRestore = pending;
      notifyPending(pending);
      await api.storageSet({ rtOriginalName: originalName, rtPendingRestore: pending });

      report("Temporarily changing your RollerCoin display name to the verification code…", "info");
      const change = await session.changeFullName(codeText);
      if (!change.ok) {
        throw new Error(`RollerCoin name change failed: ${change.error || "unknown error"}`);
      }

      report("Name changed. Confirming verification with the server…", "info");
      const confirm = await api.api("/api/extension/verify/confirm", {
        method: "POST",
        auth: true,
        body: {},
      });
      if (!confirm.ok || !confirm.data) {
        throw new Error(confirm.error || "Verification confirm failed");
      }
      confirmData = confirm.data;
    } catch (error) {
      verifyError = String((error && error.message) || error || "Verification failed");
    } finally {
      // ALWAYS restore the original name, even when start/change/confirm failed.
      report("Restoring your original RollerCoin display name…", "info");
      try {
        restoreResult = await session.restoreFullNameWithRetry(originalName, {
          attempts: 3,
          delays: [0, 800, 2200],
        });
      } catch (error) {
        restoreResult = { ok: false, error: String((error && error.message) || error) };
      }
      if (restoreResult.ok) {
        pendingRestore = null;
        notifyPending(null);
        await api.storageRemove("rtPendingRestore").catch(() => {});
        await api
          .storageSet({ rtLastRestore: { ok: true, at: Date.now(), originalName } })
          .catch(() => {});
      } else {
        pendingRestore = {
          originalName,
          at: Date.now(),
          attempts: 1,
          lastAttemptAt: Date.now(),
          lastError: restoreResult.error || "restore failed",
        };
        notifyPending(pendingRestore);
        await api.storageSet({ rtPendingRestore: pendingRestore }).catch(() => {});
      }
    }

    return {
      ok: !verifyError && Boolean(confirmData) && Boolean(restoreResult && restoreResult.ok),
      precheckFailed: false,
      verifyError,
      confirmData,
      restoreResult,
      pendingRestore,
      originalName,
    };
  }

  globalThis.RollertoolsVerify = { verifyRollerCoinAccount };
})();
