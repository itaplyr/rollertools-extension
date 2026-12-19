/*
 * Rollertools feature: events — pure logic helpers (Node-testable, no DOM/network).
 * Exported as CommonJS when available for tests; attached to
 * globalThis.RollertoolsFeatureLogic.events in the browser.
 *
 * Everything here is manual/offline estimation: no RollerCoin endpoints are
 * called and the default template is clearly an editable example.
 */
(function (root) {
  "use strict";

  const STORAGE_KEY = "eventsPlanner";
  const STATE_VERSION = 1;
  const MAX_HISTORY = 50;
  const DAY_MS = 24 * 60 * 60 * 1000;

  /* Default template (editable example, NOT live event data). */
  const DEFAULT_ACTIONS = Object.freeze([
    { label: "Spend 1 RLT in-game (example)", pointsPerUnit: 1000, costRlt: 1 },
    { label: "Marketplace trade (example)", pointsPerUnit: 150, costRlt: 1 },
    { label: "Complete expedition (example)", pointsPerUnit: 2000, costRlt: 1 },
    { label: "Buy event bundle (example)", pointsPerUnit: 5000, costRlt: 4 },
  ]);

  const DEFAULT_TIERS = Object.freeze([
    { level: 1, points: 500, reward: "Example reward 1 (edit)" },
    { level: 2, points: 1500, reward: "Example reward 2 (edit)" },
    { level: 3, points: 3000, reward: "Example reward 3 (edit)" },
    { level: 4, points: 6000, reward: "Example reward 4 (edit)" },
    { level: 5, points: 10000, reward: "Example reward 5 (edit)" },
    { level: 6, points: 15000, reward: "Example reward 6 (edit)" },
    { level: 7, points: 25000, reward: "Example reward 7 (edit)" },
    { level: 8, points: 40000, reward: "Example reward 8 (edit)" },
  ]);

  /* ------------------------------- Helpers ------------------------------ */

  function toFiniteNumber(value) {
    if (value === null || value === undefined || value === "") return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  function nonNegative(value, fallback = 0) {
    const n = toFiniteNumber(value);
    return n === null ? fallback : Math.max(0, n);
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function pad2(value) {
    return String(value).padStart(2, "0");
  }

  /** Accept epoch ms, Date, ISO string, or numeric string. Returns ms or null. */
  function toEpoch(value) {
    if (value instanceof Date) {
      const t = value.getTime();
      return Number.isFinite(t) ? t : null;
    }
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (!trimmed) return null;
      if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
        const n = Number(trimmed);
        return Number.isFinite(n) ? n : null;
      }
      const t = Date.parse(trimmed);
      return Number.isFinite(t) ? t : null;
    }
    return null;
  }

  function makeId(prefix = "id", now = Date.now()) {
    const stamp = Number.isFinite(Number(now)) ? Number(now).toString(36) : Date.now().toString(36);
    const rand = Math.random().toString(36).slice(2, 7);
    return `${prefix}-${stamp}-${rand}`;
  }

  function formatPoints(value) {
    const n = toFiniteNumber(value);
    if (n === null) return "—";
    return n.toLocaleString("en-US", { maximumFractionDigits: 2 });
  }

  function formatRlt(value) {
    const n = toFiniteNumber(value);
    if (n === null) return "—";
    return `${n.toLocaleString("en-US", { maximumFractionDigits: 2 })} RLT`;
  }

  /* ------------------------------ Normalizing --------------------------- */

  function normalizeAction(raw, index = 0) {
    const item = raw && typeof raw === "object" ? raw : {};
    const label = typeof item.label === "string" ? item.label : item.label == null ? "" : String(item.label);
    return {
      id: typeof item.id === "string" && item.id.trim() ? item.id.trim() : `action-${index + 1}`,
      label,
      pointsPerUnit: nonNegative(item.pointsPerUnit, 0),
      costRlt: nonNegative(item.costRlt != null ? item.costRlt : item.cost, 0),
    };
  }

  function normalizeActions(rawList) {
    if (!Array.isArray(rawList)) return [];
    const used = new Set();
    const result = [];
    rawList.forEach((raw, index) => {
      if (!raw || typeof raw !== "object") return;
      const action = normalizeAction(raw, index);
      let id = action.id;
      let suffix = 2;
      while (used.has(id)) {
        id = `${action.id}-${suffix++}`;
      }
      used.add(id);
      action.id = id;
      result.push(action);
    });
    return result;
  }

  function normalizeTier(raw, index = 0) {
    const item = raw && typeof raw === "object" ? raw : {};
    const levelRaw = toFiniteNumber(item.level);
    const level = levelRaw === null ? index + 1 : Math.max(1, Math.trunc(levelRaw));
    const reward = typeof item.reward === "string" ? item.reward : item.reward == null ? "" : String(item.reward);
    return {
      id: typeof item.id === "string" && item.id.trim() ? item.id.trim() : `tier-${index + 1}`,
      level,
      points: nonNegative(item.points, 0),
      reward,
    };
  }

  function normalizeTiers(rawList) {
    if (!Array.isArray(rawList)) return [];
    const used = new Set();
    const result = [];
    rawList.forEach((raw, index) => {
      if (!raw || typeof raw !== "object") return;
      const tier = normalizeTier(raw, index);
      let id = tier.id;
      let suffix = 2;
      while (used.has(id)) {
        id = `${tier.id}-${suffix++}`;
      }
      used.add(id);
      tier.id = id;
      result.push(tier);
    });
    return result;
  }

  function createDefaultTiers(now = Date.now()) {
    // `now` only keeps the signature parallel with createDefaultEvent.
    void now;
    return DEFAULT_TIERS.map((tier, index) => ({
      id: `tier-example-${index + 1}`,
      level: tier.level,
      points: tier.points,
      reward: tier.reward,
    }));
  }

  function createDefaultActions() {
    return DEFAULT_ACTIONS.map((action, index) => ({
      id: `action-example-${index + 1}`,
      label: action.label,
      pointsPerUnit: action.pointsPerUnit,
      costRlt: action.costRlt,
    }));
  }

  function createDefaultEvent(now = Date.now()) {
    const nowMs = toEpoch(now);
    const base = nowMs === null ? Date.now() : nowMs;
    return {
      name: "Example event (edit me)",
      isExample: true,
      startAt: new Date(base).toISOString(),
      endAt: new Date(base + 3 * DAY_MS).toISOString(),
      currentPoints: 0,
      targetPoints: 10000,
      budgetRlt: 50,
      pointsPerRltOverride: 0,
      actions: createDefaultActions(),
      tiers: createDefaultTiers(base),
    };
  }

  function createDefaultState(now = Date.now()) {
    return {
      version: STATE_VERSION,
      event: createDefaultEvent(now),
      history: [],
    };
  }

  function normalizeEvent(raw, now = Date.now()) {
    const base = createDefaultEvent(now);
    if (!raw || typeof raw !== "object") return base;
    const endRaw = raw.endAt != null ? raw.endAt : raw.end;
    const endEpoch = toEpoch(endRaw);
    return {
      name: typeof raw.name === "string" ? raw.name : "",
      isExample: Boolean(raw.isExample),
      startAt: toEpoch(raw.startAt) !== null ? raw.startAt : base.startAt,
      endAt: endEpoch !== null ? (typeof endRaw === "string" ? endRaw : new Date(endEpoch).toISOString()) : base.endAt,
      currentPoints: nonNegative(raw.currentPoints, 0),
      targetPoints: nonNegative(raw.targetPoints, 0),
      budgetRlt: nonNegative(raw.budgetRlt, 0),
      pointsPerRltOverride: nonNegative(raw.pointsPerRltOverride, 0),
      actions: Array.isArray(raw.actions) ? normalizeActions(raw.actions) : base.actions,
      tiers: Array.isArray(raw.tiers) ? normalizeTiers(raw.tiers) : base.tiers,
    };
  }

  function normalizeHistoryItem(raw, now = Date.now()) {
    if (!raw || typeof raw !== "object") return null;
    const archivedEpoch = toEpoch(raw.archivedAt);
    const rewards = Array.isArray(raw.rewards)
      ? raw.rewards
          .filter((item) => item && typeof item === "object")
          .map((item, index) => ({
            level: toFiniteNumber(item.level) === null ? index + 1 : Math.trunc(toFiniteNumber(item.level)),
            points: nonNegative(item.points, 0),
            reward: typeof item.reward === "string" ? item.reward : item.reward == null ? "" : String(item.reward),
          }))
      : [];
    const name = typeof raw.name === "string" ? raw.name : "";
    return {
      id: typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : makeId("snapshot", now),
      archivedAt: archivedEpoch !== null ? new Date(archivedEpoch).toISOString() : new Date(toEpoch(now) ?? Date.now()).toISOString(),
      name: name || "Untitled event",
      startAt: toEpoch(raw.startAt) !== null ? raw.startAt : null,
      endAt: toEpoch(raw.endAt) !== null ? raw.endAt : null,
      currentPoints: nonNegative(raw.currentPoints, 0),
      targetPoints: nonNegative(raw.targetPoints, 0),
      budgetRlt: nonNegative(raw.budgetRlt, 0),
      pointsNeeded: nonNegative(raw.pointsNeeded, 0),
      estimatedSpend: toFiniteNumber(raw.estimatedSpend),
      reachedTier:
        raw.reachedTier && typeof raw.reachedTier === "object"
          ? {
              level: Math.trunc(toFiniteNumber(raw.reachedTier.level) ?? 1),
              points: nonNegative(raw.reachedTier.points, 0),
              reward: typeof raw.reachedTier.reward === "string" ? raw.reachedTier.reward : "",
            }
          : null,
      nextTier:
        raw.nextTier && typeof raw.nextTier === "object"
          ? {
              level: Math.trunc(toFiniteNumber(raw.nextTier.level) ?? 1),
              points: nonNegative(raw.nextTier.points, 0),
              reward: typeof raw.nextTier.reward === "string" ? raw.nextTier.reward : "",
            }
          : null,
      reachedCount: Math.max(0, Math.trunc(nonNegative(raw.reachedCount, 0))),
      tiersTotal: Math.max(0, Math.trunc(nonNegative(raw.tiersTotal, 0))),
      rewards,
      rewardsSummary: typeof raw.rewardsSummary === "string" ? raw.rewardsSummary : summarizeRewards(rewards),
      completed: Boolean(raw.completed),
      notes: typeof raw.notes === "string" ? raw.notes : "",
    };
  }

  function normalizeHistory(raw) {
    if (!Array.isArray(raw)) return [];
    return raw
      .map((item) => normalizeHistoryItem(item))
      .filter(Boolean)
      .slice(0, MAX_HISTORY);
  }

  function normalizeState(raw, now = Date.now()) {
    if (!raw || typeof raw !== "object") return createDefaultState(now);
    return {
      version: STATE_VERSION,
      event: normalizeEvent(raw.event, now),
      history: normalizeHistory(raw.history),
    };
  }

  /* ------------------------------ Calculation --------------------------- */

  function actionPointsPerRlt(action) {
    if (!action || typeof action !== "object") return null;
    const points = toFiniteNumber(action.pointsPerUnit);
    const cost = toFiniteNumber(action.costRlt);
    if (points === null || cost === null) return null;
    if (points <= 0 || cost <= 0) return null;
    return points / cost;
  }

  /**
   * Return a sorted copy of actions with derived `pointsPerRlt` and `rank`
   * (highest points per RLT first, invalid actions last). Input is untouched.
   */
  function compareActions(actions) {
    const rows = normalizeActions(actions).map((action) => ({
      ...action,
      pointsPerRlt: actionPointsPerRlt(action),
    }));
    rows.sort((a, b) => {
      if (a.pointsPerRlt === null && b.pointsPerRlt === null) return 0;
      if (a.pointsPerRlt === null) return 1;
      if (b.pointsPerRlt === null) return -1;
      if (b.pointsPerRlt !== a.pointsPerRlt) return b.pointsPerRlt - a.pointsPerRlt;
      if (b.pointsPerUnit !== a.pointsPerUnit) return b.pointsPerUnit - a.pointsPerUnit;
      return a.label.localeCompare(b.label);
    });
    const bestId = rows.length && rows[0].pointsPerRlt !== null ? rows[0].id : null;
    return rows.map((row, index) => ({
      ...row,
      rank: index + 1,
      isBest: row.id === bestId,
    }));
  }

  function bestAction(actions) {
    const rows = compareActions(actions);
    return rows.length && rows[0].pointsPerRlt !== null ? rows[0] : null;
  }

  function pointsNeeded(currentPoints, targetPoints) {
    const current = nonNegative(currentPoints, 0);
    const target = nonNegative(targetPoints, 0);
    return Math.max(0, target - current);
  }

  function estimateRltSpend(neededPoints, pointsPerRlt) {
    const needed = nonNegative(neededPoints, 0);
    if (needed <= 0) return 0;
    const rate = toFiniteNumber(pointsPerRlt);
    if (rate === null || rate <= 0) return null;
    return needed / rate;
  }

  /**
   * Evaluate reward tiers against current points. Tiers are returned sorted by
   * points (ascending) with `reached`, `isCurrent` (highest reached), and
   * `isNext` flags, plus progress toward the next tier.
   */
  function evaluateTiers(tiers, currentPoints) {
    const current = nonNegative(currentPoints, 0);
    const sorted = normalizeTiers(tiers).sort((a, b) => {
      if (a.points !== b.points) return a.points - b.points;
      if (a.level !== b.level) return a.level - b.level;
      return a.id.localeCompare(b.id);
    });
    let currentTier = null;
    let nextTier = null;
    const evaluated = sorted.map((tier) => {
      const reached = tier.points <= current;
      if (reached) currentTier = tier;
      else if (!nextTier) nextTier = tier;
      return {
        ...tier,
        reached,
        isCurrent: false,
        isNext: false,
        pointsRemaining: Math.max(0, tier.points - current),
      };
    });
    let reachedCount = 0;
    for (const tier of evaluated) {
      if (tier.reached) {
        reachedCount += 1;
        if (currentTier && tier.id === currentTier.id) tier.isCurrent = true;
      } else if (nextTier && tier.id === nextTier.id) {
        tier.isNext = true;
      }
    }
    let progressPercent = 0;
    if (evaluated.length === 0) {
      progressPercent = 0;
    } else if (!nextTier) {
      progressPercent = 100;
    } else {
      const floor = currentTier ? currentTier.points : 0;
      const ceiling = nextTier.points;
      progressPercent = ceiling > floor ? clamp(((current - floor) / (ceiling - floor)) * 100, 0, 100) : 100;
    }
    return {
      tiers: evaluated,
      reachedCount,
      totalCount: evaluated.length,
      currentTier,
      nextTier,
      toNextPoints: nextTier ? Math.max(0, nextTier.points - current) : 0,
      progressPercent,
    };
  }

  function lookupTier(points, tiers) {
    const result = evaluateTiers(tiers, points);
    return result.currentTier;
  }

  /* ------------------------------- Countdown ---------------------------- */

  function formatCountdown(ms) {
    const n = toFiniteNumber(ms);
    if (n === null) return "—";
    if (n <= 0) return "Ended";
    const totalSeconds = Math.floor(n / 1000);
    const days = Math.floor(totalSeconds / 86400);
    const hours = Math.floor((totalSeconds % 86400) / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    if (days > 0) return `${days}d ${hours}h ${minutes}m`;
    if (hours > 0) return `${hours}h ${pad2(minutes)}m ${pad2(seconds)}s`;
    return `${pad2(minutes)}:${pad2(seconds)}`;
  }

  function computeCountdown(endAt, now = Date.now()) {
    const end = toEpoch(endAt);
    const nowMs = toEpoch(now);
    if (end === null) {
      return { valid: false, expired: false, ms: null, text: "No end time", days: 0, hours: 0, minutes: 0, seconds: 0 };
    }
    const reference = nowMs === null ? Date.now() : nowMs;
    const diff = end - reference;
    if (diff <= 0) {
      return { valid: true, expired: true, ms: 0, text: "Ended", days: 0, hours: 0, minutes: 0, seconds: 0 };
    }
    const totalSeconds = Math.floor(diff / 1000);
    const days = Math.floor(totalSeconds / 86400);
    const hours = Math.floor((totalSeconds % 86400) / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    return {
      valid: true,
      expired: false,
      ms: diff,
      text: formatCountdown(diff),
      days,
      hours,
      minutes,
      seconds,
    };
  }

  /* -------------------------------- Planning ---------------------------- */

  function planEvent(event, now = Date.now()) {
    const ev = event && typeof event === "object" ? event : {};
    const currentPoints = nonNegative(ev.currentPoints, 0);
    const targetPoints = nonNegative(ev.targetPoints, 0);
    const budgetRlt = nonNegative(ev.budgetRlt, 0);
    const overrideRaw = toFiniteNumber(ev.pointsPerRltOverride);
    const overrideValid = overrideRaw !== null && overrideRaw > 0;

    const ranked = compareActions(ev.actions);
    const best = ranked.length && ranked[0].pointsPerRlt !== null ? ranked[0] : null;
    const effectivePointsPerRlt = overrideValid ? overrideRaw : best ? best.pointsPerRlt : null;
    const needed = pointsNeeded(currentPoints, targetPoints);
    const estimatedSpend = estimateRltSpend(needed, effectivePointsPerRlt);
    const estimatedUnits = best && best.pointsPerUnit > 0 ? needed / best.pointsPerUnit : null;
    const remainingBudget = estimatedSpend === null ? null : budgetRlt - estimatedSpend;
    const overBudget = estimatedSpend !== null && estimatedSpend > budgetRlt + 1e-9;
    const overBudgetBy = overBudget ? estimatedSpend - budgetRlt : 0;
    const budgetPoints = effectivePointsPerRlt === null ? null : budgetRlt * effectivePointsPerRlt;
    const affordableTotalPoints = budgetPoints === null ? null : currentPoints + budgetPoints;
    const pointsShortfall =
      affordableTotalPoints === null ? null : Math.max(0, targetPoints - affordableTotalPoints);
    const targetReached = targetPoints > 0 && currentPoints >= targetPoints;
    const progressPercent = targetPoints > 0 ? clamp((currentPoints / targetPoints) * 100, 0, 100) : 0;
    const tierState = evaluateTiers(ev.tiers, currentPoints);
    const countdown = computeCountdown(ev.endAt, now);
    const validation = validateEvent(ev, now);

    const actionPlans = ranked.map((action) => ({
      ...action,
      unitsNeeded: action.pointsPerUnit > 0 ? needed / action.pointsPerUnit : null,
      spendNeeded: action.pointsPerRlt !== null ? needed / action.pointsPerRlt : null,
    }));

    const warnings = validation.warnings.slice();
    if (overBudget) {
      warnings.push(
        `Estimated spend ${formatRlt(estimatedSpend)} exceeds the ${formatRlt(budgetRlt)} budget by ${formatRlt(overBudgetBy)}.`
      );
    }

    return {
      currentPoints,
      targetPoints,
      budgetRlt,
      pointsNeeded: needed,
      targetReached,
      progressPercent,
      actions: actionPlans,
      bestAction: best,
      effectivePointsPerRlt,
      multiplierSource: overrideValid ? "override" : best ? "best-action" : "none",
      estimatedSpend,
      estimatedUnits,
      remainingBudget,
      overBudget,
      overBudgetBy,
      budgetPoints,
      affordableTotalPoints,
      pointsShortfall,
      tiers: tierState,
      countdown,
      errors: validation.errors,
      warnings,
      ok: validation.errors.length === 0,
    };
  }

  /* ------------------------------- Validation --------------------------- */

  function validateEvent(event, now = Date.now()) {
    const errors = [];
    const warnings = [];
    if (!event || typeof event !== "object") {
      errors.push("Event data is missing.");
      return { ok: false, errors, warnings };
    }

    const name = typeof event.name === "string" ? event.name.trim() : "";
    if (!name) warnings.push("Event name is empty.");

    const endEpoch = toEpoch(event.endAt);
    if (endEpoch === null) {
      errors.push("Set a valid event end date/time.");
    } else {
      const nowMs = toEpoch(now) ?? Date.now();
      if (endEpoch <= nowMs) warnings.push("Event end time is in the past (ended).");
    }

    const current = toFiniteNumber(event.currentPoints);
    if (current !== null && current < 0) errors.push("Current points cannot be negative.");
    const target = toFiniteNumber(event.targetPoints);
    if (target === null || target <= 0) warnings.push("Set a target points value above 0.");
    const budget = toFiniteNumber(event.budgetRlt);
    if (budget !== null && budget < 0) errors.push("RLT budget cannot be negative.");
    const override = toFiniteNumber(event.pointsPerRltOverride);
    if (override !== null && override < 0) errors.push("Points-per-RLT override cannot be negative.");

    if (nonNegative(target, 0) > 0 && nonNegative(current, 0) > nonNegative(target, 0)) {
      warnings.push("Current points are already above the target.");
    }

    const actions = Array.isArray(event.actions) ? event.actions : [];
    if (actions.length === 0) {
      errors.push("Add at least one scoring action with points and cost.");
    } else {
      actions.forEach((action, index) => {
        const label = action && typeof action.label === "string" ? action.label.trim() : "";
        const points = toFiniteNumber(action && action.pointsPerUnit);
        const cost = toFiniteNumber(action && action.costRlt);
        const tag = label || `Action ${index + 1}`;
        if (points === null || points <= 0) errors.push(`"${tag}" needs points per unit above 0.`);
        if (cost === null || cost <= 0) errors.push(`"${tag}" needs a cost above 0 RLT.`);
        if (!label) warnings.push(`Action ${index + 1} has no label.`);
      });
    }

    const tiers = Array.isArray(event.tiers) ? event.tiers : [];
    tiers.forEach((tier, index) => {
      const points = toFiniteNumber(tier && tier.points);
      const tag = tier && toFiniteNumber(tier.level) !== null ? `Tier ${tier.level}` : `Tier ${index + 1}`;
      if (points === null || points < 0) errors.push(`${tag} needs points of 0 or more.`);
    });

    return { ok: errors.length === 0, errors, warnings };
  }

  /* -------------------------- Snapshots / history ----------------------- */

  function summarizeRewards(rewards) {
    if (!Array.isArray(rewards) || rewards.length === 0) return "No tiers reached";
    return rewards
      .map((tier) => {
        const label = tier.reward && tier.reward.trim() ? tier.reward.trim() : `${formatPoints(tier.points)} pts`;
        return `Lv ${tier.level}: ${label}`;
      })
      .join("; ");
  }

  function createSnapshot(event, now = Date.now(), options = {}) {
    const nowMs = toEpoch(now) ?? Date.now();
    const ev = normalizeEvent(event, nowMs);
    const plan = planEvent(ev, nowMs);
    const reachedTiers = plan.tiers.tiers
      .filter((tier) => tier.reached)
      .map((tier) => ({ level: tier.level, points: tier.points, reward: tier.reward }));
    const rewardsSummary = summarizeRewards(reachedTiers);
    const pickTier = (tier) =>
      tier ? { level: tier.level, points: tier.points, reward: tier.reward } : null;
    return {
      id: typeof options.id === "string" && options.id.trim() ? options.id.trim() : makeId("snapshot", nowMs),
      archivedAt: new Date(nowMs).toISOString(),
      name: ev.name.trim() || "Untitled event",
      startAt: ev.startAt || null,
      endAt: ev.endAt || null,
      currentPoints: plan.currentPoints,
      targetPoints: plan.targetPoints,
      budgetRlt: plan.budgetRlt,
      pointsNeeded: plan.pointsNeeded,
      estimatedSpend: plan.estimatedSpend,
      reachedTier: pickTier(plan.tiers.currentTier),
      nextTier: pickTier(plan.tiers.nextTier),
      reachedCount: plan.tiers.reachedCount,
      tiersTotal: plan.tiers.totalCount,
      rewards: reachedTiers,
      rewardsSummary,
      completed: plan.targetReached,
      notes: typeof options.notes === "string" ? options.notes : "",
    };
  }

  /** Archive the active event into history (newest first, capped). */
  function archiveEvent(state, now = Date.now(), options = {}) {
    const normalized = normalizeState(state, now);
    const snapshot = createSnapshot(normalized.event, now, options);
    const history = [snapshot, ...normalized.history].slice(0, MAX_HISTORY);
    return {
      state: { ...normalized, history },
      snapshot,
      history,
    };
  }

  function removeHistoryEntry(history, id) {
    return normalizeHistory(history).filter((item) => item.id !== id);
  }

  function clearHistory() {
    return [];
  }

  function summarizeHistory(history) {
    const list = normalizeHistory(history);
    let totalPoints = 0;
    let totalTargets = 0;
    let completed = 0;
    let totalEstimatedSpend = 0;
    let lastArchivedAt = null;
    for (const item of list) {
      totalPoints += item.currentPoints;
      totalTargets += item.targetPoints;
      if (item.completed) completed += 1;
      if (Number.isFinite(item.estimatedSpend)) totalEstimatedSpend += item.estimatedSpend;
      const ts = toEpoch(item.archivedAt);
      if (ts !== null && (lastArchivedAt === null || ts > lastArchivedAt)) lastArchivedAt = ts;
    }
    return {
      count: list.length,
      completed,
      totalPoints,
      totalTargets,
      totalEstimatedSpend,
      lastArchivedAt,
    };
  }

  const api = {
    STORAGE_KEY,
    STATE_VERSION,
    MAX_HISTORY,
    DAY_MS,
    DEFAULT_ACTIONS,
    DEFAULT_TIERS,
    toFiniteNumber,
    toEpoch,
    makeId,
    formatPoints,
    formatRlt,
    normalizeAction,
    normalizeActions,
    normalizeTier,
    normalizeTiers,
    normalizeEvent,
    normalizeHistoryItem,
    normalizeHistory,
    normalizeState,
    createDefaultEvent,
    createDefaultState,
    createDefaultActions,
    createDefaultTiers,
    actionPointsPerRlt,
    compareActions,
    bestAction,
    pointsNeeded,
    estimateRltSpend,
    evaluateTiers,
    lookupTier,
    formatCountdown,
    computeCountdown,
    planEvent,
    validateEvent,
    summarizeRewards,
    createSnapshot,
    archiveEvent,
    removeHistoryEntry,
    clearHistory,
    summarizeHistory,
  };

  root.RollertoolsFeatureLogic = root.RollertoolsFeatureLogic || {};
  root.RollertoolsFeatureLogic.events = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
