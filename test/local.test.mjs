import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { inspectStore, modelsCsv, modelSummary, rankSessions, readMission, sessionFilters, sessionModels } from '../dist/local.mjs';
import { Diagnostic } from '../dist/diagnostic.mjs';
import { startServer } from '../dist/server.mjs';

test('a dashboard poll reads fresh SDK usage and context without refreshing quota', async t => {
    const home = await mkdtemp(join(tmpdir(), 'copilot-usage-poll-'));
    const previousHome = process.env.COPILOT_HOME;
    process.env.COPILOT_HOME = home;
    t.after(async () => {
        if (previousHome === undefined) delete process.env.COPILOT_HOME;
        else process.env.COPILOT_HOME = previousHome;
        await rm(home, { recursive: true });
    });
    let tokens = 100;
    const quotaRefresh = t.mock.fn();
    const session = { sessionId: 'local', rpc: {
        usage: { getMetrics: async () => ({ modelMetrics: { a: { usage: { inputTokens: tokens, outputTokens: 10 } } },
            aiCreditsStatus: 'complete', totalNanoAiu: tokens * 1_000_000 }) },
        metadata: { contextInfo: async () => ({ contextInfo: { totalTokens: tokens, limit: 1000 } }) },
        quota: { refresh: quotaRefresh },
    } };
    const panel = await startServer(new Diagnostic('real', session, session.sessionId));
    t.after(() => panel.close());
    for (const value of [100, 200]) {
        tokens = value;
        const response = await fetch(new URL('state', panel.url));
        assert.equal(response.status, 200);
        const { usage, context } = await response.json();
        assert.equal(usage.tokens, String(value + 10));
        assert.equal(usage.nanoAiu, String(value * 1_000_000));
        assert.equal(context.occupied, value);
    }
    assert.equal(quotaRefresh.mock.callCount(), 0);
});

test('readonly SQLite: active WAL, 10 000 sessions, locked, unknown, and missing', async t => {
    const folder = await mkdtemp(join(tmpdir(), 'copilot-usage-db-'));
    t.after(() => rm(folder, { recursive: true }));
    const path = join(folder, 'data.db');
    const db = new DatabaseSync(path);
    db.exec(`PRAGMA journal_mode=WAL;
        CREATE TABLE sessions(id TEXT PRIMARY KEY, created_at TEXT, updated_at TEXT, total_nano_aiu INTEGER,
            execution_location TEXT, forked_from_session_id TEXT, total_input_tokens INTEGER, total_output_tokens INTEGER,
            title TEXT, remote_connect_target TEXT, is_cloud_worker INTEGER);
        CREATE TABLE assistant_usage_events(id TEXT PRIMARY KEY, session_id INTEGER, created_at TEXT, total_nano_aiu INTEGER);
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<10000)
        INSERT INTO sessions SELECT 'private:'||i,'2026-01-01T00:00:00Z','2026-02-01T00:00:00Z',
            i,'local',NULL,i,1,'private-title',NULL,0 FROM n;`);
    const telemetry = new DatabaseSync(join(folder, 'session-store.db'));
    try {
        telemetry.exec(`CREATE TABLE assistant_usage_events(session_id TEXT, event_id TEXT, model TEXT);
            WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<10000)
            INSERT INTO assistant_usage_events SELECT 'private:'||i, 'event:'||i,
                CASE WHEN i%2=0 THEN 'modele-a' ELSE 'modele-b' END FROM n;`);
    } finally {
        telemetry.close();
    }
    const before = await Promise.all([readFile(path), readFile(path + '-wal')]);
    const start = performance.now();
    const panel = await startServer(new Diagnostic('fixture', { sessionId: 'fixture', rpc: {} }, 'fixture'));
    try {
        const page = await fetch(panel.url);
        assert.equal(page.status, 200);
        assert.match(await page.text(), /<h1>Copilot Usage<\/h1>/);
        const result = await inspectStore(path, DatabaseSync);
        assert.equal(result.state, 'partial');
        assert.ok(result.flags.includes('event_pk'));
        assert.ok(result.flags.includes('time_range'));
        const top = await rankSessions('tokens', 0, { home: folder });
        const next = await rankSessions('tokens', 1, { home: folder });
        assert.equal(top.rows[0].tokens, '10001');
        assert.equal(next.rows[0].tokens, '9976');
        assert.equal(next.start, 26);
        assert.equal(top.hasMore, true);
        assert.doesNotMatch(JSON.stringify(top), /private/);
        const elapsed = Math.round(performance.now() - start);
        t.diagnostic(`Premier HTML local + métadonnées SQLite + deux pages (10 000 sessions) : ${elapsed} ms`);
        assert.ok(elapsed < 2000, `Budget local dépassé : ${elapsed} ms`);
        assert.deepEqual(await Promise.all([readFile(path), readFile(path + '-wal')]), before);
        const filterStart = performance.now();
        const models = await rankSessions('tokens', 0, { home: folder, filters: { model: 'modele-b' } });
        const filterElapsed = Math.round(performance.now() - filterStart);
        assert.equal(models.rows[0].tokens, '10000');
        assert.equal(models.hasMore, true);
        t.diagnostic(`Filtre par modèle (10 000 sessions synthétiques) : ${filterElapsed} ms`);
        assert.ok(filterElapsed < 2000, `Budget du filtre dépassé : ${filterElapsed} ms`);
    } finally {
        await panel.close();
        db.close();
    }

    const otherPath = join(folder, 'other.db');
    const other = new DatabaseSync(otherPath);
    try {
        other.exec('CREATE TABLE other(unrecognized TEXT);');
        assert.equal((await inspectStore(otherPath, DatabaseSync)).errorCode, 'SCHEMA_UNKNOWN');
        other.exec('BEGIN EXCLUSIVE');
        assert.equal((await inspectStore(otherPath, DatabaseSync)).errorCode, 'DB_LOCKED');
        other.exec('ROLLBACK');
        assert.equal((await inspectStore(join(folder, 'missing'), DatabaseSync)).state, 'absent');
    } finally {
        other.close();
    }
});

