import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const core = require('../lib/core.js');

const SAMPLE_BOOK =
  'eNpjEGYAATb7OWCagYGRgUHjAphmy8iG8BkywTSzSQCE5vaBiJ8VAdNCzicg/CAOMC25qAFMK3ArQPVDzOUsfgOmmSY4AGkmBhbGFDCfh0UHTMP4DmIgeUaGBMUEEA0AG0MMwQ==';
const EMPTY_BOOK = 'eNpjgAMAAAoAAQ==';

test('decodeTradeOffers async + pure sync decode the live sample', async () => {
  const asyncLevels = await core.decodeTradeOffers(SAMPLE_BOOK);
  const syncLevels = core.decodeTradeOffersSync(SAMPLE_BOOK);
  assert.equal(asyncLevels.length, 19);
  assert.deepEqual(asyncLevels, syncLevels);
  assert.deepEqual(asyncLevels[0], { price: 409500, qty: 1 });
  assert.deepEqual(asyncLevels[asyncLevels.length - 1], { price: 18900000, qty: 1 });
  assert.equal(asyncLevels.reduce((s, l) => s + l.qty, 0), 20);
  assert.deepEqual(await core.decodeTradeOffers(EMPTY_BOOK), []);
  assert.deepEqual(core.decodeTradeOffersSync(EMPTY_BOOK), []);
  for (const bad of ['', null, undefined, 'not-valid-base64!!!', 'AAAA']) {
    assert.deepEqual(await core.decodeTradeOffers(bad), []);
    assert.deepEqual(core.decodeTradeOffersSync(bad), []);
  }
});

test('parseMarketMessage normalizes a marketplace_orders_update frame', async () => {
  const parsed = await core.parseMarketMessage({
    cmd: 'marketplace_orders_update',
    value: {
      currency: 'RLT',
      item_type: 'miner',
      item_id: '67e281b9f3afcae791896389',
      data: { tradeOffers: SAMPLE_BOOK, allowedPriceMin: 204750, allowedPriceMax: 28350000, totalCount: 20 },
    },
  });
  assert.equal(parsed.bestAsk, 409500);
  assert.equal(parsed.bestAskQty, 1);
  assert.equal(parsed.totalCount, 20);
  assert.equal(await core.parseMarketMessage({ cmd: 'other', value: {} }), null);
  assert.equal(await core.parseMarketMessage({ cmd: 'marketplace_orders_update', value: {} }), null);
});

test('ratio math and formatting (RLT/PH and RLT/%, lower is better)', () => {
  const r = core.computeRatios({ price: 0.4095, powerPh: 19.2, bonusPercent: 3.9 });
  assert.ok(Math.abs(r.rltPerPh - 0.4095 / 19.2) < 1e-12);
  assert.ok(Math.abs(r.rltPerPercent - 0.4095 / 3.9) < 1e-12);
  assert.equal(core.computeRatios({ price: 1, powerPh: 0, bonusPercent: 0 }).rltPerPh, null);
  assert.equal(core.formatRatio(0.021328125, 'ph'), '0.021328 RLT/PH');
  assert.equal(core.formatRatio(0.105, 'percent'), '0.105 RLT/%');
  assert.equal(core.formatRatio(0.036, 'ph'), '0.036 RLT/PH');
  assert.equal(core.formatRatio(674.612, 'ph'), '674.6 RLT/PH');
  assert.equal(core.formatRatio(null, 'ph'), '—');
});

test('normalizeMinerRow accepts RLT/PH contract and legacy inverse fields', () => {
  const row = core.normalizeMinerRow({
    itemType: 'miner', itemId: 'a', price: 1, power: 5000000, bonusPercent: 5, rltPerPh: 0.2, rltPerPercent: 0.2,
  });
  assert.equal(row.powerPh, 5);
  assert.equal(row.rltPerPh, 0.2);
  const legacy = core.normalizeMinerRow({
    itemType: 'miner', itemId: 'b', price: 2, power: 5000000, bonusPercent: 4, phPerRlt: 2.5, percentPerRlt: 2, ratio: 2.5,
  }, 'ph');
  assert.ok(Math.abs(legacy.rltPerPh - 0.4) < 1e-12);
  assert.ok(Math.abs(legacy.rltPerPercent - 0.5) < 1e-12);
  const pct = core.normalizeMinerRow({ price: 2, power: 1000000, bonusPercent: 4, phPerRlt: 0.5, percentPerRlt: 2 }, 'percent');
  assert.ok(Math.abs(pct.ratio - 0.5) < 1e-12);
});

