import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const events = require('../features/events/logic.js');

const NOW = Date.UTC(2026, 11, 19, 12, 0, 0);
const DAY = 24 * 60 * 60 * 1000;

function approx(actual, expected, eps = 1e-9) {
  assert.ok(
    typeof actual === 'number' && Math.abs(actual - expected) <= eps,
    `expected ${actual} to be within ${eps} of ${expected}`
  );
}

const ACTIONS = [
  { id: 'spend', label: 'Spend 1 RLT', pointsPerUnit: 1000, costRlt: 1 },
  { id: 'market', label: 'Marketplace', pointsPerUnit: 150, costRlt: 1 },
  { id: 'expedition', label: 'Complete expedition', pointsPerUnit: 2000, costRlt: 1 },
];

function baseEvent(overrides = {}) {
  return {
    name: 'Winter event',
    isExample: false,
    endAt: new Date(NOW + 3600000).toISOString(),
    currentPoints: 5000,
    targetPoints: 10000,
    budgetRlt: 50,
    pointsPerRltOverride: 0,
    actions: ACTIONS.map((action) => ({ ...action })),
    tiers: [
      { id: 't1', level: 1, points: 5000, reward: 'Bronze' },
      { id: 't2', level: 2, points: 10000, reward: 'Silver' },
    ],
    ...overrides,
  };
}

test('planner math: points needed, best action, spend, budget and override', () => {
  const plan = events.planEvent(baseEvent(), NOW);
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.errors, []);
  assert.deepEqual(plan.warnings, []);
  assert.equal(plan.pointsNeeded, 5000);
  assert.equal(plan.targetReached, false);
  assert.equal(plan.progressPercent, 50);
  assert.equal(plan.bestAction.label, 'Complete expedition');
  assert.equal(plan.multiplierSource, 'best-action');
  assert.equal(plan.effectivePointsPerRlt, 2000);
  approx(plan.estimatedSpend, 2.5);
  approx(plan.estimatedUnits, 2.5);
  approx(plan.remainingBudget, 47.5);
  assert.equal(plan.overBudget, false);
  assert.equal(plan.overBudgetBy, 0);
  approx(plan.budgetPoints, 100000);
  approx(plan.affordableTotalPoints, 105000);
  assert.equal(plan.pointsShortfall, 0);

  // Actions sorted by points/RLT descending with per-action plans.
  assert.deepEqual(
    plan.actions.map((action) => [action.id, Math.round(action.pointsPerRlt), action.isBest]),
    [
      ['expedition', 2000, true],
      ['spend', 1000, false],
      ['market', 150, false],
    ]
  );
  approx(plan.actions[0].unitsNeeded, 2.5);
  approx(plan.actions[0].spendNeeded, 2.5);
  approx(plan.actions[1].spendNeeded, 5);
  approx(plan.actions[2].unitsNeeded, 5000 / 150);
  approx(plan.actions[2].spendNeeded, 5000 / 150);

  // Manual multiplier override takes precedence for spend estimates.
  const overridden = events.planEvent(baseEvent({ pointsPerRltOverride: 500 }), NOW);
  assert.equal(overridden.multiplierSource, 'override');
  assert.equal(overridden.effectivePointsPerRlt, 500);
  approx(overridden.estimatedSpend, 10);
  approx(overridden.remainingBudget, 40);
  assert.equal(overridden.bestAction.label, 'Complete expedition');

  // Target already reached: no spend needed.
  const reached = events.planEvent(baseEvent({ currentPoints: 10000 }), NOW);
  assert.equal(reached.pointsNeeded, 0);
  assert.equal(reached.targetReached, true);
  assert.equal(reached.progressPercent, 100);
  assert.equal(reached.estimatedSpend, 0);
  assert.equal(reached.estimatedUnits, 0);
  approx(reached.remainingBudget, 50);
  assert.equal(reached.overBudget, false);

  const exceeded = events.planEvent(baseEvent({ currentPoints: 12000 }), NOW);
  assert.equal(exceeded.targetReached, true);
  assert.ok(exceeded.warnings.some((warning) => /already above the target/i.test(warning)));
});

