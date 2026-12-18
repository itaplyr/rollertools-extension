/*
 * Rollertools core helpers (pure functions, no DOM, no network).
 *
 * Loaded as a classic script in content scripts / background / options and
 * also exported as a CommonJS module so it can be unit-tested with Node.
 */
(function (root, factory) {
  "use strict";
  const api = factory();
  root.RollertoolsCore = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const DEFAULT_API_BASE = "https://55efe773.sslip.io";
  const MICRO_PER_RLT = 1000000;
  const RARITIES = Object.freeze(["Common", "Uncommon", "Rare", "Epic", "Legendary", "Unreal"]);
  const MINER_RARITIES = RARITIES;
  const CELL_OPTIONS = Object.freeze([1, 2]);

  /* ------------------------------ API base ------------------------------ */

  /**
   * Normalize a user-entered API base URL. Bare hosts get a scheme, trailing
   * slashes and query/hash are dropped. Invalid/empty input returns the default.
   */
  function normalizeApiBase(raw) {
    if (typeof raw !== "string") return DEFAULT_API_BASE;
    let value = raw.trim();
    if (!value) return DEFAULT_API_BASE;
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
      const isLocal = /^(localhost|127\.0\.0\.1|\[::1\])(?::|\/|$)/i.test(value);
      value = `${isLocal ? "http" : "https"}://${value}`;
    }
    let url;
    try {
      url = new URL(value);
    } catch (_error) {
      return DEFAULT_API_BASE;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return DEFAULT_API_BASE;
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    let pathname = url.pathname.replace(/\/+$/, "");
    return `${url.origin}${pathname}`;
  }

  function isValidApiBase(raw) {
    if (typeof raw !== "string" || !raw.trim()) return false;
    try {
      const value = normalizeApiBase(raw);
      const url = new URL(value);
      return url.protocol === "http:" || url.protocol === "https:";
    } catch (_error) {
      return false;
    }
  }

  function apiOrigin(base) {
    try {
      return new URL(normalizeApiBase(base)).origin;
    } catch (_error) {
      return new URL(DEFAULT_API_BASE).origin;
    }
  }

  function originPattern(base) {
    return `${apiOrigin(base)}/*`;
  }

  function joinApiUrl(base, path) {
    const normalizedPath = String(path || "");
    return `${normalizeApiBase(base)}${normalizedPath.startsWith("/") ? "" : "/"}${normalizedPath}`;
  }

  /* ------------------------------- Numbers ------------------------------ */

  function toFiniteNumber(value) {
    if (value === null || value === undefined || value === "") return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  function microToRlt(micro) {
    const n = toFiniteNumber(micro);
    return n === null ? null : n / MICRO_PER_RLT;
  }

  function rltToMicro(rlt) {
    const n = toFiniteNumber(rlt);
    return n === null ? null : Math.round(n * MICRO_PER_RLT);
  }

  function roundTo(value, digits) {
    const n = toFiniteNumber(value);
    if (n === null) return null;
    const factor = 10 ** digits;
    return Math.round((n + Number.EPSILON) * factor) / factor;
  }

  /* ------------------------------- Ratios ------------------------------- */

  /**
   * RLT/PH = priceRlt / (power / 1e6)
   * RLT/%  = priceRlt / bonusPercent
   * Lower is better. Returns nulls when a denominator is unusable.
   */
  function computeRatios({ price, power, powerPh, bonusPercent } = {}) {
    const priceRlt = toFiniteNumber(price);
    let ph = toFiniteNumber(powerPh);
    if (ph === null) {
      const rawPower = toFiniteNumber(power);
      if (rawPower !== null) ph = rawPower / 1000000;
    }
    const bonus = toFiniteNumber(bonusPercent);
    const rltPerPh = priceRlt !== null && priceRlt >= 0 && ph !== null && ph > 0 ? priceRlt / ph : null;
    const rltPerPercent =
      priceRlt !== null && priceRlt >= 0 && bonus !== null && bonus > 0 ? priceRlt / bonus : null;
    return { powerPh: ph, bonusPercent: bonus, rltPerPh, rltPerPercent };
  }

  /**
   * Normalize a server ranking row. The API contract exposes rltPerPh /
   * rltPerPercent (ascending, lower is better); older payloads only had
   * phPerRlt / percentPerRlt, so those are inverted as a fallback.
   */
  function normalizeMinerRow(row, sort = "ph") {
    if (!row || typeof row !== "object") return null;
    const price = toFiniteNumber(row.price);
    const priceMicro = toFiniteNumber(row.priceMicro);
    const priceRlt = price !== null ? price : microToRlt(priceMicro);
    const power = toFiniteNumber(row.power);
    const powerPh = toFiniteNumber(row.powerPh) !== null ? toFiniteNumber(row.powerPh) : power !== null ? power / 1e6 : null;
    const bonusPercent = toFiniteNumber(row.bonusPercent);
    const computed = computeRatios({ price: priceRlt, powerPh, bonusPercent });

    let rltPerPh = toFiniteNumber(row.rltPerPh);
    if (rltPerPh === null && toFiniteNumber(row.phPerRlt) > 0) rltPerPh = 1 / Number(row.phPerRlt);
    if (rltPerPh === null) rltPerPh = computed.rltPerPh;

    let rltPerPercent = toFiniteNumber(row.rltPerPercent);
    if (rltPerPercent === null && toFiniteNumber(row.percentPerRlt) > 0) {
      rltPerPercent = 1 / Number(row.percentPerRlt);
    }
    if (rltPerPercent === null) rltPerPercent = computed.rltPerPercent;

    let ratio = toFiniteNumber(row.ratio);
    if (ratio === null || (sort === "percent" && toFiniteNumber(row.rltPerPercent) === null && toFiniteNumber(row.percentPerRlt) > 0)) {
      ratio = sort === "percent" ? rltPerPercent : rltPerPh;
    }

    return {
      ...row,
      price: priceRlt,
      priceMicro: priceMicro !== null ? priceMicro : rltToMicro(priceRlt),
      power,
      powerPh,
      bonusPercent,
      rltPerPh,
      rltPerPercent,
      ratio,
    };
  }

  function formatCompact(value, maxDigits = 4) {
    const n = toFiniteNumber(value);
    if (n === null) return "—";
    const abs = Math.abs(n);
    let digits;
    if (abs >= 1000) digits = 0;
    else if (abs >= 100) digits = 1;
    else if (abs >= 10) digits = 2;
    else if (abs >= 1) digits = 3;
    else digits = Math.min(Math.max(maxDigits, 1) + Math.max(0, Math.ceil(-Math.log10(abs)) - 1), 9);
    return n.toLocaleString("en-US", { maximumFractionDigits: digits, minimumFractionDigits: 0 });
  }

  /** Format a RLT/PH or RLT/% ratio (lower is better). */
  function formatRatio(value, kind = "ph") {
    const n = toFiniteNumber(value);
    if (n === null || n < 0) return "—";
    let text;
    if (n === 0) text = "0";
    else if (n >= 1000) text = n.toFixed(0);
    else if (n >= 100) text = n.toFixed(1);
    else text = String(Number(n.toPrecision(5)));
    return kind === "percent" ? `${text} RLT/%` : `${text} RLT/PH`;
  }

  function formatRlt(value) {
    const n = toFiniteNumber(value);
    if (n === null) return "—";
    if (n === 0) return "0";
    const text = n >= 100 ? n.toFixed(2) : String(Number(n.toPrecision(5)));
    return `${text} RLT`;
  }

  function formatPowerPh(value) {
    const n = toFiniteNumber(value);
    if (n === null) return "—";
    if (n === 0) return "0 PH";
    const text = n >= 100 ? n.toFixed(1) : String(Number(n.toPrecision(4)));
    return `${text} PH`;
  }

  const POWER_UNIT_TO_GHS = Object.freeze({ gh: 1, th: 1e3, ph: 1e6, eh: 1e9 });

  function formatPowerNumber(value) {
    if (!Number.isFinite(value)) return "0";
    if (value === 0) return "0";
    if (value >= 100) return String(Number(value.toFixed(2)));
    if (value >= 1) return String(Number(value.toFixed(3)));
    return String(Number(value.toPrecision(4)));
  }

  /**
   * Convert a RollerCoin power text (e.g. "10000000 Gh/s") to a clean
   * Ph/s or Eh/s display depending on magnitude: >= 1 Eh/s uses Eh/s,
   * everything smaller uses Ph/s. Returns null for non-power text.
   */
  function formatPowerText(raw) {
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    const match = /^([0-9][0-9\s.,\u00a0]*?)\s*(Gh|Th|Ph|Eh)\s*\/\s*s$/i.exec(trimmed);
    if (!match) return null;
    const numeric = Number(match[1].replace(/[\s,\u00a0]/g, ""));
    if (!Number.isFinite(numeric) || numeric < 0) return null;
    const factor = POWER_UNIT_TO_GHS[match[2].toLowerCase()];
    if (!factor) return null;
    const ghs = numeric * factor;
    if (ghs >= 1e9) return `${formatPowerNumber(ghs / 1e9)} Eh/s`;
    return `${formatPowerNumber(ghs / 1e6)} Ph/s`;
  }

  /** Parse the first number out of a price string like "1,234.5 RLT" or "0.41". */
  function parsePriceText(text) {
    if (typeof text === "number") return Number.isFinite(text) ? text : null;
    if (typeof text !== "string") return null;
    const match = text.replace(/\u00a0/g, " ").match(/-?\d[\d\s.,']*/);
    if (!match) return null;
    let raw = match[0].replace(/[\s']/g, "");
    const hasDot = raw.includes(".");
    const hasComma = raw.includes(",");
    if (hasDot && hasComma) {
      // Assume the last separator is the decimal separator.
      if (raw.lastIndexOf(",") > raw.lastIndexOf(".")) raw = raw.replace(/\./g, "").replace(",", ".");
      else raw = raw.replace(/,/g, "");
    } else if (hasComma) {
      const parts = raw.split(",");
      if (parts.length === 2 && parts[1].length > 0 && parts[1].length <= 2) raw = parts.join(".");
      else raw = parts.join("");
    }
    const n = parseFloat(raw);
    return Number.isFinite(n) ? n : null;
  }

  /* ------------------------------ JWT / ids ----------------------------- */

  function base64UrlDecodeToString(input) {
    let b64 = String(input).replace(/-/g, "+").replace(/_/g, "/");
    b64 += "=".repeat((4 - (b64.length % 4)) % 4);
    if (typeof atob === "function") {
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return typeof TextDecoder === "function" ? new TextDecoder().decode(bytes) : bin;
    }
    if (typeof Buffer !== "undefined") return Buffer.from(b64, "base64").toString("utf8");
    throw new Error("No base64 decoder available");
  }

  /** Decode (without verifying) a JWT payload. Never throws. */
  function decodeJwtPayload(token) {
    if (typeof token !== "string") return null;
    const parts = token.split(".");
    if (parts.length < 2) return null;
    try {
      const payload = JSON.parse(base64UrlDecodeToString(parts[1]));
      return payload && typeof payload === "object" ? payload : null;
    } catch (_error) {
      return null;
    }
  }

  function jwtExpiresAt(token) {
    const payload = decodeJwtPayload(token);
    const exp = payload && Number(payload.exp);
    return Number.isFinite(exp) ? exp : null;
  }

  function itemKey(itemType, itemId) {
    return `${itemType}:${itemId}`;
  }

  /** Extract { itemType, itemId } from a marketplace/inventory URL or path. */
  function parseMarketplaceItemRef(href) {
    if (typeof href !== "string" || !href) return null;
    let url;
    try {
      url = new URL(href, "https://rollercoin.com");
    } catch (_error) {
      return null;
    }
    const path = decodeURIComponent(url.pathname);
    const patterns = [
      /\/marketplace\/(?:buy|sell|item|orders|history)\/([^/]+)\/([^/]+)/i,
      /\/marketplace\/([^/]+)\/([^/#]+)\/?$/i,
    ];
    for (const re of patterns) {
      const m = re.exec(path);
      if (m && m[1] && m[2] && !["buy", "sell", "item", "orders", "history"].includes(m[1].toLowerCase())) {
        return { itemType: m[1], itemId: m[2] };
      }
    }
    const qType = url.searchParams.get("itemType") || url.searchParams.get("item_type");
    const qId = url.searchParams.get("itemId") || url.searchParams.get("item_id");
    if (qType && qId) return { itemType: qType, itemId: qId };
    return null;
  }

  /** Accept a profile URL (rollercoin.com/p/<code>/) or a bare code. */
  function parseProfileCodeInput(raw) {
    if (typeof raw !== "string") return null;
    let value = raw.trim();
    if (!value) return null;
    const urlMatch = /\/p\/([A-Za-z0-9_-]{4,32})/i.exec(value);
    if (urlMatch) value = urlMatch[1];
    return /^[A-Za-z0-9_-]{4,32}$/.test(value) ? value : null;
  }

  function parseRollercoinUserId(raw) {
    if (typeof raw !== "string") return null;
    const value = raw.trim();
    return /^[A-Za-z0-9_-]{6,64}$/.test(value) ? value : null;
  }

  /* ------------------------------- Catalog ------------------------------ */

  function imageBasename(imageUrl) {
    if (typeof imageUrl !== "string" || !imageUrl) return null;
    try {
      const path = new URL(imageUrl, "https://static.rollercoin.com").pathname;
      const base = path.split("/").pop() || "";
      const noExt = base.replace(/\.[a-z0-9]+$/i, "");
      return noExt ? noExt.toLowerCase() : null;
    } catch (_error) {
      return null;
    }
  }

  /** Build lookup indexes for the catalog (by `type:id`, by id, by image filename). */
  function buildCatalogIndex(items) {
    const byKey = new Map();
    const byId = new Map();
    const byImage = new Map();
    const list = Array.isArray(items) ? items : [];
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const itemType = item.itemType || item.item_type;
      const itemId = item.itemId || item.item_id;
      if (!itemType || !itemId) continue;
      const normalized = {
        ...item,
        itemType,
        itemId,
        power: toFiniteNumber(item.power),
        powerPh:
          toFiniteNumber(item.powerPh) !== null
            ? toFiniteNumber(item.powerPh)
            : toFiniteNumber(item.power) !== null
              ? toFiniteNumber(item.power) / 1e6
              : null,
        bonusPercent: toFiniteNumber(item.bonusPercent),
        width: toFiniteNumber(item.width),
        level: toFiniteNumber(item.level),
      };
      byKey.set(itemKey(itemType, itemId), normalized);
      if (!byId.has(itemId)) byId.set(itemId, normalized);
      const img = imageBasename(normalized.imageUrl);
      if (img && !byImage.has(img)) byImage.set(img, normalized);
    }
    return { byKey, byId, byImage, size: byKey.size };
  }

  /* --------------------------- Query + fetch util ----------------------- */

  function buildQuery(params) {
    const sp = new URLSearchParams();
    for (const [key, value] of Object.entries(params || {})) {
      if (value === null || value === undefined || value === "") continue;
      if (Array.isArray(value)) {
        if (value.length === 0) continue;
        sp.set(key, value.join(","));
      } else if (typeof value === "boolean") {
        if (value) sp.set(key, "1");
      } else {
        sp.set(key, String(value));
      }
    }
    const qs = sp.toString();
    return qs ? `?${qs}` : "";
  }

  /* ------------------------- DEFLATE / order book ----------------------- */

  function base64ToBytes(b64) {
    if (typeof b64 !== "string" || !b64) return null;
    const clean = b64.replace(/\s+/g, "");
    if (!clean) return null;
    if (typeof atob === "function") {
      try {
        const bin = atob(clean);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return bytes;
      } catch (_error) {
        return null;
      }
    }
    if (typeof Buffer !== "undefined") {
      try {
        return new Uint8Array(Buffer.from(clean, "base64"));
      } catch (_error) {
        return null;
      }
    }
    return null;
  }

  /**
   * Pure-JS zlib/DEFLATE inflater fallback (used when DecompressionStream is
   * unavailable). Supports stored, fixed and dynamic Huffman blocks.
   * Returns null on malformed input.
   */
  function inflateZlib(bytes) {
    if (!bytes || bytes.length < 6) return null;
    const cmf = bytes[0];
    const flg = bytes[1];
    if ((cmf & 0x0f) !== 8) return null;
    if (((cmf << 8) | flg) % 31 !== 0) return null;
    if (flg & 0x20) return null; // preset dictionary not supported
    let pos = 2;
    let bitBuf = 0;
    let bitCnt = 0;
    const out = [];
    const MAX_OUTPUT = 4 * 1024 * 1024;

    function fail() {
      throw new Error("inflate");
    }

    function readBits(n) {
      while (bitCnt < n) {
        if (pos >= bytes.length) fail();
        bitBuf |= bytes[pos++] << bitCnt;
        bitCnt += 8;
      }
      const value = bitBuf & ((1 << n) - 1);
      bitBuf >>>= n;
      bitCnt -= n;
      return value;
    }

    function buildHuffman(lengths) {
      let maxBits = 0;
      for (const len of lengths) if (len > maxBits) maxBits = len;
      if (maxBits === 0) return { maxBits: 0, codes: new Map() };
      const blCount = new Array(maxBits + 1).fill(0);
      for (const len of lengths) if (len) blCount[len]++;
      const nextCode = new Array(maxBits + 1).fill(0);
      let code = 0;
      for (let bits = 1; bits <= maxBits; bits++) {
        code = (code + blCount[bits - 1]) << 1;
        nextCode[bits] = code;
      }
      const codes = new Map();
      for (let sym = 0; sym < lengths.length; sym++) {
        const len = lengths[sym];
        if (!len) continue;
        codes.set(len * 65536 + nextCode[len], sym);
        nextCode[len]++;
      }
      return { maxBits, codes };
    }

    function decodeSymbol(huff) {
      let code = 0;
      for (let len = 1; len <= huff.maxBits; len++) {
        code = (code << 1) | readBits(1);
        const sym = huff.codes.get(len * 65536 + code);
        if (sym !== undefined) return sym;
      }
      return fail();
    }

    const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
    const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
    const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
    const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
    const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
    const fixedLit = buildHuffman([
      ...new Array(144).fill(8),
      ...new Array(112).fill(9),
      ...new Array(24).fill(7),
      ...new Array(8).fill(8),
    ]);
    const fixedDist = buildHuffman(new Array(32).fill(5));

    function inflateBlock(litHuff, distHuff) {
      for (;;) {
        const sym = decodeSymbol(litHuff);
        if (sym < 256) {
          out.push(sym);
        } else if (sym === 256) {
          return;
        } else {
          const li = sym - 257;
          if (li < 0 || li >= LENGTH_BASE.length) fail();
          const length = LENGTH_BASE[li] + (LENGTH_EXTRA[li] ? readBits(LENGTH_EXTRA[li]) : 0);
          const di = decodeSymbol(distHuff);
          if (di < 0 || di >= DIST_BASE.length) fail();
          const dist = DIST_BASE[di] + (DIST_EXTRA[di] ? readBits(DIST_EXTRA[di]) : 0);
          if (dist > out.length) fail();
          for (let i = 0; i < length; i++) out.push(out[out.length - dist]);
        }
        if (out.length > MAX_OUTPUT) fail();
      }
    }

    try {
      let isFinal = 0;
      while (!isFinal) {
        isFinal = readBits(1);
        const type = readBits(2);
        if (type === 0) {
          bitBuf = 0;
          bitCnt = 0;
          if (pos + 4 > bytes.length) fail();
          const len = bytes[pos] | (bytes[pos + 1] << 8);
          const nlen = bytes[pos + 2] | (bytes[pos + 3] << 8);
          pos += 4;
          if ((len ^ 0xffff) !== nlen || pos + len > bytes.length) fail();
          for (let i = 0; i < len; i++) out.push(bytes[pos++]);
        } else if (type === 1) {
          inflateBlock(fixedLit, fixedDist);
        } else if (type === 2) {
          const hlit = readBits(5) + 257;
          const hdist = readBits(5) + 1;
          const hclen = readBits(4) + 4;
          if (hlit > 286 || hdist > 30) fail();
          const clLens = new Array(19).fill(0);
          for (let i = 0; i < hclen; i++) clLens[CL_ORDER[i]] = readBits(3);
          const clHuff = buildHuffman(clLens);
          const lens = [];
          const total = hlit + hdist;
          while (lens.length < total) {
            const sym = decodeSymbol(clHuff);
            if (sym < 16) {
              lens.push(sym);
            } else if (sym === 16) {
              if (lens.length === 0) fail();
              const prev = lens[lens.length - 1];
              const repeat = readBits(2) + 3;
              for (let i = 0; i < repeat; i++) lens.push(prev);
            } else if (sym === 17) {
              const repeat = readBits(3) + 3;
              for (let i = 0; i < repeat; i++) lens.push(0);
            } else {
              const repeat = readBits(7) + 11;
              for (let i = 0; i < repeat; i++) lens.push(0);
            }
          }
          if (lens.length > total) fail();
          inflateBlock(buildHuffman(lens.slice(0, hlit)), buildHuffman(lens.slice(hlit)));
        } else {
          fail();
        }
        if (out.length > MAX_OUTPUT) fail();
      }
    } catch (_error) {
      return null;
    }
    return Uint8Array.from(out);
  }

  async function inflateViaStream(raw) {
    if (typeof DecompressionStream !== "function" || typeof Response !== "function" || typeof Blob !== "function") {
      return null;
    }
    try {
      const stream = new Blob([raw]).stream().pipeThrough(new DecompressionStream("deflate"));
      const buffer = await new Response(stream).arrayBuffer();
      return new Uint8Array(buffer);
    } catch (_error) {
      return null;
    }
  }

  /**
   * Decode the binary order-book payload:
   *   uint16 BE level count, uint64 BE base price (micro-RLT),
   *   count * (uint32 BE cumulative price delta, uint32 BE quantity).
   */
  function parseTradeOfferBytes(bytes) {
    if (!bytes || bytes.length < 10) return [];
    const count = (bytes[0] << 8) | bytes[1];
    const need = 10 + count * 8;
    if (bytes.length < need) return [];
    let base = 0n;
    for (let i = 2; i < 10; i++) base = (base << 8n) | BigInt(bytes[i]);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const levels = [];
    let acc = base;
    for (let i = 0; i < count; i++) {
      const offset = 10 + i * 8;
      const delta = view.getUint32(offset, false);
      const qty = view.getUint32(offset + 4, false);
      acc += BigInt(delta);
      if (qty === 0) continue;
      const price = Number(acc);
      if (!Number.isSafeInteger(price)) continue;
      levels.push({ price, qty });
    }
    return levels;
  }

  /** Async decode: browser DecompressionStream first, pure-JS inflater fallback. */
  async function decodeTradeOffers(b64) {
    if (typeof b64 !== "string" || b64.length === 0) return [];
    const raw = base64ToBytes(b64);
    if (!raw || raw.length === 0) return [];
    // Prefer the browser's native inflater; fall back to the pure-JS decoder
    // when DecompressionStream is missing or rejects the payload.
    let inflated = await inflateViaStream(raw);
    if (!inflated) inflated = inflateZlib(raw);
    if (!inflated) return [];
    return parseTradeOfferBytes(inflated);
  }

  /** Synchronous pure-JS decode (used by tests and as an offline fallback). */
  function decodeTradeOffersSync(b64) {
    const raw = base64ToBytes(b64);
    if (!raw) return [];
    const inflated = inflateZlib(raw);
    if (!inflated) return [];
    return parseTradeOfferBytes(inflated);
  }

  function createEmptyBook(itemType, itemId, currency = "RLT") {
    return {
      itemType,
      itemId,
      currency: currency || "RLT",
      levels: [],
      bestAsk: null,
      bestAskQty: null,
      levelCount: 0,
      totalCount: 0,
      allowedPriceMin: null,
      allowedPriceMax: null,
      updatedAt: 0,
    };
  }

  function intOrNull(value) {
    if (value === null || value === undefined || value === "") return null;
    const n = Number(value);
    return Number.isFinite(n) ? Math.trunc(n) : null;
  }

  /**
   * Parse a RollerCoin notification socket message. Returns a normalized
   * order-book update for `marketplace_orders_update`, otherwise null.
   */
  async function parseMarketMessage(message) {
    if (!message || typeof message !== "object") return null;
    if (message.cmd !== "marketplace_orders_update") return null;
    const value = message.value;
    if (!value || typeof value !== "object") return null;
    const itemType = typeof value.item_type === "string" ? value.item_type : null;
    const itemId = typeof value.item_id === "string" ? value.item_id : null;
    if (!itemType || !itemId) return null;
    const currency = typeof value.currency === "string" && value.currency ? value.currency : "RLT";
    const data = value.data && typeof value.data === "object" ? value.data : {};
    const tradeOffers = typeof data.tradeOffers === "string" ? data.tradeOffers : "";
    const levels = await decodeTradeOffers(tradeOffers);
    const bestAsk = levels.length > 0 ? levels[0].price : null;
    const bestAskQty = levels.length > 0 ? levels[0].qty : null;
    let totalCount = intOrNull(data.totalCount);
    if (totalCount === null) totalCount = levels.reduce((sum, level) => sum + level.qty, 0);
    return {
      itemType,
      itemId,
      currency,
      levels,
      bestAsk,
      bestAskQty,
      levelCount: levels.length,
      totalCount,
      allowedPriceMin: intOrNull(data.allowedPriceMin),
      allowedPriceMax: intOrNull(data.allowedPriceMax),
      updatedAt: Date.now(),
    };
  }

  return {
    DEFAULT_API_BASE,
    MICRO_PER_RLT,
    RARITIES,
    MINER_RARITIES,
    CELL_OPTIONS,
    normalizeApiBase,
    isValidApiBase,
    apiOrigin,
    originPattern,
    joinApiUrl,
    toFiniteNumber,
    microToRlt,
    rltToMicro,
    roundTo,
    computeRatios,
    normalizeMinerRow,
    formatCompact,
    formatRatio,
    formatRlt,
    formatPowerPh,
    formatPowerText,
    parsePriceText,
    decodeJwtPayload,
    jwtExpiresAt,
    itemKey,
    parseMarketplaceItemRef,
    parseProfileCodeInput,
    parseRollercoinUserId,
    imageBasename,
    buildCatalogIndex,
    buildQuery,
    base64ToBytes,
    inflateZlib,
    parseTradeOfferBytes,
    decodeTradeOffers,
    decodeTradeOffersSync,
    createEmptyBook,
    parseMarketMessage,
  };
});
