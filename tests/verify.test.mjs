import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../lib/verify.js', import.meta.url), 'utf8');

function loadVerify() {
  const ctx = { console };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(source, ctx);
  return ctx.RollertoolsVerify;
}

function makeHarness({ confirmOk = true, restoreOk = true, profile = { profileCode: 'abc', rollercoinUserId: 'rc-1', fullName: 'Old Name' } } = {}) {
  const calls = [];
  const storage = {};
  const statuses = [];
  const pendings = [];
  const api = {
    async api(path, opts) {
      calls.push(['api', path, opts?.method || 'GET']);
      if (path === '/api/extension/verify/start') return { ok: true, data: { code: 'CODE1234' } };
      if (path === '/api/extension/verify/confirm') {
        if (!confirmOk) return { ok: false, error: 'confirm failed' };
        return {
          ok: true,
          data: {
            ok: true,
            restore: true,
            profile: {
              discordUserId: '1',
              discordUsername: 'tester',
              rollercoinUserId: 'rc-1',
              profileCode: 'abc',
              displayName: 'Old Name',
            },
          },
        };
      }
      throw new Error(`unexpected api path ${path}`);
    },
    async storageSet(values) {
      Object.assign(storage, values);
      if (values.rtPendingRestore) calls.push(['pending-set']);
    },
    async storageRemove(key) {
      delete storage[key];
    },
  };
  const session = {
    async fetchMyProfile() {
      calls.push(['profile']);
      return profile;
    },
    async changeFullName(code) {
      calls.push(['change', code]);
      return { ok: true };
    },
    async restoreFullNameWithRetry(name) {
      calls.push(['restore', name]);
      return restoreOk ? { ok: true } : { ok: false, error: 'restore failed' };
    },
  };
  return {
    api,
    session,
    calls,
    storage,
    statuses,
    pendings,
    run() {
      return loadVerify().verifyRollerCoinAccount({
        api,
        session,
        onStatus: (text, kind) => statuses.push([text, kind]),
        onPending: (pending) => pendings.push(pending),
      });
    },
  };
}

test('verifyRollerCoinAccount links and restores the original name', async () => {
  const h = makeHarness();
  const result = await h.run();
  assert.equal(result.ok, true);
  assert.equal(result.verifyError, null);
  assert.equal(result.confirmData.profile.displayName, 'Old Name');
  assert.ok(result.restoreResult.ok);
  assert.deepEqual(
    h.calls.map((c) => c[0]),
    ['profile', 'api', 'pending-set', 'change', 'api', 'restore']
  );
  assert.equal(h.calls[1][1], '/api/extension/verify/start');
  assert.equal(h.calls[4][1], '/api/extension/verify/confirm');
  assert.equal(h.calls[3][1], 'CODE1234');
  assert.equal(h.calls[5][1], 'Old Name');
  assert.equal(h.storage.rtPendingRestore, undefined);
  assert.ok(h.storage.rtLastRestore && h.storage.rtLastRestore.ok);
  assert.equal(h.storage.rtOriginalName, 'Old Name');
  assert.ok(h.pendings.some((p) => p && p.originalName === 'Old Name'));
  assert.ok(h.pendings.some((p) => p === null));
  assert.ok(h.statuses.some(([, kind]) => kind === 'info'));
});

test('verifyRollerCoinAccount still restores name when confirm fails', async () => {
  const h = makeHarness({ confirmOk: false });
  const result = await h.run();
  assert.equal(result.ok, false);
  assert.match(result.verifyError, /confirm failed/);
  assert.equal(result.restoreResult.ok, true);
  assert.ok(h.calls.some((c) => c[0] === 'restore' && c[1] === 'Old Name'));
  assert.equal(h.storage.rtPendingRestore, undefined);
});

test('verifyRollerCoinAccount saves pending restore when restoration fails', async () => {
  const h = makeHarness({ restoreOk: false });
  const result = await h.run();
  assert.equal(result.ok, false);
  assert.equal(result.restoreResult.ok, false);
  assert.ok(result.pendingRestore);
  assert.equal(result.pendingRestore.originalName, 'Old Name');
  assert.equal(h.storage.rtPendingRestore.lastError, 'restore failed');
});

test('verifyRollerCoinAccount precheck failures do not call the API', async () => {
  const missing = makeHarness({ profile: { profileCode: '', rollercoinUserId: '', fullName: '' } });
  const result = await missing.run();
  assert.equal(result.ok, false);
  assert.equal(result.precheckFailed, true);
  assert.equal(missing.calls.some((c) => c[0] === 'api'), false);
  assert.ok(missing.statuses.some(([, kind]) => kind === 'error'));

  const noSession = makeHarness();
  noSession.session = null;
  const result2 = await loadVerify().verifyRollerCoinAccount({
    api: noSession.api,
    session: null,
  });
  assert.equal(result2.precheckFailed, true);
  assert.equal(noSession.calls.some((c) => c[0] === 'api'), false);
});