test('planner math: over-budget warnings and shortfall', () => {
  const plan = events.planEvent(baseEvent({ budgetRlt: 1 }), NOW);
  assert.equal(plan.overBudget, true);
  approx(plan.estimatedSpend, 2.5);
  approx(plan.overBudgetBy, 1.5);
  approx(plan.remainingBudget, -1.5);
  approx(plan.budgetPoints, 2000);
  approx(plan.affordableTotalPoints, 7000);
  assert.equal(plan.pointsShortfall, 3000);
  assert.ok(plan.warnings.some((warning) => /exceeds the .* budget/i.test(warning)));

  // Exact budget is not over budget.
  const exact = events.planEvent(baseEvent({ budgetRlt: 2.5 }), NOW);
  assert.equal(exact.overBudget, false);
  assert.equal(exact.overBudgetBy, 0);
  approx(exact.remainingBudget, 0);
});

test('planner math: no valid actions yields null spend estimates', () => {
  const plan = events.planEvent(
    baseEvent({ actions: [{ id: 'bad', label: 'Bad', pointsPerUnit: 100, costRlt: 0 }] }),
    NOW
  );
  assert.equal(plan.bestAction, null);
  assert.equal(plan.multiplierSource, 'none');
  assert.equal(plan.effectivePointsPerRlt, null);
  assert.equal(plan.estimatedSpend, null);
  assert.equal(plan.estimatedUnits, null);
  assert.equal(plan.remainingBudget, null);
  assert.equal(plan.overBudget, false);
  assert.equal(plan.ok, false);
  assert.ok(plan.errors.some((error) => /cost above 0 RLT/i.test(error)));

  const noActions = events.planEvent(baseEvent({ actions: [] }), NOW);
  assert.equal(noActions.estimatedSpend, null);
  assert.ok(noActions.errors.some((error) => /at least one scoring action/i.test(error)));
  // Already at target even without actions: zero spend is known.
  const reachedNoActions = events.planEvent(baseEvent({ actions: [], currentPoints: 10000 }), NOW);
  assert.equal(reachedNoActions.estimatedSpend, 0);
});

