import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { context, fixtureQuota, quota, compare, quotaWindow, usage } from '../dist/adapters.mjs';
import { Diagnostic } from '../dist/diagnostic.mjs';
import { failure, report } from '../dist/model.mjs';
import { claimAutomaticRefresh, usageStorage } from '../dist/server.mjs';

const now = Date.parse('2026-12-22T06:00:00Z');
const secret = 'FAKE_SECRET_DO_NOT_EXPORT';
const session = (sessionId, rpc = {}) => ({ sessionId, rpc });
const getCheck = (diagnostic, id) => diagnostic.report().checks.find(c => c.id === id);
const claim = async () => () => {};

test('only explicit individual AI-credit consumption is eligible, never a request entitlement', () => {
    const sample = fixtureQuota(now);
    sample.snapshots.premium_interactions = { entitlementRequests: 300000, usedRequests: 450, remainingPercentage: 27.22 };
    const parsed = quota(sample, now);
    assert.equal(parsed.candidate.used, 218340);
    assert.equal('limit' in parsed.candidate, false);
    assert.equal('percentage' in parsed.candidate, false);
    assert.equal(quota(sample, now + 900_000).outcome.state, 'expired');
    sample.providerQuotas[0].monthlyUsage.resetOn = new Date(now + 100).toISOString();
    assert.equal(quota(sample, now + 101).outcome.state, 'expired');
    sample.providerQuotas[0].observationKind = 'admission_state';
    assert.equal(quota(sample, now).candidate, undefined);
    assert.equal(quota({ snapshots: sample.snapshots }, now).candidate, undefined);
    assert.equal(quota(null, now).outcome.state, 'incompatible');
    assert.equal(quota({ providerQuotas: [...fixtureQuota(now).providerQuotas, ...fixtureQuota(now).providerQuotas] }, now).candidate, undefined);
    const raw = fixtureQuota(now);
    raw.providerQuotas[0].monthlyUsage.consumedQuantity = 0;
    assert.equal(quota(raw, now).candidate.used, 0);
    raw.providerQuotas[0].monthlyUsage.consumedQuantity = 2 ** 60;
    assert.equal(quota(raw, now).candidate, undefined);
});

test('manual comparison uses equal rounding and rejects the wrong unit or stale reading', () => {
    const candidate = quota(fixtureQuota(now), now).candidate;
    const input = { used: 218339.8, digits: 0, unit: 'ai_credits', limit: null, confirmed: true,
        observedAt: new Date(now).toISOString() };
    assert.deepEqual(compare(candidate, input, now), { verdict: 'matched', delta: 0 });
    assert.equal(compare(candidate, { ...input, digits: 1 }, now).verdict, 'mismatch');
    assert.equal(compare(candidate, { ...input, unit: 'requests' }, now).verdict, 'reconfirm');
    assert.equal(compare(candidate, input, now + 900_000).verdict, 'reconfirm');
});

test('a budget observation can expire without ever qualifying as individual consumption', async () => {
    let clock = now;
    const observedAt = new Date(now).toISOString();
    const budget = { provider: { kind: 'copilot' }, unit: 'ai_credits', observationKind: 'account_snapshot',
        acquisitionStatus: 'succeeded', quantityKind: 'authoritative_budget', observedAt,
        entitledQuantity: null, availableQuantity: 0, budgetMetadata: { resetAtEpochMs: now + 60_000 } };
    const src = session('desktop', { quota: { get: async () => ({ providerQuotas: [budget] }) } });
    const d = new Diagnostic('real', src, 'desktop', () => clock);
    await d.run('D03');
    const initial = getCheck(d, 'D03');
    assert.equal(initial.state, 'partial');
    assert.equal(initial.scope, 'unknown');
    assert.equal(initial.observedAt, observedAt);
    assert.ok(initial.flags.includes('limit_null') && !initial.flags.includes('limit'));
    assert.ok(initial.flags.includes('remaining') && !initial.flags.includes('remaining_null'));
    clock += 60_000;
    assert.equal(getCheck(d, 'D03').state, 'expired');
    assert.equal((await d.view()).candidate, null);
    assert.equal(d.report().decision, 'D');
    assert.equal(quota({ providerQuotas: [budget, { ...budget }] }, clock).outcome.observedAt, undefined);
});

