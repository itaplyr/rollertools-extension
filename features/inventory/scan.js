/*
 * Rollertools inventory DOM scanner (classic content script).
 *
 * Shared by the inline inventory stats strip on RollerCoin storage pages. It
 * resolves visible inventory cards (parts, miners, racks, ...) through the
 * cached catalog and reads their displayed quantity ("Quantity: N") when
 * present. Returns identities only; no network and no storage.
 */
(function () {
  "use strict";

  const INVENTORY_PATH_RE = /(?:inventory|storage)/i;
  const OWN_UI_SELECTOR =
    "#rollertools-page, #rt-best-grid, #rt-server-sort-wrap, .rt-inline-inventory-stats, .rt-inline-league-rail, .rt-inline-game-room, .rt-merge-tip";

  function isOwnUi(el) {
    return Boolean(el && typeof el.closest === "function" && el.closest(OWN_UI_SELECTOR));
  }

  function resolveCatalogItem(itemType, itemId) {
    const catalog = globalThis.RollertoolsCatalog;
    if (!catalog || !itemType || !itemId) return null;
    try {
      if (typeof catalog.getItem === "function") {
        const hit = catalog.getItem(itemType, itemId);
        if (hit) return hit;
      }
      if (typeof catalog.getById === "function") {
        const hit = catalog.getById(itemId, itemType);
        if (hit && (!hit.itemType || String(hit.itemType).toLowerCase() === String(itemType).toLowerCase())) return hit;
      }
    } catch (_error) {
      /* ignore */
    }
    return null;
  }

  function parseItemRef(href) {
    if (typeof href !== "string" || !href) return null;
    try {
      const core = globalThis.RollertoolsCore;
      if (core && typeof core.parseMarketplaceItemRef === "function") {
        const ref = core.parseMarketplaceItemRef(href);
        if (ref && ref.itemType && ref.itemId) return ref;
      }
    } catch (_error) {
      /* ignore */
    }
    const m = /\/marketplace\/(?:buy|sell)\/([a-z_]+)\/([A-Za-z0-9]+)/i.exec(href);
    if (m) return { itemType: m[1].toLowerCase(), itemId: m[2] };
    const m2 = /[?&]itemType=([a-z_]+)[^#]*?[?&]itemId=([A-Za-z0-9]+)/i.exec(href);
    if (m2) return { itemType: m2[1].toLowerCase(), itemId: m2[2] };
    return null;
  }

  function resolveByImage(src) {
    const catalog = globalThis.RollertoolsCatalog;
    const core = globalThis.RollertoolsCore;
    if (!catalog || typeof src !== "string" || !src) return null;
    try {
      let name = null;
      if (core && typeof core.imageBasename === "function") name = core.imageBasename(src);
      if (!name) {
        const base = src.split("?")[0].split("#")[0].split("/").pop() || "";
        name = base.replace(/\.[a-z0-9]+$/i, "").toLowerCase();
      }
      if (!name) return null;
      if (typeof catalog.getByImageName === "function") {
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

  function identityFromAttributes(el) {
    if (!el || typeof el.getAttribute !== "function") return null;
    const itemId = el.getAttribute("data-item-id") || el.getAttribute("data-itemid") || el.getAttribute("data-id");
    const itemType = el.getAttribute("data-item-type") || el.getAttribute("data-itemtype") || el.getAttribute("data-type");
    if (itemId && itemType && /^[a-z_]+$/i.test(itemType)) {
      return { itemType: itemType.toLowerCase(), itemId: itemId.trim() };
    }
    return null;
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
        const ref = parseItemRef(link.getAttribute("href") || link.getAttribute("data-href") || "");
        if (ref) refs.add(`${ref.itemType}:${ref.itemId}`);
      }
      if (refs.size > 1) break;
      best = node;
      node = node.parentElement;
    }
    return best;
  }

  function parseQuantity(card) {
    if (!card) return 1;
    const raw = typeof card.innerText === "string" && card.innerText.trim() ? card.innerText : card.textContent || "";
    const text = raw.replace(/\s+/g, " ");
    const m = /Quantity\s*:?\s*(\d+)/i.exec(text);
    if (m) {
      const n = parseInt(m[1], 10);
      if (Number.isFinite(n) && n > 0) return Math.min(1e9, n);
    }
    return 1;
  }

  function inventoryRoots() {
    const roots = [];
    const seen = new Set();
    if (INVENTORY_PATH_RE.test(location.pathname) || INVENTORY_PATH_RE.test(location.hash)) {
      if (document.body) {
        roots.push(document.body);
        seen.add(document.body);
      }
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

  /** Collect visible inventory card identities + displayed quantities. */
  function collectInventoryItems() {
    const roots = inventoryRoots();
    if (!roots.length) return [];
    const candidates = [];

    function pushCandidate(node, identity) {
      if (!node || !identity) return;
      if (isOwnUi(node)) return;
      const itemType = String(identity.itemType || "").toLowerCase();
      const itemId = String(identity.itemId || "").trim();
      if (!itemType || !itemId) return;
      // Only catalog-resolvable items so names/stats/prices can be resolved.
      const meta = resolveCatalogItem(itemType, itemId);
      if (!meta) return;
      candidates.push({
        node,
        identity: { itemType, itemId },
        quantity: parseQuantity(node),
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

      // 2) Link-driven cards (/marketplace/buy/<type>/<id> or query params).
      let linkCount = 0;
      for (const anchor of root.querySelectorAll("a[href], [data-href]")) {
        if (++linkCount > 1200) break;
        if (isOwnUi(anchor)) continue;
        const ref = parseItemRef(anchor.getAttribute("href") || anchor.getAttribute("data-href") || "");
        if (!ref) continue;
        const card = pickCardForAnchor(anchor, root);
        if (!card || isOwnUi(card)) continue;
        if (card.querySelector(".item-price-wrapper")) continue;
        pushCandidate(card, ref);
      }

      // 3) Image-driven cards resolved through the cached catalog.
      let imgCount = 0;
      for (const img of root.querySelectorAll("img[src], img[data-src]")) {
        if (++imgCount > 1800) break;
        if (isOwnUi(img)) continue;
        const src = img.getAttribute("src") || img.getAttribute("data-src") || "";
        const item = resolveByImage(src);
        if (!item || !item.itemType || !item.itemId) continue;
        const itemType = String(item.itemType).toLowerCase();
        if (itemType === "miner" && item.width && item.width > 1) {
          /* no special handling; width is stat metadata */
        }
        const card = pickCardFromImage(img, root);
        if (!card || isOwnUi(card)) continue;
        if (card.querySelector(".item-price-wrapper, a.marketplace-buy-item-card")) continue;
        if (card.querySelectorAll("img").length > 2) continue;
        pushCandidate(card, { itemType, itemId: item.itemId });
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
          // Same identity in nested nodes: keep the more specific, but avoid
          // dropping distinct items that share an outer container.
          if (kept.identity.itemType === candidate.identity.itemType && kept.identity.itemId === candidate.identity.itemId) {
            overlaps = true;
            break;
          }
          if (kept.node.contains(candidate.node) || candidate.node.contains(kept.node)) {
            if (kept.identity.itemType !== candidate.identity.itemType || kept.identity.itemId !== candidate.identity.itemId) {
              // Keep distinct inner cards even if wrappers overlap.
              continue;
            }
          }
        }
      }
      if (!overlaps) chosen.push(candidate);
    }
    return chosen.map((entry) => ({
      itemType: entry.identity.itemType,
      itemId: entry.identity.itemId,
      quantity: entry.quantity,
    }));
  }

  globalThis.RollertoolsInventoryScan = { collectInventoryItems };
})();
