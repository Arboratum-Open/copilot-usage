import { amount, count, instant, oneOf, record, units } from './model.mjs';
export const malformed = { state: 'incompatible', errorCode: 'BAD_SHAPE' };
export const absent = { state: 'absent', errorCode: 'NO_DATA' };
export const missing = { state: 'absent', errorCode: 'NO_METHOD' };
const freshness = 900_000;
function resetTime(value) {
    const reset = count(value);
    return reset !== null && reset > 0 && reset < 8.64e15 ? new Date(reset).toISOString() : undefined;
}
export function quotaWindow(value, now) {
    const observations = record(value)?.providerQuotas;
    if (!Array.isArray(observations))
        return;
    const premium = observations.map(record).filter(q => q?.compatibilityKey === 'premium_interactions' && record(q.provider)?.kind === 'copilot');
    if (premium.length !== 1)
        return;
    const q = premium[0];
    if (!q || q.acquisitionStatus !== 'succeeded' || q.observationKind !== 'account_snapshot' ||
        q.quantityKind !== 'authoritative_budget' || !oneOf(q.unit, ['ai_credits', 'requests']))
        return;
    const budget = record(q.budgetMetadata);
    if (!budget || typeof budget.unlimited !== 'boolean')
        return;
    const readAt = instant(q.observedAt);
    const observed = readAt ? Date.parse(readAt) : now;
    if (observed > now || (q.observedAt !== undefined && !readAt))
        return;
    const resetAt = resetTime(budget.resetAtEpochMs);
    if (budget.resetAtEpochMs !== undefined && !resetAt)
        return;
    const expiry = Math.min(observed + freshness, resetAt ? Date.parse(resetAt) : Infinity);
    const remaining = budget.unlimited ? null : amount(budget.remainingPercentage);
    if (!budget.unlimited && (remaining === null || remaining > 100 ||
        q.capacityState === 'unlimited' || q.entitledQuantity === -1))
        return;
    return { unit: q.unit, remaining, resetAt: resetAt ?? null, resetEstimated: budget.resetEstimated === true,
        checkedAt: new Date(now).toISOString(), expiresAt: new Date(expiry).toISOString() };
}
export function quota(value, now) {
    const data = record(value);
    if (!data || (!record(data.snapshots) && !Array.isArray(data.providerQuotas)))
        return { outcome: malformed };
    const flags = new Set();
    if (record(data.snapshots))
        flags.add('snapshots');
    const candidates = [];
    const recognizedUnits = new Set();
    const evidence = [];
    let rejected;
    const observations = Array.isArray(data.providerQuotas) ? data.providerQuotas : [];
    if (observations.length)
        flags.add('provider_quotas');
    for (const raw of observations) {
        const q = record(raw);
        if (!q)
            continue;
        const monthly = record(q.monthlyUsage);
        const budget = record(q.budgetMetadata);
        const copilot = record(q.provider)?.kind === 'copilot';
        if (copilot)
            flags.add('provider_copilot');
        if (oneOf(q.unit, units))
            recognizedUnits.add(q.unit);
        if (oneOf(q.observationKind, ['account_snapshot', 'admission_state']))
            flags.add(q.observationKind);
        if (oneOf(q.quantityKind, ['authoritative_budget', 'advisory_balance']))
            flags.add(q.quantityKind);
        if (q.acquisitionStatus === 'succeeded')
            flags.add('acquired');
        if (q.acquisitionStatus === 'unavailable')
            flags.add('acquisition_unavailable');
        if (q.acquisitionStatus === 'failed') {
            flags.add('acquisition_failed');
            if (copilot) {
                if (q.httpStatus === 401 || q.httpStatus === 403)
                    rejected = { state: 'denied', errorCode: 'ACCESS_DENIED' };
                else if (q.httpStatus === 429)
                    rejected = { state: 'error', errorCode: 'RATE_LIMIT' };
                else if (q.httpStatus === 408 || q.httpStatus === 504)
                    rejected = { state: 'timeout', errorCode: 'TIMEOUT' };
                else
                    rejected ??= { state: 'error', errorCode: 'FAILED' };
            }
        }
        if (q.capacityState === 'unlimited' || q.entitledQuantity === -1)
            flags.add('unlimited');
        if (amount(budget?.consumed) !== null || amount(monthly?.consumedQuantity) !== null)
            flags.add('consumed');
        if (q.entitledQuantity === null)
            flags.add('limit_null');
        if (q.availableQuantity === null)
            flags.add('remaining_null');
        if (amount(q.entitledQuantity) !== null || amount(budget?.entitlement) !== null)
            flags.add('limit');
        if (amount(q.availableQuantity) !== null)
            flags.add('remaining');
        if (amount(budget?.remainingPercentage) !== null)
            flags.add('percentage');
        if (monthly)
            flags.add('monthly_usage');
        const cycleStart = instant(monthly?.cycleStart);
        const cycleEnd = instant(monthly?.resetOn);
        if (cycleStart)
            flags.add('cycle_start');
        if (cycleEnd)
            flags.add('cycle_end');
        const observedAt = instant(monthly?.queriedAt);
        const used = amount(monthly?.consumedQuantity);
        const budgetEnd = resetTime(budget?.resetAtEpochMs);
        if (budgetEnd)
            flags.add('budget_reset');
        const observationAt = instant(q.observedAt);
        if (q.acquisitionStatus === 'succeeded') {
            evidence.push({ observedAt: observationAt && Date.parse(observationAt) <= now ? observationAt : undefined,
                expiresAt: budgetEnd });
        }
        // The monthly user's consumption is independent of the balance and its entitlement.
        if (copilot && q.observationKind === 'account_snapshot' && q.acquisitionStatus === 'succeeded' &&
            monthly?.scope === 'user' && monthly.state === 'available' && monthly.unit === 'ai_credits' &&
            used !== null && cycleStart && cycleEnd && observedAt &&
            cycleStart <= observedAt && observedAt < cycleEnd && Date.parse(observedAt) <= now) {
            candidates.push({ used, cycleStart, cycleEnd, observedAt });
        }
    }
    const candidate = candidates.length === 1 && !rejected ? candidates[0] : undefined;
    const freshnessEvidence = candidate ? { observedAt: candidate.observedAt, expiresAt: candidate.cycleEnd }
        : evidence.length === 1 ? evidence[0] : undefined;
    const expired = isExpired(freshnessEvidence, now);
    const outcome = {
        ...(rejected ?? { state: expired ? 'expired' : candidate || observations.length ? 'partial' : 'absent',
            errorCode: observations.length ? undefined : 'NO_DATA' }),
        flags: [...flags], unit: candidate ? 'ai_credits' : recognizedUnits.size === 1 ? [...recognizedUnits][0] : 'unknown',
        scope: candidate ? 'user' : 'unknown',
        ...freshnessEvidence,
    };
    return { outcome, candidate };
}
export function isExpired(reading, now) {
    return (!!reading?.observedAt && now - Date.parse(reading.observedAt) >= freshness) ||
        (!!reading?.expiresAt && now >= Date.parse(reading.expiresAt));
}
export function quotaObservation(value, now) {
    const observation = record(record(record(value)?.data)?.observation);
    if (!observation || typeof record(observation.provider)?.kind !== 'string' || typeof observation.unit !== 'string') {
        return { ...malformed, flags: ['subscription', 'event_received'] };
    }
    const { outcome } = quota({ providerQuotas: [observation] }, now);
    return { ...outcome, state: outcome.state === 'partial' && observation.acquisitionStatus === 'succeeded' ? 'available' : outcome.state,
        flags: ['subscription', 'event_received', ...(outcome.flags ?? [])] };
}
export function authQuotaEvidence(value, active, now) {
    const status = record(value);
    if (typeof status?.isAuthenticated !== 'boolean')
        return malformed;
    const flags = ['session_isolated'];
    if (!status.isAuthenticated)
        return { state: 'absent', errorCode: 'NO_IDENTITY', flags };
    flags.push('authenticated');
    const account = record(active);
    if (typeof account?.accountId === 'string' && account.accountId.trim())
        flags.push('active_account');
    const user = record(status.copilotUser);
    if (flags.includes('active_account') && typeof status.login === 'string' && status.login &&
        typeof account?.login === 'string' && status.login.toLowerCase() === account.login.toLowerCase() &&
        typeof status.host === 'string' && status.host && status.host === account.host &&
        (user?.login === undefined || typeof user.login === 'string' && user.login.toLowerCase() === status.login.toLowerCase())) {
        flags.push('account_match');
    }
    if (user)
        flags.push('copilot_user');
    const plan = user?.copilot_plan ?? status.copilotPlan;
    if (typeof plan === 'string' && plan)
        flags.push('plan_metadata');
    if (oneOf(plan, ['individual', 'individual_pro', 'individual_pro_plus']))
        flags.push('individual_plan_hint');
    const bucket = record(record(user?.quota_snapshots)?.premium_interactions);
    if (bucket)
        flags.push('premium_snapshot');
    const bucketBilling = typeof bucket?.token_based_billing === 'boolean' ? bucket.token_based_billing : undefined;
    const userBilling = typeof user?.token_based_billing === 'boolean' ? user.token_based_billing : undefined;
    if (bucketBilling !== undefined || userBilling !== undefined)
        flags.push('billing_marker');
    const billing = bucketBilling !== undefined && userBilling !== undefined && bucketBilling !== userBilling
        ? undefined : bucketBilling ?? userBilling;
    if (amount(bucket?.entitlement) !== null)
        flags.push('limit');
    if (amount(bucket?.quota_remaining) !== null || amount(bucket?.remaining) !== null)
        flags.push('remaining');
    if (amount(bucket?.percent_remaining) !== null)
        flags.push('percentage');
    if (amount(bucket?.overage_count) !== null)
        flags.push('overage');
    if (bucket?.unlimited === true || bucket?.entitlement === -1)
        flags.push('unlimited');
    const observed = instant(bucket?.timestamp_utc);
    if (observed)
        flags.push('snapshot_timestamp');
    const reset = count(bucket?.quota_reset_at);
    const end = reset !== null && reset > 0 && reset < 8.64e12 ? reset * 1_000 :
        Date.parse(instant(user?.quota_reset_date_utc) ?? '');
    if (Number.isFinite(end) ||
        typeof user?.quota_reset_date === 'string' && !!user.quota_reset_date)
        flags.push('budget_reset');
    const asOf = Date.parse(observed ?? '');
    const expiry = Math.min(Number.isFinite(end) ? end : Infinity, asOf <= now ? asOf + freshness : Infinity);
    const expired = !!bucket && now >= expiry;
    if (!expired && asOf <= now)
        flags.push('snapshot_fresh');
    return { state: expired ? 'expired' : bucket && flags.includes('account_match') ? 'available' : 'partial', flags, scope: 'unknown',
        expiresAt: bucket && Number.isFinite(expiry) ? new Date(expiry).toISOString() : undefined,
        unit: !bucket || billing === undefined ? 'unknown' : billing ? 'ai_credits' : 'requests' };
}
export function usage(value) {
    const data = record(value);
    const metrics = record(data?.modelMetrics);
    if (!metrics)
        return { outcome: malformed };
    const totals = Object.values(metrics).map(raw => {
        const row = record(record(raw)?.usage);
        const input = count(row?.inputTokens);
        const output = count(row?.outputTokens);
        return input !== null && output !== null ? BigInt(input) + BigInt(output) : null;
    });
    const tokens = totals.length && totals.every(total => total !== null)
        ? totals.reduce((sum, total) => sum + total, 0n).toString() : null;
    const nano = data?.aiCreditsStatus === 'complete' || data?.aiCreditsStatus === 'partial' ? count(data.totalNanoAiu) : null;
    const start = instant(data?.sessionStartTime);
    const flags = [];
    if (totals.length)
        flags.push('model_metrics');
    if (start)
        flags.push('session_start');
    if (record(data?.tokenDetails))
        flags.push('token_details');
    if (nano !== null)
        flags.push('nano_aiu');
    if (data?.aiCreditsStatus === 'partial')
        flags.push('coverage_partial');
    const outcome = { state: tokens !== null && data?.aiCreditsStatus === 'complete' ? 'available' :
            tokens !== null || nano !== null ? 'partial' : 'absent', flags, scope: 'session' };
    return { outcome, reading: { tokens, nanoAiu: nano === null ? null : String(nano), partialCost: data?.aiCreditsStatus === 'partial',
            modelCount: totals.length, start: start ?? null } };
}
export function context(value, currentModel) {
    const data = record(value);
    if (!data)
        return { outcome: malformed };
    const info = record(data.contextInfo);
    const current = record(currentModel);
    const label = (value) => typeof value === 'string' && value.trim() && value.length <= 96 ? value.trim() : null;
    const occupied = count(info?.totalTokens);
    const capacity = count(info?.limit) || null;
    const outcome = { state: occupied !== null && capacity !== null ? 'available' :
            occupied !== null || capacity !== null ? 'partial' : 'absent', scope: 'session',
        flags: [...(occupied !== null ? ['occupied'] : []), ...(capacity !== null ? ['capacity'] : [])] };
    return { outcome, reading: { occupied, capacity,
            model: label(info?.displayModelName) ?? label(info?.modelName) ?? label(current?.modelId),
            effort: label(current?.reasoningEffort) } };
}
export const fixtureQuota = (now) => ({
    snapshots: {},
    providerQuotas: [{
            provider: { kind: 'copilot' }, unit: 'requests', observationKind: 'account_snapshot',
            quantityKind: 'advisory_balance', acquisitionStatus: 'succeeded',
            monthlyUsage: { scope: 'user', unit: 'ai_credits', state: 'available', consumedQuantity: 218340,
                queriedAt: new Date(now).toISOString(), cycleStart: new Date(now - 864e5).toISOString(),
                resetOn: new Date(now + 864e5).toISOString() },
        }],
});
export function compare(candidate, input, now) {
    const body = record(input);
    if (!candidate)
        return { verdict: 'no_candidate' };
    const used = body?.used;
    const digits = count(body?.digits);
    const observed = instant(body?.observedAt);
    if (!body || body.confirmed !== true || body.unit !== 'ai_credits' || amount(used) === null ||
        typeof used !== 'number' || digits === null || digits > 9 || !observed ||
        observed < candidate.cycleStart || observed >= candidate.cycleEnd || Date.parse(observed) > now ||
        (body.limit !== null && amount(body.limit) === null))
        return { verdict: 'reconfirm' };
    if (isExpired({ observedAt: candidate.observedAt, expiresAt: candidate.cycleEnd }, now))
        return { verdict: 'reconfirm' };
    const delta = Number((candidate.used - used).toFixed(digits));
    return { verdict: candidate.used.toFixed(digits) === used.toFixed(digits) ? 'matched' : 'mismatch', delta };
}