test('price text parsing handles common RollerCoin formats', () => {
  assert.equal(core.parsePriceText('0.4095 RLT'), 0.4095);
  assert.equal(core.parsePriceText('1,234.56 RLT'), 1234.56);
  assert.equal(core.parsePriceText('1,5 RLT'), 1.5);
  assert.equal(core.parsePriceText('12 RLT'), 12);
  assert.equal(core.parsePriceText('n/a'), null);
});

test('API base normalization and origin patterns', () => {
  assert.equal(core.normalizeApiBase(''), 'https://55efe773.sslip.io');
  assert.equal(core.normalizeApiBase('http://127.0.0.1:8787/'), 'http://127.0.0.1:8787');
  assert.equal(core.normalizeApiBase('localhost:9000/api/'), 'http://localhost:9000/api');
  assert.equal(core.normalizeApiBase('api.example.com'), 'https://api.example.com');
  assert.equal(core.normalizeApiBase('ftp://x'), 'https://55efe773.sslip.io');
  assert.equal(core.originPattern('http://127.0.0.1:8787/base'), 'http://127.0.0.1:8787/*');
  assert.equal(core.joinApiUrl('http://127.0.0.1:8787/', '/api/v1/stats'), 'http://127.0.0.1:8787/api/v1/stats');
});

test('marketplace refs, profile code parsing and query builder', () => {
  assert.deepEqual(core.parseMarketplaceItemRef('https://rollercoin.com/marketplace/buy/miner/67e281b9f3afcae791896389'), {
    itemType: 'miner', itemId: '67e281b9f3afcae791896389',
  });
  assert.deepEqual(core.parseMarketplaceItemRef('/marketplace/sell/rack/abc123'), { itemType: 'rack', itemId: 'abc123' });
  assert.equal(core.parseMarketplaceItemRef('/marketplace/buy'), null);
  assert.equal(core.parseProfileCodeInput('https://rollercoin.com/p/mxq7o1lf/'), 'mxq7o1lf');
  assert.equal(core.parseProfileCodeInput('mxq7o1lf'), 'mxq7o1lf');
  assert.equal(core.parseProfileCodeInput('not a code'), null);
  assert.equal(core.buildQuery({ sort: 'ph', rarities: ['Common', 'Rare'], cells: [1, 2], minPrice: null, limit: 10 }), '?sort=ph&rarities=Common%2CRare&cells=1%2C2&limit=10');
});

test('catalog index builds byKey/byId/byImage lookups', () => {
  const idx = core.buildCatalogIndex([
    { itemType: 'miner', itemId: 'm1', name: 'A', power: 5000000, bonusPercent: 5, imageUrl: 'https://static.rollercoin.com/static/img/market/miners/abc.gif?v=1.0.0' },
    { itemType: 'rack', itemId: 'r1', name: 'R' },
  ]);
  assert.equal(idx.size, 2);
  assert.equal(idx.byKey.get('miner:m1').powerPh, 5);
  assert.equal(idx.byId.get('m1').name, 'A');
  assert.equal(idx.byImage.get('abc').itemId, 'm1');
});

test('JWT payload decode reads exp without verifying', () => {
  const payload = Buffer.from(JSON.stringify({ id: 'u1', exp: 2000000000 })).toString('base64url');
  const token = `a.${payload}.c`;
  assert.equal(core.decodeJwtPayload(token).id, 'u1');
  assert.equal(core.jwtExpiresAt(token), 2000000000);
  assert.equal(core.decodeJwtPayload('bad'), null);
});

test('formatPowerText converts RollerCoin reward power values to Ph/s or Eh/s', () => {
  assert.equal(core.formatPowerText('10000000 Gh/s'), '10 Ph/s');
  assert.equal(core.formatPowerText('10,000,000 Gh/s'), '10 Ph/s');
  assert.equal(core.formatPowerText('1000000000 Gh/s'), '1 Eh/s');
  assert.equal(core.formatPowerText('68910000000 Gh/s'), '68.91 Eh/s');
  assert.equal(core.formatPowerText('3583125 Gh/s'), '3.583 Ph/s');
  assert.equal(core.formatPowerText('8000 Gh/s'), '0.008 Ph/s');
  assert.equal(core.formatPowerText('2 Eh/s'), '2 Eh/s');
  assert.equal(core.formatPowerText('10 Ph/s'), '10 Ph/s');
  assert.equal(core.formatPowerText('Power:'), null);
  assert.equal(core.formatPowerText('10000000'), null);
  assert.equal(core.formatPowerText(null), null);
});
