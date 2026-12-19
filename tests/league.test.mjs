import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const league = require('../features/league/logic.js');

const close = (actual, expected, tol = 1e-9) => {
  assert.ok(Number.isFinite(actual), `expected finite number, got ${actual}`);
  assert.ok(Math.abs(actual - expected) <= tol, `expected ${actual} ≈ ${expected}`);
};

test('league threshold table matches RollerCoin tiers', () => {
  assert.equal(league.TIERS.length, 22);
  assert.deepEqual(
    league.TIERS.map((t) => t.name),
    [
      'BRONZE I', 'BRONZE II', 'BRONZE III',
      'SILVER I', 'SILVER II', 'SILVER III',
      'GOLD I', 'GOLD II', 'GOLD III',
      'PLATINUM I', 'PLATINUM II', 'PLATINUM III',
      'DIAMOND I', 'DIAMOND II', 'DIAMOND III',
      'TITAN I', 'TITAN II', 'TITAN III',
      'EMERALD I', 'EMERALD II', 'EMERALD III',
      'LEGEND',
    ]
  );
  assert.deepEqual(
    league.TIERS.map((t) => t.minPh),
    [
      0, 25, 50,
      100, 150, 250,
      650, 1500, 3500,
      16000, 50000, 100000,
      200000, 375000, 650000,
      1150000, 2160000, 4000000,
      13000000, 25000000, 70000000,
      1000000000,
    ]
  );
  assert.equal(league.TIERS[0].maxPh, 24.999);
  assert.equal(league.TIERS[0].maxExclusivePh, 25);
  assert.equal(league.TIERS[6].maxPh, 1499.999);
  assert.equal(league.TIERS[14].maxPh, 1149999.999);
  assert.equal(league.TIERS[20].maxPh, 999999999.999);
  assert.equal(league.TIERS[21].maxPh, null);
  assert.equal(league.TIERS[21].maxExclusivePh, Infinity);
});

test('tier lookup boundaries (current league at threshold boundaries)', () => {
  const cases = [
    [0, 'BRONZE I'],
    [24.999, 'BRONZE I'],
    [24.999999, 'BRONZE I'],
    [25, 'BRONZE II'],
    [49.999, 'BRONZE II'],
    [50, 'BRONZE III'],
    [99.999, 'BRONZE III'],
    [100, 'SILVER I'],
    [149.999, 'SILVER I'],
    [150, 'SILVER II'],
    [249.999, 'SILVER II'],
    [250, 'SILVER III'],
    [649.999, 'SILVER III'],
    [650, 'GOLD I'],
    [1499.999, 'GOLD I'],
    [1500, 'GOLD II'],
    [3499.999, 'GOLD II'],
    [3500, 'GOLD III'],
    [15999.999, 'GOLD III'],
    [16000, 'PLATINUM I'],
    [49999.999, 'PLATINUM I'],
    [50000, 'PLATINUM II'],
    [99999.999, 'PLATINUM II'],
    [100000, 'PLATINUM III'],
    [199999.999, 'PLATINUM III'],
    [200000, 'DIAMOND I'],
    [374999.999, 'DIAMOND I'],
    [375000, 'DIAMOND II'],
    [649999.999, 'DIAMOND II'],
    [650000, 'DIAMOND III'],
    [1149999.999, 'DIAMOND III'],
    [1150000, 'TITAN I'],
    [2159999.999, 'TITAN I'],
    [2160000, 'TITAN II'],
    [3999999.999, 'TITAN II'],
    [4000000, 'TITAN III'],
    [12999999.999, 'TITAN III'],
    [13000000, 'EMERALD I'],
    [24999999.999, 'EMERALD I'],
    [25000000, 'EMERALD II'],
    [69999999.999, 'EMERALD II'],
    [70000000, 'EMERALD III'],
    [999999999.999, 'EMERALD III'],
    [1000000000, 'LEGEND'],
    [1e13, 'LEGEND'],
  ];
  for (const [power, expected] of cases) {
    assert.equal(league.getTierForPower(power)?.name, expected, `power ${power}`);
  }

  // Every tier starts exactly at its threshold and the previous tier ends just below it.
  for (let i = 1; i < league.TIERS.length; i++) {
    const tier = league.TIERS[i];
    const prev = league.TIERS[i - 1];
    assert.equal(league.getTierForPower(tier.minPh).id, tier.id);
    assert.equal(league.getTierForPower(tier.minPh - 0.001).id, prev.id);
    assert.equal(league.getTierForPower(tier.minPh - 1e-6).id, prev.id);
  }

  for (const bad of [-0.001, -1, NaN, Infinity, -Infinity, null, undefined, '25']) {
    assert.equal(league.getTierForPower(bad), null, `bad power ${String(bad)}`);
  }
});