test('compareActions sorts by points per RLT and flags the best action', () => {
  const input = [
    { id: 'a', label: 'Low', pointsPerUnit: 150, costRlt: 1 },
    { id: 'b', label: 'Zero cost', pointsPerUnit: 999, costRlt: 0 },
    { id: 'c', label: 'High', pointsPerUnit: 2000, costRlt: 1 },
    { id: 'd', label: 'Same ratio smaller', pointsPerUnit: 1000, costRlt: 1 },
    { id: 'e', label: 'Same ratio bigger', pointsPerUnit: 3000, costRlt: 3 },
    { id: 'f', label: 'Negative', pointsPerUnit: -5, costRlt: 1 },
    { id: 'g', label: 'Market', pointsPerUnit: 150, costRlt: 2 },
  ];
  const snapshot = JSON.stringify(input);
  const sorted = events.compareActions(input);
  assert.deepEqual(
    sorted.map((action) => action.id),
    ['c', 'e', 'd', 'a', 'g', 'b', 'f']
  );
  assert.equal(sorted[0].pointsPerRlt, 2000);
  assert.equal(sorted[1].pointsPerRlt, 1000);
  assert.equal(sorted[2].pointsPerRlt, 1000);
  assert.equal(sorted[3].pointsPerRlt, 150);
  assert.equal(sorted[4].pointsPerRlt, 75);
  assert.equal(sorted[5].pointsPerRlt, null);
  assert.equal(sorted[6].pointsPerRlt, null);
  assert.deepEqual(sorted.map((action) => action.rank), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(sorted.map((action) => action.isBest), [true, false, false, false, false, false, false]);
  assert.equal(events.bestAction(input).id, 'c');
  // Input must not be mutated with derived fields or reordered.
  assert.equal(JSON.stringify(input), snapshot);
  assert.equal(input[0].pointsPerRlt, undefined);

  assert.deepEqual(events.compareActions([]), []);
  assert.deepEqual(events.compareActions(null), []);
  assert.equal(events.bestAction([]), null);
  assert.equal(events.bestAction([{ label: 'bad', pointsPerUnit: 10, costRlt: 0 }]), null);
  assert.equal(events.actionPointsPerRlt({ pointsPerUnit: 100, costRlt: 4 }), 25);
  assert.equal(events.actionPointsPerRlt({ pointsPerUnit: 100, costRlt: 0 }), null);
  assert.equal(events.actionPointsPerRlt({ pointsPerUnit: -1, costRlt: 1 }), null);
  assert.equal(events.actionPointsPerRlt(null), null);
});

test('tier evaluation: reached, current, next and progress', () => {
  const tiers = [
    { id: 't3', level: 3, points: 3000, reward: 'R3' },
    { id: 't1', level: 1, points: 500, reward: 'R1' },
    { id: 't2', level: 2, points: 1500, reward: 'R2' },
  ];
  const mid = events.evaluateTiers(tiers, 1500);
  assert.deepEqual(mid.tiers.map((tier) => tier.id), ['t1', 't2', 't3']);
  assert.equal(mid.reachedCount, 2);
  assert.equal(mid.totalCount, 3);
  assert.equal(mid.currentTier.id, 't2');
  assert.equal(mid.nextTier.id, 't3');
  assert.equal(mid.toNextPoints, 1500);
  assert.equal(mid.progressPercent, 0);
  assert.deepEqual(mid.tiers.map((tier) => tier.reached), [true, true, false]);
  assert.deepEqual(mid.tiers.map((tier) => tier.isCurrent), [false, true, false]);
  assert.deepEqual(mid.tiers.map((tier) => tier.isNext), [false, false, true]);
  assert.equal(mid.tiers[2].pointsRemaining, 1500);

  const half = events.evaluateTiers(tiers, 2250);
  approx(half.progressPercent, 50);
  assert.equal(half.toNextPoints, 750);
  assert.equal(half.currentTier.id, 't2');

  const zero = events.evaluateTiers(tiers, 0);
  assert.equal(zero.reachedCount, 0);
  assert.equal(zero.currentTier, null);
  assert.equal(zero.nextTier.id, 't1');
  assert.equal(zero.toNextPoints, 500);
  assert.equal(zero.progressPercent, 0);

  const partial = events.evaluateTiers(tiers, 100);
  approx(partial.progressPercent, 20);

  const done = events.evaluateTiers(tiers, 4000);
  assert.equal(done.reachedCount, 3);
  assert.equal(done.currentTier.id, 't3');
  assert.equal(done.nextTier, null);
  assert.equal(done.toNextPoints, 0);
  assert.equal(done.progressPercent, 100);

  const empty = events.evaluateTiers([], 100);
  assert.deepEqual(empty.tiers, []);
  assert.equal(empty.reachedCount, 0);
  assert.equal(empty.currentTier, null);
  assert.equal(empty.nextTier, null);
  assert.equal(empty.progressPercent, 0);

  // Original list is not sorted or mutated.
  assert.equal(tiers[0].id, 't3');
  assert.equal(tiers[0].reached, undefined);
  assert.equal(events.lookupTier(1600, tiers).id, 't2');
  assert.equal(events.lookupTier(0, tiers), null);
  assert.equal(events.lookupTier(500, tiers).id, 't1');
});

test('countdown formatting and computation', () => {
  assert.equal(events.formatCountdown(45000), '00:45');
  assert.equal(events.formatCountdown(59000), '00:59');
  assert.equal(events.formatCountdown(125000), '02:05');
  assert.equal(events.formatCountdown(999), '00:00');
  assert.equal(events.formatCountdown(3600000), '1h 00m 00s');
  assert.equal(events.formatCountdown(3661000), '1h 01m 01s');
  assert.equal(events.formatCountdown(90061000), '1d 1h 1m');
  assert.equal(events.formatCountdown(2 * DAY + 3 * 3600000 + 4 * 60000 + 59000), '2d 3h 4m');
  assert.equal(events.formatCountdown(0), 'Ended');
  assert.equal(events.formatCountdown(-5000), 'Ended');
  assert.equal(events.formatCountdown(null), '—');
  assert.equal(events.formatCountdown(undefined), '—');
  assert.equal(events.formatCountdown('abc'), '—');

  const end = NOW + 2 * DAY + 3 * 3600000 + 4 * 60000 + 5000;
  const countdown = events.computeCountdown(new Date(end).toISOString(), NOW);
  assert.equal(countdown.valid, true);
  assert.equal(countdown.expired, false);
  assert.equal(countdown.days, 2);
  assert.equal(countdown.hours, 3);
  assert.equal(countdown.minutes, 4);
  assert.equal(countdown.seconds, 5);
  assert.equal(countdown.text, '2d 3h 4m');
  assert.equal(countdown.ms, 2 * DAY + 3 * 3600000 + 4 * 60000 + 5000);

  const short = events.computeCountdown(NOW + 90000, NOW);
  assert.equal(short.text, '01:30');
  assert.equal(short.minutes, 1);
  assert.equal(short.seconds, 30);

  const expired = events.computeCountdown(NOW - 1000, NOW);
  assert.equal(expired.valid, true);
  assert.equal(expired.expired, true);
  assert.equal(expired.ms, 0);
  assert.equal(expired.text, 'Ended');

  const invalid = events.computeCountdown('not a date', NOW);
  assert.equal(invalid.valid, false);
  assert.equal(invalid.expired, false);
  assert.equal(invalid.ms, null);
  assert.equal(invalid.text, 'No end time');
  assert.equal(events.computeCountdown(null, NOW).text, 'No end time');

  // Countdown accepts numeric timestamps and Date objects too.
  assert.equal(events.computeCountdown(NOW + 5000, new Date(NOW)).text, '00:05');
});

test('validation catches errors and surfaces useful warnings', () => {
  const ok = events.validateEvent(baseEvent(), NOW);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.warnings, []);

  const missingEnd = events.validateEvent(baseEvent({ endAt: null }), NOW);
  assert.equal(missingEnd.ok, false);
  assert.ok(missingEnd.errors.some((error) => /end date\/time/i.test(error)));

  const past = events.validateEvent(baseEvent({ endAt: NOW - 1000 }), NOW);
  assert.equal(past.ok, true);
  assert.ok(past.warnings.some((warning) => /in the past/i.test(warning)));

  const noName = events.validateEvent(baseEvent({ name: '   ' }), NOW);
  assert.equal(noName.ok, true);
  assert.ok(noName.warnings.some((warning) => /name is empty/i.test(warning)));

  const noTarget = events.validateEvent(baseEvent({ targetPoints: 0 }), NOW);
  assert.equal(noTarget.ok, true);
  assert.ok(noTarget.warnings.some((warning) => /target points value above 0/i.test(warning)));
  const nullTarget = events.validateEvent(baseEvent({ targetPoints: null }), NOW);
  assert.ok(nullTarget.warnings.some((warning) => /target points value above 0/i.test(warning)));

  const negativeCurrent = events.validateEvent(baseEvent({ currentPoints: -10 }), NOW);
  assert.equal(negativeCurrent.ok, false);
  assert.ok(negativeCurrent.errors.some((error) => /Current points cannot be negative/i.test(error)));

  const negativeBudget = events.validateEvent(baseEvent({ budgetRlt: -1 }), NOW);
  assert.equal(negativeBudget.ok, false);
  assert.ok(negativeBudget.errors.some((error) => /budget cannot be negative/i.test(error)));

  const negativeOverride = events.validateEvent(baseEvent({ pointsPerRltOverride: -5 }), NOW);
  assert.equal(negativeOverride.ok, false);
  assert.ok(negativeOverride.errors.some((error) => /override cannot be negative/i.test(error)));

  const badActions = events.validateEvent(
    baseEvent({
      actions: [{ label: '', pointsPerUnit: 0, costRlt: 0 }],
    }),
    NOW
  );
  assert.equal(badActions.ok, false);
  assert.equal(badActions.errors.length, 2);
  assert.ok(badActions.errors.some((error) => /Action 1.*points per unit above 0/i.test(error)));
  assert.ok(badActions.errors.some((error) => /Action 1.*cost above 0 RLT/i.test(error)));
  assert.ok(badActions.warnings.some((warning) => /Action 1 has no label/i.test(warning)));

  const badTier = events.validateEvent(
    baseEvent({ tiers: [{ level: 2, points: -100, reward: 'x' }] }),
    NOW
  );
  assert.equal(badTier.ok, false);
  assert.ok(badTier.errors.some((error) => /Tier 2 needs points of 0 or more/i.test(error)));

  const emptyActions = events.validateEvent(baseEvent({ actions: [] }), NOW);
  assert.equal(emptyActions.ok, false);
  assert.ok(emptyActions.errors.some((error) => /at least one scoring action/i.test(error)));

  const missing = events.validateEvent(null, NOW);
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.errors, ['Event data is missing.']);

  // Numeric strings accepted in form-like payloads.
  const strings = events.validateEvent(
    baseEvent({ currentPoints: '250', targetPoints: '1000', budgetRlt: '5' }),
    NOW
  );
  assert.equal(strings.ok, true);
  assert.deepEqual(strings.warnings, []);
});