test('missions sum unique descendants through archived parents and omit unrelated and inherited usage', async t => {
    const home = await mkdtemp(join(tmpdir(), 'copilot-usage-mission-'));
    t.after(() => rm(home, { recursive: true }));
    const db = new DatabaseSync(join(home, 'data.db'));
    try {
        db.exec(`
            CREATE TABLE sessions(id TEXT PRIMARY KEY, title TEXT, created_at TEXT, archived_at TEXT,
                execution_location TEXT DEFAULT 'local', remote_connect_target TEXT, forked_from_session_id TEXT,
                model TEXT, reasoning_effort TEXT, total_input_tokens INTEGER, total_output_tokens INTEGER,
                total_nano_aiu INTEGER, context_current_tokens INTEGER, context_input_token_limit INTEGER,
                is_cloud_worker INTEGER DEFAULT 0);
            CREATE TABLE workspaces(id TEXT PRIMARY KEY, session_id TEXT, name TEXT, archived_at TEXT, coordinating_creator_session_id TEXT);
            CREATE TABLE workspace_session_aliases(session_id TEXT, workspace_id TEXT);
            CREATE TABLE workspace_parent_links(parent_workspace_id TEXT, child_workspace_id TEXT);
            CREATE TABLE chat_parent_links(parent_session_id TEXT, session_id TEXT);
            CREATE TABLE persistent_project_assignments(coordinator_session_id TEXT, child_session_id TEXT, child_workspace_id TEXT);
            INSERT INTO sessions(id,title,created_at,model,reasoning_effort,total_input_tokens,total_output_tokens,total_nano_aiu,
                context_current_tokens,context_input_token_limit) VALUES
                ('id-root','Origine','2026-01-01','model-a','high',1200,300,2000000000,50,100),
                ('id-closed','Historique','2026-01-02','model-b','low',800,200,1000000000,32,100),
                ('id-open','Descendante','2026-01-03','model-c','medium',1000,500,0,45,200),
                ('id-chat','Chat','2026-01-04','model-d',NULL,200,300,500000000,10,100),
                ('id-isolated','Autre mission','2026-01-01','model-c','medium',10000,5000,9000000000,20,100),
                ('id-fork','Dérivée','2026-01-05','model-c','medium',10000,5000,9000000000,20,100);
            UPDATE sessions SET forked_from_session_id = 'id-open' WHERE id = 'id-fork';
            INSERT INTO workspaces VALUES
                ('w1','id-root','Coordination',NULL,NULL), ('w2',NULL,'Terminée','2026-01-04',NULL),
                ('w3','id-open','Sous-session',NULL,NULL), ('w4','id-fork','Dérivée',NULL,'id-chat');
            INSERT INTO workspace_session_aliases VALUES ('id-closed','w2'), ('runtime-alias','w3');
            INSERT INTO workspace_parent_links VALUES ('w1','w2'), ('w2','w3');
            INSERT INTO chat_parent_links VALUES ('id-root','id-chat');
            INSERT INTO persistent_project_assignments VALUES ('id-root','id-open','w3'), ('id-root','id-chat',NULL);
        `);
        const fromChild = await readMission('runtime-alias', home);
        const fromRoot = await readMission('id-root', home);
        assert.equal(fromChild.state, 'available');
        assert.equal(fromChild.tokens, '4500');
        assert.equal(fromChild.nanoAiu, '3500000000');
        assert.equal(fromChild.tokensPartial, true);
        assert.equal(fromChild.creditsPartial, true);
        assert.deepEqual(fromChild.rows.map(({ name, root, closed, current, occupied, capacity, model, effort }) =>
            [name, root, closed, current, occupied, capacity, model, effort]), [
            ['Coordination', true, false, false, '50', '100', 'model-a', 'high'],
            ['Terminée', false, true, false, null, '100', 'model-b', 'low'],
            ['Sous-session', false, false, true, '45', '200', 'model-c', 'medium'],
            ['Chat', false, false, false, '10', '100', 'model-d', null],
            ['Dérivée', false, false, false, '20', '100', 'model-c', 'medium'],
        ]);
        assert.equal(fromRoot.tokens, fromChild.tokens);
        assert.equal(fromRoot.rows[0].current, true);
        assert.deepEqual(await readMission('id-isolated', home), { state: 'single' });
        assert.doesNotMatch(JSON.stringify(fromChild), /id-root|id-closed|runtime-alias|Autre mission/);
        db.exec("INSERT INTO workspace_parent_links VALUES ('w3','w1')");
        assert.equal((await readMission('id-root', home)).state, 'unavailable');
    } finally {
        db.close();
    }
});