test('tier lookup by id and by public-profile title', () => {
  assert.equal(league.getTierById('gold-1')?.name, 'GOLD I');
  assert.equal(league.getTierById(' LEGEND ')?.name, 'LEGEND');
  assert.equal(league.getTierById('nope'), null);
  assert.equal(league.getTierByTitle('Gold I')?.id, 'gold-1');
  assert.equal(league.getTierByTitle('gold 1')?.id, 'gold-1');
  assert.equal(league.getTierByTitle('  DIAMOND   III ')?.id, 'diamond-3');
  assert.equal(league.getTierByTitle('Bronze 3')?.id, 'bronze-3');
  assert.equal(league.getTierByTitle('Mythic'), null);
  assert.equal(league.getTierByTitle(''), null);
  assert.equal(league.getTierByTitle(null), null);
});

test('parsePowerInput supports Ph/s, Eh/s, Zh/s, Gh/s, Th/s and plain numbers', () => {
  const cases = [
    ['250', 250],
    [250, 250],
    ['250 Ph/s', 250],
    ['250PH', 250],
    ['ph/s 1', null],
    ['1,500 Ph/s', 1500],
    ['1,499.999 Ph/s', 1499.999],
    ['1.5 Eh/s', 1500],
    ['1.5eh', 1500],
    ['0.25 Zh/s', 250000],
    ['2 Zh/s', 2000000],
    ['1000 Gh/s', 0.001],
    ['1 Th/s', 0.001],
    ['0', 0],
    ['0 Eh/s', 0],
    ['.5 Ph/s', 0.5],
    ['+5 Ph/s', 5],
    ['10 ph / s', 10],
    ['1e3 Ph/s', 1000],
    [' 3.5 Eh / s ', 3500],
    ['-5 Ph/s', null],
    ['-0.1', null],
    ['abc', null],
    ['', null],
    ['   ', null],
    ['10 W', null],
    ['1,5 Ph/s', null],
    ['10 Ph/s/s', null],
    [null, null],
    [undefined, null],
    [Infinity, null],
    [NaN, null],
  ];
  for (const [input, expected] of cases) {
    const actual = league.parsePowerInput(input);
    if (expected === null) assert.equal(actual, null, `input ${String(input)}`);
    else close(actual, expected, 1e-12);
  }
});

test('parseRateInput accepts non-negative decimals, grouped numbers and exponents', () => {
  close(league.parseRateInput('0.25'), 0.25);
  close(league.parseRateInput('1,500'), 1500);
  close(league.parseRateInput('1,500.5'), 1500.5);
  close(league.parseRateInput('1e-7'), 1e-7);
  close(league.parseRateInput(0), 0);
  close(league.parseRateInput('0'), 0);
  for (const bad of ['', '  ', '-1', '-0.5', 'abc', '1,5', null, undefined, NaN, Infinity, -1, '.']) {
    assert.equal(league.parseRateInput(bad), null, `bad rate ${String(bad)}`);
  }
});