test('snapshots archive to history with summary and immutable helpers', () => {
  const event = baseEvent({
    name: '  Winter Cup  ',
    currentPoints: 6000,
    targetPoints: 10000,
    budgetRlt: 20,
    tiers: [
      { id: 't1', level: 1, points: 5000, reward: 'Bronze' },
      { id: 't2', level: 2, points: 10000, reward: 'Silver' },
    ],
  });
  const snapshot = events.createSnapshot(event, NOW, { id: 'snap-1', notes: 'hello' });
  assert.equal(snapshot.id, 'snap-1');
  assert.equal(snapshot.archivedAt, new Date(NOW).toISOString());
  assert.equal(snapshot.name, 'Winter Cup');
  assert.equal(typeof snapshot.startAt, 'string');
  assert.equal(snapshot.endAt, event.endAt);
  assert.equal(snapshot.currentPoints, 6000);
  assert.equal(snapshot.targetPoints, 10000);
  assert.equal(snapshot.budgetRlt, 20);
  assert.equal(snapshot.pointsNeeded, 4000);
  approx(snapshot.estimatedSpend, 2);
  assert.equal(snapshot.completed, false);
  assert.equal(snapshot.reachedCount, 1);
  assert.equal(snapshot.tiersTotal, 2);
  assert.deepEqual(snapshot.reachedTier, { level: 1, points: 5000, reward: 'Bronze' });
  assert.deepEqual(snapshot.nextTier, { level: 2, points: 10000, reward: 'Silver' });
  assert.deepEqual(snapshot.rewards, [{ level: 1, points: 5000, reward: 'Bronze' }]);
  assert.equal(snapshot.rewardsSummary, 'Lv 1: Bronze');
  assert.equal(snapshot.notes, 'hello');

  const none = events.createSnapshot(baseEvent({ tiers: [], currentPoints: 0 }), NOW);
  assert.equal(none.rewardsSummary, 'No tiers reached');
  assert.deepEqual(none.rewards, []);
  assert.equal(none.reachedTier, null);
  assert.equal(none.nextTier, null);
  assert.equal(none.tiersTotal, 0);

  const unnamed = events.createSnapshot(baseEvent({ name: '  ' }), NOW);
  assert.equal(unnamed.name, 'Untitled event');

  const completed = events.createSnapshot(
    baseEvent({ currentPoints: 12000, targetPoints: 10000, tiers: [{ level: 1, points: 500, reward: 'R' }] }),
    NOW + 1000,
    { id: 'snap-2' }
  );
  assert.equal(completed.completed, true);
  assert.equal(completed.rewardsSummary, 'Lv 1: R');

  // archiveEvent returns new state/history and does not mutate the old state.
  const initial = { event, history: [] };
  const first = events.archiveEvent(initial, NOW, { id: 'a1' });
  assert.equal(first.history.length, 1);
  assert.equal(first.state.history.length, 1);
  assert.equal(initial.history.length, 0);
  assert.equal(first.snapshot.id, 'a1');

  const second = events.archiveEvent(first.state, NOW + 5000, { id: 'a2' });
  assert.deepEqual(second.history.map((item) => item.id), ['a2', 'a1']);
  assert.deepEqual(second.state.history.map((item) => item.id), ['a2', 'a1']);

  // History is capped at MAX_HISTORY, newest first.
  assert.equal(events.MAX_HISTORY, 50);
  let cappedState = { event, history: [] };
  for (let i = 0; i < 55; i++) {
    cappedState = events.archiveEvent(cappedState, NOW + i * 1000, { id: `s${i}` }).state;
  }
  assert.equal(cappedState.history.length, 50);
  assert.equal(cappedState.history[0].id, 's54');
  assert.equal(cappedState.history[49].id, 's5');

  const history = second.history;
  const removed = events.removeHistoryEntry(history, 'a1');
  assert.deepEqual(removed.map((item) => item.id), ['a2']);
  assert.equal(history.length, 2);
  assert.deepEqual(events.removeHistoryEntry(history, 'missing').map((item) => item.id), ['a2', 'a1']);
  assert.deepEqual(events.clearHistory(), []);

  const summary = events.summarizeHistory([second.snapshot, first.snapshot]);
  assert.equal(summary.count, 2);
  assert.equal(summary.completed, 0);
  assert.equal(summary.totalPoints, 12000);
  assert.equal(summary.totalTargets, 20000);
  approx(summary.totalEstimatedSpend, 4);
  assert.equal(summary.lastArchivedAt, NOW + 5000);

  const summaryCompleted = events.summarizeHistory([completed, snapshot]);
  assert.equal(summaryCompleted.count, 2);
  assert.equal(summaryCompleted.completed, 1);
  assert.equal(summaryCompleted.totalPoints, 18000);
  assert.equal(summaryCompleted.totalTargets, 20000);
  approx(summaryCompleted.totalEstimatedSpend, 2);
  assert.equal(summaryCompleted.lastArchivedAt, NOW + 1000);

  const emptySummary = events.summarizeHistory([]);
  assert.equal(emptySummary.count, 0);
  assert.equal(emptySummary.lastArchivedAt, null);
  assert.equal(emptySummary.totalEstimatedSpend, 0);
});