test('model totals do not double count caches, agent totals, or duplicated provider breakdown', () => {
    const primary = { usage: { inputTokens: 700, cacheReadTokens: 600, outputTokens: 250, reasoningTokens: 30 } };
    const reading = usage({
        modelMetrics: { a: primary, b: { usage: { inputTokens: 25, outputTokens: 25 } } },
        providerModelMetrics: [primary], agentMetrics: { main: { modelMetrics: { a: primary } } },
        totalNanoAiu: 0, aiCreditsStatus: 'unavailable',
    }).reading;
    assert.deepEqual(reading, { tokens: '1000', nanoAiu: null, partialCost: false, modelCount: 2, start: null });
    assert.equal(usage({ modelMetrics: { a: primary }, totalNanoAiu: 0, aiCreditsStatus: 'complete' }).reading.nanoAiu, '0');
});

test('context uses the SDK display name and configured effort without exporting them', async () => {
    const src = session('desktop', {
        metadata: { contextInfo: async options => {
            assert.deepEqual(options, { promptTokenLimit: 0, outputTokenLimit: 0, resolveOutputTokenLimit: false });
            return { contextInfo: { totalTokens: 0, limit: 32, displayModelName: 'Demo Display', modelName: 'demo-id' } };
        } },
        model: { getCurrent: async () => ({ modelId: 'demo-id', reasoningEffort: 'xhigh', providerId: secret }) },
    });
    const d = new Diagnostic('real', src, 'desktop', () => now);
    await d.run('D08');
    const expected = { occupied: 0, capacity: 32, model: 'Demo Display', effort: 'xhigh' };
    assert.deepEqual((await d.view()).context, expected);
    assert.doesNotMatch(JSON.stringify(d.report()), /Demo Display|demo-id|xhigh/);
    assert.doesNotMatch(JSON.stringify(await d.view()), new RegExp(secret));
    src.rpc.model.getCurrent = async () => { throw new Error(secret); };
    await d.run('D08');
    assert.deepEqual((await d.view()).context, { ...expected, effort: null });
    assert.equal(context({ contextInfo: { totalTokens: 10, limit: 0 } }).reading.capacity, null);
});

test('RPC error taxonomy and report projection do not disclose input metadata', async () => {
    for (const [status, code] of [[403, 'ACCESS_DENIED'], [429, 'RATE_LIMIT'], [504, 'TIMEOUT']]) {
        assert.equal(failure({ status, message: secret }).errorCode, code);
    }
    assert.equal(failure(new SyntaxError(secret)).state, 'incompatible');
    const d = new Diagnostic('real', session(secret, { quota: { get: async () => { throw { status: 403, detail: secret }; } } }), secret);
    await d.run('D03');
    await d.run('D07');
    assert.equal(getCheck(d, 'D03').state, 'denied');
    assert.equal(getCheck(d, 'D04').state, 'not_run');
    assert.equal(getCheck(d, 'D07').errorCode, 'NO_METHOD');
    const projected = report('real', { node: secret }, [{ id: 'D03', state: secret, flags: [secret], errorCode: secret,
        durationMs: -1, raw: secret, observedAt: secret }], secret, now);
    assert.equal(projected.checks.length, 12);
    assert.doesNotMatch(JSON.stringify({ diagnostic: await d.view(), projected }), new RegExp(secret));
});

