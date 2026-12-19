/*
 * Rollertools feature: inventory tab (Inventory summary + alerts/reminders).
 *
 * - Scans owned/inventory miner cards from the current RollerCoin page DOM
 *   using heuristics similar to features/marketplace (data attributes,
 *   /marketplace/buy/<type>/<id> links, catalog-resolved miner images).
 * - Lets the user manually add catalog items (search/select + quantity) when
 *   the inventory DOM is unavailable; manual items persist in
 *   storage.local.inventorySummary.
 * - Summarizes owned items with live best asks from the local RollerCoin feed
 *   (never fabricated prices), duplicates/mergeable groups, power/bonus totals
 *   and rarity power distribution.
 * - Price watchlist alerts + local claim/expiry reminders with in-page banners
 *   and optional Notification API alerts (permission requested only on user
 *   toggle click). Alerts state persists in storage.local.inventoryAlerts.
 */
(function () {
  "use strict";

  const registry = globalThis.RollertoolsTabs;
  if (!registry || typeof registry.registerTab !== "function") return;
  const logic = globalThis.RollertoolsFeatureLogic && globalThis.RollertoolsFeatureLogic.inventory;
  if (!logic) {
    console.warn("[Rollertools] inventory logic module is not loaded");
    return;
  }
  const baseUi = globalThis.RollertoolsUI;
  const baseCore = globalThis.RollertoolsCore;

  const OWN_UI_SELECTOR = "#rollertools-page, #rt-best-grid, #rt-server-sort-wrap";
  const TICK_MS = 1000;
  const MAX_BANNERS = 6;
  const PICKER_LIMIT = 200;
  const INVENTORY_PATH_RE = /inventory/i;

  registry.registerTab({
    id: "inventory",
    label: "Inventory",
    order: 50,
    create(panel, ctx) {
      const ui = (ctx && ctx.ui) || baseUi;
      const core = (ctx && ctx.core) || baseCore;
      const catalog = (ctx && ctx.catalog) || globalThis.RollertoolsCatalog || null;
      const market = (ctx && ctx.market) || globalThis.RollertoolsMarket || null;
      const api = (ctx && ctx.api) || globalThis.RollertoolsApi || null;
      const h = ui && typeof ui.h === "function" ? ui.h : baseUi && baseUi.h;
      const safeHttpUrl = ui && typeof ui.safeHttpUrl === "function" ? ui.safeHttpUrl : (url) => url || null;
      const timeAgo =
        ui && typeof ui.timeAgo === "function"
          ? ui.timeAgo
          : (ts) => (ts ? new Date(ts).toLocaleTimeString() : "never");
      if (!h || !panel) return {};

      const fmtRlt =
        core && typeof core.formatRlt === "function"
          ? (value) => core.formatRlt(value)
          : (value) => (value === null || value === undefined ? "—" : `${value} RLT`);
      const fmtPowerPh =
        core && typeof core.formatPowerPh === "function"
          ? (value) => core.formatPowerPh(value)
          : (value) => (value === null || value === undefined ? "—" : `${value} PH`);
      const fmtRatio =
        core && typeof core.formatRatio === "function"
          ? (value, kind) => core.formatRatio(value, kind)
          : (value) => (value === null || value === undefined ? "—" : String(value));
      const imageBasename =
        core && typeof core.imageBasename === "function"
          ? (url) => core.imageBasename(url)
          : (url) => {
              if (!url) return null;
              const base = String(url).split("?")[0].split("/").pop() || "";
              const noExt = base.replace(/\.[a-z0-9]+$/i, "");
              return noExt ? noExt.toLowerCase() : null;
            };
      const parseItemRef =
        core && typeof core.parseMarketplaceItemRef === "function"
          ? (href) => core.parseMarketplaceItemRef(href)
          : () => null;

      const state = {
        unmounted: false,
        active: true,
        manualItems: [],
        manualTouched: false,
        alertsTouched: false,
        alerts: logic.normalizeAlertsState(null),
        scanned: [],
        scanRootCount: 0,
        catalogItems: null,
        catalogPromise: null,
        catalogError: null,
        catalogSearch: { manual: "", watch: "" },
        banners: [],
        bannerSeq: 0,
        summary: null,
        loaded: false,
      };

      let tickTimer = null;
      let statusTimer = null;

      /* ---------------------------- Elements ----------------------------- */

      const bannersEl = h("div", { class: "rt-inv-banners", "aria-live": "polite" });
      const statusEl = h("p", { class: "rt-inline-status", role: "status" });

      const refreshBtn = h(
        "button",
        { type: "button", class: "rt-btn rt-btn--ghost rt-inv-refresh" },
        "Refresh / re-scan"
      );

      const statsEl = h("div", { class: "rt-status-grid rt-inv-stats" });
      const scanPillEl = h("span", { class: "rt-pill" });
      const rarityEl = h("div", { class: "rt-inv-rarity" });
      const tableWrapEl = h("div", { class: "rt-inv-table-wrap" });

      const manualSearchInput = h("input", {
        type: "text",
        placeholder: "Search catalog by name, id or rarity…",
        autocomplete: "off",
      });
      const manualSelect = h("select", { "aria-label": "Catalog item to add manually" });
      const manualQtyInput = h("input", {
        type: "number",
        min: "1",
        step: "1",
        value: "1",
        "aria-label": "Quantity",
      });
      const manualAddBtn = h("button", { type: "button", class: "rt-btn rt-btn--cyan" }, "Add manual item");
      const catalogStatusEl = h("p", { class: "rt-inline-status rt-inv-catalog-status" });
      const manualListEl = h("div", { class: "rt-inv-chips" });

      const watchSearchInput = h("input", {
        type: "text",
        placeholder: "Search catalog item to watch…",
        autocomplete: "off",
      });
      const watchSelect = h("select", { "aria-label": "Catalog item to watch" });
      const watchTargetInput = h("input", {
        type: "number",
        min: "0.000001",
        step: "any",
        placeholder: "Target RLT (e.g. 0.5)",
        "aria-label": "Target best-ask price in RLT",
      });
      const watchAddBtn = h("button", { type: "button", class: "rt-btn rt-btn--cyan" }, "Add price alert");
      const watchListEl = h("div", { class: "rt-inv-list" });

      const notifyToggle = h("input", { type: "checkbox" });
      const notifyNoteEl = h("span", { class: "rt-hint rt-inv-notify-note" });

      const reminderLabelInput = h("input", {
        type: "text",
        placeholder: "e.g. Progression event claim / Booster expires",
        maxlength: "200",
        autocomplete: "off",
      });
      const reminderDateInput = h("input", { type: "datetime-local", step: "60" });
      const reminderAddBtn = h("button", { type: "button", class: "rt-btn rt-btn--cyan" }, "Add reminder");
      const reminderListEl = h("div", { class: "rt-inv-list" });

      /* ----------------------------- Helpers ----------------------------- */

      function setInlineStatus(text, kind) {
        if (!statusEl) return;
        statusEl.textContent = text || "";
        statusEl.classList.toggle("is-ok", kind === "ok");
        statusEl.classList.toggle("is-error", kind === "error");
        statusEl.classList.toggle("is-info", kind === "info");
        if (statusTimer) {
          clearTimeout(statusTimer);
          statusTimer = null;
        }
        if (text) {
          statusTimer = setTimeout(() => {
            statusTimer = null;
            if (!state.unmounted && statusEl) {
              statusEl.textContent = "";
              statusEl.classList.remove("is-ok", "is-error", "is-info");
            }
          }, 8000);
        }
      }

      function makeId(prefix) {
        const random =
          ui && typeof ui.randomState === "function"
            ? ui.randomState().slice(0, 8)
            : Math.random().toString(36).slice(2, 10);
        return `${prefix}-${Date.now()}-${random}`;
      }

      function formatNumber(value, digits = 2) {
        const n = Number(value);
        if (!Number.isFinite(n)) return "—";
        return String(Number(n.toFixed(digits)));
      }

      function formatPercent(value) {
        const n = Number(value);
        if (!Number.isFinite(n)) return "—";
        return `${formatNumber(n, 2)}%`;
      }

      function formatDateTime(ms) {
        const n = Number(ms);
        if (!Number.isFinite(n) || n <= 0) return "—";
        try {
          return new Date(n).toLocaleString();
        } catch (_error) {
          return new Date(n).toString();
        }
      }

      function toLocalInputValue(ms) {
        const date = new Date(ms);
        const pad = (value) => String(value).padStart(2, "0");
        return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(
          date.getMinutes()
        )}`;
      }

      function resolveMeta(itemType, itemId) {
        if (!catalog || !itemType || !itemId) return null;
        try {
          if (typeof catalog.getItem === "function") {
            const hit = catalog.getItem(itemType, itemId);
            if (hit) return hit;
          }
          if (typeof catalog.resolveIdentity === "function") {
            const resolved = catalog.resolveIdentity({ itemType, itemId });
            if (resolved && resolved.item) return resolved.item;
          }
          if (typeof catalog.getById === "function") {
            const hit = catalog.getById(itemId, itemType);
            if (hit) return hit;
          }
        } catch (_error) {
          /* catalog lookups must never break the tab */
        }
        return null;
      }

      function resolveByImage(src) {
        if (!catalog || !src) return null;
        try {
          const name = imageBasename(src);
          if (name && typeof catalog.getByImageName === "function") {
            const hit = catalog.getByImageName(name);
            if (hit) return hit;
          }
          if (typeof catalog.resolveIdentity === "function") {
            const resolved = catalog.resolveIdentity({ imageUrl: src });
            if (resolved && resolved.item) return resolved.item;
          }
        } catch (_error) {
          /* ignore */
        }
        return null;
      }

      function getAsk(itemType, itemId) {
        if (!market || typeof market.getBestAsk !== "function" || !itemType || !itemId) return null;
        try {
          return market.getBestAsk(itemType, itemId) || null;
        } catch (_error) {
          return null;
        }
      }

      function askPriceRlt(itemType, itemId) {
        const ask = getAsk(itemType, itemId);
        if (!ask) return null;
        const price = logic.extractPriceRlt(ask);
        return price !== null ? price : null;
      }

      /* ------------------------------ Storage ---------------------------- */

      function storageGet(keys) {
        if (!api || typeof api.storageGet !== "function") return Promise.resolve({});
        try {
          return api.storageGet(keys).catch(() => ({}));
        } catch (_error) {
          return Promise.resolve({});
        }
      }

      function storageSet(values) {
        if (!api || typeof api.storageSet !== "function") return Promise.resolve();
        try {
          const result = api.storageSet(values);
          if (result && typeof result.catch === "function") {
            return result.catch((error) => {
              if (!state.unmounted) setInlineStatus(`Could not save inventory data: ${String((error && error.message) || error)}`, "error");
            });
          }
        } catch (error) {
          if (!state.unmounted) setInlineStatus(`Could not save inventory data: ${String((error && error.message) || error)}`, "error");
        }
        return Promise.resolve();
      }

      function persistManual() {
        state.manualTouched = true;
        return storageSet({
          [logic.STORAGE_MANUAL_KEY]: {
            manualItems: state.manualItems.map((item) => ({ ...item })),
            updatedAt: Date.now(),
          },
        });
      }

      function persistAlerts() {
        state.alertsTouched = true;
        return storageSet({
          [logic.STORAGE_ALERTS_KEY]: {
            notificationsEnabled: Boolean(state.alerts.notificationsEnabled),
            watchlist: state.alerts.watchlist.map((watch) => ({ ...watch })),
            reminders: state.alerts.reminders.map((reminder) => ({ ...reminder })),
          },
        });
      }

      /* ---------------------------- DOM scan ----------------------------- */

      function isInventoryPagePath() {
        return INVENTORY_PATH_RE.test(location.pathname) || INVENTORY_PATH_RE.test(location.hash);
      }

      function isOwnUi(el) {
        return Boolean(el && typeof el.closest === "function" && el.closest(OWN_UI_SELECTOR));
      }

      function identityFromAttributes(el) {
        if (!el || typeof el.getAttribute !== "function") return null;
        const itemId =
          el.getAttribute("data-item-id") || el.getAttribute("data-itemid") || el.getAttribute("data-id");
        const itemType =
          el.getAttribute("data-item-type") || el.getAttribute("data-itemtype") || el.getAttribute("data-type");
        if (itemId && itemType && /^[a-z_]+$/i.test(itemType)) {
          return { itemType: itemType.toLowerCase(), itemId: itemId.trim() };
        }
        return null;
      }

      function isMinerIdentity(identity) {
        if (!identity) return false;
        if (String(identity.itemType).toLowerCase() === "miner") return true;
        const meta = resolveMeta(identity.itemType, identity.itemId);
        return Boolean(meta && String(meta.itemType).toLowerCase() === "miner");
      }

      function pickCardFromImage(img, root) {
        let node = img.parentElement;
        let best = node || img;
        for (let depth = 0; node && depth < 7; depth++) {
          if (node === root || node === document.body || node.matches(".content, main, #rollertools-page")) break;
          const images = node.querySelectorAll("img").length;
          const children = node.children.length;
          if (images > 2 || children > 16) break;
          best = node;
          node = node.parentElement;
        }
        return best;
      }

      function pickCardForAnchor(anchor, root) {
        let best = anchor;
        let node = anchor.parentElement;
        for (let depth = 0; node && depth < 5; depth++) {
          if (node === root || node === document.body || node.matches(".content, main, #rollertools-page")) break;
          if (node.querySelectorAll("img").length > 2 || node.children.length > 16) break;
          const refs = new Set();
          for (const link of node.querySelectorAll("a[href], [data-href]")) {
            const href = link.getAttribute("href") || link.getAttribute("data-href") || "";
            const ref = parseItemRef(href);
            if (ref) refs.add(`${String(ref.itemType).toLowerCase()}:${ref.itemId}`);
          }
          if (refs.size > 1) break;
          best = node;
          node = node.parentElement;
        }
        return best;
      }

      function inventoryRoots() {
        const roots = [];
        const seen = new Set();
        if (isInventoryPagePath()) {
          roots.push(document.body);
          seen.add(document.body);
        }
        if (document.body) {
          let guard = 0;
          for (const el of document.querySelectorAll('[class*="inventory" i], [id*="inventory" i]')) {
            if (!el || seen.has(el)) continue;
            if (isOwnUi(el)) continue;
            if (el.querySelectorAll("*").length > 5000) continue;
            roots.push(el);
            seen.add(el);
            if (++guard >= 12) break;
          }
        }
        return roots;
      }

      function collectInventoryCards() {
        const roots = inventoryRoots();
        state.scanRootCount = roots.length;
        if (roots.length === 0) return [];
        const candidates = [];

        function pushCandidate(node, identity) {
          if (!node || !identity) return;
          if (isOwnUi(node)) return;
          if (!isMinerIdentity(identity)) return;
          candidates.push({
            node,
            identity: { itemType: String(identity.itemType).toLowerCase(), itemId: String(identity.itemId).trim() },
          });
        }

        for (const root of roots) {
          // 1) Attribute-driven cards.
          let attrCount = 0;
          for (const el of root.querySelectorAll(
            "[data-item-id][data-item-type], [data-item-type][data-itemid], [data-item-id][data-itemtype], [data-itemtype][data-item-id]"
          )) {
            if (++attrCount > 600) break;
            if (isOwnUi(el)) continue;
            const identity = identityFromAttributes(el);
            if (!identity) continue;
            if (el.querySelector(".item-price-wrapper, a.marketplace-buy-item-card")) continue;
            if (el.querySelectorAll("*").length > 400) continue;
            pushCandidate(el, identity);
          }

          // 2) Link-driven cards (/marketplace/buy/<type>/<id> or ?itemType=&itemId=).
          let linkCount = 0;
          for (const anchor of root.querySelectorAll("a[href], [data-href]")) {
            if (++linkCount > 1200) break;
            if (isOwnUi(anchor)) continue;
            const href = anchor.getAttribute("href") || anchor.getAttribute("data-href") || "";
            const ref = parseItemRef(href);
            if (!ref) continue;
            const card = pickCardForAnchor(anchor, root);
            if (!card || isOwnUi(card)) continue;
            pushCandidate(card, ref);
          }

          // 3) Image-driven miner cards resolved through the cached catalog.
          let imgCount = 0;
          for (const img of root.querySelectorAll("img[src], img[data-src]")) {
            if (++imgCount > 1500) break;
            if (isOwnUi(img)) continue;
            const src = img.getAttribute("src") || img.getAttribute("data-src") || "";
            const item = resolveByImage(src);
            if (!item || String(item.itemType).toLowerCase() !== "miner") continue;
            const card = pickCardFromImage(img, root);
            if (!card || isOwnUi(card)) continue;
            if (card.querySelector(".item-price-wrapper, a.marketplace-buy-item-card")) continue;
            if (card.querySelectorAll("img").length > 2) continue;
            pushCandidate(card, { itemType: item.itemType, itemId: item.itemId });
          }
        }

        // Deduplicate overlapping card nodes, preferring the most specific node.
        candidates.sort((a, b) => a.node.querySelectorAll("*").length - b.node.querySelectorAll("*").length);
        const chosen = [];
        for (const candidate of candidates) {
          let overlaps = false;
          for (const kept of chosen) {
            if (
              kept.node === candidate.node ||
              (kept.node.contains && kept.node.contains(candidate.node)) ||
              (candidate.node.contains && candidate.node.contains(kept.node))
            ) {
              overlaps = true;
              break;
            }
          }
          if (!overlaps) chosen.push(candidate);
        }
        return chosen.map((entry) => entry.identity);
      }

      function rescanDom() {
        try {
          state.scanned = collectInventoryCards();
        } catch (error) {
          console.warn("[Rollertools] inventory DOM scan failed:", error);
          state.scanned = [];
        }
        return state.scanned.length;
      }

      /* --------------------------- Summary build ------------------------- */

      function buildCombinedItems() {
        const merged = logic.mergeInventoryEntries(state.scanned, state.manualItems);
        return merged.map((entry) => {
          const meta = resolveMeta(entry.itemType, entry.itemId);
          return {
            itemType: entry.itemType,
            itemId: entry.itemId,
            quantity: entry.quantity,
            scannedQuantity: entry.scannedQuantity,
            manualQuantity: entry.manualQuantity,
            name: meta && meta.name ? meta.name : entry.itemId,
            level: meta && meta.level !== undefined && meta.level !== null ? meta.level : 0,
            rarity: meta && meta.rarity ? meta.rarity : "Unknown",
            rarityColor: meta && meta.rarityColor ? meta.rarityColor : null,
            power: meta && meta.power !== undefined && meta.power !== null ? meta.power : null,
            powerPh: meta && meta.powerPh !== undefined && meta.powerPh !== null ? meta.powerPh : null,
            bonusPercent:
              meta && meta.bonusPercent !== undefined && meta.bonusPercent !== null ? meta.bonusPercent : null,
            imageUrl: meta && meta.imageUrl ? meta.imageUrl : null,
          };
        });
      }

      function computeSummary() {
        const combined = buildCombinedItems();
        const summary = logic.computeInventorySummary(combined, {
          getAsk: (itemType, itemId) => getAsk(itemType, itemId),
        });
        state.summary = summary;
        return summary;
      }

      /* ----------------------------- Banners ----------------------------- */

      function addBanner(kind, title, message) {
        if (state.unmounted) return;
        state.banners.push({
          id: `b-${++state.bannerSeq}`,
          kind: kind || "info",
          title,
          message,
          at: Date.now(),
        });
        if (state.banners.length > MAX_BANNERS) state.banners.splice(0, state.banners.length - MAX_BANNERS);
        renderBanners();
      }

      function renderBanners() {
        bannersEl.replaceChildren();
        for (const banner of state.banners) {
          const closeBtn = h(
            "button",
            {
              type: "button",
              class: "rt-inv-banner__close",
              "aria-label": "Dismiss alert",
              onClick: () => {
                state.banners = state.banners.filter((item) => item.id !== banner.id);
                renderBanners();
              },
            },
            "×"
          );
          bannersEl.appendChild(
            h(
              "div",
              { class: `rt-inv-banner rt-inv-banner--${banner.kind}`, role: "status" },
              h(
                "div",
                { class: "rt-inv-banner__body" },
                h("strong", { text: banner.title }),
                h("span", { text: banner.message })
              ),
              closeBtn
            )
          );
        }
        bannersEl.hidden = state.banners.length === 0;
      }

      function notifyDesktop(title, body, tag) {
        if (!state.alerts.notificationsEnabled) return false;
        const NotificationCtor = globalThis.Notification;
        if (typeof NotificationCtor === "undefined") return false;
        if (NotificationCtor.permission !== "granted") return false;
        try {
          new NotificationCtor(title, { body, tag: tag || undefined });
          return true;
        } catch (_error) {
          return false;
        }
      }

      function notificationSupport() {
        const NotificationCtor = globalThis.Notification;
        if (typeof NotificationCtor === "undefined") return { available: false, permission: "unsupported" };
        return { available: true, permission: NotificationCtor.permission || "default" };
      }

      function renderNotifySetting() {
        const support = notificationSupport();
        notifyToggle.checked = Boolean(state.alerts.notificationsEnabled && support.available);
        let note;
        if (!support.available) {
          note = "Notification API is unavailable in this page context; alerts still appear as in-page banners.";
        } else if (state.alerts.notificationsEnabled && support.permission === "granted") {
          note = "Desktop notifications enabled for triggered price alerts and due reminders.";
        } else if (state.alerts.notificationsEnabled) {
          note = "Enabled, but browser notification permission is not granted — showing in-page banners only.";
        } else {
          note = "Off — alerts still appear as in-page banners. Toggling on asks for notification permission.";
        }
        notifyNoteEl.textContent = note;
      }

      async function onNotifyToggle(checked) {
        if (!checked) {
          state.alerts.notificationsEnabled = false;
          persistAlerts();
          renderNotifySetting();
          return;
        }
        const NotificationCtor = globalThis.Notification;
        if (typeof NotificationCtor === "undefined") {
          state.alerts.notificationsEnabled = false;
          persistAlerts();
          renderNotifySetting();
          addBanner("info", "Desktop notifications", "Notification API is unavailable here. Alerts will show in-page only.");
          return;
        }
        let permission = NotificationCtor.permission;
        if (permission === "default" && typeof NotificationCtor.requestPermission === "function") {
          try {
            const result = NotificationCtor.requestPermission();
            if (result && typeof result.then === "function") permission = await result;
            else if (typeof result === "string") permission = result;
            else permission = NotificationCtor.permission;
          } catch (_error) {
            permission = "denied";
          }
        }
        if (state.unmounted) return;
        if (permission !== "granted") {
          state.alerts.notificationsEnabled = false;
          persistAlerts();
          renderNotifySetting();
          addBanner("info", "Desktop notifications", "Permission was not granted. Alerts will show in-page only.");
          return;
        }
        state.alerts.notificationsEnabled = true;
        persistAlerts();
        renderNotifySetting();
      }

      /* ------------------------ Catalog item picker ---------------------- */

      function catalogItemKey(item) {
        return `${String(item.itemType || "").toLowerCase()}:${item.itemId || ""}`;
      }

      function ensureCatalogItems() {
        if (state.catalogItems) return Promise.resolve(state.catalogItems);
        if (state.catalogPromise) return state.catalogPromise;
        state.catalogError = null;
        updateCatalogStatus();
        state.catalogPromise = (async () => {
          try {
            let items = null;
            if (catalog && typeof catalog.listItems === "function") {
              try {
                const listed = catalog.listItems();
                if (Array.isArray(listed) && listed.length) items = listed;
              } catch (_error) {
                /* fall back to API */
              }
            }
            if (!items || !items.length) {
              if (!api || typeof api.api !== "function") throw new Error("API bridge unavailable");
              const res = await api.api("/api/v1/catalog", { timeoutMs: 30000 });
              if (!res || !res.ok || !res.data) {
                throw new Error((res && res.error) || `Catalog request failed (HTTP ${(res && res.status) || "?"})`);
              }
              if (catalog && typeof catalog.parseCatalogPayload === "function") {
                const parsed = catalog.parseCatalogPayload(res.data);
                if (parsed && Array.isArray(parsed.items)) items = parsed.items;
              }
              if (!items && res.data && Array.isArray(res.data.items)) items = res.data.items;
              if (!items) throw new Error("Catalog response did not contain an items list");
            }
            state.catalogItems = items
              .filter((item) => item && item.itemType && item.itemId)
              .slice()
              .sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")) || String(a.itemType).localeCompare(String(b.itemType)));
            state.catalogError = null;
          } catch (error) {
            state.catalogError = String((error && error.message) || error);
            state.catalogItems = null;
          } finally {
            state.catalogPromise = null;
          }
          if (state.unmounted) return state.catalogItems;
          updateCatalogStatus();
          renderPickers();
          return state.catalogItems;
        })();
        updateCatalogStatus();
        renderPickers();
        return state.catalogPromise;
      }

      function updateCatalogStatus() {
        if (!catalogStatusEl) return;
        if (state.catalogPromise) {
          catalogStatusEl.textContent = "Loading catalog items…";
          catalogStatusEl.classList.remove("is-error", "is-ok", "is-info");
        } else if (state.catalogError) {
          catalogStatusEl.textContent = `Catalog list unavailable (${state.catalogError}). Manual item selection needs the catalog; try Refresh or check the API base in Settings.`;
          catalogStatusEl.classList.add("is-error");
          catalogStatusEl.classList.remove("is-ok", "is-info");
        } else if (state.catalogItems) {
          catalogStatusEl.textContent = `${state.catalogItems.length} catalog items loaded. Showing up to ${PICKER_LIMIT} matches per search.`;
          catalogStatusEl.classList.add("is-info");
          catalogStatusEl.classList.remove("is-error", "is-ok");
        } else {
          catalogStatusEl.textContent = "";
          catalogStatusEl.classList.remove("is-error", "is-ok", "is-info");
        }
      }

      function populatePicker(select, filterText) {
        const previous = select.value;
        const needle = String(filterText || "").trim().toLowerCase();
        const items = state.catalogItems || [];
        const matched = [];
        if (needle) {
          for (const item of items) {
            const hay = `${item.name || ""} ${item.itemId || ""} ${item.itemType || ""} ${item.rarity || ""}`.toLowerCase();
            if (hay.includes(needle)) matched.push(item);
            if (matched.length >= PICKER_LIMIT + 1) break;
          }
        } else {
          for (let i = 0; i < items.length && i < PICKER_LIMIT; i++) matched.push(items[i]);
        }
        const limited = matched.slice(0, PICKER_LIMIT);
        select.replaceChildren();
        if (!state.catalogItems) {
          const text = state.catalogPromise
            ? "Loading catalog…"
            : state.catalogError
              ? "Catalog unavailable"
              : "Catalog not loaded";
          select.appendChild(h("option", { value: "", text }));
          select.disabled = true;
          return;
        }
        select.disabled = false;
        if (limited.length === 0) {
          select.appendChild(h("option", { value: "", text: "No catalog matches" }));
          return;
        }
        for (const item of limited) {
          const key = catalogItemKey(item);
          const level = logic.toFiniteNumber(item.level);
          const bits = [item.name || item.itemId];
          bits.push(item.itemType);
          if (level !== null) bits.push(`L${Math.trunc(level)}`);
          if (item.rarity) bits.push(item.rarity);
          select.appendChild(h("option", { value: key }, bits.join(" · ")));
        }
        if (previous && limited.some((item) => catalogItemKey(item) === previous)) select.value = previous;
        else select.value = catalogItemKey(limited[0]);
      }

      function renderPickers() {
        populatePicker(manualSelect, state.catalogSearch.manual);
        populatePicker(watchSelect, state.catalogSearch.watch);
      }

      function selectedIdentity(select) {
        const parsed = logic.parseItemKey(select.value);
        if (!parsed) return null;
        return parsed;
      }

      /* --------------------------- Summary render ------------------------ */

      function statCard(label, value, sub) {
        return h(
          "div",
          { class: "rt-status-card rt-inv-stat" },
          h("h3", { text: label }),
          h("div", { class: "rt-status-value rt-inv-stat__value", text: value }),
          sub ? h("p", { class: "rt-note rt-inv-stat__sub", text: sub }) : null
        );
      }

      function renderStats(summary) {
        const valueText =
          summary.estimatedValueRlt !== null ? fmtRlt(summary.estimatedValueRlt) : "—";
        const pricedNote = `priced ${summary.pricedItems}/${summary.uniqueMiners} · ${summary.unpricedItems} unpriced${
          summary.pricedItems > 0 && summary.unpricedItems > 0 ? " (partial)" : ""
        }`;
        statsEl.replaceChildren(
          statCard("Owned items", String(summary.totalCount), `${summary.uniqueMiners} unique miner${summary.uniqueMiners === 1 ? "" : "s"}`),
          statCard("Raw power", fmtPowerPh(summary.totalPowerPh), "sum of quantity × power"),
          statCard("Total bonus", formatPercent(summary.totalBonusPercent), `average ${formatPercent(summary.averageBonusPercent)} per item`),
          statCard("Estimated value", valueText, pricedNote),
          statCard(
            "Duplicates / mergeable",
            `${summary.duplicateGroupCount} group${summary.duplicateGroupCount === 1 ? "" : "s"}`,
            `${summary.mergeableItemCount} item${summary.mergeableItemCount === 1 ? "" : "s"} with same name & level ≥ 2`
          )
        );
      }

      function renderRarity(summary) {
        const entries = Object.values(summary.rarityDistribution || {});
        if (entries.length === 0) {
          rarityEl.replaceChildren();
          rarityEl.hidden = true;
          return;
        }
        rarityEl.hidden = false;
        entries.sort((a, b) => b.powerPh - a.powerPh || String(a.rarity).localeCompare(String(b.rarity)));
        rarityEl.replaceChildren(h("span", { class: "rt-inv-rarity__label", text: "Power by rarity:" }));
        for (const entry of entries) {
          const share = Math.round((entry.powerShare || 0) * 100);
          rarityEl.appendChild(
            h(
              "span",
              {
                class: "rt-pill rt-inv-rarity__pill",
                title: `${entry.count} unique · ${entry.quantity} owned · ${fmtPowerPh(entry.powerPh)} (${share}%)`,
              },
              `${entry.rarity}: ${fmtPowerPh(entry.powerPh)} (${share}%)`
            )
          );
        }
      }

      function renderScanPill() {
        const count = state.scanned.length;
        scanPillEl.textContent =
          state.scanRootCount > 0
            ? `${count} card${count === 1 ? "" : "s"} detected`
            : "No inventory DOM detected";
        scanPillEl.title =
          state.scanRootCount > 0
            ? "Cards scanned from inventory containers on the current page."
            : "Open the RollerCoin inventory page (or add items manually).";
      }

      function renderTable(summary) {
        if (!summary.rows.length) {
          tableWrapEl.replaceChildren(
            h("p", {
              class: "rt-notice",
              text:
                "No owned items yet. Open your RollerCoin inventory with this hub open to scan miner cards, or add catalog items manually below.",
            })
          );
          return;
        }
        const rows = summary.rows.slice().sort((a, b) => {
          if (a.isDuplicate !== b.isDuplicate) return a.isDuplicate ? -1 : 1;
          return (
            String(a.name).localeCompare(String(b.name)) ||
            a.level - b.level ||
            String(a.itemId).localeCompare(String(b.itemId))
          );
        });
        const columns = ["Item", "Qty", "Level", "Rarity", "Power", "Bonus", "Live ask", "RLT/PH", "Duplicate"];
        const thead = h(
          "thead",
          {},
          h("tr", {}, columns.map((label) => h("th", { text: label })))
        );
        const tbody = h("tbody", {});
        for (const row of rows) {
          const nameChildren = [];
          const safeImage = safeHttpUrl(row.imageUrl);
          if (safeImage) {
            nameChildren.push(h("img", { class: "rt-inv-thumb", src: safeImage, alt: "", loading: "lazy" }));
          }
          nameChildren.push(h("span", { class: "rt-inv-item-name__text", text: row.name }));
          const badgeChildren = [];
          if (row.scannedQuantity > 0) {
            badgeChildren.push(h("span", { class: "rt-badge", text: `scanned ×${row.scannedQuantity}` }));
          }
          if (row.manualQuantity > 0) {
            badgeChildren.push(h("span", { class: "rt-badge", text: `manual ×${row.manualQuantity}` }));
          }
          const itemCell = h(
            "td",
            {},
            h("div", { class: "rt-inv-item-cell" }, h("div", { class: "rt-inv-item-name" }, nameChildren), h("div", { class: "rt-inv-item-badges" }, badgeChildren))
          );

          const powerText = row.powerPh !== null ? fmtPowerPh(row.powerPh) : "—";
          const powerTitle =
            row.powerPh !== null && row.quantity > 1
              ? `${fmtPowerPh(row.powerPh)} each · total ${fmtPowerPh(row.powerPh * row.quantity)}`
              : "";
          const bonusText = row.bonusPercent !== null ? formatPercent(row.bonusPercent) : "—";
          const askText = row.priceRlt !== null ? fmtRlt(row.priceRlt) : "—";
          const ratioText = row.rltPerPh !== null ? fmtRatio(row.rltPerPh, "ph") : "—";
          const duplicateText = row.isDuplicate ? `×${row.duplicateCount} mergeable` : "—";

          tbody.appendChild(
            h(
              "tr",
              { class: row.isDuplicate ? "rt-inv-row--duplicate" : "" },
              itemCell,
              h("td", { text: String(row.quantity) }),
              h("td", { text: String(row.level) }),
              h("td", { text: row.rarity }),
              h("td", { title: powerTitle, text: powerText }),
              h("td", { text: bonusText }),
              h("td", { text: askText, class: row.priceRlt === null ? "rt-inv-muted" : "" }),
              h("td", { text: ratioText, class: row.rltPerPh === null ? "rt-inv-muted" : "" }),
              h(
                "td",
                {},
                row.isDuplicate
                  ? h("span", { class: "rt-badge rt-badge--ok rt-inv-dup-badge", text: duplicateText })
                  : h("span", { class: "rt-inv-muted", text: "—" })
              )
            )
          );
        }
        tableWrapEl.replaceChildren(h("table", { class: "rt-inv-table" }, thead, tbody));
      }

      function renderManualChips() {
        manualListEl.replaceChildren();
        if (!state.manualItems.length) return;
        manualListEl.appendChild(h("span", { class: "rt-inv-chips__label", text: "Manual items:" }));
        for (const item of state.manualItems) {
          const meta = resolveMeta(item.itemType, item.itemId);
          const name = meta && meta.name ? meta.name : item.itemId;
          const itemType = item.itemType;
          const itemId = item.itemId;
          manualListEl.appendChild(
            h(
              "span",
              { class: "rt-inv-chip" },
              `${name} ×${item.quantity}`,
              h(
                "button",
                {
                  type: "button",
                  class: "rt-inv-chip__remove",
                  "aria-label": `Remove manual item ${name}`,
                  title: "Remove manual item",
                  onClick: () => removeManual(itemType, itemId),
                },
                "×"
              )
            )
          );
        }
      }

      function renderSummaryViews() {
        const summary = computeSummary();
        renderStats(summary);
        renderRarity(summary);
        renderTable(summary);
        renderScanPill();
      }

      /* ------------------------- Watchlist / alerts ----------------------- */

      function evaluateAlerts(now = Date.now()) {
        if (!state.alerts.watchlist.length) return false;
        const before = JSON.stringify(state.alerts.watchlist);
        const result = logic.evaluatePriceAlerts(
          state.alerts.watchlist,
          (itemType, itemId) => askPriceRlt(itemType, itemId),
          now
        );
        state.alerts.watchlist = result.watchlist;
        const changed = JSON.stringify(state.alerts.watchlist) !== before;
        if (changed) persistAlerts();
        for (const hit of result.triggered) {
          const watch = hit.watch;
          const meta = resolveMeta(watch.itemType, watch.itemId);
          const name = meta && meta.name ? meta.name : watch.itemId;
          const message = `${name} best ask ${fmtRlt(hit.priceRlt)} is at or below your target ${fmtRlt(watch.targetRlt)}.`;
          addBanner("alert", "Price target reached", message);
          notifyDesktop(
            "Rollertools price alert",
            `${name}: ${fmtRlt(hit.priceRlt)} ≤ ${fmtRlt(watch.targetRlt)}`,
            `rt-watch-${watch.itemType}-${watch.itemId}`
          );
        }
        return changed;
      }

      function renderWatchlist() {
        watchListEl.replaceChildren();
        const list = state.alerts.watchlist;
        if (!list.length) {
          watchListEl.appendChild(
            h("p", {
              class: "rt-note",
              text:
                "No price alerts yet. Pick a catalog item and a target RLT best-ask price. Alerts fire once (and stay triggered) until you re-arm them.",
            })
          );
          return;
        }
        const now = Date.now();
        for (const watch of list) {
          const meta = resolveMeta(watch.itemType, watch.itemId);
          const name = meta && meta.name ? meta.name : watch.itemId;
          const priceRlt = askPriceRlt(watch.itemType, watch.itemId);
          const evaluation = logic.evaluatePriceAlert(watch, priceRlt, now);
          const triggered = Boolean(watch.triggeredAt) || evaluation.status === "triggered";
          const statusLabel = triggered ? "Triggered" : priceRlt === null ? "No live ask" : "Watching";
          const statusClass = triggered
            ? "rt-badge rt-badge--ok"
            : priceRlt === null
              ? "rt-badge rt-inv-badge--muted"
              : "rt-badge rt-inv-badge--watching";
          const liveText = priceRlt !== null ? fmtRlt(priceRlt) : "—";
          const detailBits = [
            `Target ${fmtRlt(watch.targetRlt)}`,
            `Live ask ${liveText}`,
            `${meta && meta.itemType ? meta.itemType : watch.itemType} · ${watch.itemId}`,
          ];
          if (watch.triggeredAt) {
            const atPrice =
              watch.triggeredPrice !== null && watch.triggeredPrice !== undefined
                ? ` @ ${fmtRlt(watch.triggeredPrice)}`
                : "";
            detailBits.push(`triggered${atPrice} ${timeAgo(watch.triggeredAt)}`);
          }
          const actions = [];
          if (watch.triggeredAt || triggered) {
            actions.push(
              h(
                "button",
                {
                  type: "button",
                  class: "rt-btn rt-btn--ghost rt-inv-small-btn",
                  title: "Reset triggered state so the alert can fire again",
                  onClick: () => rearmWatch(watch.id),
                },
                "Re-arm"
              )
            );
          }
          actions.push(
            h(
              "button",
              {
                type: "button",
                class: "rt-btn rt-btn--ghost rt-inv-small-btn",
                onClick: () => removeWatch(watch.id),
              },
              "Remove"
            )
          );
          watchListEl.appendChild(
            h(
              "div",
              { class: `rt-inv-list-row${triggered ? " is-triggered" : ""}` },
              h(
                "div",
                { class: "rt-inv-row__main" },
                h(
                  "div",
                  { class: "rt-inv-row__title" },
                  h("strong", { text: name }),
                  h("span", { class: statusClass, text: statusLabel })
                ),
                h("div", { class: "rt-note", text: detailBits.join(" · ") })
              ),
              h("div", { class: "rt-form__actions rt-inv-row__actions" }, actions)
            )
          );
        }
      }

      function rearmWatch(id) {
        state.alerts.watchlist = state.alerts.watchlist.map((watch) =>
          watch.id === id ? { ...watch, triggeredAt: null, triggeredPrice: null } : watch
        );
        persistAlerts();
        renderWatchlist();
        setInlineStatus("Price alert re-armed; it will trigger again on the next live update at or below target.", "ok");
      }

      function removeWatch(id) {
        state.alerts.watchlist = state.alerts.watchlist.filter((watch) => watch.id !== id);
        persistAlerts();
        renderWatchlist();
      }

      function onAddWatch() {
        const identity = selectedIdentity(watchSelect);
        if (!identity) {
          setInlineStatus("Select a catalog item to watch (load the catalog list first).", "error");
          return;
        }
        const targetRlt = logic.toFiniteNumber(watchTargetInput.value);
        if (targetRlt === null || targetRlt <= 0) {
          setInlineStatus("Enter a target RLT price greater than 0.", "error");
          return;
        }
        const existingIndex = state.alerts.watchlist.findIndex(
          (watch) => watch.itemType === identity.itemType && watch.itemId === identity.itemId
        );
        const existing = existingIndex >= 0 ? state.alerts.watchlist[existingIndex] : null;
        const watch = logic.normalizeWatchItem({
          id: existing ? existing.id : makeId("watch"),
          itemType: identity.itemType,
          itemId: identity.itemId,
          targetRlt,
          triggeredAt: null,
          triggeredPrice: null,
        });
        if (!watch) {
          setInlineStatus("Could not add that price alert.", "error");
          return;
        }
        if (existingIndex >= 0) state.alerts.watchlist[existingIndex] = watch;
        else state.alerts.watchlist.push(watch);
        state.alerts = logic.normalizeAlertsState(state.alerts);
        persistAlerts();
        evaluateAlerts(Date.now());
        renderWatchlist();
        const meta = resolveMeta(watch.itemType, watch.itemId);
        const name = meta && meta.name ? meta.name : watch.itemId;
        watchTargetInput.value = "";
        setInlineStatus(`Tracking ${name} at or below ${fmtRlt(watch.targetRlt)}.`, "ok");
      }

      /* ----------------------------- Reminders --------------------------- */

      function checkReminders(now = Date.now()) {
        if (!state.alerts.reminders.length) return false;
        const evaluated = logic.evaluateReminders(state.alerts.reminders, now);
        const notifyIds = new Set(evaluated.filter((entry) => entry.shouldNotify).map((entry) => entry.id));
        if (notifyIds.size === 0) return false;
        state.alerts.reminders = state.alerts.reminders.map((reminder) =>
          notifyIds.has(reminder.id) ? { ...reminder, notifiedAt: now } : reminder
        );
        persistAlerts();
        for (const entry of evaluated) {
          if (!notifyIds.has(entry.id)) continue;
          const overdue = entry.isOverdue;
          const message = `${entry.label} — ${overdue ? `overdue since ${formatDateTime(entry.dueAt)}` : "due now"}.`;
          addBanner(overdue ? "warn" : "reminder", overdue ? "Reminder overdue" : "Reminder due", message);
          notifyDesktop(
            "Rollertools reminder",
            `${entry.label}: ${overdue ? "overdue" : "due now"}`,
            `rt-rem-${entry.id}`
          );
        }
        return true;
      }

      function renderReminders() {
        reminderListEl.replaceChildren();
        const now = Date.now();
        const evaluated = logic.evaluateReminders(state.alerts.reminders, now);
        if (!evaluated.length) {
          reminderListEl.appendChild(
            h("p", {
              class: "rt-note",
              text:
                "No reminders yet. Add local claim or expiry timers above — these are your own timers, not RolloCoin live data.",
            })
          );
          return;
        }
        const sorted = evaluated
          .slice()
          .sort((a, b) => a.dueAt - b.dueAt || String(a.id).localeCompare(String(b.id)));
        for (const reminder of sorted) {
          const countdown = reminder.isDue
            ? reminder.isOverdue
              ? `Overdue by ${logic.formatDuration(-reminder.remainingMs)}`
              : "Due now"
            : `in ${logic.formatDuration(reminder.remainingMs)}`;
          const badgeText = reminder.isOverdue ? "Overdue" : reminder.isDue ? "Due" : "Upcoming";
          const badgeClass = reminder.isOverdue
            ? "rt-badge rt-inv-badge--overdue"
            : reminder.isDue
              ? "rt-badge rt-inv-badge--due"
              : "rt-badge rt-inv-badge--upcoming";
          reminderListEl.appendChild(
            h(
              "div",
              {
                class: `rt-inv-list-row rt-inv-reminder${reminder.isDue ? " is-due" : ""}${
                  reminder.isOverdue ? " is-overdue" : ""
                }`,
              },
              h(
                "div",
                { class: "rt-inv-row__main" },
                h(
                  "div",
                  { class: "rt-inv-row__title" },
                  h("strong", { text: reminder.label }),
                  h("span", { class: badgeClass, text: badgeText })
                ),
                h(
                  "div",
                  {
                    class: "rt-note",
                    text: `Due ${formatDateTime(reminder.dueAt)} · ${countdown}${
                      reminder.notifiedAt ? ` · notified ${timeAgo(reminder.notifiedAt)}` : ""
                    }`,
                  }
                )
              ),
              h(
                "div",
                { class: "rt-form__actions rt-inv-row__actions" },
                h(
                  "button",
                  {
                    type: "button",
                    class: "rt-btn rt-btn--ghost rt-inv-small-btn",
                    onClick: () => removeReminder(reminder.id),
                  },
                  "Remove"
                )
              )
            )
          );
        }
      }

      function onAddReminder() {
        const label = (reminderLabelInput.value || "").trim();
        if (!label) {
          setInlineStatus("Enter a reminder label (for example Progression event claim).", "error");
          return;
        }
        const rawDate = reminderDateInput.value;
        const dueAt = rawDate ? new Date(rawDate).getTime() : NaN;
        if (!Number.isFinite(dueAt) || dueAt <= 0) {
          setInlineStatus("Choose a valid due date and time.", "error");
          return;
        }
        const reminder = logic.normalizeReminder({
          id: makeId("rem"),
          label,
          dueAt: Math.trunc(dueAt),
          notifiedAt: null,
        });
        if (!reminder) {
          setInlineStatus("Could not add that reminder.", "error");
          return;
        }
        state.alerts.reminders = logic.normalizeReminders(state.alerts.reminders.concat([reminder]));
        persistAlerts();
        reminderLabelInput.value = "";
        reminderDateInput.value = toLocalInputValue(Date.now() + 3600000);
        checkReminders(Date.now());
        renderReminders();
        setInlineStatus(`Reminder added: ${reminder.label}.`, "ok");
      }

      function removeReminder(id) {
        state.alerts.reminders = state.alerts.reminders.filter((reminder) => reminder.id !== id);
        persistAlerts();
        renderReminders();
      }

      /* ------------------------------ Actions ---------------------------- */

      function addManual(identity, quantity) {
        const itemType = identity.itemType;
        const itemId = identity.itemId;
        state.manualItems = logic.upsertManualItem(state.manualItems, { itemType, itemId, quantity });
        persistManual();
        const meta = resolveMeta(itemType, itemId);
        const name = meta && meta.name ? meta.name : itemId;
        renderSummaryViews();
        renderManualChips();
        setInlineStatus(`Added ${name} ×${quantity} to manual inventory.`, "ok");
      }

      function onAddManual() {
        const identity = selectedIdentity(manualSelect);
        if (!identity) {
          setInlineStatus("Select a catalog item (load the catalog list first).", "error");
          return;
        }
        const rawQty = Number(manualQtyInput.value);
        const quantity = Number.isFinite(rawQty) ? Math.floor(rawQty) : NaN;
        if (!Number.isFinite(quantity) || quantity < 1) {
          setInlineStatus("Enter a quantity of at least 1.", "error");
          return;
        }
        manualQtyInput.value = "1";
        addManual(identity, quantity);
      }

      function removeManual(itemType, itemId) {
        state.manualItems = logic.removeManualItem(state.manualItems, itemType, itemId);
        persistManual();
        renderSummaryViews();
        renderManualChips();
        setInlineStatus("Removed manual item.", "info");
      }

      function onRefreshClick() {
        const count = rescanDom();
        if (state.catalogError && !state.catalogPromise) ensureCatalogItems();
        const changed = evaluateAlerts(Date.now());
        checkReminders(Date.now());
        renderAll();
        if (changed) renderWatchlist();
        setInlineStatus(
          state.scanRootCount > 0
            ? `Re-scanned page DOM: ${count} inventory card${count === 1 ? "" : "s"} detected.`
            : "No inventory container detected on this page — manual items are still included.",
          "ok"
        );
      }

      function renderAll() {
        if (state.unmounted) return;
        renderSummaryViews();
        renderManualChips();
        renderWatchlist();
        renderReminders();
        renderNotifySetting();
        renderBanners();
        renderPickers();
        updateCatalogStatus();
      }

      /* ------------------------------ Wiring ----------------------------- */

      panel.replaceChildren(
        h(
          "div",
          { class: "rt-panel__head rt-inv-head" },
          h(
            "div",
            {},
            h("h2", { text: "Inventory summary" }),
            h("p", {
              class: "rt-panel__sub",
              text:
                "Summarize owned miners, live RLT value, duplicates and mergeable groups, plus price watch alerts and local claim/expiry reminders.",
            })
          ),
          refreshBtn
        ),
        bannersEl,
        statusEl,
        h("h3", { text: "Overview" }),
        statsEl,
        h(
          "div",
          { class: "rt-inv-section" },
          h("div", { class: "rt-inv-section__head" }, h("h3", { text: "Owned items" }), scanPillEl),
          h("p", {
            class: "rt-note",
            text:
              "Scanned from the current RollerCoin inventory DOM plus manually added catalog items. Live best asks come from the local RollerCoin feed; unpriced items show — and are never estimated.",
          }),
          rarityEl,
          tableWrapEl
        ),
        h(
          "div",
          { class: "rt-inv-section" },
          h("h3", { text: "Add catalog item manually" }),
          h(
            "div",
            { class: "rt-form rt-inv-form" },
            h(
              "div",
              { class: "rt-field" },
              h("label", { for: "rt-inv-manual-search", text: "Search catalog" }),
              manualSearchInput
            ),
            h(
              "div",
              { class: "rt-field rt-field--grow" },
              h("label", { for: "rt-inv-manual-select", text: "Catalog item" }),
              manualSelect
            ),
            h(
              "div",
              { class: "rt-field rt-inv-qty-field" },
              h("label", { for: "rt-inv-manual-qty", text: "Quantity" }),
              manualQtyInput
            ),
            h("div", { class: "rt-form__actions rt-inv-form__submit" }, manualAddBtn)
          ),
          catalogStatusEl,
          manualListEl
        ),
        h(
          "div",
          { class: "rt-inv-section" },
          h("div", { class: "rt-inv-section__head" }, h("h3", { text: "Price watchlist alerts" }), h("span", { class: "rt-pill", text: "Live best ask" })),
          h("p", {
            class: "rt-note",
            text:
              "Pick an item and target RLT price. While this page stays open, the live local best ask is checked against the target. Each alert fires once (banner + optional desktop notification) until you re-arm it.",
          }),
          h(
            "div",
            { class: "rt-form rt-inv-form" },
            h(
              "div",
              { class: "rt-field" },
              h("label", { for: "rt-inv-watch-search", text: "Search catalog" }),
              watchSearchInput
            ),
            h(
              "div",
              { class: "rt-field rt-field--grow" },
              h("label", { for: "rt-inv-watch-select", text: "Tracked catalog item" }),
              watchSelect
            ),
            h(
              "div",
              { class: "rt-field" },
              h("label", { for: "rt-inv-watch-target", text: "Target RLT best ask" }),
              watchTargetInput
            ),
            h("div", { class: "rt-form__actions rt-inv-form__submit" }, watchAddBtn)
          ),
          h(
            "label",
            { class: "rt-check rt-inv-notify" },
            notifyToggle,
            h("span", { text: "Desktop notifications" })
          ),
          notifyNoteEl,
          watchListEl
        ),
        h(
          "div",
          { class: "rt-inv-section" },
          h("div", { class: "rt-inv-section__head" }, h("h3", { text: "Claim / expiry reminders" }), h("span", { class: "rt-pill", text: "Local timers" })),
          h("p", {
            class: "rt-note",
            text:
              "User-set timers for things like progression claim windows or booster expiry. These are local reminders — Rollertools does not read RollerCoin claim/expiry data.",
          }),
          h(
            "div",
            { class: "rt-form rt-inv-form rt-inv-form--reminder" },
            h(
              "div",
              { class: "rt-field rt-field--grow" },
              h("label", { for: "rt-inv-reminder-label", text: "Reminder label" }),
              reminderLabelInput
            ),
            h(
              "div",
              { class: "rt-field" },
              h("label", { for: "rt-inv-reminder-date", text: "Due date / time" }),
              reminderDateInput
            ),
            h("div", { class: "rt-form__actions rt-inv-form__submit" }, reminderAddBtn)
          ),
          reminderListEl
        )
      );

      // Wire inputs (ids are set on the elements above for label association).
      manualSearchInput.id = "rt-inv-manual-search";
      manualSelect.id = "rt-inv-manual-select";
      manualQtyInput.id = "rt-inv-manual-qty";
      watchSearchInput.id = "rt-inv-watch-search";
      watchSelect.id = "rt-inv-watch-select";
      watchTargetInput.id = "rt-inv-watch-target";
      reminderLabelInput.id = "rt-inv-reminder-label";
      reminderDateInput.id = "rt-inv-reminder-date";

      refreshBtn.addEventListener("click", onRefreshClick);
      manualAddBtn.addEventListener("click", onAddManual);
      manualSearchInput.addEventListener("input", () => {
        state.catalogSearch.manual = manualSearchInput.value;
        populatePicker(manualSelect, state.catalogSearch.manual);
        if (!state.catalogItems && !state.catalogPromise && state.catalogError) ensureCatalogItems();
      });
      manualSelect.addEventListener("focus", () => {
        if (!state.catalogItems && !state.catalogPromise) ensureCatalogItems();
      });
      watchAddBtn.addEventListener("click", onAddWatch);
      watchSearchInput.addEventListener("input", () => {
        state.catalogSearch.watch = watchSearchInput.value;
        populatePicker(watchSelect, state.catalogSearch.watch);
        if (!state.catalogItems && !state.catalogPromise && state.catalogError) ensureCatalogItems();
      });
      watchSelect.addEventListener("focus", () => {
        if (!state.catalogItems && !state.catalogPromise) ensureCatalogItems();
      });
      notifyToggle.addEventListener("change", () => {
        onNotifyToggle(notifyToggle.checked).catch(() => {});
      });
      reminderAddBtn.addEventListener("click", onAddReminder);

      /* --------------------------- Lifecycle ----------------------------- */

      function onActivate() {
        if (state.unmounted) return;
        state.active = true;
        rescanDom();
        evaluateAlerts(Date.now());
        checkReminders(Date.now());
        renderAll();
      }

      function onDeactivate() {
        state.active = false;
      }

      function onStorageChange(changes) {
        if (state.unmounted || !changes) return;
        let manualChanged = false;
        let alertsChanged = false;
        if (Object.prototype.hasOwnProperty.call(changes, logic.STORAGE_MANUAL_KEY)) {
          const value = changes[logic.STORAGE_MANUAL_KEY] ? changes[logic.STORAGE_MANUAL_KEY].newValue : null;
          state.manualItems = logic.normalizeManualItems(value);
          state.manualTouched = true;
          manualChanged = true;
        }
        if (Object.prototype.hasOwnProperty.call(changes, logic.STORAGE_ALERTS_KEY)) {
          const value = changes[logic.STORAGE_ALERTS_KEY] ? changes[logic.STORAGE_ALERTS_KEY].newValue : null;
          state.alerts = logic.normalizeAlertsState(value);
          state.alertsTouched = true;
          alertsChanged = true;
        }
        if (!manualChanged && !alertsChanged) return;
        if (alertsChanged) {
          evaluateAlerts(Date.now());
          checkReminders(Date.now());
          renderWatchlist();
          renderReminders();
          renderNotifySetting();
        }
        if (manualChanged) {
          renderSummaryViews();
          renderManualChips();
        }
      }

      function onCatalogChange() {
        if (state.unmounted) return;
        rescanDom();
        renderAll();
      }

      function onMarketChange() {
        if (state.unmounted) return;
        // Price responses may arrive on either market books or status events.
        evaluateAlerts(Date.now());
        renderSummaryViews();
        renderWatchlist();
      }

      function tick() {
        if (state.unmounted) return;
        const now = Date.now();
        let watchChanged = false;
        if (state.alerts.watchlist.length) watchChanged = evaluateAlerts(now);
        if (watchChanged) renderWatchlist();
        if (state.alerts.reminders.length) {
          checkReminders(now);
          renderReminders();
        }
      }

      function unmount() {
        if (state.unmounted) return;
        state.unmounted = true;
        if (tickTimer) {
          clearInterval(tickTimer);
          tickTimer = null;
        }
        if (statusTimer) {
          clearTimeout(statusTimer);
          statusTimer = null;
        }
        state.banners = [];
      }

      async function loadStored() {
        let stored = {};
        try {
          stored = (await storageGet([logic.STORAGE_MANUAL_KEY, logic.STORAGE_ALERTS_KEY])) || {};
        } catch (error) {
          if (!state.unmounted) {
            setInlineStatus(`Could not load saved inventory data: ${String((error && error.message) || error)}`, "error");
          }
        }
        if (state.unmounted) return;
        if (!state.manualTouched) {
          state.manualItems = logic.normalizeManualItems(stored[logic.STORAGE_MANUAL_KEY]);
        }
        if (!state.alertsTouched) {
          state.alerts = logic.normalizeAlertsState(stored[logic.STORAGE_ALERTS_KEY]);
        }
        state.loaded = true;
        renderAll();
        evaluateAlerts(Date.now());
        checkReminders(Date.now());
        renderWatchlist();
        renderReminders();
        renderNotifySetting();
      }

      // Initial synchronous mount state.
      reminderDateInput.value = toLocalInputValue(Date.now() + 3600000);
      rescanDom();
      renderAll();
      ensureCatalogItems().catch(() => {});
      loadStored().catch(() => {});
      tickTimer = setInterval(tick, TICK_MS);

      return {
        onActivate,
        onDeactivate,
        onStorageChange,
        onCatalogChange,
        onMarketChange,
        unmount,
      };
    },
  });
})();
