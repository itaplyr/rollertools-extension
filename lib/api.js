/*
 * Content-script bridge to the extension background worker and to
 * extension storage. All requests to our own API go through the background
 * worker so they are not subject to the RollerCoin page's CORS rules and so
 * the API base URL / link token stay in one place.
 */
(function () {
  "use strict";

  const core = globalThis.RoliToolsCore;
  const isBrowserApi =
    typeof globalThis.browser !== "undefined" && globalThis.browser && globalThis.browser.runtime;
  const ext = isBrowserApi ? globalThis.browser : globalThis.chrome;
  const runtime = ext && ext.runtime;
  const storage = ext && ext.storage && ext.storage.local;

  // Firefox's `browser.*` namespace is promise-only (no callback argument),
  // while Chrome's `chrome.*` works with callbacks (and promises in MV3).
  function sendMessage(message) {
    if (!runtime || typeof runtime.sendMessage !== "function") {
      return Promise.resolve({ ok: false, error: "Extension runtime unavailable" });
    }
    if (isBrowserApi) {
      return runtime.sendMessage(message).then(
        (response) => (response && typeof response === "object" ? response : { ok: false, error: "No response from background" }),
        (error) => ({ ok: false, error: String((error && error.message) || error) })
      );
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        resolve(value && typeof value === "object" ? value : { ok: false, error: "No response from background" });
      };
      try {
        const maybePromise = runtime.sendMessage(message, (response) => {
          const lastError = runtime.lastError;
          if (lastError) finish({ ok: false, error: lastError.message || String(lastError) });
          else finish(response);
        });
        if (maybePromise && typeof maybePromise.then === "function") {
          maybePromise.then(finish, (error) => finish({ ok: false, error: String((error && error.message) || error) }));
        }
      } catch (error) {
        finish({ ok: false, error: String((error && error.message) || error) });
      }
    });
  }

  function storageGet(keys) {
    if (!storage) return Promise.resolve({});
    if (isBrowserApi) {
      return storage.get(keys).then(
        (value) => (value && typeof value === "object" ? value : {}),
        () => ({})
      );
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        resolve(value && typeof value === "object" ? value : {});
      };
      try {
        const maybePromise = storage.get(keys, (items) => {
          const lastError = runtime && runtime.lastError;
          if (lastError) {
            if (!settled) {
              settled = true;
              reject(new Error(lastError.message || String(lastError)));
            }
          } else {
            finish(items);
          }
        });
        if (maybePromise && typeof maybePromise.then === "function") maybePromise.then(finish, reject);
      } catch (error) {
        reject(error);
      }
    });
  }

  function storageSet(values) {
    if (!storage) return Promise.resolve();
    if (isBrowserApi) return storage.set(values);
    return new Promise((resolve, reject) => {
      try {
        const maybePromise = storage.set(values, () => {
          const lastError = runtime && runtime.lastError;
          if (lastError) reject(new Error(lastError.message || String(lastError)));
          else resolve();
        });
        if (maybePromise && typeof maybePromise.then === "function") maybePromise.then(() => resolve(), reject);
      } catch (error) {
        reject(error);
      }
    });
  }

  function storageRemove(keys) {
    if (!storage) return Promise.resolve();
    if (isBrowserApi) return storage.remove(keys);
    return new Promise((resolve, reject) => {
      try {
        const maybePromise = storage.remove(keys, () => {
          const lastError = runtime && runtime.lastError;
          if (lastError) reject(new Error(lastError.message || String(lastError)));
          else resolve();
        });
        if (maybePromise && typeof maybePromise.then === "function") maybePromise.then(() => resolve(), reject);
      } catch (error) {
        reject(error);
      }
    });
  }

  function onStorageChanged(listener) {
    if (!ext || !ext.storage || !ext.storage.onChanged) return () => {};
    const handler = (changes, areaName) => {
      if (areaName && areaName !== "local") return;
      try {
        listener(changes || {});
      } catch (_error) {
        /* ignore listener errors */
      }
    };
    ext.storage.onChanged.addListener(handler);
    return () => {
      try {
        ext.storage.onChanged.removeListener(handler);
      } catch (_error) {
        /* ignore */
      }
    };
  }

  async function getApiBase() {
    try {
      const stored = await storageGet("apiBase");
      return core.normalizeApiBase(stored && stored.apiBase);
    } catch (_error) {
      return core.DEFAULT_API_BASE;
    }
  }

  async function setApiBase(raw) {
    const apiBase = core.isValidApiBase(raw) ? core.normalizeApiBase(raw) : core.DEFAULT_API_BASE;
    await storageSet({ apiBase });
    return apiBase;
  }

  /**
   * Call our API through the background worker.
   * Returns { ok, status, data, error }. The background attaches the stored
   * extension link token when linked (required when `auth` is true), never a
   * RollerCoin token, so the server can apply per-account rate limits.
   */
  async function api(path, { method = "GET", body, auth = false, timeoutMs } = {}) {
    const response = await sendMessage({
      type: "RT_API",
      path,
      method,
      body: body === undefined ? undefined : body,
      auth: Boolean(auth),
      timeoutMs,
    });
    return {
      ok: Boolean(response && response.ok),
      status: response && response.status !== undefined ? response.status : 0,
      data: response ? response.data : null,
      error: response && response.error ? String(response.error) : null,
    };
  }

  function openTab(url) {
    return sendMessage({ type: "RT_OPEN_TAB", url });
  }

  function heartbeatNow() {
    return sendMessage({ type: "RT_HEARTBEAT_NOW" });
  }

  function checkPermission(origin) {
    return sendMessage({ type: "RT_CHECK_PERMISSION", origin });
  }

  globalThis.RoliToolsApi = {
    ext,
    runtime,
    sendMessage,
    storageGet,
    storageSet,
    storageRemove,
    onStorageChanged,
    getApiBase,
    setApiBase,
    api,
    openTab,
    heartbeatNow,
    checkPermission,
  };
})();