test('the explicit account probe projects only capabilities and never supplies a budget candidate', async () => {
    let reads = 0;
    let clock = now;
    const identity = { host: `https://${secret}`, login: secret };
    const bucket = { entitlement: 987654, quota_remaining: 876543, percent_remaining: 88.8,
        quota_reset_at: 1893456000, timestamp_utc: '2026-12-22T05:55:01.000Z' };
    const user = { login: secret, token_based_billing: true, copilot_plan: 'individual',
        quota_snapshots: { premium_interactions: bucket }, unknown: secret };
    const active = { ...identity, accountId: secret };
    const sdk = session('desktop', { gitHubAuth: { getStatus: async () => {
        reads++;
        return { isAuthenticated: true, ...identity, copilotUser: user, unknown: secret };
    } }, account: { getActive: async () => active } });
    const d = new Diagnostic('real', sdk, 'desktop', () => clock);
    await d.verify();
    assert.equal(reads, 0);
    assert.equal(getCheck(d, 'D10').state, 'not_run');
    await d.run('D10');
    const check = getCheck(d, 'D10');
    assert.equal(check.state, 'available');
    assert.equal(check.unit, 'ai_credits');
    assert.equal(check.scope, 'unknown');
    assert.ok(['account_match', 'limit', 'remaining', 'percentage', 'budget_reset', 'snapshot_timestamp', 'snapshot_fresh'].every(flag =>
        check.flags.includes(flag)));
    assert.equal((await d.view()).candidate, null);
    assert.equal(d.report().decision, 'D');
    assert.doesNotMatch(JSON.stringify(await d.view()), /FAKE_SECRET_DO_NOT_EXPORT|987654|876543|05:55:01/);
    active.login = 'different';
    bucket.token_based_billing = false;
    await d.run('D10');
    assert.equal(getCheck(d, 'D10').state, 'partial');
    assert.equal(getCheck(d, 'D10').unit, 'unknown');
    assert.ok(!getCheck(d, 'D10').flags.includes('account_match'));
    assert.equal(getCheck(d, 'D04').state, 'not_run');
    clock += 900_000;
    assert.equal(getCheck(d, 'D10').state, 'expired');
    await d.run('D10');
    assert.equal(getCheck(d, 'D10').state, 'expired');
    assert.ok(!getCheck(d, 'D10').flags.includes('snapshot_fresh'));
    assert.equal(reads, 3);
});

test('a timed-out automatic refresh holds its lock until the RPC settles, and cannot apply after clear', async () => {
    let finish;
    let calls = 0;
    let released = false;
    const first = session('tenant-1', { account: { getActive: async () => ({ accountId: 'original' }) },
        quota: { refresh: () => { calls++; return new Promise(resolve => { finish = resolve; }); } } });
    const other = session('tenant-2', { quota: { refresh: async () => { calls++; return fixtureQuota(now); } } });
    const one = new Diagnostic('real', first, first.sessionId, () => now, 10);
    const two = new Diagnostic('real', other, other.sessionId, () => now);
    assert.equal(calls, 0);
    const pending = one.refreshAutomatically(async () => () => { released = true; });
    await setImmediate();
    await two.run('D04');
    assert.equal(calls, 1);
    await pending;
    assert.equal(getCheck(one, 'D04').state, 'timeout');
    assert.equal(released, false);
    one.clear();
    finish(fixtureQuota(now));
    await setImmediate();
    assert.equal(released, true);
    assert.equal((await one.view()).candidate, null);
    assert.equal((await two.view()).candidate, null);
    assert.equal(getCheck(one, 'D04').state, 'not_run');
    await two.run('D04');
    assert.equal(calls, 2);
    assert.equal((await two.view()).candidate.used, 218340);
    one.clear();
    two.clear();
});

const budget = (extra = {}) => ({ provider: { kind: 'copilot' }, unit: 'ai_credits', observationKind: 'account_snapshot',
    acquisitionStatus: 'succeeded', quantityKind: 'authoritative_budget', compatibilityKey: 'premium_interactions',
    budgetMetadata: { unlimited: false, remainingPercentage: 27.12345, resetAtEpochMs: now + 60_000, entitlement: 987654 },
    ...extra });

test('only a single authoritative Copilot quota window can supply a remaining percentage', () => {
    const read = (...providerQuotas) => quotaWindow({ providerQuotas, snapshots: { premium_interactions: { remainingPercentage: 100 } } }, now);
    assert.equal(read(budget()).remaining, 27.12345);
    const chat = budget({ compatibilityKey: 'chat', budgetMetadata: { unlimited: true, remainingPercentage: 100 } });
    assert.equal(read(chat, budget()).remaining, 27.12345);
    assert.equal(read(chat), undefined);
    assert.equal(read(budget({ budgetMetadata: { unlimited: true, remainingPercentage: 100 } })).remaining, null);
    assert.equal(read(budget({ unit: 'requests', budgetMetadata: { unlimited: false, remainingPercentage: 0 } })).remaining, 0);
    assert.equal(read(budget({ budgetMetadata: { unlimited: false, remainingPercentage: 101 } })), undefined);
    assert.equal(read(budget({ quantityKind: 'advisory_balance' })), undefined);
    assert.equal(read(budget({ observationKind: 'admission_state' })), undefined);
    assert.equal(read(budget(), budget()), undefined);
    assert.equal(read(budget(), budget({ acquisitionStatus: 'failed' })), undefined);
    assert.equal(read(), undefined);
});

