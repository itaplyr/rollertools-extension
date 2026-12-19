/*
 * Rollertools shared DOM/UI helpers for the hub page and feature modules.
 * Classic script, no build step. Pure DOM utilities (no network).
 */
(function () {
  "use strict";

  function $(root, id) {
    if (!root) return null;
    return root.querySelector(`#${id}`);
  }

  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    if (attrs) {
      for (const [key, value] of Object.entries(attrs)) {
        if (value === undefined || value === null || value === false) continue;
        if (key === "class") el.className = value;
        else if (key === "text") el.textContent = value;
        else if (key.startsWith("on") && typeof value === "function") {
          el.addEventListener(key.slice(2).toLowerCase(), value);
        } else if (key === "dataset") Object.assign(el.dataset, value);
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

  function cooldownSeconds(lastAt, cooldownMs) {
    if (!lastAt) return 0;
    const remaining = lastAt + cooldownMs - Date.now();
    return remaining > 0 ? Math.ceil(remaining / 1000) : 0;
  }

  globalThis.RollertoolsUI = {
    $,
    h,
    setText,
    setStatus,
    safeHttpUrl,
    randomState,
    timeAgo,
    cooldownSeconds,
  };
})();
