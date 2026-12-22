import type { Session } from '@microsoft/copilot-sdk/extension';
import { absent, authQuotaEvidence, compare, context, fixtureQuota, isExpired, missing, quota, quotaObservation,
    quotaWindow, usage } from './adapters.mjs';
import { localData } from './local.mjs';
import { automaticRefreshInterval, failure, ids, record, report, type Check, type Comparison, type Id, type Mode, type Outcome } from './model.mjs';

type Quota = ReturnType<typeof quota>['candidate'];
type Usage = ReturnType<typeof usage>['reading'];
type Context = ReturnType<typeof context>['reading'];
type WindowReading = NonNullable<ReturnType<typeof quotaWindow>>;
type ReleaseRefresh = () => void;

async function selectedAccountId(session: Session, timeout?: number) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const active = session.rpc.account?.getActive?.();
        const account = timeout === undefined ? await active : await Promise.race([
            active,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new DOMException('Account check timed out', 'TimeoutError')), timeout);
            }),
        ]);
        const id = record(account)?.accountId;
        return typeof id === 'string' && id.trim() ? id : undefined;
    } finally {
        clearTimeout(timer);
    }
}

// Keep the gate until the SDK call settles, even if its presentation has timed out.
let refreshing = false;
async function refresh(session: Session, stillActive: () => boolean, expectedAccount?: string) {
    if (!session.rpc.quota?.refresh) return { outcome: missing };
    if (refreshing) return { outcome: { state: 'running' } as Outcome };
    refreshing = true;
    try {
        const before = await selectedAccountId(session);
        if (!stillActive()) return { outcome: { state: 'timeout', errorCode: 'TIMEOUT' } as Outcome };
        if (expectedAccount !== undefined && before !== expectedAccount) {
            return { outcome: { state: 'incompatible', errorCode: 'NO_IDENTITY' } as Outcome };
        }
        const result = await session.rpc.quota.refresh();
        const accountId = before && stillActive() && before === await selectedAccountId(session) ? before : undefined;
        return { result, accountId };
    } finally {
        refreshing = false;
    }
}

export class Diagnostic {
    private checks = new Map<Id, Check>();
    private active = new AbortController();
    private unsubscribe?: () => void;
    private candidate: Quota;
    private windowReading?: { accountId: string; reading: WindowReading };
    private automaticAccount?: string | null;
    private usageReading: Usage;
    private contextReading: Context;
    private comparison: Comparison = 'not_checked';

    constructor(readonly mode: Mode, private readonly session: Session, readonly sessionId: string,
        private readonly clock = Date.now, private readonly timeout = 8_000) {}

    matches(session: Session, sessionId: string) {
        return sessionId === this.sessionId && typeof session?.sessionId === 'string' && session.sessionId === sessionId;
    }

    clear() {
        this.active.abort();
        const unsubscribe = this.unsubscribe;
        this.unsubscribe = undefined;
        this.checks.clear();
        this.active = new AbortController();
        this.candidate = this.usageReading = this.contextReading = undefined;
        this.windowReading = undefined;
        this.automaticAccount = null;
        this.comparison = 'not_checked';
        unsubscribe?.();
    }

    report() {
        const now = this.clock();
        const checks = [...this.checks.values()].map(check => (check.state === 'partial' || check.state === 'available') &&
            isExpired(check, now)
            ? { ...check, state: 'expired' as const, flags: check.flags?.filter(flag => flag !== 'snapshot_fresh') } : check);
        return report(this.mode, { platform: process.platform, arch: process.arch, node: process.version }, checks, this.comparison, now);
    }

    async view() {
        const saved = this.windowReading;
        let window: WindowReading | null = null;
        let windowState: 'unavailable' | 'expired' | 'changed' | 'available' = 'unavailable';
        if (saved && isExpired(saved.reading, this.clock())) windowState = 'expired';
        else if (saved) {
            let accountId: string | undefined;
            try {
                accountId = this.mode === 'fixture' ? saved.accountId : await selectedAccountId(this.session, this.timeout);
            } catch {
                // Without a current account reading, discard the previous account's balance.
            }
            if (saved === this.windowReading) {
                if (accountId !== saved.accountId) {
                    this.windowReading = undefined;
                    windowState = 'changed';
                } else if (isExpired(saved.reading, this.clock())) windowState = 'expired';
                else {
                    window = saved.reading;
                    windowState = 'available';
                }
            }
        }
        return { ...this.report(), window, windowState, automaticRefreshInterval,
            automaticPaused: this.automaticAccount === null, candidate: this.candidate ?? null,
            usage: this.usageReading ?? null, context: this.contextReading ?? null };
    }

    verify(session = this.session) {
        const local = ids.filter(id => id !== 'D04' && id !== 'D10' && id !== 'D11');
        return Promise.all(local.map(id => this.run(id, session)));
    }