test('the remaining quota window expires at reset and never survives an account switch', async () => {
    let accountId = secret;
    let clock = now;
    let calls = 0;
    let changeDuringRefresh = false;
    const raw = { providerQuotas: [budget()] };
    const src = session('desktop', {
        account: { getActive: async () => ({ accountId }) },
        quota: { get: async () => raw, refresh: async () => {
            calls++;
            if (changeDuringRefresh) accountId = 'new-account';
            return raw;
        } },
    });
    const d = new Diagnostic('real', src, 'desktop', () => clock);
    await d.verify();
    assert.equal(calls, 0);
    assert.equal((await d.view()).window, null);
    await d.run('D04');
    let view = await d.view();
    assert.equal(view.window.remaining, 27.12345);
    assert.equal(view.candidate, null);
    assert.doesNotMatch(JSON.stringify(view), /987654|FAKE_SECRET_DO_NOT_EXPORT/);
    assert.doesNotMatch(JSON.stringify(d.report()), /27\.12345|remainingPercentage|987654|FAKE_SECRET_DO_NOT_EXPORT/);
    clock += 60_000;
    view = await d.view();
    assert.equal(view.window, null);
    assert.equal(view.windowState, 'expired');
    clock = now;
    await d.run('D04');
    accountId = 'other';
    assert.equal((await d.view()).windowState, 'changed');
    accountId = secret;
    assert.equal((await d.view()).window, null);
    changeDuringRefresh = true;
    await d.run('D04');
    assert.equal((await d.view()).window, null);
});

test('scheduled refresh reads on open, stays bound to its account, and resumes only after a manual success', async () => {
    let accountId = 'original';
    let calls = 0;
    let throttled = false;
    const src = session('desktop', { account: { getActive: async () => ({ accountId }) },
        quota: { refresh: async () => {
            calls++;
            return { providerQuotas: [throttled ? budget({ acquisitionStatus: 'failed', httpStatus: 429 }) : budget()] };
        } },
    });
    const d = new Diagnostic('real', src, 'desktop', () => now);
    assert.equal(await d.refreshAutomatically(async () => undefined), 'deferred');
    assert.equal(calls, 0);
    accountId = 'other';
    assert.equal(await d.refreshAutomatically(claim), 'attempted');
    assert.equal(getCheck(d, 'D04').errorCode, 'NO_IDENTITY');
    assert.equal(calls, 0);
    assert.equal(await d.refreshAutomatically(claim), 'paused');

    await d.run('D04');
    assert.equal(calls, 1);
    assert.equal(await d.refreshAutomatically(claim), 'attempted');
    assert.equal(calls, 2);
    accountId = 'original';
    assert.equal(await d.refreshAutomatically(claim), 'attempted');
    assert.equal(getCheck(d, 'D04').errorCode, 'NO_IDENTITY');
    assert.equal(calls, 2);
    await d.run('D04');
    throttled = true;
    await d.refreshAutomatically(claim);
    assert.equal(getCheck(d, 'D04').errorCode, 'RATE_LIMIT');
    assert.equal((await d.view()).window, null);
    assert.equal(await d.refreshAutomatically(claim), 'paused');
    assert.equal(calls, 4);
});

test('visible startup can read immediately, but clearing during the lease cannot start or rearm a refresh', async () => {
    let calls = 0;
    const src = session('desktop', { account: { getActive: async () => ({ accountId: 'original' }) },
        quota: { refresh: async () => {
            calls++;
            return { providerQuotas: [budget()] };
        } },
    });
    const d = new Diagnostic('real', src, 'desktop', () => now);
    assert.equal(await d.refreshAutomatically(claim), 'attempted');
    assert.ok((await d.view()).window);
    let grant;
    const pending = d.refreshAutomatically(() => new Promise(resolve => { grant = resolve; }));
    await setImmediate();
    d.clear();
    let released = false;
    grant(() => { released = true; });
    assert.equal(await pending, 'paused');
    assert.equal(released, true);
    assert.equal(await d.refreshAutomatically(() => assert.fail('clear must not claim a new lease')), 'paused');
    assert.equal((await d.view()).window, null);
    assert.equal(calls, 1);
    await d.run('D04');
    assert.equal(await d.refreshAutomatically(claim), 'attempted');
    assert.equal(calls, 3);
});