test('ranking does not join other sources or invent coverage, and keeps 64-bit precision', async t => {
    const folder = await mkdtemp(join(tmpdir(), 'copilot-usage-rank-'));
    t.after(() => rm(folder, { recursive: true }));
    assert.equal((await rankSessions('credits', 0, { home: folder })).outcome.state, 'absent');
    const db = new DatabaseSync(join(folder, 'data.db'));
    try {
        db.exec('CREATE VIEW sessions AS SELECT 1 AS id');
        assert.equal((await rankSessions('tokens', 0, { home: folder })).outcome.errorCode, 'SCHEMA_UNKNOWN');
        db.exec(`DROP VIEW sessions;
            CREATE TABLE sessions(id TEXT PRIMARY KEY, updated_at TEXT, total_nano_aiu INTEGER,
                execution_location TEXT, forked_from_session_id TEXT, total_input_tokens INTEGER, total_output_tokens INTEGER,
                remote_connect_target TEXT, is_cloud_worker INTEGER DEFAULT 0);
            INSERT INTO sessions(id,updated_at,total_nano_aiu,execution_location,forked_from_session_id,total_input_tokens,total_output_tokens) VALUES
                ('a','2026-01-01 10:00:00',0,'local',NULL,9223372036854775807,9223372036854775806),
                ('b','bad timestamp',9223372036854775807,'local',NULL,9223372036854775807,9223372036854775807),
                ('c','2026-01-03T10:00:00Z',NULL,'local',NULL,0,0),
                ('d','2026-01-04T10:00:00Z',1,'local',NULL,-1,50),
                ('e','2026-01-05T10:00:00Z',1000,'local','a',1000,1000),
                ('f','2026-01-06T10:00:00Z',1000,'cloud',NULL,1000,1000),
                ('g','2026-01-06T10:00:00Z',1000,NULL,NULL,1000,1000),
                ('h','2026-01-06T10:00:00Z',1000,'local',NULL,1000,1000),
                ('i','2026-01-06T10:00:00Z',1000,'local',NULL,1000,1000),
                ('j','2026-01-02T10:00:00Z',NULL,'local',NULL,0,50);
            UPDATE sessions SET remote_connect_target = 'private-host' WHERE id='h';
            UPDATE sessions SET is_cloud_worker = 1 WHERE id='i';
            CREATE TABLE assistant_usage_events(session_id TEXT, input_tokens INTEGER, total_nano_aiu INTEGER);
            INSERT INTO assistant_usage_events VALUES ('b',10000,5000),('b',10000,5000);`);
        const tokens = (await rankSessions('tokens', 0, { home: folder })).rows;
        assert.deepEqual(tokens.map(x => [x.alias, x.tokens, x.nanoAiu]), [
            [2, '18446744073709551614', '9223372036854775807'], [1, '18446744073709551613', null], [5, '50', null], [3, null, null], [4, null, '1'],
        ]);
        assert.equal(tokens[0].lastActivity, null);
        const credits = (await rankSessions('credits', 0, { home: folder })).rows;
        assert.deepEqual(credits.map(x => x.alias), [2, 4, 1, 3, 5]);
        const activity = (await rankSessions('activity', 0, { home: folder })).rows;
        assert.deepEqual(activity.map(x => x.alias), [4, 3, 5, 1, 2]);
        const from = '2026-01-02T10:00:00.000Z';
        const until = '2026-01-04T10:00:00.000Z';
        const filtered = await rankSessions('activity', 0, { home: folder, filters: { from, until } });
        assert.deepEqual(filtered.rows.map(x => [x.alias, x.tokens]), [[3, null], [5, '50']]);
        const selected = await rankSessions('tokens', 0, { home: folder, filters: { alias: 5, from } });
        assert.deepEqual(selected.rows.map(x => [x.alias, x.tokens]), [[5, '50']]);
    } finally {
        db.close();
    }
});