    verifySession() {
        return Promise.all([this.run('D07'), this.run('D08')]);
    }

    async refreshAutomatically(claim: () => Promise<ReleaseRefresh | undefined>) {
        const signal = this.active.signal;
        const previous = this.checks.get('D04');
        const saved = this.windowReading;
        if (refreshing || previous?.state === 'running' || this.checks.get('D03')?.state === 'running') return 'deferred';
        if (this.automaticAccount === null || (!saved && previous)) return 'paused';
        const sameReading = () => !signal.aborted && saved === this.windowReading && previous === this.checks.get('D04');
        const started = this.clock();
        try {
            const accountId = this.automaticAccount ?? (this.mode === 'fixture' ? 'fixture' : await selectedAccountId(this.session, this.timeout));
            if (!sameReading()) return 'paused';
            if (!accountId) {
                this.automaticAccount = null;
                this.finish('D04', { state: 'incompatible', errorCode: 'NO_IDENTITY' }, started, previous);
                return 'paused';
            }
            if (this.automaticAccount !== undefined && this.automaticAccount !== accountId) return 'paused';
            this.automaticAccount = accountId;
            const release = await claim();
            if (!sameReading()) {
                release?.();
                return 'paused';
            }
            if (!release) return 'deferred';
            if (refreshing || this.checks.get('D03')?.state === 'running') {
                release();
                return 'deferred';
            }
            await this.run('D04', this.session, accountId, release);
            return 'attempted';
        } catch (error) {
            if (sameReading()) {
                this.automaticAccount = null;
                this.windowReading = undefined;
                this.finish('D04', failure(error), started, previous);
            }
            return 'paused';
        }
    }

    compare(input: unknown) {
        const result = compare(this.candidate, input, this.clock());
        this.comparison = result.verdict;
        const at = new Date(this.clock()).toISOString();
        this.checks.set('D11', { id: 'D11', durationMs: 0, checkedAt: at,
            lastSuccessAt: result.verdict === 'matched' ? at : null,
            state: result.verdict === 'matched' ? 'partial' : 'absent',
            errorCode: result.verdict === 'matched' ? undefined : 'NOT_COMPARED' });
        return result;
    }

    async run(id: Id, session = this.session, expectedAccount?: string, release?: ReleaseRefresh) {
        const previous = this.checks.get(id);
        if (previous?.state === 'running' || (id === 'D03' && this.checks.get('D04')?.state === 'running') ||
            (id === 'D04' && this.checks.get('D03')?.state === 'running')) {
            release?.();
            return;
        }
        const started = this.clock();
        const stamp = new Date(started).toISOString();
        const signal = this.active.signal;
        this.checks.set(id, { id, checkedAt: stamp, durationMs: null, lastSuccessAt: previous?.lastSuccessAt ?? null, state: 'running' });
        if (id === 'D04') this.windowReading = undefined;
        if (id === 'D03' || id === 'D04') {
            this.candidate = undefined;
            this.comparison = 'not_checked';
            this.checks.delete('D11');
        }
        if (id === 'D07') this.usageReading = undefined;
        if (id === 'D08') this.contextReading = undefined;
        type Measurement = { outcome: Outcome; apply?: () => void };
        let timer: ReturnType<typeof setTimeout> | undefined;
        let cancel: () => void = () => undefined;
        try {
            const result = await Promise.race([
                this.measure(id, session, signal, started, expectedAccount).finally(release),
                new Promise<Measurement>(resolve => {
                    timer = setTimeout(() => resolve({ outcome: { state: 'timeout', errorCode: 'TIMEOUT' } }), this.timeout);
                    cancel = () => resolve({ outcome: { state: 'error', errorCode: 'CANCELLED' } });
                    signal.addEventListener('abort', cancel, { once: true });
                }),
            ]);
            if (!signal.aborted && this.checks.get(id)?.state === 'running') {
                result.apply?.();
                this.finish(id, result.outcome, started, previous);
            }
        } catch (error) {
            if (!signal.aborted) this.finish(id, failure(error), started, previous);
        } finally {
            clearTimeout(timer);
            signal.removeEventListener('abort', cancel);
        }
    }

    private finish(id: Id, outcome: Outcome, started: number, previous?: Check) {
        const now = this.clock();
        this.checks.set(id, { ...outcome, id, durationMs: Math.max(0, now - started), checkedAt: new Date(now).toISOString(),
            lastSuccessAt: outcome.state === 'available' || outcome.state === 'partial'
                ? new Date(now).toISOString() : previous?.lastSuccessAt ?? null });
    }