test('promotion calculator: current, next, power needed, progress and warning', () => {
  const atZero = league.getPromotionInfo(0);
  assert.equal(atZero.valid, true);
  assert.equal(atZero.current.name, 'BRONZE I');
  assert.equal(atZero.next.name, 'BRONZE II');
  assert.equal(atZero.powerNeeded, 25);
  assert.equal(atZero.progress, 0);

  const nearPromo = league.getPromotionInfo(24.999);
  assert.equal(nearPromo.current.name, 'BRONZE I');
  assert.equal(nearPromo.next.name, 'BRONZE II');
  assert.equal(nearPromo.powerNeeded, 0.001);
  assert.ok(nearPromo.progress > 0.99 && nearPromo.progress < 1);

  const atThreshold = league.getPromotionInfo(25);
  assert.equal(atThreshold.current.name, 'BRONZE II');
  assert.equal(atThreshold.next.name, 'BRONZE III');
  assert.equal(atThreshold.powerNeeded, 25);

  const gold = league.getPromotionInfo(650);
  assert.equal(gold.current.name, 'GOLD I');
  assert.equal(gold.next.name, 'GOLD II');
  assert.equal(gold.powerNeeded, 850);

  const eh = league.getPromotionInfo(league.parsePowerInput('1.5 Eh/s'));
  assert.equal(eh.current.name, 'GOLD II');

  const emerald = league.getPromotionInfo(70000000);
  assert.equal(emerald.current.name, 'EMERALD III');
  assert.equal(emerald.next.name, 'LEGEND');
  assert.equal(emerald.powerNeeded, 930000000);

  const legend = league.getPromotionInfo(1000000000);
  assert.equal(legend.valid, true);
  assert.equal(legend.current.name, 'LEGEND');
  assert.equal(legend.next, null);
  assert.equal(legend.powerNeeded, null);
  assert.equal(legend.progress, 1);

  assert.match(legend.warning, /different reward pool/i);
  assert.match(legend.warning, /not guaranteed to be higher/i);

  const invalid = league.getPromotionInfo(-5);
  assert.equal(invalid.valid, false);
  assert.equal(invalid.current, null);
  assert.equal(invalid.powerNeeded, null);
});

test('power and league formatting uses Ph/s, Eh/s and Zh/s', () => {
  assert.equal(league.formatPower(0), '0 Ph/s');
  assert.equal(league.formatPower(24.999), '24.999 Ph/s');
  assert.equal(league.formatPower(650), '650 Ph/s');
  assert.equal(league.formatPower(1500), '1.5 Eh/s');
  assert.equal(league.formatPower(1150000), '1.15 Zh/s');
  assert.equal(league.formatPower(1000000000), '1,000 Zh/s');
  assert.equal(league.formatPower(-1), '—');
  assert.equal(league.formatPower(NaN), '—');

  assert.equal(league.formatTierRange(league.getTierById('bronze-1')), '0 – 24.999 Ph/s');
  assert.equal(league.formatTierRange(league.getTierById('gold-1')), '650 – 1,499.999 Ph/s');
  assert.equal(league.formatTierRange(league.getTierById('legend')), '≥ 1,000,000,000 Ph/s');

  assert.match(league.formatTierRangeDual(league.getTierById('gold-1')), /Eh\/s/);
  assert.match(league.formatTierRangeDual(league.getTierById('diamond-3')), /Zh\/s/);
  assert.match(league.formatTierRangeDual(league.getTierById('legend')), /Zh\/s/);
  assert.equal(league.formatTierRangeShort(league.getTierById('gold-1')), '0.65–1.5 Eh/s');
  assert.equal(league.formatTierRangeShort(league.getTierById('bronze-1')), '0–24.999 Ph/s');
  assert.match(league.formatTierRangeShort(league.getTierById('emerald-1')), /Zh\/s/);

  assert.equal(league.formatRateForInput(0), '0');
  assert.equal(league.formatRateForInput(0.05), '0.05');
  assert.equal(league.formatRateForInput(1e-7), '0.0000001');
  assert.equal(league.formatUsd(1234.5), '$1,234.50');
  assert.equal(league.formatUsd(0.0012), '$0.0012');
  assert.equal(league.formatUsd(null), '—');
  assert.equal(league.formatCoinAmount(1234.56789, 'BTC'), '1,234.56789');
  assert.equal(league.formatCoinAmount(0, 'RLT'), '0');
});

test('example default rate table covers every league and coin', () => {
  assert.deepEqual(
    league.COINS.map((c) => c.id),
    ['RLT', 'RST', 'BTC', 'BNB', 'LTC', 'DOGE', 'ETH', 'TRX']
  );
  for (const coin of league.COINS) {
    const rates = league.getDefaultRatesForCoin(coin.id);
    assert.equal(Object.keys(rates).length, 22);
    for (const tier of league.TIERS) {
      const rate = league.getDefaultRate(coin.id, tier.id);
      assert.ok(Number.isFinite(rate) && rate > 0, `${coin.id} ${tier.id}`);
    }
  }
  assert.equal(league.getDefaultRate('RLT', 'bronze-1'), 0.05);
  assert.equal(league.getDefaultRate('RLT', 'gold-1'), 0.085);
  assert.equal(league.getDefaultRate('rlt', 'GOLD-1'), 0.085);
  assert.equal(league.getDefaultRate('NOPE', 'gold-1'), null);
  assert.equal(league.getDefaultRate('RLT', 'nope'), null);
});

