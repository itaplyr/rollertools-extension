import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const logic = require('../features/page-buttons/logic.js');

test('normalizeInterfaceSettings fills defaults for page-button and tooltip toggles', () => {
  const defaults = logic.normalizeInterfaceSettings();
  assert.deepEqual(defaults, {
    rewardPowerFormatting: true,
    roomCalculatorButton: true,
    inventoryStatsButton: true,
    leagueInfoButton: true,
    mergeTooltip: true,
  });
  const custom = logic.normalizeInterfaceSettings({
    roomCalculatorButton: false,
    mergeTooltip: false,
    unknownKey: true,
    leagueInfoButton: 'nope',
  });
  assert.equal(custom.roomCalculatorButton, false);
  assert.equal(custom.mergeTooltip, false);
  assert.equal(custom.leagueInfoButton, true);
  assert.equal(custom.inventoryStatsButton, true);
  assert.equal('unknownKey' in custom, false);
});

test('routeKind detects hub, game, storage and league routes', () => {
  assert.equal(logic.routeKind('/game', '#rollertools'), 'hub');
  assert.equal(logic.routeKind('/game', '#rolitools'), 'hub');
  assert.equal(logic.routeKind('/game', ''), 'game');
  assert.equal(logic.routeKind('/game/', ''), 'game');
  assert.equal(logic.routeKind('/game/league', ''), 'league');
  assert.equal(logic.routeKind('/game/league/', ''), 'league');
  assert.equal(logic.routeKind('/storage', ''), 'storage');
  assert.equal(logic.routeKind('/storage/inventory', ''), 'storage');
  assert.equal(logic.routeKind('/storage/inventory/miners/', ''), 'storage');
  assert.equal(logic.routeKind('/marketplace', ''), 'other');
  assert.equal(logic.routeKind('/storagefees', ''), 'other');
  assert.equal(logic.normalizePath('/game/league/?x=1'), '/game/league');
});

test('shouldShowButton maps each page button to its page + toggle', () => {
  const settings = { roomCalculatorButton: true, inventoryStatsButton: true, leagueInfoButton: true };
  assert.equal(logic.shouldShowButton('room', settings, { pathname: '/game', hash: '' }), true);
  assert.equal(logic.shouldShowButton('room', settings, { pathname: '/game/league', hash: '' }), false);
  assert.equal(logic.shouldShowButton('inventory', settings, { pathname: '/storage/inventory', hash: '' }), true);
  assert.equal(logic.shouldShowButton('inventory', settings, { pathname: '/game', hash: '' }), false);
  assert.equal(logic.shouldShowButton('league', settings, { pathname: '/game/league', hash: '' }), true);
  assert.equal(logic.shouldShowButton('league', settings, { pathname: '/game', hash: '' }), false);
  assert.equal(logic.shouldShowButton('room', { roomCalculatorButton: false }, { pathname: '/game', hash: '' }), false);
  assert.equal(
    logic.shouldShowButton('room', settings, { pathname: '/game', hash: '#rollertools' }),
    false
  );
  assert.equal(logic.shouldShowButton('unknown', settings, { pathname: '/game', hash: '' }), false);
});

test('shouldShowMergeTooltip respects toggle and hub route', () => {
  assert.equal(logic.shouldShowMergeTooltip({}, { pathname: '/game', hash: '' }), true);
  assert.equal(logic.shouldShowMergeTooltip({ mergeTooltip: false }, { pathname: '/game', hash: '' }), false);
  assert.equal(
    logic.shouldShowMergeTooltip({ mergeTooltip: true }, { pathname: '/game', hash: '#rollertools' }),
    false
  );
  assert.equal(
    logic.shouldShowMergeTooltip({ mergeTooltip: true }, { pathname: '/marketplace', hash: '' }),
    true
  );
});
