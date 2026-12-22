export const sources = {
    D01: 'canvas.lifecycle', D02: 'canvas.context', D03: 'session.quota.get',
    D04: 'session.quota.refresh', D05: 'account.getQuota', D06: 'session.quota_observation',
    D07: 'session.usage.getMetrics', D08: 'session.metadata.contextInfo',
    D09: 'sqlite.local', D10: 'session.gitHubAuth.getStatus', D11: 'github.manual', D12: 'canvas.cleanup',
} as const;
export type Id = keyof typeof sources;
export const ids = Object.keys(sources) as Id[];
export const automaticRefreshInterval = 5 * 60_000;
export const states = ['not_run', 'running', 'available', 'partial', 'absent', 'denied', 'incompatible', 'expired', 'timeout', 'error'] as const;
export type State = typeof states[number];
export const codes = ['NO_METHOD', 'NO_HOST_CLIENT', 'NO_IDENTITY', 'NO_DATA', 'BAD_SHAPE', 'RATE_LIMIT', 'ACCESS_DENIED',
    'TIMEOUT', 'FAILED', 'DB_LOCKED', 'SCHEMA_UNKNOWN', 'NOT_COMPARED', 'CANCELLED', 'UNAVAILABLE', 'NO_SQLITE',
    'TOO_MANY_EVENTS', 'TOO_MANY_SESSIONS', 'SUMMARY_SESSION_LIMIT'] as const;
export const flags = ['round_trip', 'session_match', 'subscription', 'event_received', 'provider_quotas', 'snapshots',
    'consumed', 'limit', 'remaining', 'percentage', 'cycle_start', 'cycle_end', 'unlimited', 'provider_copilot',
    'acquired', 'acquisition_failed', 'acquisition_unavailable', 'account_snapshot', 'admission_state', 'authoritative_budget',
    'advisory_balance', 'monthly_usage', 'budget_reset', 'limit_null', 'remaining_null',
    'model_metrics', 'token_details', 'nano_aiu', 'session_start', 'coverage_partial', 'occupied',
    'capacity', 'sqlite', 'session_store', 'desktop_store', 'sessions_schema', 'events_schema', 'event_pk',
    'time_range', 'read_only', 'session_isolated', 'authenticated', 'active_account', 'account_match',
    'copilot_user', 'premium_snapshot', 'billing_marker', 'snapshot_timestamp', 'snapshot_fresh', 'overage',
    'plan_metadata', 'individual_plan_hint'] as const;
export type Flag = typeof flags[number];
export const units = ['ai_credits', 'requests', 'tokens', 'unknown'] as const;
export type Unit = typeof units[number];
export const scopes = ['user', 'session', 'unknown'] as const;
export type Scope = typeof scopes[number];
export const comparisons = ['not_checked', 'matched', 'mismatch', 'reconfirm', 'no_candidate'] as const;
export type Comparison = typeof comparisons[number];
export type Outcome = {
    state: State;
    errorCode?: typeof codes[number];
    flags?: Flag[];
    unit?: Unit;
    scope?: Scope;
    observedAt?: string;
    expiresAt?: string;
};
export type Check = Outcome & {
    id: Id;
    durationMs: number | null;
    checkedAt: string | null;
    lastSuccessAt: string | null;
};
export type Mode = 'fixture' | 'real';
export const record = (value: unknown): Record<string, unknown> | undefined =>
    value !== null && typeof value === 'object' && !Array.isArray(value) ? Object(value) : undefined;
export function oneOf<T extends string>(value: unknown, values: readonly T[]): value is T {
    return typeof value === 'string' && values.some((entry) => entry === value);
}
export const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
export const amount = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 &&
    value <= Number.MAX_SAFE_INTEGER ? value : null;
export function instant(value: unknown): string | undefined {
    if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return;
    const time = Date.parse(value);
    if (Number.isFinite(time)) return new Date(time).toISOString();
}

export function failure(error: unknown): Outcome {
    const e = record(error);
    const data = record(e?.data);
    const status = e?.status ?? e?.statusCode ?? data?.httpStatus ?? data?.status;
    if (status === 401 || status === 403 || e?.code === 'EACCES' || e?.code === 'EPERM') return { state: 'denied', errorCode: 'ACCESS_DENIED' };
    if (status === 429) return { state: 'error', errorCode: 'RATE_LIMIT' };
    if (status === 408 || status === 504 || e?.name === 'TimeoutError' || e?.code === 'ETIMEDOUT') return { state: 'timeout', errorCode: 'TIMEOUT' };
    if (e?.code === -32601) return { state: 'absent', errorCode: 'NO_METHOD' };
    if (error instanceof SyntaxError) return { state: 'incompatible', errorCode: 'BAD_SHAPE' };
    return { state: 'error', errorCode: 'FAILED' };
}

export function report(mode: Mode, runtime: unknown, checks: Check[], comparison: Comparison, now: number) {
    const r = record(runtime);
    const version = (v: unknown) => typeof v === 'string' && /^v?\d{1,4}\.\d{1,4}\.\d{1,4}(?:-\d{1,5})?$/.test(v) ? v : null;
    // Both keys and values are projected here; never serialize a check or an RPC result wholesale.
    return {
        schemaVersion: 1, generatedAt: new Date(now).toISOString(), mode: mode === 'fixture' ? 'fixture' : 'real',
        runtime: {
            platform: oneOf(r?.platform, ['darwin', 'linux', 'win32']) ? r.platform : null,
            arch: oneOf(r?.arch, ['arm64', 'x64']) ? r.arch : null,
            desktop: version(r?.desktop), cli: version(r?.cli), sdk: version(r?.sdk), node: version(r?.node),
        },
        authorityKind: 'unknown',
        checks: ids.map(id => {
            const c = checks.find(check => check.id === id);
            return {
                id, source: sources[id], state: oneOf(c?.state, states) ? c.state : 'not_run',
                durationMs: count(c?.durationMs), checkedAt: instant(c?.checkedAt) ?? null,
                lastSuccessAt: instant(c?.lastSuccessAt) ?? null, observedAt: instant(c?.observedAt) ?? null,
                unit: oneOf(c?.unit, units) ? c.unit : null, scope: oneOf(c?.scope, scopes) ? c.scope : null,
                errorCode: oneOf(c?.errorCode, codes) ? c.errorCode : null,
                flags: flags.filter(flag => c?.flags?.includes(flag)),
            };
        }),
        comparison: oneOf(comparison, comparisons) ? comparison : 'not_checked',
        decision: 'D',
        reason: 'IDENTITY_OR_INDIVIDUAL_LIMIT_UNVERIFIED',
    };
}