test('resolveRate prefers valid overrides and falls back to example defaults', () => {
  const rates = { RLT: { 'gold-1': 0, 'gold-2': 0.5, 'gold-3': -1, 'silver-1': 'oops' } };
  assert.equal(league.resolveRate(rates, 'RLT', 'gold-1'), 0);
  assert.equal(league.resolveRate(rates, 'RLT', 'gold-2'), 0.5);
  assert.equal(league.resolveRate(rates, 'RLT', 'gold-3'), league.getDefaultRate('RLT', 'gold-3'));
  assert.equal(league.resolveRate(rates, 'RLT', 'silver-1'), league.getDefaultRate('RLT', 'silver-1'));
  assert.equal(league.resolveRate(rates, 'RLT', 'bronze-1'), 0.05);
  assert.equal(league.resolveRate(null, 'BTC', 'gold-1'), league.getDefaultRate('BTC', 'gold-1'));
  assert.equal(league.resolveRate(rates, 'NOPE', 'gold-1'), null);

  const all = league.getRatesForCoin(rates, 'RLT');
  assert.equal(Object.keys(all).length, 22);
  assert.equal(all['gold-1'], 0);
  assert.equal(all['bronze-1'], 0.05);
});

test('reward math: daily, 30-day monthly and optional USD value', () => {
  const rates = { RLT: { 'gold-1': 2 } };
  const result = league.calculateRewards({
    powerPh: 1000, // GOLD I
    coin: 'RLT',
    rates,
    priceUsd: '0.5',
  });
  assert.equal(result.valid, true);
  assert.equal(result.tier.name, 'GOLD I');
  assert.equal(result.coin, 'RLT');
  assert.equal(result.ratePerPhPerDay, 2);
  assert.equal(result.daily, 2000);
  assert.equal(result.monthly, 60000);
  assert.equal(result.monthDays, 30);
  assert.equal(result.priceUsd, 0.5);
  assert.equal(result.usdDaily, 1000);
  assert.equal(result.usdMonthly, 30000);

  // Default example rate fallback, no USD price supplied.
  const fallback = league.calculateRewards({ powerPh: 100, coin: 'RLT' });
  assert.equal(fallback.valid, true);
  assert.equal(fallback.tier.name, 'SILVER I');
  close(fallback.ratePerPhPerDay, 0.06);
  close(fallback.daily, 6);
  close(fallback.monthly, 180);
  assert.equal(fallback.priceUsd, null);
  assert.equal(fallback.usdDaily, null);
  assert.equal(fallback.usdMonthly, null);

  // Zero power is valid and yields zero rewards.
  const zero = league.calculateRewards({ powerPh: 0, coin: 'BTC' });
  assert.equal(zero.valid, true);
  assert.equal(zero.tier.name, 'BRONZE I');
  assert.equal(zero.daily, 0);
  assert.equal(zero.monthly, 0);

  // Zero-price override is honoured (not treated as missing).
  const zeroRate = league.calculateRewards({
    powerPh: 500,
    coin: 'RLT',
    rates: { RLT: { 'silver-3': 0 } },
  });
  assert.equal(zeroRate.tier.name, 'SILVER III');
  assert.equal(zeroRate.daily, 0);

  // Evaluate an explicit league at the same power.
  const next = league.calculateRewards({
    powerPh: 100,
    coin: 'RLT',
    rates: { RLT: { 'silver-1': 0.1, 'silver-2': 0.15 } },
    tierId: 'silver-2',
  });
  assert.equal(next.tier.name, 'SILVER II');
  close(next.daily, 15);

  // Invalid inputs.
  for (const bad of [
    { powerPh: -1, coin: 'RLT' },
    { powerPh: NaN, coin: 'RLT' },
    { powerPh: 100, coin: 'NOPE' },
    { powerPh: 100, coin: 'RLT', tierId: 'nope' },
  ]) {
    assert.equal(league.calculateRewards(bad).valid, false);
  }

  // Invalid/missing optional price is ignored rather than producing fake USD.
  const noPrice = league.calculateRewards({ powerPh: 100, coin: 'RLT', priceUsd: '' });
  assert.equal(noPrice.usdDaily, null);
  const badPrice = league.calculateRewards({ powerPh: 100, coin: 'RLT', priceUsd: '-1' });
  assert.equal(badPrice.usdDaily, null);
});