test('filter inputs require canonical UTC bounds, a positive alias and a valid model name', () => {
    const from = '2026-03-28T23:00:00.000Z';
    const until = '2026-03-29T22:00:00.000Z';
    assert.deepEqual(sessionFilters({ from, until, alias: 1, model: 'modele:v1', project: 2 }),
        { from, until, alias: 1, model: 'modele:v1', project: 2 });
    for (const invalid of [null, { from: until, until: from }, { from: until, until }, { alias: '1' },
        { alias: 0 }, { from: '2026-03-29T00:00:00+01:00' }, { from: '2026-02-30T00:00:00.000Z' },
        { model: '/unexpected/path' }, { model: '' }, { path: 'unexpected' }, { project: 0 }, { project: 'arbitrary-path' }]) {
        assert.equal(sessionFilters(invalid), null);
    }
});

test('model filter selects local sessions with identified, consistently attributed events without changing their totals', async t => {
    const folder = await mkdtemp(join(tmpdir(), 'copilot-usage-model-filter-'));
    t.after(() => rm(folder, { recursive: true }));
    const app = new DatabaseSync(join(folder, 'data.db'));
    const store = new DatabaseSync(join(folder, 'session-store.db'));
    try {
        app.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY, updated_at TEXT, total_nano_aiu INTEGER,
            execution_location TEXT, forked_from_session_id TEXT, total_input_tokens INTEGER, total_output_tokens INTEGER,
            remote_connect_target TEXT, is_cloud_worker INTEGER);
            INSERT INTO sessions VALUES
                ('a','2026-03-29T03:00:00Z',300,'local',NULL,90,10,NULL,0),
                ('b','2026-03-29T04:00:00Z',700,'local',NULL,200,50,NULL,0),
                ('c','2026-03-29T05:00:00Z',700,'local',NULL,200,50,NULL,0),
                ('d','2026-03-29T06:00:00Z',700,'cloud',NULL,200,50,NULL,0);`);
        store.exec(`PRAGMA journal_mode=WAL;
            CREATE TABLE assistant_usage_events(session_id TEXT, event_id TEXT, model TEXT);
            INSERT INTO assistant_usage_events VALUES
                ('a','agent-call','modele-b'),('a','copy-one','modele-a'),('a','copy-one','modele-a'),
                ('b','shared-id','modele-a'),('b','shared-id','modele-b'),
                ('c','shared-id','modele-b'),('c',NULL,'modele-a'),('d','remote-call','modele-a');`);
        const path = join(folder, 'session-store.db');
        const before = await Promise.all([readFile(path), readFile(path + '-wal')]);
        const first = await rankSessions('tokens', 0, { home: folder, filters: { model: 'modele-a' } });
        assert.deepEqual(first.rows.map(row => [row.alias, row.tokens, row.nanoAiu]), [[1, '100', '300']]);
        const second = await rankSessions('tokens', 0, { home: folder, filters: { model: 'modele-b', alias: 3 } });
        assert.deepEqual(second.rows.map(row => [row.alias, row.tokens, row.nanoAiu]), [[3, '250', '700']]);
        const none = await rankSessions('activity', 0, { home: folder, filters: { model: 'Modele-A' } });
        assert.deepEqual(none.rows, []);
        const bounded = await rankSessions('tokens', 0, {
            home: folder, filters: { model: 'modele-a', from: '2026-03-29T04:00:00.000Z' },
        });
        assert.deepEqual(bounded.rows, []);
        assert.equal((await rankSessions('tokens', 0, { home: folder, filters: { project: 'unassigned' } })).outcome.errorCode, 'SCHEMA_UNKNOWN');
        app.exec(`CREATE TABLE projects(id TEXT PRIMARY KEY, private_path TEXT);
            CREATE TABLE workspaces(session_id TEXT, project_id TEXT, private_path TEXT);
            INSERT INTO projects VALUES ('p1','secret-path-a'),('p2','secret-path-b');
            INSERT INTO workspaces VALUES ('a','p1','secret-worktree'),('a','p1','second-worktree'),
                ('b','p1','secret-worktree'),('b','p2','cross-project'),('c','missing','orphan');`);
        const linked = await rankSessions('tokens', 0, { home: folder, filters: { project: 1, model: 'modele-a' } });
        assert.deepEqual(linked.rows.map(row => [row.alias, row.project, row.tokens]), [[1, 1, '100']]);
        const multiple = await rankSessions('tokens', 0, { home: folder, filters: { project: 'multiple' } });
        assert.deepEqual(multiple.rows.map(row => [row.alias, row.project, row.tokens]), [[2, 'multiple', '250']]);
        const unassigned = await rankSessions('tokens', 0, { home: folder, filters: { project: 'unassigned' } });
        assert.deepEqual(unassigned.rows.map(row => [row.alias, row.project]), [[3, 'unassigned']]);
        assert.doesNotMatch(JSON.stringify({ linked, multiple, unassigned }), /secret|worktree|cross-project/);
        assert.deepEqual(await Promise.all([readFile(path), readFile(path + '-wal')]), before);
    } finally {
        app.close();
        store.close();
    }
});

test('model details are scoped to one session, deduplicated and never added to Desktop totals', async t => {
    const folder = await mkdtemp(join(tmpdir(), 'copilot-usage-models-'));
    t.after(() => rm(folder, { recursive: true }));
    const db = new DatabaseSync(join(folder, 'session-store.db'));
    try {
        db.exec(`PRAGMA journal_mode=WAL;
            CREATE TABLE assistant_usage_events(id INTEGER PRIMARY KEY, session_id TEXT, event_id TEXT, model TEXT,
                input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER,
                reasoning_tokens INTEGER, total_nano_aiu INTEGER, raw_payload TEXT);
            INSERT INTO assistant_usage_events VALUES
                (1,'session-private','event-private','modele-a',700,100,500,40,75,100000000,'secret-payload'),
                (2,'session-private','event-private','modele-a',700,100,500,40,75,100000000,'secret-payload'),
                (3,'session-private','other-event','modele-b',50,150,0,0,NULL,200000000,'secret-payload'),
                (4,'another-session','event-private','another-model',50,50,0,0,0,1000,'secret-payload');`);
        const path = join(folder, 'session-store.db');
        const before = await Promise.all([readFile(path), readFile(path + '-wal')]);
        const expected = { tokens: '1000', nanoAiu: '300000000' };
        const result = await sessionModels('session-private', expected, false, folder);
        assert.equal(result.state, 'available');
        assert.equal(result.tokensMatch, 'matches');
        assert.equal(result.creditsMatch, 'matches');
        assert.equal(result.calls, 2);
        assert.deepEqual(result.groups.map(g => [g.model, g.calls, g.counts.fresh, g.counts.reasoning]), [
            ['modele-a', 1, '160', '75'], ['modele-b', 1, '50', null],
        ]);
        assert.doesNotMatch(JSON.stringify(result), /secret-payload|session-private|event-private|another-model/);
        assert.deepEqual(await Promise.all([readFile(path), readFile(path + '-wal')]), before);
        assert.equal((await sessionModels("missing'id", expected, false, folder)).outcome.state, 'absent');
        const changed = await sessionModels('session-private', { tokens: '999', nanoAiu: null }, false, folder);
        assert.deepEqual([changed.tokensMatch, changed.creditsMatch], ['differs', 'unknown']);
        db.exec(`INSERT INTO assistant_usage_events VALUES
            (5,'session-private','event-private','modele-a',701,100,500,40,75,100000000,'secret-payload'),
            (6,'session-private',NULL,'modele-b',50,150,0,0,NULL,200000000,'secret-payload');`);
        const partial = await sessionModels('session-private', expected, false, folder);
        assert.equal(partial.calls, 1);
        assert.equal(partial.excluded, 2);
        assert.deepEqual([partial.tokensMatch, partial.creditsMatch], ['unknown', 'unknown']);
    } finally {
        db.close();
    }
});

test('model summary counts a repeated event once per session and exports only neutral labels and counters', async t => {
    const full = await modelSummary({}, { fixture: true });
    assert.equal(full.state, 'available');
    assert.deepEqual([full.sessions, full.observedSessions], [2, 2]);
    const [main] = full.groups;
    assert.deepEqual([main.sessions, main.calls, main.counts.input, main.measuredNanoAiu, main.averageNanoAiu,
        main.cacheShareBps, main.costShareBps], [2, 2, '6400', '590000000', '295000000', 313, 7375]);
    const filtered = await modelSummary({ project: 1 }, { fixture: true });
    assert.deepEqual(filtered.groups.map(group => [group.model, group.sessions]), [['modele-demo-a', 1], ['modele-demo-c', 1]]);
    const csv = modelsCsv(full);
    assert.match(csv, /Modele 1,2,2,6400,/);
    assert.doesNotMatch(csv, /modele-demo|fixture/);
    const safe = modelsCsv({ ...full, groups: [{ ...main, model: '=FORMULA', measuredNanoAiu: '=FORMULA' }] });
    assert.doesNotMatch(safe, /FORMULA/);

    const saved = [];
    const panel = await startServer(new Diagnostic('fixture', { sessionId: 'fixture', rpc: {} }, 'fixture'),
        async (text, format) => { saved.push([text, format]); return 'test.csv'; });
    t.after(() => panel.close());
    const post = input => fetch(new URL('action', panel.url), {
        method: 'POST',
        headers: { Origin: new URL(panel.url).origin, 'Content-Type': 'application/json', 'X-Copilot-Usage': '1' },
        body: JSON.stringify(input),
    });
    const { pageKey } = await post({ action: 'rank', sort: 'activity', page: 0 }).then(r => r.json());
    assert.equal((await post({ action: 'model-summary', pageKey })).status, 200);
    assert.equal((await post({ action: 'model-csv-save', pageKey })).status, 400);
    const { modelCsv } = await post({ action: 'model-csv-preview', pageKey }).then(r => r.json());
    assert.equal(modelCsv, csv);
    assert.equal((await post({ action: 'model-csv-save', pageKey })).status, 200);
    assert.deepEqual(saved, [[modelCsv, 'models']]);
    const from = '2026-01-01T10:00:00.000Z';
    const until = '2026-01-01T23:00:00.000Z';
    assert.equal((await post({ action: 'model-summary', pageKey, from: until, until: from })).status, 400);
    const { summary } = await post({ action: 'model-summary', pageKey, from, until }).then(r => r.json());
    assert.deepEqual([summary.sessions, summary.observedSessions, summary.firstAt, summary.lastAt], [2, 1, from, from]);
    assert.equal(summary.groups.reduce((count, group) => count + group.calls, 0), 2);
    assert.equal((await post({ action: 'model-csv-save', pageKey })).status, 400);
    const bounded = await post({ action: 'model-csv-preview', pageKey }).then(r => r.json());
    assert.match(bounded.modelCsv, /Modele 1,1,1,6000,/);
    assert.doesNotMatch(bounded.modelCsv, /2026-01/);
    await post({ action: 'clear' });
    assert.equal((await post({ action: 'model-csv-save', pageKey })).status, 409);
});

test('dated summary excludes unproven event times without discarding all-time totals', async t => {
    const home = await mkdtemp(join(tmpdir(), 'copilot-usage-period-'));
    t.after(() => rm(home, { recursive: true }));
    const desktop = new DatabaseSync(join(home, 'data.db'));
    const store = new DatabaseSync(join(home, 'session-store.db'));
    try {
        desktop.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY, updated_at TEXT, total_nano_aiu INTEGER,
            execution_location TEXT, forked_from_session_id TEXT, remote_connect_target TEXT, is_cloud_worker INTEGER);
            INSERT INTO sessions VALUES ('session','2026-10-25T18:00:00.000Z',50,'local',NULL,NULL,0);`);
        store.exec(`CREATE TABLE assistant_usage_events(session_id TEXT, event_id TEXT, model TEXT,
            input_tokens INTEGER, output_tokens INTEGER, created_at TEXT);
            INSERT INTO assistant_usage_events VALUES
                ('session','allowed','modele',100,10,'2026-10-24T22:00:00.000Z'),
                ('session','allowed','modele',100,10,'2026-10-24T22:00:00.000Z'),
                ('session','conflict','modele',200,20,'2026-10-25T10:00:00.000Z'),
                ('session','conflict','modele',200,20,'2026-10-26T10:00:00.000Z'),
                ('session','unknown','modele',300,30,NULL),
                ('session','exclusive','modele',400,40,'2026-10-25T23:00:00.000Z');`);
        const from = '2026-10-24T22:00:00.000Z';
        const until = '2026-10-25T23:00:00.000Z';
        const dated = await modelSummary({}, { home, period: { from, until } });
        assert.deepEqual([dated.groups[0].calls, dated.groups[0].counts.input, dated.undated, dated.firstAt, dated.lastAt],
            [1, '100', 2, from, from]);
        const all = await modelSummary({}, { home });
        assert.deepEqual([all.groups[0].calls, all.groups[0].counts.input, all.undated, all.lastAt], [4, '1000', 2, until]);
        store.exec('ALTER TABLE assistant_usage_events DROP COLUMN created_at;');
        const noDates = await modelSummary({}, { home, period: { from, until } });
        assert.deepEqual([noDates.groups.length, noDates.observedSessions, noDates.undated], [0, 0, 4]);
    } finally {
        store.close();
        desktop.close();
    }
});