test('storage uses per-user directories without interpreting relative overrides in the working directory', () => {
    assert.deepEqual(usageStorage('darwin', '/home/demo', {}), {
        path: '/home/demo/Library/Application Support/Copilot Usage', label: '~/Library/Application Support/Copilot Usage',
    });
    assert.equal(usageStorage('linux', '/home/demo', { XDG_DATA_HOME: '/home/demo/data' }).path, '/home/demo/data/Copilot Usage');
    assert.equal(usageStorage('linux', '/home/demo', { XDG_DATA_HOME: 'relative' }).path, '/home/demo/.local/share/Copilot Usage');
    assert.equal(usageStorage('win32', 'C:\\Users\\demo', { LOCALAPPDATA: 'D:\\Profile Data' }).path, 'D:\\Profile Data\\Copilot Usage');
    assert.equal(usageStorage('win32', 'C:\\Users\\demo', { LOCALAPPDATA: '\\relative' }).path, 'C:\\Users\\demo\\AppData\\Local\\Copilot Usage');
});

test('the automatic refresh lock refuses a linked storage directory', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'copilot-usage-redirect-'));
    t.after(() => rm(directory, { recursive: true }));
    const link = join(directory, 'redirect');
    await symlink(directory, link, 'junction');
    await assert.rejects(claimAutomaticRefresh(link), /Dossier non privé/);
});

test('the private cross-process lock only defers while held and is released on process exit', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'copilot-usage-lease-'));
    t.after(() => rm(directory, { recursive: true }));
    const path = join(directory, 'quota-refresh.sqlite3');
    const init = await claimAutomaticRefresh(directory);
    init();
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    const old = new DatabaseSync(path);
    old.exec('CREATE TABLE lease (slot INTEGER PRIMARY KEY, expires INTEGER NOT NULL)');
    old.prepare('INSERT INTO lease VALUES (1, ?)').run(Date.now() + 300_000);
    old.close();

    const probe = () => execFileSync(process.execPath, ['--input-type=module', '-e', `
        import { claimAutomaticRefresh } from './dist/server.mjs';
        const release = await claimAutomaticRefresh(process.argv[1]);
        process.stdout.write(release ? 'acquired' : 'busy');
    `, directory], { encoding: 'utf8' });
    const release = await claimAutomaticRefresh(directory);
    assert.equal(typeof release, 'function');
    try {
        if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600);
        assert.equal(probe(), 'busy');
    } finally {
        release();
    }
    assert.equal(probe(), 'acquired');
    const recovered = await claimAutomaticRefresh(directory);
    assert.equal(typeof recovered, 'function');
    recovered();
});

test('passive observation distinguishes subscription from event and unsubscribes on clear', async () => {
    let subscribed = 0;
    let callback;
    const src = { ...session('live'), on: (type, fn) => {
        assert.equal(type, 'session.quota_observation');
        subscribed++;
        callback = fn;
        return () => { subscribed--; };
    } };
    const d = new Diagnostic('real', src, 'live', () => now);
    const type = 'session.quota_observation';
    for (let i = 0; i < 10; i++) {
        await d.run('D06');
        assert.equal(subscribed, 1);
        assert.deepEqual(getCheck(d, 'D06').flags, ['subscription']);
        callback({ type, data: { secret } });
        assert.equal(getCheck(d, 'D06').state, 'incompatible');
        assert.ok(getCheck(d, 'D06').flags.includes('event_received'));
        const observation = fixtureQuota(now).providerQuotas[0];
        callback({ type, data: { observation, secret } });
        assert.equal(getCheck(d, 'D06').state, 'available');
        assert.ok(getCheck(d, 'D06').flags.includes('account_snapshot'));
        assert.equal((await d.view()).candidate, null);
        assert.doesNotMatch(JSON.stringify(await d.view()), new RegExp(secret));
        d.clear();
        callback({ type, data: { observation } });
        assert.equal(subscribed, 0);
        assert.equal(getCheck(d, 'D06').state, 'not_run');
    }
});

test('a late cached read cannot overwrite a new empty diagnostic', async () => {
    let finish;
    const src = session('desktop', { quota: { get: () => new Promise(resolve => { finish = resolve; }) } });
    const d = new Diagnostic('real', src, 'desktop', () => now);
    const read = d.run('D03');
    d.clear();
    await read;
    finish(fixtureQuota(now));
    await setImmediate();
    assert.equal((await d.view()).candidate, null);
    assert.equal(getCheck(d, 'D03').state, 'not_run');
});