test('compareLeagues shows current vs next league at the same power', () => {
  const cmp = league.compareLeagues({
    powerPh: 100, // SILVER I
    coin: 'RLT',
    rates: { RLT: { 'silver-1': 0.1, 'silver-2': 0.15 } },
    priceUsd: 2,
  });
  assert.equal(cmp.valid, true);
  assert.equal(cmp.current.tier.name, 'SILVER I');
  assert.equal(cmp.next.tier.name, 'SILVER II');
  assert.equal(cmp.nextTier.id, 'silver-2');
  close(cmp.current.daily, 10);
  close(cmp.current.monthly, 300);
  close(cmp.current.usdDaily, 20);
  close(cmp.current.usdMonthly, 600);
  close(cmp.next.daily, 15);
  close(cmp.next.monthly, 450);
  close(cmp.next.usdDaily, 30);
  close(cmp.next.usdMonthly, 900);
  close(cmp.dailyDelta, 5);
  close(cmp.monthlyDelta, 150);
  close(cmp.usdDailyDelta, 10);
  close(cmp.usdMonthlyDelta, 300);
  close(cmp.percentDaily, 0.5);

  // Negative comparison (next league example rate lower than current) is supported.
  const lower = league.compareLeagues({
    powerPh: 100,
    coin: 'RLT',
    rates: { RLT: { 'silver-1': 0.2, 'silver-2': 0.1 } },
  });
  close(lower.dailyDelta, -10);
  assert.equal(lower.usdDailyDelta, null);

  // Legend has no next league.
  const legend = league.compareLeagues({ powerPh: 1000000000, coin: 'RLT' });
  assert.equal(legend.valid, true);
  assert.equal(legend.current.tier.name, 'LEGEND');
  assert.equal(legend.next, null);
  assert.equal(legend.dailyDelta, null);

  assert.equal(league.compareLeagues({ powerPh: -1, coin: 'RLT' }).valid, false);
});

test('stored state normalization sanitizes persisted calculator inputs', () => {
  const def = league.createDefaultState();
  assert.deepEqual(def, {
    powerInput: '',
    powerPh: null,
    coin: 'RLT',
    rates: {},
    prices: {},
    profileCode: '',
  });
  assert.deepEqual(league.normalizeStoredState(null), def);
  assert.deepEqual(league.normalizeStoredState('junk'), def);

  const state = league.normalizeStoredState({
    powerInput: '1.5 Eh/s',
    coin: 'btc',
    rates: {
      BTC: { 'gold-1': '0.25', 'gold-2': -2, 'nope': 1, 'gold-3': '' },
      NOPE: { 'gold-1': 5 },
      RLT: { 'bronze-1': 'bad' },
    },
    prices: { BTC: '60000', RLT: -1, DOGE: '' },
    profileCode: 'ABC123',
  });
  assert.equal(state.powerInput, '1.5 Eh/s');
  assert.equal(state.powerPh, 1500);
  assert.equal(state.coin, 'BTC');
  assert.deepEqual(state.rates, { BTC: { 'gold-1': 0.25 } });
  assert.deepEqual(state.prices, { BTC: 60000 });
  assert.equal(state.profileCode, 'ABC123');

  const fromNumber = league.normalizeStoredState({ powerPh: 650, coin: 'unknown' });
  assert.equal(fromNumber.powerInput, '650');
  assert.equal(fromNumber.powerPh, 650);
  assert.equal(fromNumber.coin, 'RLT');

  const invalidPower = league.normalizeStoredState({ powerInput: '12 sockets' });
  assert.equal(invalidPower.powerInput, '12 sockets');
  assert.equal(invalidPower.powerPh, null);
});