test('default template, normalization and storage helpers', () => {
  const state = events.createDefaultState(NOW);
  assert.equal(state.version, events.STATE_VERSION);
  assert.deepEqual(state.history, []);
  assert.equal(state.event.isExample, true);
  assert.match(state.event.name, /example/i);
  assert.equal(state.event.endAt, new Date(NOW + 3 * DAY).toISOString());
  assert.ok(state.event.actions.length >= 3);
  assert.ok(state.event.tiers.length >= 5);
  for (const action of state.event.actions) {
    assert.ok(action.pointsPerUnit > 0);
    assert.ok(action.costRlt > 0);
  }
  const defaultPlan = events.planEvent(state.event, NOW);
  assert.equal(defaultPlan.ok, true);
  assert.equal(defaultPlan.bestAction.label, 'Complete expedition (example)');
  approx(defaultPlan.estimatedSpend, 5);
  approx(defaultPlan.remainingBudget, 45);

  // Defaults are fresh copies, not shared references.
  state.event.actions[0].label = 'Changed';
  state.event.tiers[0].reward = 'Changed';
  const fresh = events.createDefaultState(NOW);
  assert.equal(fresh.event.actions[0].label, 'Spend 1 RLT in-game (example)');
  assert.notEqual(fresh.event.tiers[0].reward, 'Changed');
  assert.equal(events.DEFAULT_ACTIONS[0].label, 'Spend 1 RLT in-game (example)');
  assert.equal(events.DEFAULT_TIERS[0].reward, 'Example reward 1 (edit)');

  assert.equal(events.normalizeState(null).event.isExample, true);
  assert.deepEqual(events.normalizeState(undefined).history, []);

  const stored = {
    version: 1,
    event: {
      ...fresh.event,
      name: 'My event',
      isExample: false,
      currentPoints: '250',
      targetPoints: 5000,
      budgetRlt: '15',
      pointsPerRltOverride: 0,
    },
    history: [
      {
        id: 'h1',
        name: 'Old event',
        archivedAt: new Date(NOW).toISOString(),
        endAt: new Date(NOW - DAY).toISOString(),
        currentPoints: 5000,
        targetPoints: 5000,
        budgetRlt: 10,
        reachedTier: { level: 1, points: 500, reward: 'R' },
        rewards: [{ level: 1, points: 500, reward: 'R' }],
        completed: true,
      },
    ],
  };
  const normalized = events.normalizeState(stored, NOW);
  assert.equal(normalized.event.name, 'My event');
  assert.equal(normalized.event.isExample, false);
  assert.equal(normalized.event.currentPoints, 250);
  assert.equal(normalized.event.targetPoints, 5000);
  assert.equal(normalized.event.budgetRlt, 15);
  assert.equal(normalized.event.actions.length, fresh.event.actions.length);
  assert.equal(normalized.event.tiers.length, fresh.event.tiers.length);
  assert.equal(normalized.history.length, 1);
  assert.equal(normalized.history[0].id, 'h1');
  assert.equal(normalized.history[0].name, 'Old event');
  assert.equal(normalized.history[0].rewardsSummary, 'Lv 1: R');
  assert.equal(normalized.history[0].completed, true);

  const blank = events.normalizeState(
    { event: { name: 'Empty', endAt: 'not-a-date', actions: [], tiers: [] }, history: 'nope' },
    NOW
  );
  assert.equal(blank.event.name, 'Empty');
  assert.equal(blank.event.endAt, new Date(NOW + 3 * DAY).toISOString());
  assert.deepEqual(blank.event.actions, []);
  assert.deepEqual(blank.event.tiers, []);
  assert.deepEqual(blank.history, []);

  const garbageHistory = events.normalizeHistory([null, 5, { id: 'ok', name: '' }]);
  assert.equal(garbageHistory.length, 1);
  assert.equal(garbageHistory[0].id, 'ok');
  assert.equal(garbageHistory[0].name, 'Untitled event');
  assert.equal(garbageHistory[0].rewardsSummary, 'No tiers reached');

  const dedupedActions = events.normalizeActions([
    { id: 'x', label: 'A', pointsPerUnit: 1, costRlt: 1 },
    { id: 'x', label: 'B', pointsPerUnit: 2, costRlt: 1 },
    null,
  ]);
  assert.deepEqual(dedupedActions.map((action) => action.id), ['x', 'x-2']);
  assert.equal(dedupedActions.length, 2);

  const tierDefaults = events.normalizeTier({ points: -10 }, 2);
  assert.equal(tierDefaults.level, 3);
  assert.equal(tierDefaults.points, 0);
  assert.equal(tierDefaults.reward, '');
  assert.equal(events.normalizeActions(null).length, 0);
  assert.equal(events.normalizeTiers(null).length, 0);

  assert.equal(events.pointsNeeded(5000, 10000), 5000);
  assert.equal(events.pointsNeeded(-5, 100), 100);
  assert.equal(events.pointsNeeded(150, 100), 0);
  assert.equal(events.estimateRltSpend(0, null), 0);
  assert.equal(events.estimateRltSpend(1000, 0), null);
  assert.equal(events.estimateRltSpend(1000, 2000), 0.5);
  assert.equal(events.formatPoints(1000), '1,000');
  assert.equal(events.formatPoints(null), '—');
  assert.equal(events.formatRlt(2.5), '2.5 RLT');
  assert.equal(events.formatRlt(null), '—');
  assert.equal(events.STORAGE_KEY, 'eventsPlanner');
  assert.equal(typeof events.makeId('action'), 'string');
  assert.ok(events.makeId('action', NOW).startsWith('action-'));
});
