/*
 * Rollertools feature: league — pure logic helpers (Node-testable, no DOM/network).
 *
 * - RollerCoin league thresholds (power normalized to Ph/s; Eh/s and Zh/s
 *   supported for parsing and display).
 * - Promotion calculator (current league, next league, power still needed).
 * - Reward calculator driven by an editable, persisted rate table
 *   (coins per day per Ph/s). Default rates are clearly-labelled example
 *   estimates, NOT live RollerCoin data.
 *
 * Exported as CommonJS when available for tests; attached to
 * globalThis.RollertoolsFeatureLogic.league in the browser.
 */
(function (root) {
  "use strict";

  const MONTH_DAYS = 30;
  const PROMOTION_WARNING =
    "Promotion moves you to a different reward pool — estimated rewards there are not guaranteed to be higher than in your current league.";

  /* ------------------------------ Leagues ------------------------------ */

  const TIER_DEFS = [
    { id: "bronze-1", name: "BRONZE I", minPh: 0 },
    { id: "bronze-2", name: "BRONZE II", minPh: 25 },
    { id: "bronze-3", name: "BRONZE III", minPh: 50 },
    { id: "silver-1", name: "SILVER I", minPh: 100 },
    { id: "silver-2", name: "SILVER II", minPh: 150 },
    { id: "silver-3", name: "SILVER III", minPh: 250 },
    { id: "gold-1", name: "GOLD I", minPh: 650 },
    { id: "gold-2", name: "GOLD II", minPh: 1500 },
    { id: "gold-3", name: "GOLD III", minPh: 3500 },
    { id: "platinum-1", name: "PLATINUM I", minPh: 16000 },
    { id: "platinum-2", name: "PLATINUM II", minPh: 50000 },
    { id: "platinum-3", name: "PLATINUM III", minPh: 100000 },
    { id: "diamond-1", name: "DIAMOND I", minPh: 200000 },
    { id: "diamond-2", name: "DIAMOND II", minPh: 375000 },
    { id: "diamond-3", name: "DIAMOND III", minPh: 650000 },
    { id: "titan-1", name: "TITAN I", minPh: 1150000 },
    { id: "titan-2", name: "TITAN II", minPh: 2160000 },
    { id: "titan-3", name: "TITAN III", minPh: 4000000 },
    { id: "emerald-1", name: "EMERALD I", minPh: 13000000 },
    { id: "emerald-2", name: "EMERALD II", minPh: 25000000 },
    { id: "emerald-3", name: "EMERALD III", minPh: 70000000 },
    { id: "legend", name: "LEGEND", minPh: 1000000000 },
  ];

  // Tiers are bounded below by minPh (inclusive) and above by the next tier's
  // minPh (exclusive). maxPh is the 3-decimal display ceiling ("24.999").
  const TIERS = Object.freeze(
    TIER_DEFS.map((def, index) => {
      const next = TIER_DEFS[index + 1] || null;
      const maxExclusivePh = next ? next.minPh : Infinity;
      const maxPh = next ? Number((next.minPh - 0.001).toFixed(3)) : null;
      return Object.freeze({
        ...def,
        maxPh,
        maxExclusivePh,
        index,
      });
    })
  );

  const TIER_BY_ID = new Map(TIERS.map((tier) => [tier.id, tier]));

  function getTierById(id) {
    if (typeof id !== "string") return null;
    return TIER_BY_ID.get(id.trim().toLowerCase()) || null;
  }

  function normalizeTierTitle(title) {
    if (typeof title !== "string") return "";
    let value = title.trim().replace(/\s+/g, " ").toUpperCase();
    // Accept "Bronze 1" style public profile titles as well as "Bronze I".
    const numeric = /^([A-Z]+)\s+([123])$/.exec(value);
    if (numeric) {
      const roman = { 1: "I", 2: "II", 3: "III" }[numeric[2]];
      value = `${numeric[1]} ${roman}`;
    }
    return value;
  }

  function getTierByTitle(title) {
    const normalized = normalizeTierTitle(title);
    if (!normalized) return null;
    return TIERS.find((tier) => tier.name === normalized) || null;
  }

  /** Find the league for a power value in Ph/s (>= 0). Returns null if invalid. */
  function getTierForPower(powerPh) {
    if (typeof powerPh !== "number" || !Number.isFinite(powerPh) || powerPh < 0) return null;
    let found = TIERS[0];
    for (const tier of TIERS) {
      if (powerPh >= tier.minPh) found = tier;
      else break;
    }
    return found;
  }

  function getNextTier(tierOrId) {
    const tier = typeof tierOrId === "string" ? getTierById(tierOrId) : tierOrId;
    if (!tier || typeof tier.index !== "number") return null;
    return TIERS[tier.index + 1] || null;
  }

  function roundTo(value, digits) {
    const n = Number(value);
    if (!Number.isFinite(n)) return null;
    const factor = 10 ** digits;
    return Math.round((n + Number.EPSILON) * factor) / factor;
  }

  /**
   * Promotion calculator for a power in Ph/s.
   * Returns { valid, powerPh, current, next, powerNeeded, progress, warning }.
   */
  function getPromotionInfo(powerPh) {
    const tier = getTierForPower(powerPh);
    if (!tier) {
      return {
        valid: false,
        powerPh: null,
        current: null,
        next: null,
        powerNeeded: null,
        progress: null,
        warning: PROMOTION_WARNING,
      };
    }
    const next = getNextTier(tier);
    let powerNeeded = null;
    let progress = 1;
    if (next) {
      const rawNeeded = Math.max(0, next.minPh - powerPh);
      powerNeeded = roundTo(rawNeeded, 9);
      const span = next.minPh - tier.minPh;
      progress = span > 0 ? Math.min(1, Math.max(0, (powerPh - tier.minPh) / span)) : 1;
    }
    return {
      valid: true,
      powerPh,
      current: tier,
      next,
      powerNeeded,
      progress,
      warning: PROMOTION_WARNING,
    };
  }

  /* ------------------------------ Power parsing ------------------------ */

  // Multipliers to normalize a value to Ph/s.
  // 1 Ph/s = 1e6 Gh/s = 1e3 Th/s = 1e-3 Eh/s = 1e-6 Zh/s.
  const POWER_UNIT_FACTORS = Object.freeze({
    "": 1,
    p: 1,
    ph: 1,
    e: 1e3,
    eh: 1e3,
    z: 1e6,
    zh: 1e6,
    t: 1e-3,
    th: 1e-3,
    g: 1e-6,
    gh: 1e-6,
    mh: 1e-9,
    kh: 1e-12,
  });

  /**
   * Parse user power input (e.g. "250 Ph/s", "1.5 Eh/s", "0.25 Zh/s",
   * "1,500 Ph/s", "1500") into Ph/s. A bare number is read as Ph/s.
   * Returns a finite non-negative number or null for invalid input.
   */
  function parsePowerInput(raw) {
    if (typeof raw === "number") return Number.isFinite(raw) && raw >= 0 ? raw : null;
    if (typeof raw !== "string") return null;
    const trimmed = raw.replace(/\u00a0/g, " ").trim();
    if (!trimmed) return null;
    const match =
      /^([+-]?(?:\d{1,3}(?:,\d{3})+(?:\.\d*)?|\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*([A-Za-z][A-Za-z\s/]*)?$/.exec(
        trimmed
      );
    if (!match) return null;
    const value = Number(match[1].replace(/,/g, ""));
    if (!Number.isFinite(value) || value < 0) return null;
    let unit = (match[2] || "").toLowerCase().replace(/\s+/g, "");
    if (unit.endsWith("/s")) unit = unit.slice(0, -2);
    if (!Object.prototype.hasOwnProperty.call(POWER_UNIT_FACTORS, unit)) return null;
    return value * POWER_UNIT_FACTORS[unit];
  }

  /* ------------------------------ Coins / rates ------------------------ */

  const COINS = Object.freeze([
    Object.freeze({ id: "RLT", name: "RollerCoin Token", decimals: 4, baseRate: 0.05 }),
    Object.freeze({ id: "RST", name: "RollerCoin Stable Token", decimals: 4, baseRate: 0.05 }),
    Object.freeze({ id: "BTC", name: "Bitcoin", decimals: 8, baseRate: 0.0000001 }),
    Object.freeze({ id: "BNB", name: "BNB", decimals: 6, baseRate: 0.00001 }),
    Object.freeze({ id: "LTC", name: "Litecoin", decimals: 6, baseRate: 0.00005 }),
    Object.freeze({ id: "DOGE", name: "Dogecoin", decimals: 4, baseRate: 0.02 }),
    Object.freeze({ id: "ETH", name: "Ethereum", decimals: 6, baseRate: 0.000002 }),
    Object.freeze({ id: "TRX", name: "TRON", decimals: 4, baseRate: 0.05 }),
  ]);

  const COIN_BY_ID = new Map(COINS.map((coin) => [coin.id, coin]));

  function getCoinMeta(coin) {
    if (typeof coin !== "string") return null;
    return COIN_BY_ID.get(coin.trim().toUpperCase()) || null;
  }

  // Example multipliers per league (arbitrary starting points for the
  // editable example rate table — not real RollerCoin emission data).
  const EXAMPLE_TIER_FACTORS = Object.freeze([
    1, 1.05, 1.1, 1.2, 1.35, 1.5, 1.7, 1.9, 2.1, 2.4, 2.7, 3, 3.4, 3.8, 4.2, 4.8, 5.4, 6, 7, 8, 9, 10,
  ]);

  // DEFAULT_RATES[coin][tierId] = example coins per day per Ph/s.
  const DEFAULT_RATES = {};
  for (const coin of COINS) {
    const map = {};
    TIERS.forEach((tier, index) => {
      map[tier.id] = Number((coin.baseRate * EXAMPLE_TIER_FACTORS[index]).toPrecision(6));
    });
    DEFAULT_RATES[coin.id] = Object.freeze(map);
  }
  Object.freeze(DEFAULT_RATES);

  function getDefaultRate(coin, tierId) {
    const meta = getCoinMeta(coin);
    if (!meta) return null;
    const tier = getTierById(tierId);
    if (!tier) return null;
    return DEFAULT_RATES[meta.id][tier.id];
  }

  function getDefaultRatesForCoin(coin) {
    const meta = getCoinMeta(coin);
    if (!meta) return {};
    return { ...DEFAULT_RATES[meta.id] };
  }

  /** Parse a non-negative rate/price input string (commas and exponents allowed). */
  function parseRateInput(raw) {
    if (typeof raw === "number") return Number.isFinite(raw) && raw >= 0 ? raw : null;
    if (typeof raw !== "string") return null;
    const text = raw.replace(/\u00a0/g, " ").trim();
    if (!text) return null;
    if (
      !/^\+?(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)
    ) {
      return null;
    }
    const n = Number(text.replace(/,/g, ""));
    return Number.isFinite(n) && n >= 0 ? n : null;
  }

  /**
   * Resolve the effective rate for a coin/tier: a valid user override from
   * `rates` ({ coin: { tierId: number } }) wins, otherwise the example default.
   */
  function resolveRate(rates, coin, tierId) {
    const meta = getCoinMeta(coin);
    if (!meta) return null;
    const tier = getTierById(tierId);
    if (!tier) return null;
    if (rates && typeof rates === "object") {
      const coinRates = rates[meta.id] || rates[meta.id.toLowerCase()];
      if (coinRates && typeof coinRates === "object") {
        const value = coinRates[tier.id];
        if (value !== undefined && value !== null && value !== "") {
          const n = Number(value);
          if (Number.isFinite(n) && n >= 0) return n;
        }
      }
    }
    return DEFAULT_RATES[meta.id][tier.id];
  }

  /** Effective rate table for one coin, all 22 leagues. */
  function getRatesForCoin(rates, coin) {
    const meta = getCoinMeta(coin);
    if (!meta) return {};
    const result = {};
    for (const tier of TIERS) result[tier.id] = resolveRate(rates, meta.id, tier.id);
    return result;
  }

  /* ------------------------------ Rewards ------------------------------ */

  function normalizeOptionalPrice(value) {
    if (value === null || value === undefined || value === "") return null;
    if (typeof value === "string") {
      const parsed = parseRateInput(value);
      return parsed === null ? null : parsed;
    }
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }

  /**
   * Estimate reward for a power (Ph/s), coin, rates and optional USD price.
   * Pass `tierId` to evaluate a specific league at the same power.
   */
  function calculateRewards({ powerPh, coin = "RLT", rates = null, priceUsd = null, tierId = null } = {}) {
    const meta = getCoinMeta(coin);
    if (!meta) return { valid: false, error: "Unknown coin" };
    if (typeof powerPh !== "number" || !Number.isFinite(powerPh) || powerPh < 0) {
      return { valid: false, error: "Enter a valid non-negative mining power" };
    }
    const tier = tierId ? getTierById(tierId) : getTierForPower(powerPh);
    if (!tier) return { valid: false, error: "Unknown league" };
    const rate = resolveRate(rates, meta.id, tier.id);
    if (rate === null || !Number.isFinite(rate)) return { valid: false, error: "No rate available for this league" };
    const price = normalizeOptionalPrice(priceUsd);
    const daily = powerPh * rate;
    const monthly = daily * MONTH_DAYS;
    return {
      valid: true,
      coin: meta.id,
      coinName: meta.name,
      powerPh,
      tier,
      tierId: tier.id,
      ratePerPhPerDay: rate,
      daily,
      monthly,
      monthDays: MONTH_DAYS,
      priceUsd: price,
      usdDaily: price === null ? null : daily * price,
      usdMonthly: price === null ? null : monthly * price,
    };
  }

  /** Current vs next league estimate at the same power. */
  function compareLeagues(options = {}) {
    const current = calculateRewards(options);
    if (!current.valid) return { valid: false, error: current.error, current: null, next: null };
    const nextTier = getNextTier(current.tier);
    const next = nextTier ? calculateRewards({ ...options, tierId: nextTier.id }) : null;
    const dailyDelta = next ? next.daily - current.daily : null;
    const monthlyDelta = next ? next.monthly - current.monthly : null;
    const usdDailyDelta =
      next && next.usdDaily !== null && current.usdDaily !== null ? next.usdDaily - current.usdDaily : null;
    const usdMonthlyDelta =
      next && next.usdMonthly !== null && current.usdMonthly !== null ? next.usdMonthly - current.usdMonthly : null;
    const percentDaily = next && current.daily > 0 ? dailyDelta / current.daily : null;
    return {
      valid: true,
      current,
      next,
      nextTier,
      dailyDelta,
      monthlyDelta,
      usdDailyDelta,
      usdMonthlyDelta,
      percentDaily,
    };
  }

  /* ------------------------------ Formatting ---------------------------- */

  function formatNumber(value, maxFractionDigits = 3) {
    if (typeof value !== "number" || !Number.isFinite(value)) return "—";
    return value.toLocaleString("en-US", { maximumFractionDigits: maxFractionDigits });
  }

  /** Format a power value in Ph/s using Ph/s, Eh/s or Zh/s depending on size. */
  function formatPower(powerPh) {
    if (typeof powerPh !== "number" || !Number.isFinite(powerPh) || powerPh < 0) return "—";
    if (powerPh === 0) return "0 Ph/s";
    if (powerPh >= 1e6) return `${formatNumber(powerPh / 1e6, 4)} Zh/s`;
    if (powerPh >= 1e3) return `${formatNumber(powerPh / 1e3, 4)} Eh/s`;
    return `${formatNumber(powerPh, 4)} Ph/s`;
  }

  /** Exact league range in Ph/s (matching the threshold table). */
  function formatTierRange(tier) {
    if (!tier) return "—";
    if (tier.maxPh === null) return `≥ ${formatNumber(tier.minPh, 3)} Ph/s`;
    return `${formatNumber(tier.minPh, 3)} – ${formatNumber(tier.maxPh, 3)} Ph/s`;
  }

  /** League range with a friendly Eh/s or Zh/s alternative for large tiers. */
  function formatTierRangeDual(tier) {
    if (!tier) return "—";
    const exact = formatTierRange(tier);
    if (tier.maxPh === null) {
      return `${exact} (${formatNumber(tier.minPh / 1e6, 4)} Zh/s and above)`;
    }
    if (tier.maxPh >= 1e6) {
      const min = formatNumber(tier.minPh / 1e6, 4);
      const max = formatNumber(tier.maxPh / 1e6, 4);
      return `${exact} (${min}–${max} Zh/s)`;
    }
    if (tier.maxPh >= 1e3) {
      const min = formatNumber(tier.minPh / 1e3, 4);
      const max = formatNumber(tier.maxPh / 1e3, 4);
      return `${exact} (${min}–${max} Eh/s)`;
    }
    return exact;
  }

  /** Compact league range using the most suitable display unit. */
  function formatTierRangeShort(tier) {
    if (!tier) return "—";
    if (tier.maxPh === null) return `≥ ${formatNumber(tier.minPh / 1e6, 4)} Zh/s`;
    if (tier.maxPh >= 1e6) {
      return `${formatNumber(tier.minPh / 1e6, 4)}–${formatNumber(tier.maxPh / 1e6, 4)} Zh/s`;
    }
    if (tier.maxPh >= 1e3) {
      return `${formatNumber(tier.minPh / 1e3, 4)}–${formatNumber(tier.maxPh / 1e3, 4)} Eh/s`;
    }
    return `${formatNumber(tier.minPh, 3)}–${formatNumber(tier.maxPh, 3)} Ph/s`;
  }

  /** Format a rate for an editable text input (no grouping, no rounding drift). */
  function formatRateForInput(value) {
    const n = normalizeOptionalPrice(value);
    if (n === null) return "";
    if (n === 0) return "0";
    if (n >= 1e-6) return String(Number(n.toPrecision(10)));
    if (n >= 1e-12) return n.toFixed(12).replace(/0+$/, "").replace(/\.$/, "");
    return n.toExponential(6);
  }

  function formatCoinAmount(amount, coin = "RLT") {
    if (typeof amount !== "number" || !Number.isFinite(amount)) return "—";
    const meta = getCoinMeta(coin);
    const decimals = meta ? meta.decimals : 4;
    if (amount === 0) return "0";
    const abs = Math.abs(amount);
    if (abs < 1e-9) return amount.toExponential(3);
    const text = amount.toLocaleString("en-US", { maximumFractionDigits: decimals });
    if (text === "0" && amount !== 0) return amount.toExponential(3);
    return text;
  }

  function formatUsd(value) {
    if (typeof value !== "number" || !Number.isFinite(value)) return "—";
    if (value === 0) return "$0.00";
    const abs = Math.abs(value);
    if (abs < 0.01) {
      return `${value < 0 ? "-" : ""}$${abs.toLocaleString("en-US", { maximumFractionDigits: 6 })}`;
    }
    return `${value < 0 ? "-" : ""}$${abs.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }

  /* ------------------------------ Persisted state ---------------------- */

  const STORAGE_KEY = "leagueCalculator";

  function createDefaultState() {
    return {
      powerInput: "",
      powerPh: null,
      coin: "RLT",
      rates: {},
      prices: {},
      profileCode: "",
    };
  }

  /**
   * Sanitize stored `leagueCalculator` data from storage.local. Keeps only
   * known coins/tiers and non-negative finite numbers; falls back to defaults.
   */
  function normalizeStoredState(raw) {
    const state = createDefaultState();
    if (!raw || typeof raw !== "object") return state;

    if (typeof raw.powerInput === "string") {
      state.powerInput = raw.powerInput;
      state.powerPh = parsePowerInput(raw.powerInput);
    } else if (typeof raw.powerPh === "number" && Number.isFinite(raw.powerPh) && raw.powerPh >= 0) {
      state.powerPh = raw.powerPh;
      state.powerInput = String(raw.powerPh);
    }

    const coin = getCoinMeta(raw.coin);
    if (coin) state.coin = coin.id;

    if (raw.rates && typeof raw.rates === "object") {
      for (const meta of COINS) {
        const coinRates = raw.rates[meta.id];
        if (!coinRates || typeof coinRates !== "object") continue;
        const clean = {};
        for (const tier of TIERS) {
          const value = coinRates[tier.id];
          if (value === undefined || value === null || value === "") continue;
          const n = Number(value);
          if (Number.isFinite(n) && n >= 0) clean[tier.id] = n;
        }
        if (Object.keys(clean).length > 0) state.rates[meta.id] = clean;
      }
    }

    if (raw.prices && typeof raw.prices === "object") {
      for (const meta of COINS) {
        const value = raw.prices[meta.id];
        if (value === undefined || value === null || value === "") continue;
        const n = Number(value);
        if (Number.isFinite(n) && n >= 0) state.prices[meta.id] = n;
      }
    }

    if (typeof raw.profileCode === "string") state.profileCode = raw.profileCode;
    return state;
  }

  const api = {
    STORAGE_KEY,
    MONTH_DAYS,
    PROMOTION_WARNING,
    TIERS,
    COINS,
    DEFAULT_RATES,
    // leagues / promotion
    getTierById,
    getTierByTitle,
    getTierForPower,
    getNextTier,
    getPromotionInfo,
    normalizeTierTitle,
    // parsing / formatting
    parsePowerInput,
    parseRateInput,
    formatNumber,
    formatPower,
    formatTierRange,
    formatTierRangeDual,
    formatTierRangeShort,
    formatRateForInput,
    formatCoinAmount,
    formatUsd,
    // rates / rewards
    getCoinMeta,
    getDefaultRate,
    getDefaultRatesForCoin,
    resolveRate,
    getRatesForCoin,
    calculateRewards,
    compareLeagues,
    // stored state
    createDefaultState,
    normalizeStoredState,
  };

  root.RollertoolsFeatureLogic = root.RollertoolsFeatureLogic || {};
  root.RollertoolsFeatureLogic.league = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
