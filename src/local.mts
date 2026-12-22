import { lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { count, failure, instant, record, type Flag, type Outcome } from './model.mjs';

export function copilotHome() {
    const override = process.env.COPILOT_HOME;
    return override && isAbsolute(override) ? override : join(homedir(), '.copilot');
}

const unknownSchema = { state: 'incompatible', errorCode: 'SCHEMA_UNKNOWN' } as const;
const noSqlite = { state: 'incompatible', errorCode: 'NO_SQLITE' } as const;

async function readOnly<T>(path: string, Store: typeof DatabaseSync, read: (db: DatabaseSync) => T): Promise<T | Outcome> {
    try {
        if (!(await lstat(path)).isFile()) return { state: 'incompatible', errorCode: 'BAD_SHAPE' };
        const db = new Store(path, { readOnly: true, timeout: 100, allowExtension: false });
        try {
            db.exec('PRAGMA trusted_schema = OFF');
            return read(db);
        } finally {
            db.close();
        }
    } catch (error) {
        const e = record(error);
        if (e?.code === 'ENOENT') return { state: 'absent', errorCode: 'NO_DATA' };
        if (e?.errcode === 5 || e?.errcode === 6) return { state: 'error', errorCode: 'DB_LOCKED' };
        return failure(error);
    }
}

function columns(db: DatabaseSync, table: string) {
    // Only ordinary tables are eligible; do not query views from an unknown schema.
    const tableExists = db.prepare("SELECT 1 FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name = ?").get(table);
    return tableExists ? db.prepare('SELECT name, type, pk FROM pragma_table_info(?)').all(table) : [];
}

function storedInstant(value: unknown) {
    if (typeof value !== 'string') return;
    return instant(value) ?? instant(value.replace(' ', 'T') + 'Z');
}

export async function inspectStore(path: string, Store: typeof DatabaseSync): Promise<Outcome> {
    return readOnly(path, Store, db => {
        const flags: Flag[] = ['read_only'];
        const sessions = columns(db, 'sessions');
        if (['id', 'created_at', 'updated_at'].every(name => sessions.some(row => row.name === name))) {
            flags.push('sessions_schema');
            const dates = db.prepare('SELECT min(created_at) AS first, max(updated_at) AS last FROM main.sessions').get();
            if (storedInstant(dates?.first) && storedInstant(dates?.last)) flags.push('time_range');
            if (sessions.some(row => row.name === 'total_nano_aiu')) flags.push('nano_aiu');
        }
        const events = columns(db, 'assistant_usage_events');
        if (['session_id', 'created_at', 'total_nano_aiu'].every(name => events.some(row => row.name === name))) {
            flags.push('events_schema', 'nano_aiu');
            const keys = events.filter(row => Number(row.pk) > 0);
            if (keys.length === 1 && keys[0]?.name === 'id') flags.push('event_pk');
        }
        return flags.includes('sessions_schema') || flags.includes('events_schema')
            ? { state: 'partial', flags } : { ...unknownSchema, flags };
    });
}

export async function localData(): Promise<Outcome> {
    const Store = process.getBuiltinModule('node:sqlite')?.DatabaseSync;
    if (!Store) return noSqlite;
    const home = copilotHome();
    const session = await inspectStore(join(home, 'session-store.db'), Store);
    const desktop = await inspectStore(join(home, 'data.db'), Store);
    const flags = new Set<Flag>(['sqlite', ...session.flags ?? [], ...desktop.flags ?? []]);
    if (session.flags?.includes('read_only')) flags.add('session_store');
    if (desktop.flags?.includes('read_only')) flags.add('desktop_store');
    const success = session.state === 'partial' || desktop.state === 'partial';
    const issue = [session, desktop].find(result => result.state !== 'partial' && result.state !== 'absent');
    return { state: success ? 'partial' : issue?.state ?? 'absent',
        errorCode: issue?.errorCode ?? (success ? undefined : 'NO_DATA'), flags: [...flags] };
}

export const sessionSorts = ['tokens', 'credits', 'activity'] as const;
export type SessionSort = typeof sessionSorts[number];
export const pageSize = 25;
export type ProjectFilter = number | 'unassigned' | 'multiple';
export type DateBounds = { from?: string; until?: string };
export type SessionFilters = DateBounds & { alias?: number; model?: string; project?: ProjectFilter };
const utcInstant = (value: unknown) => typeof value === 'string' && instant(value) === value ? value : undefined;

export function dateBounds(fromInput: unknown, untilInput: unknown): DateBounds | null {
    const utc = (value: unknown) => value === undefined ? undefined :
        utcInstant(value) ?? null;
    const from = utc(fromInput);
    const until = utc(untilInput);
    return from === null || until === null || (from && until && from >= until) ? null : { from, until };
}
const modelName = (value: unknown) =>
    typeof value === 'string' && /^[a-z0-9][a-z0-9_.:-]{0,95}$/i.test(value) ? value : null;

export function sessionFilters(input: unknown): SessionFilters | null {
    if (input === undefined) return {};
    const raw = record(input);
    if (!raw || Object.keys(raw).some(key => !['alias', 'from', 'until', 'model', 'project'].includes(key))) return null;
    const alias = raw.alias === undefined ? undefined : count(raw.alias);
    const bounds = dateBounds(raw.from, raw.until);
    const model = raw.model === undefined ? undefined : modelName(raw.model);
    const project = raw.project === undefined || raw.project === 'unassigned' || raw.project === 'multiple' ? raw.project : count(raw.project);
    if (alias === null || alias === 0 || !bounds || model === null || project === null || project === 0) return null;
    return { alias, ...bounds, ...(model === undefined ? {} : { model }), ...(project === undefined ? {} : { project }) };
}

export type RankedSession = {
    alias: number; tokens: string | null; nanoAiu: string | null; lastActivity: string | null;
    project?: ProjectFilter; startedAt?: string;
};
export type SessionPage = { state: 'available'; rows: RankedSession[]; hasMore: boolean; start: number } |
    { state: 'unavailable'; outcome: Outcome };

export type MissionSession = Pick<RankedSession, 'tokens' | 'nanoAiu'> & {
    name: string | null; root: boolean; current: boolean; closed: boolean;
    occupied: string | null; capacity: string | null; model: string | null; effort: string | null;
    excluded: boolean;
};
export type Mission = { state: 'single' } | { state: 'unavailable'; outcome: Outcome } |
    { state: 'available'; rows: MissionSession[]; tokens: string | null; nanoAiu: string | null; tokensPartial: boolean; creditsPartial: boolean };
const maxMissionSessions = 100;

export async function readMission(sessionId: string, home = copilotHome()): Promise<Mission> {
    const Store = process.getBuiltinModule('node:sqlite')?.DatabaseSync;
    if (!Store) return { state: 'unavailable', outcome: noSqlite };
    const result = await readOnly(join(home, 'data.db'), Store, db => {
        const has = (table: string, names: string[], type = 'TEXT') => {
            const schema = columns(db, table);
            return names.every(name => schema.some(column => column.name === name && column.type === type));
        };
        if (!has('sessions', ['id', 'title', 'created_at', 'archived_at', 'execution_location', 'remote_connect_target',
            'forked_from_session_id', 'model', 'reasoning_effort']) ||
            !has('sessions', ['total_input_tokens', 'total_output_tokens', 'total_nano_aiu', 'context_current_tokens',
                'context_input_token_limit', 'is_cloud_worker'], 'INTEGER') ||
            !has('workspaces', ['id', 'session_id', 'name', 'archived_at', 'coordinating_creator_session_id']) ||
            !has('workspace_session_aliases', ['session_id', 'workspace_id']) ||
            !has('workspace_parent_links', ['parent_workspace_id', 'child_workspace_id']) ||
            !has('chat_parent_links', ['parent_session_id', 'session_id']) ||
            !has('persistent_project_assignments', ['coordinator_session_id', 'child_session_id', 'child_workspace_id'])) return unknownSchema;

        const query = db.prepare(`
            WITH RECURSIVE
            workspace_sessions AS (
                SELECT w.id, w.name, w.archived_at, w.coordinating_creator_session_id,
                    coalesce(w.session_id, CASE WHEN w.archived_at IS NOT NULL THEN (
                    SELECT CASE WHEN count(DISTINCT s.id) = 1 THEN min(s.id) END
                    FROM main.workspace_session_aliases a JOIN main.sessions s ON s.id = a.session_id
                    WHERE a.workspace_id = w.id
                ) END) AS session_id FROM main.workspaces w
            ), work AS (
                SELECT id, name, archived_at, coordinating_creator_session_id, coalesce('s:' || session_id, 'w:' || id) AS node
                FROM workspace_sessions
            ), current(node) AS (
                SELECT 's:' || id FROM main.sessions WHERE id = $session
                UNION ALL
                SELECT w.node FROM main.workspace_session_aliases a JOIN work w ON w.id = a.workspace_id
                WHERE a.session_id = $session AND NOT EXISTS (SELECT 1 FROM main.sessions WHERE id = $session)
            ), edges(parent, child) AS (
                SELECT p.node, c.node FROM main.workspace_parent_links l
                    JOIN work p ON p.id = l.parent_workspace_id JOIN work c ON c.id = l.child_workspace_id
                UNION
                SELECT 's:' || w.coordinating_creator_session_id, w.node FROM work w
                    WHERE w.coordinating_creator_session_id IS NOT NULL AND NOT EXISTS (
                        SELECT 1 FROM main.workspace_parent_links l WHERE l.child_workspace_id = w.id
                    )
                UNION
                SELECT 's:' || parent_session_id, 's:' || session_id FROM main.chat_parent_links
                    WHERE parent_session_id IS NOT NULL
                UNION
                SELECT 's:' || a.coordinator_session_id, coalesce(w.node, 's:' || a.child_session_id)
                    FROM main.persistent_project_assignments a LEFT JOIN work w ON w.id = a.child_workspace_id
                    WHERE w.node IS NOT NULL OR a.child_session_id IS NOT NULL
            ), ancestors(node) AS (
                SELECT node FROM current
                UNION SELECT parent FROM edges JOIN ancestors ON child = node WHERE parent <> child
                LIMIT $limit
            ), roots(node) AS (
                SELECT node FROM ancestors WHERE NOT EXISTS (SELECT 1 FROM edges WHERE child = node AND parent <> child)
            ), members(node) AS (
                SELECT node FROM roots WHERE (SELECT count(*) FROM roots) = 1
                UNION SELECT child FROM edges JOIN members ON parent = node WHERE parent <> child
                LIMIT $limit
            )
            SELECT s.title, w.name, s.total_input_tokens, s.total_output_tokens, s.total_nano_aiu,
                s.context_current_tokens, s.context_input_token_limit, s.model, s.reasoning_effort,
                s.forked_from_session_id IS NOT NULL OR s.execution_location <> 'local'
                    OR s.remote_connect_target IS NOT NULL OR s.is_cloud_worker = 1 AS excluded,
                s.archived_at IS NOT NULL OR w.archived_at IS NOT NULL AS closed,
                m.node = (SELECT node FROM current) AS current, m.node = (SELECT node FROM roots) AS root
            FROM members m LEFT JOIN main.sessions s ON s.id = substr(m.node, 3) AND substr(m.node, 1, 2) = 's:'
            LEFT JOIN work w ON w.id = (SELECT id FROM work WHERE node = m.node ORDER BY archived_at IS NULL DESC, id LIMIT 1)
            ORDER BY root DESC, s.created_at, m.node
        `);
        query.setReadBigInts(true);
        const records = query.all({ $session: sessionId, $limit: maxMissionSessions + 1 });
        if (records.length > maxMissionSessions) return { state: 'partial', errorCode: 'TOO_MANY_SESSIONS' } satisfies Outcome;
        if (!records.some(row => row.current === 1n)) return { state: 'absent', errorCode: 'NO_DATA' } satisfies Outcome;
        if (records.length === 1) return { state: 'single' } as const;
        const text = (value: unknown) => typeof value === 'string' ? value.trim().slice(0, 120) || null : null;
        const positive = (value: unknown) => typeof value === 'bigint' && value > 0n ? String(value) : null;
        const rows: MissionSession[] = records.map(row => {
            const excluded = row.excluded === 1n;
            const tokens = excluded ? null : add(nonnegative(row.total_input_tokens), nonnegative(row.total_output_tokens));
            const occupied = nonnegative(row.context_current_tokens);
            return {
                name: text(row.name) ?? text(row.title), root: row.root === 1n, current: row.current === 1n, closed: row.closed === 1n,
                excluded, tokens: tokens ? String(tokens) : null, nanoAiu: excluded ? null : positive(row.total_nano_aiu),
                occupied: row.closed === 1n || occupied === null ? null : String(occupied),
                capacity: positive(row.context_input_token_limit), model: text(row.model), effort: text(row.reasoning_effort),
            };
        });
        const sum = (key: 'tokens' | 'nanoAiu') => {
            const values = rows.flatMap(row => row[key] === null ? [] : [BigInt(row[key])]);
            return values.length ? String(values.reduce((total, value) => total + value, 0n)) : null;
        };
        return { state: 'available', rows, tokens: sum('tokens'), nanoAiu: sum('nanoAiu'),
            tokensPartial: rows.some(row => row.tokens === null), creditsPartial: rows.some(row => row.nanoAiu === null) } as const;
    });
    return result.state === 'single' || (result.state === 'available' && 'rows' in result)
        ? result : { state: 'unavailable', outcome: result };
}

const orderBy: Record<SessionSort, string> = {
    // Sort exact sums without overflowing a signed SQLite integer.
    tokens: '(input/2 + output/2 + (input%2 + output%2)/2) DESC, (input%2 + output%2)%2 DESC',
    credits: 'nano DESC',
    activity: 'julianday(updated_at) DESC',
};

function pageOf(rows: RankedSession[], page: number, size: number): Extract<SessionPage, { state: 'available' }> {
    return { state: 'available', rows: rows.slice(0, size), hasMore: rows.length > size, start: page * size + 1 };
}

const maxModelSessions = 50_000;

function projectLinks(db: DatabaseSync) {
    const projects = columns(db, 'projects');
    const workspaces = columns(db, 'workspaces');
    const key = projects.filter(column => Number(column.pk) > 0);
    return key.length === 1 && key[0].name === 'id' && key[0].type === 'TEXT' &&
        ['session_id', 'project_id'].every(name => workspaces.some(row => row.name === name && row.type === 'TEXT'));
}

async function sessionsWithModel(home: string, Store: typeof DatabaseSync, model: string) {
    return readOnly(join(home, 'session-store.db'), Store, db => {
        const schema = columns(db, 'assistant_usage_events');
        if (!['session_id', 'event_id', 'model'].every(name => schema.some(row => row.name === name && row.type === 'TEXT'))) {
            return unknownSchema;
        }
        const matching = db.prepare(`
            SELECT DISTINCT session_id FROM (
                SELECT session_id
                FROM main.assistant_usage_events
                WHERE typeof(session_id) = 'text' AND session_id <> ''
                    AND typeof(event_id) = 'text' AND length(event_id) <= 256
                    AND length(trim(event_id, char(9, 10, 13, 32))) > 0
                GROUP BY session_id, event_id
                HAVING min(model COLLATE BINARY) = ? AND max(model COLLATE BINARY) = ? AND count(model) = count(*)
            ) LIMIT ?
        `).all(model, model, maxModelSessions + 1);
        if (matching.length > maxModelSessions) return { state: 'partial', errorCode: 'TOO_MANY_SESSIONS' } satisfies Outcome;
        return { ids: matching.map(row => row.session_id) };
    });
}

export async function rankSessions(sort: SessionSort, page: number, {
    fixture = false, home = copilotHome(), filters = {}, bind, size = pageSize,
}: {
    fixture?: boolean; home?: string; filters?: SessionFilters; bind?: (row: RankedSession, id: string) => void; size?: number;
} = {}): Promise<SessionPage> {
    if (fixture) {
        const rows: RankedSession[] = [
            { alias: 1, tokens: '9000', nanoAiu: '100000000', lastActivity: '2026-01-01T12:00:00.000Z', project: 1 },
            { alias: 2, tokens: '1000', nanoAiu: '700000000', lastActivity: '2026-01-02T12:00:00.000Z', project: 'unassigned' },
        ];
        const selected = rows.filter(row => (!filters.model || filters.model === 'modele-demo-a' ||
            filters.model === (row.alias === 1 ? 'modele-demo-c' : 'modele-demo-b')) && (!filters.alias || row.alias === filters.alias) &&
            (!filters.from || (row.lastActivity && row.lastActivity >= filters.from)) &&
            (!filters.until || (row.lastActivity && row.lastActivity < filters.until)) &&
            (!filters.project || row.project === filters.project));
        const result = pageOf(page !== 0 ? [] : sort === 'tokens' ? selected : selected.reverse(), page, size);
        for (const row of result.rows) bind?.(row, `fixture-${row.alias}`);
        return result;
    }

    const Store = process.getBuiltinModule('node:sqlite')?.DatabaseSync;
    if (!Store) return { state: 'unavailable', outcome: noSqlite };
    const modelSessions = filters.model ? await sessionsWithModel(home, Store, filters.model) : null;
    if (modelSessions && !('ids' in modelSessions)) return { state: 'unavailable', outcome: modelSessions };
    const result = await readOnly(join(home, 'data.db'), Store, db => {
        const schema = columns(db, 'sessions');
        const has = (name: string, type: string) => schema.some(column => column.name === name && column.type === type);
        const key = schema.filter(column => Number(column.pk) > 0);
        const tokens = has('total_input_tokens', 'INTEGER') && has('total_output_tokens', 'INTEGER');
        const credits = has('total_nano_aiu', 'INTEGER');
        if (key.length !== 1 || key[0]?.name !== 'id' || key[0].type !== 'TEXT' ||
            !['execution_location', 'forked_from_session_id', 'remote_connect_target', 'updated_at'].every(name => has(name, 'TEXT')) ||
            !has('is_cloud_worker', 'INTEGER') || (!tokens && !credits)) return unknownSchema;
        // Desktop defaults both counters to zero before any usage has been measured.
        const input = tokens ? `CASE WHEN typeof(total_input_tokens) = 'integer' AND total_input_tokens >= 0
            AND (total_input_tokens > 0 OR total_output_tokens > 0) THEN total_input_tokens END` : 'NULL';
        const output = tokens ? "CASE WHEN typeof(total_output_tokens) = 'integer' AND total_output_tokens >= 0 THEN total_output_tokens END" : 'NULL';
        const nano = credits ? "CASE WHEN typeof(total_nano_aiu) = 'integer' AND total_nano_aiu > 0 THEN total_nano_aiu END" : 'NULL';
        const linked = projectLinks(db);
        if (filters.project && !linked) return unknownSchema;
        const project = linked ? 'coalesce(links.project, 0)' : 'NULL';
        const query = db.prepare(`
            WITH ${linked ? `project_aliases AS (
                SELECT id, row_number() OVER (ORDER BY id) AS alias FROM main.projects
            ), links AS (
                SELECT w.session_id, CASE WHEN min(p.alias) = max(p.alias) THEN min(p.alias) ELSE -1 END AS project
                FROM main.workspaces w JOIN project_aliases p ON p.id = w.project_id
                WHERE w.session_id IS NOT NULL GROUP BY w.session_id
            ), ` : ''}local AS (
                SELECT id, row_number() OVER (ORDER BY id) AS alias, updated_at,
                    ${input} AS input, ${output} AS output, ${nano} AS nano,
                    ${has('created_at', 'TEXT') ? 'created_at' : 'NULL'} AS created_at
                FROM main.sessions WHERE execution_location = ? AND forked_from_session_id IS NULL
                    AND remote_connect_target IS NULL AND coalesce(is_cloud_worker, 0) = 0
            )
            SELECT local.*, ${project} AS project FROM local
            ${linked ? 'LEFT JOIN links ON links.session_id = local.id' : ''}
            WHERE ($alias IS NULL OR alias = $alias)
                AND ($from IS NULL OR julianday(updated_at) >= julianday($from))
                AND ($until IS NULL OR julianday(updated_at) < julianday($until))
                AND ($modelSessions IS NULL OR id IN (SELECT value FROM json_each($modelSessions)))
                AND ($project IS NULL OR ${project} = $project)
            ORDER BY ${orderBy[sort]}, alias LIMIT ? OFFSET ?
        `);
        query.setReadBigInts(true);
        return pageOf(query.all({
            $alias: filters.alias ?? null, $from: filters.from ?? null, $until: filters.until ?? null,
            $modelSessions: modelSessions ? JSON.stringify(modelSessions.ids) : null,
            $project: filters.project === 'multiple' ? -1 : filters.project === 'unassigned' ? 0 : filters.project ?? null,
        }, 'local', size + 1, page * size).map((row, index) => {
            const result: RankedSession = {
                alias: Number(row.alias),
                tokens: typeof row.input === 'bigint' && typeof row.output === 'bigint' ? String(row.input + row.output) : null,
                nanoAiu: typeof row.nano === 'bigint' ? String(row.nano) : null,
                lastActivity: storedInstant(row.updated_at) ?? null,
            };
            const startedAt = storedInstant(row.created_at);
            if (startedAt) result.startedAt = startedAt;
            if (typeof row.project === 'bigint') result.project = row.project === -1n ? 'multiple' :
                row.project === 0n ? 'unassigned' : Number(row.project);
            if (index < size && typeof row.id === 'string' && row.id !== '') bind?.(result, row.id);
            return result;
        }), page, size);
    });
    return result.state === 'available' && 'rows' in result ? result : { state: 'unavailable', outcome: result };
}

const measures = ['input', 'fresh', 'cacheRead', 'cacheWrite', 'output', 'reasoning', 'nanoAiu'] as const;
type Measure = typeof measures[number];
type Counters<T> = Record<Measure, T | null>;
type ModelDetail = { model: string | null; calls: number; counts: Counters<string> };
type DetailTargets = Pick<RankedSession, 'tokens' | 'nanoAiu'>;
type Match = 'matches' | 'differs' | 'unknown';
type ReadyDetail = {
    state: 'available'; groups: ModelDetail[]; excluded: number; hiddenModels: number; calls: number;
    tokensMatch: Match; creditsMatch: Match;
};
export type SessionDetail = ReadyDetail | { state: 'unavailable'; outcome: Outcome };
const maxEvents = 50_000;
const maxModels = 50;

const nonnegative = (n: unknown) => typeof n === 'bigint' && n >= 0n ? n : null;
const add = (a: bigint | null, b: bigint | null) => a === null || b === null ? null : a + b;

function measuredModel(row: Record<string, unknown>) {
    const model = modelName(row.model);
    const input = nonnegative(row.input_tokens);
    const output = nonnegative(row.output_tokens);
    const cacheRead = nonnegative(row.cache_read_tokens);
    const cacheWrite = nonnegative(row.cache_write_tokens);
    const reasoning = nonnegative(row.reasoning_tokens);
    const cached = add(cacheRead, cacheWrite);
    const fresh = input !== null && cached !== null && cached <= input ? input - cached : null;
    const counts: Counters<bigint> = { input, fresh, cacheRead, cacheWrite, output, reasoning, nanoAiu: nonnegative(row.total_nano_aiu) };
    return { model, counts };
}

type Event = ReturnType<typeof measuredModel> & { session: string; at?: string };
function identifiedEvents(rows: Iterable<Record<string, unknown>>): { events: Event[]; excluded: number } | Outcome {
    const events = new Map<string, Event | null>();
    let excluded = 0;
    let scanned = 0;
    for (const row of rows) {
        if (++scanned > maxEvents) return { state: 'partial', errorCode: 'TOO_MANY_EVENTS' } satisfies Outcome;
        if (typeof row.session_id !== 'string' || typeof row.event_id !== 'string' || row.event_id.trim() === '' || row.event_id.length > 256) {
            excluded++;
            continue;
        }
        const event: Event = { ...measuredModel(row), session: row.session_id, at: utcInstant(row.created_at) };
        const key = JSON.stringify([row.session_id, row.event_id]);
        const previous = events.get(key);
        if (previous === undefined) events.set(key, event);
        // A conflicting copy leaves no reliable measurement for that event.
        else if (previous && (previous.model !== event.model || measures.some(key => previous.counts[key] !== event.counts[key]))) {
            events.set(key, null);
            excluded++;
        } else if (previous && previous.at !== event.at) previous.at = undefined;
    }
    return { events: [...events.values()].filter(event => event !== null), excluded };
}

function summarizeModels(rows: Iterable<Record<string, unknown>>, expected: DetailTargets): ReadyDetail | Outcome {
    const result = identifiedEvents(rows);
    if (!('events' in result)) return result;
    const { events, excluded } = result;
    const groups = new Map<string | null, { calls: number; counts: Counters<bigint> }>();
    let tokens: bigint | null = 0n;
    let credits: bigint | null = 0n;
    let calls = 0;
    for (const event of events) {
        calls++;
        const { model, counts } = event;
        tokens = add(tokens, add(counts.input, counts.output));
        credits = add(credits, counts.nanoAiu);
        const group = groups.get(model);
        if (group) {
            group.calls++;
            for (const key of measures) group.counts[key] = add(group.counts[key], counts[key]);
        } else groups.set(model, { calls: 1, counts: { ...counts } });
    }
    if (calls === 0) return { state: 'absent', errorCode: 'NO_DATA' };
    const match = (n: bigint | null, baseline: string | null): Match => n === null || baseline === null || excluded > 0
        ? 'unknown' : String(n) === baseline ? 'matches' : 'differs';
    const sorted = sortedModels(groups);
    return {
        state: 'available', excluded, calls, hiddenModels: Math.max(0, groups.size - maxModels),
        tokensMatch: match(tokens, expected.tokens), creditsMatch: match(credits, expected.nanoAiu),
        groups: sorted.slice(0, maxModels).map(([model, { calls, counts }]) => ({
            model, calls, counts: encodeCounts(counts),
        })),
    };
}

function sortedModels<T extends { calls: number }>(groups: Map<string | null, T>) {
    return [...groups].sort(([a, x], [b, y]) => y.calls - x.calls || (a ?? '').localeCompare(b ?? ''));
}

function encodeCounts(counts: Counters<bigint>): Counters<string> {
    return {
        input: counts.input?.toString() ?? null, fresh: counts.fresh?.toString() ?? null,
        cacheRead: counts.cacheRead?.toString() ?? null, cacheWrite: counts.cacheWrite?.toString() ?? null,
        output: counts.output?.toString() ?? null, reasoning: counts.reasoning?.toString() ?? null,
        nanoAiu: counts.nanoAiu?.toString() ?? null,
    };
}

function fixtureEvents(id: string) {
    const first = id === 'fixture-1';
    const event = { session_id: id, model: 'modele-demo-a', event_id: 'a', input_tokens: first ? 6000n : 400n, output_tokens: first ? 1000n : 100n,
        cache_read_tokens: 100n, cache_write_tokens: 0n, reasoning_tokens: 10n, total_nano_aiu: first ? 90_000_000n : 500_000_000n,
        created_at: first ? '2026-01-01T10:00:00.000Z' : '2026-01-01T23:00:00.000Z' };
    return [event, event, {
        ...event, model: first ? 'modele-demo-c' : 'modele-demo-b', event_id: 'b',
        input_tokens: first ? 1500n : 250n, output_tokens: first ? 500n : 250n,
        total_nano_aiu: first ? 10_000_000n : 200_000_000n,
    }];
}

async function readEvents<T>(ids: string[], home: string, summarize: (rows: Iterable<Record<string, unknown>>) => T): Promise<T | Outcome> {
    if (!ids.length) return summarize([]);
    const Store = process.getBuiltinModule('node:sqlite')?.DatabaseSync;
    if (!Store) return noSqlite;
    return readOnly(join(home, 'session-store.db'), Store, db => {
        const schema = columns(db, 'assistant_usage_events');
        const has = (column: string, type: string) => schema.some(row => row.name === column && row.type === type);
        if (!['session_id', 'event_id', 'model'].every(column => has(column, 'TEXT')) ||
            !['input_tokens', 'output_tokens'].every(column => has(column, 'INTEGER'))) return unknownSchema;
        const optional = ['cache_read_tokens', 'cache_write_tokens', 'reasoning_tokens', 'total_nano_aiu'].map(column =>
            has(column, 'INTEGER') ? column : `NULL AS ${column}`);
        const timeColumn = has('created_at', 'TEXT') ? 'created_at' : 'NULL AS created_at';
        const query = db.prepare(`SELECT session_id, event_id, model, input_tokens, output_tokens, ${optional.join(', ')}, ${timeColumn}
            FROM main.assistant_usage_events WHERE session_id IN (SELECT value FROM json_each(?)) LIMIT ?`);
        query.setReadBigInts(true);
        return summarize(query.iterate(JSON.stringify(ids), maxEvents + 1));
    });
}

export async function sessionModels(id: string, expected: DetailTargets, fixture = false, home = copilotHome()): Promise<SessionDetail> {
    const result = fixture ? summarizeModels(fixtureEvents(id), expected) :
        await readEvents([id], home, rows => summarizeModels(rows, expected));
    return result.state === 'available' && 'groups' in result ? result : { state: 'unavailable', outcome: result };
}

type SummaryModel = ModelDetail & {
    sessions: number;
    measuredCalls: number;
    measuredNanoAiu: string | null;
    averageNanoAiu: string | null;
    costShareBps: number | null;
    cacheShareBps: number | null;
    cacheCalls: number;
};
type ReadySummary = {
    state: 'available'; groups: SummaryModel[]; sessions: number; observedSessions: number; excluded: number; hiddenModels: number;
    period: DateBounds; firstAt: string | null; lastAt: string | null; undated: number;
};
export type ModelSummary = ReadySummary | { state: 'unavailable'; outcome: Outcome };
const maxSummarySessions = 10_000;

function summarizeAcrossSessions(rows: Iterable<Record<string, unknown>>, sessions: number, period: DateBounds): ReadySummary | Outcome {
    const result = identifiedEvents(rows);
    if (!('events' in result)) return result;
    const { events, excluded } = result;
    const observed = new Set<string>();
    type Group = {
        sessions: Set<string>; calls: number; counts: Counters<bigint>;
        measuredCalls: number; measured: bigint; cacheCalls: number; cacheInput: bigint; cacheRead: bigint;
    };
    const groups = new Map<string | null, Group>();
    let totalMeasured = 0n;
    let firstAt: string | null = null;
    let lastAt: string | null = null;
    let undated = 0;
    for (const { session, model, counts, at } of events) {
        if (!at) undated++;
        if ((period.from || period.until) && (!at || (period.from && at < period.from) || (period.until && at >= period.until))) continue;
        if (at && (firstAt === null || at < firstAt)) firstAt = at;
        if (at && (lastAt === null || at > lastAt)) lastAt = at;
        observed.add(session);
        let group = groups.get(model);
        if (group) {
            for (const key of measures) group.counts[key] = add(group.counts[key], counts[key]);
        } else {
            group = { sessions: new Set(), calls: 0, counts: { ...counts }, measuredCalls: 0, measured: 0n,
                cacheCalls: 0, cacheInput: 0n, cacheRead: 0n };
            groups.set(model, group);
        }
        group.sessions.add(session);
        group.calls++;
        if (counts.nanoAiu !== null) {
            group.measuredCalls++;
            group.measured += counts.nanoAiu;
            totalMeasured += counts.nanoAiu;
        }
        if (counts.fresh !== null && counts.input !== null && counts.input > 0n && counts.cacheRead !== null) {
            group.cacheCalls++;
            group.cacheInput += counts.input;
            group.cacheRead += counts.cacheRead;
        }
    }
    const ratio = (value: bigint, base: bigint) => base > 0n ? Number((value * 10_000n + base / 2n) / base) : null;
    return {
        state: 'available', sessions, observedSessions: observed.size, excluded, hiddenModels: Math.max(0, groups.size - maxModels),
        period, firstAt, lastAt, undated,
        groups: sortedModels(groups).slice(0, maxModels).map(([model, g]) => ({
            model, calls: g.calls, sessions: g.sessions.size, counts: encodeCounts(g.counts),
            measuredCalls: g.measuredCalls, measuredNanoAiu: g.measuredCalls ? g.measured.toString() : null,
            averageNanoAiu: g.measuredCalls ? ((g.measured + BigInt(g.measuredCalls) / 2n) / BigInt(g.measuredCalls)).toString() : null,
            costShareBps: g.measuredCalls ? ratio(g.measured, totalMeasured) : null,
            cacheCalls: g.cacheCalls, cacheShareBps: ratio(g.cacheRead, g.cacheInput),
        })),
    };
}

export async function modelSummary(filters: SessionFilters, { fixture = false, home = copilotHome(), period = {} }: {
    fixture?: boolean; home?: string; period?: DateBounds;
} = {}): Promise<ModelSummary> {
    const ids: string[] = [];
    const ranking = await rankSessions('activity', 0, {
        fixture, home, filters, size: maxSummarySessions, bind: (_row, id) => ids.push(id),
    });
    if (ranking.state !== 'available') return ranking;
    if (ranking.hasMore) return { state: 'unavailable', outcome: { state: 'partial', errorCode: 'SUMMARY_SESSION_LIMIT' } };
    const summarize = (rows: Iterable<Record<string, unknown>>) => summarizeAcrossSessions(rows, ranking.rows.length, period);
    const result = fixture ? summarize(ids.flatMap(fixtureEvents)) : await readEvents(ids, home, summarize);
    return result.state === 'available' && 'groups' in result ? result : { state: 'unavailable', outcome: result };
}

export function modelsCsv(summary: ReadySummary): string {
    const header = 'modele,sessions,appels,entrees,entrees_fraiches,cache_lu,cache_ecrit,sorties,raisonnement,appels_avec_cout,nano_aiu_mesures,nano_aiu_moyens,part_cout_points_base,appels_eligibles_cache,part_cache_points_base';
    const unsigned = (value: string | number | null) => value !== null && /^[0-9]+$/.test(String(value)) ? String(value) : '';
    const rows = summary.groups.map((g, index) => {
        const c = g.counts;
        return [`Modele ${index + 1}`, ...[g.sessions, g.calls, c.input, c.fresh, c.cacheRead, c.cacheWrite, c.output, c.reasoning,
            g.measuredCalls, g.measuredNanoAiu, g.averageNanoAiu, g.costShareBps, g.cacheCalls, g.cacheShareBps].map(unsigned)].join(',');
    });
    return [header, ...rows, ''].join('\r\n');
}