    private async measure(id: Id, session: Session, signal: AbortSignal, started: number,
        expectedAccount?: string): Promise<{ outcome: Outcome; apply?: () => void }> {
        const fixture = this.mode === 'fixture';
        switch (id) {
            case 'D01': return { outcome: { state: 'partial', flags: ['round_trip'] } };
            case 'D02': return { outcome: this.matches(session, this.sessionId)
                ? { state: 'available', flags: ['session_match'] } : { state: 'incompatible', errorCode: 'NO_IDENTITY' } };
            case 'D03':
            case 'D04': {
                let raw: unknown;
                let accountId: string | undefined;
                if (fixture) {
                    const sample = fixtureQuota(this.clock());
                    if (id === 'D04') Object.assign(sample.providerQuotas[0], {
                        unit: 'ai_credits', quantityKind: 'authoritative_budget', compatibilityKey: 'premium_interactions',
                        budgetMetadata: { unlimited: false, remainingPercentage: 27.22,
                            resetAtEpochMs: this.clock() + 864e5 },
                    });
                    raw = sample;
                    accountId = 'fixture';
                } else if (id === 'D04') {
                    const r = await refresh(session, () => !signal.aborted && this.clock() - started < this.timeout, expectedAccount);
                    if (r.outcome) return { outcome: r.outcome.state === 'running'
                        ? { state: 'partial', errorCode: 'UNAVAILABLE' } : r.outcome };
                    raw = r.result;
                    accountId = r.accountId;
                } else {
                    if (!session.rpc.quota?.get) return { outcome: missing };
                    raw = await session.rpc.quota.get();
                }
                const normalized = quota(raw, this.clock());
                const reading = id === 'D04' && accountId ? quotaWindow(raw, this.clock()) : undefined;
                return { outcome: normalized.outcome, apply: () => {
                    this.candidate = normalized.candidate;
                    if (accountId && reading) {
                        this.windowReading = { accountId, reading };
                        this.automaticAccount = accountId;
                    }
                } };
            }
            case 'D05': return { outcome: { state: 'absent', errorCode: 'NO_HOST_CLIENT' } };
            case 'D06': {
                this.unsubscribe?.();
                this.unsubscribe = undefined;
                if (fixture || !session.on) return { outcome: fixture ? absent : missing };
                const start = this.clock();
                let listening = true;
                const accept = (event: unknown) => {
                    if (!listening || signal.aborted || record(event)?.type !== 'session.quota_observation') return;
                    this.finish(id, quotaObservation(event, this.clock()), start, this.checks.get(id));
                };
                const unsubscribe = session.on('session.quota_observation', accept);
                this.unsubscribe = () => { listening = false; unsubscribe(); };
                return { outcome: { state: 'partial', flags: ['subscription'] } };
            }
            case 'D07': {
                if (!fixture && !session.rpc.usage?.getMetrics) return { outcome: missing };
                const normalized = usage(fixture ? { modelMetrics: { a: { usage: { inputTokens: 700, outputTokens: 300 } } },
                    aiCreditsStatus: 'complete', totalNanoAiu: 100_000_000 } : await session.rpc.usage?.getMetrics?.());
                return { outcome: normalized.outcome, apply: () => { this.usageReading = normalized.reading; } };
            }
            case 'D08': {
                const normalized = fixture ?
                    context({ contextInfo: { totalTokens: 250, limit: 10000, displayModelName: 'Modèle démo' } }, { reasoningEffort: 'high' }) :
                    await this.readContext(session);
                return { outcome: normalized.outcome, apply: () => { this.contextReading = normalized.reading; } };
            }
            case 'D09': return { outcome: fixture
                ? { state: 'partial', flags: ['sqlite', 'read_only', 'session_store', 'sessions_schema'] } : await localData() };
            case 'D10': {
                if (fixture) return { outcome: { state: 'partial', flags: ['session_isolated'] } };
                if (!session.rpc.gitHubAuth?.getStatus) return { outcome: missing };
                const [status, account] = await Promise.all([
                    session.rpc.gitHubAuth.getStatus(), session.rpc.account?.getActive?.(),
                ]);
                return { outcome: authQuotaEvidence(status, account, this.clock()) };
            }
            case 'D11': return { outcome: { state: 'absent', errorCode: 'NOT_COMPARED' } };
            case 'D12': return { outcome: { state: 'partial', flags: ['session_isolated'] } };
        }
    }

    private async readContext(session: Session) {
        if (!session.rpc.metadata?.contextInfo) return { outcome: missing, reading: undefined };
        const [info, model] = await Promise.allSettled([
            session.rpc.metadata.contextInfo({ promptTokenLimit: 0, outputTokenLimit: 0, resolveOutputTokenLimit: false }),
            session.rpc.model?.getCurrent?.(),
        ]);
        if (info.status === 'rejected') throw info.reason;
        return context(info.value, model.status === 'fulfilled' ? model.value : undefined);
    }
}
