/*
 * Rollertools options page: API base URL + optional host permission for the
 * configured API origin. Uses the same storage.local key as the in-page
 * settings ("apiBase").
 */
(function () {
  "use strict";

  const core = globalThis.RollertoolsCore;
  const isBrowserApi = typeof globalThis.browser !== "undefined" && globalThis.browser && globalThis.browser.runtime;
  const ext = isBrowserApi ? globalThis.browser : globalThis.chrome;

  const input = document.getElementById("api-base");
  const statusEl = document.getElementById("status");
  const permissionBox = document.getElementById("permission-box");
  const saveBtn = document.getElementById("save");
  const resetBtn = document.getElementById("reset");
  const testBtn = document.getElementById("test");
  const TEST_COOLDOWN_MS = 10 * 1000;
  let lastTestAt = 0;
  let testCooldownTimer = null;

  function setStatus(text, kind) {
    statusEl.textContent = text || "";
    statusEl.className = `status${kind ? ` ${kind}` : ""}`;
  }

  function storageGet(key) {
    if (isBrowserApi) return ext.storage.local.get(key);
    return new Promise((resolve, reject) => {
      ext.storage.local.get(key, (value) => {
        const err = ext.runtime.lastError;
        if (err) reject(new Error(err.message || String(err)));
        else resolve(value || {});
      });
    });
  }

  function storageSet(values) {
    if (isBrowserApi) return ext.storage.local.set(values);
    return new Promise((resolve, reject) => {
      ext.storage.local.set(values, () => {
        const err = ext.runtime.lastError;
        if (err) reject(new Error(err.message || String(err)));
        else resolve();
      });
    });
  }

  function contains(origin) {
    if (!ext.permissions || typeof ext.permissions.contains !== "function") return Promise.resolve(false);
    if (isBrowserApi) return ext.permissions.contains({ origins: [origin] }).catch(() => false);
    return new Promise((resolve) => {
      try {
        ext.permissions.contains({ origins: [origin] }, (granted) => {
          void ext.runtime.lastError;
          resolve(Boolean(granted));
        });
      } catch (_error) {
        resolve(false);
      }
    });
  }

  function request(origin) {
    if (!ext.permissions || typeof ext.permissions.request !== "function") {
      return Promise.resolve({ ok: false, granted: false, error: "permissions API unavailable" });
    }
    if (isBrowserApi) {
      return ext.permissions
        .request({ origins: [origin] })
        .then((granted) => ({ ok: true, granted: Boolean(granted) }))
        .catch((error) => ({ ok: false, granted: false, error: String((error && error.message) || error) }));
    }
    return new Promise((resolve) => {
      try {
        ext.permissions.request({ origins: [origin] }, (granted) => {
          const err = ext.runtime.lastError;
          resolve({ ok: !err, granted: Boolean(granted), error: err ? err.message || String(err) : null });
        });
      } catch (error) {
        resolve({ ok: false, granted: false, error: String((error && error.message) || error) });
      }
    });
  }

  async function refreshPermissionBox(apiBase) {
    const origin = core.originPattern(apiBase);
    const granted = await contains(origin);
    if (granted) {
      permissionBox.textContent = `Host access granted for ${origin}. API requests can bypass CORS restrictions for that origin.`;
      permissionBox.style.borderLeftColor = "#2bd600";
    } else {
      permissionBox.textContent = `Host access NOT granted for ${origin}. Click “Save & grant access” to allow it (optional; requests still work when the API sends CORS headers).`;
      permissionBox.style.borderLeftColor = "#ffdc00";
    }
  }

  async function testConnection(apiBase) {
    setStatus(`Testing ${apiBase}…`, "info");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(`${apiBase}/health`, {
        method: "GET",
        credentials: "omit",
        cache: "no-store",
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
      let data = null;
      try {
        data = await res.json();
      } catch (_error) {
        data = null;
      }
      if (res.ok && data && data.ok !== false) {
        const collector = data.collector && typeof data.collector === "object" ? (data.collector.connected ? "collector connected" : "collector offline") : "collector status unknown";
        setStatus(`Connected to ${apiBase} ✓ (${collector}).`, "ok");
      } else {
        setStatus(`API responded with HTTP ${res.status}.`, "error");
      }
    } catch (error) {
      const message = error && error.name === "AbortError" ? "request timed out" : String((error && error.message) || error);
      setStatus(`Could not reach ${apiBase}: ${message}`, "error");
    } finally {
      clearTimeout(timer);
    }
  }

  async function init() {
    let stored = {};
    try {
      stored = await storageGet("apiBase");
    } catch (_error) {
      stored = {};
    }
    const apiBase = core.normalizeApiBase(stored.apiBase);
    input.value = apiBase;
    refreshPermissionBox(apiBase);
  }

  saveBtn.addEventListener("click", async () => {
    const raw = input.value;
    if (!core.isValidApiBase(raw)) {
      setStatus("Enter a valid http(s) URL, e.g. https://55efe773.sslip.io", "error");
      return;
    }
    const apiBase = core.normalizeApiBase(raw);
    input.value = apiBase;
    const origin = core.originPattern(apiBase);
    // Request the optional host permission first, while the click gesture is active.
    saveBtn.disabled = true;
    setStatus("Requesting optional host access…", "info");
    const requested = await request(origin);
    try {
      await storageSet({ apiBase });
    } catch (error) {
      saveBtn.disabled = false;
      setStatus(`Could not save the API base: ${String((error && error.message) || error)}`, "error");
      return;
    }
    saveBtn.disabled = false;
    await refreshPermissionBox(apiBase);
    if (requested.granted) {
      setStatus(`Saved ${apiBase} and granted host access for ${origin}.`, "ok");
    } else if (requested.error && requested.error !== "permissions API unavailable") {
      setStatus(`Saved ${apiBase}. Host access was not granted (${requested.error}); API requests still work if the server allows CORS.`, "info");
    } else {
      setStatus(`Saved ${apiBase}. Host access was not granted; API requests still work if the server allows CORS.`, "info");
    }
  });

  resetBtn.addEventListener("click", async () => {
    const apiBase = core.DEFAULT_API_BASE;
    input.value = apiBase;
    try {
      await storageSet({ apiBase });
    } catch (error) {
      setStatus(`Could not save the default API base: ${String((error && error.message) || error)}`, "error");
      return;
    }
    await refreshPermissionBox(apiBase);
    setStatus(`API base reset to ${apiBase}.`, "ok");
  });

  function renderTestCooldown() {
    const remaining = lastTestAt ? lastTestAt + TEST_COOLDOWN_MS - Date.now() : 0;
    const sec = remaining > 0 ? Math.ceil(remaining / 1000) : 0;
    testBtn.disabled = sec > 0;
    testBtn.textContent = sec > 0 ? `Test connection (${sec}s)` : "Test connection";
    if (sec > 0 && !testCooldownTimer) {
      testCooldownTimer = setInterval(() => {
        renderTestCooldown();
        if (!testBtn.disabled && testCooldownTimer) {
          clearInterval(testCooldownTimer);
          testCooldownTimer = null;
        }
      }, 500);
    }
  }

  testBtn.addEventListener("click", async () => {
    const raw = input.value;
    if (!core.isValidApiBase(raw)) {
      setStatus("Enter a valid http(s) URL before testing.", "error");
      return;
    }
    if (lastTestAt && lastTestAt + TEST_COOLDOWN_MS > Date.now()) return;
    lastTestAt = Date.now();
    renderTestCooldown();
    try {
      await testConnection(core.normalizeApiBase(raw));
    } finally {
      renderTestCooldown();
    }
  });

  init();
})();
