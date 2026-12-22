import type { Diagnostic } from './diagnostic.mjs';
import type { Mission, ModelSummary, ProjectFilter, SessionDetail, SessionFilters, SessionPage } from './local.mjs';
import type { State } from './model.mjs';
import type { LanguagePreference } from './server.mjs';
import { locale, t, translatePage } from './i18n.js';

type View = Awaited<ReturnType<Diagnostic['view']>> & { mission?: Mission | null };
const get = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const languageSelect = get<HTMLSelectElement>('language');
const languageMessage = get('language-message');
let saved: { language: LanguagePreference } | undefined;
try {
    const response = await fetch('language', { signal: AbortSignal.timeout(3000) });
    if (!response.ok) throw new Error();
    saved = await response.json();
} catch {
    saved = undefined;
}
const language = saved?.language ?? 'auto';
translatePage(language);
if (!saved) {
    languageMessage.textContent = t('Impossible de lire la langue enregistrée. La langue automatique est utilisée.');
}
languageSelect.value = language;
const time = (value: string | null) => value ? new Date(value).toLocaleString(locale) : '—';
const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 9 });
const decimal = number.formatToParts(0.1).find(part => part.type === 'decimal')?.value ?? '.';
const percent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 2 });
const contextPercent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 });
const suffixes = ['', ' K', ' M', ' G', ' B'];
function compactAmount(value: string, unit = 1n) {
    const amount = BigInt(value);
    for (let index = 0; ; index++, unit *= 1000n) {
        const digits = index ? 1 : unit === 1n ? 0 : 2;
        const scale = 10n ** BigInt(digits);
        const rounded = (amount * scale + unit / 2n) / unit;
        if (index < suffixes.length - 1 && rounded >= 1000n * scale) continue;
        if (rounded === 0n && amount > 0n) return `< ${number.format(0.01)}`;
        const fraction = String(rounded % scale).padStart(digits, '0').replace(/0+$/, '');
        return `${number.format(rounded / scale)}${fraction ? decimal + fraction : ''}${suffixes[index]}`;
    }
}
const unknown = t('inconnu');
const quantity = (value: string | null) => value === null ? unknown : compactAmount(value);
const creditAmount = (value: string) => compactAmount(value, 1_000_000_000n);

let missionKey = '';
function showMission(mission: View['mission']) {
    const active = mission?.state === 'available' ? mission : null;
    const key = JSON.stringify(active);
    if (key === missionKey) return;
    missionKey = key;
    get('session-title').textContent = t(active ? 'Mission active' : 'Session active');
    get('session-metrics').hidden = get('session-status').hidden = !!active;
    get('mission').hidden = !active;
    const list = get('mission-sessions');
    list.replaceChildren();
    if (!active) return;
    get('mission-tokens').textContent = quantity(active.tokens);
    get('mission-credits').textContent = active.nanoAiu === null ? unknown : creditAmount(active.nanoAiu);
    get('mission-status').textContent = t('{count} sessions · Contexte : dernier relevé Desktop.', { count: active.rows.length }) +
        (active.tokensPartial || active.creditsPartial ? ` ${t('Totaux partiels : certaines métriques ne sont pas disponibles.')}` : '');
    for (const [index, row] of active.rows.entries()) {
        const item = document.createElement('li');
        const heading = document.createElement('div');
        heading.className = 'card-heading';
        const name = document.createElement('strong');
        name.textContent = row.name ?? `Session ${index + 1}`;
        const status = document.createElement('span');
        status.className = 'badge';
        if (row.closed) status.dataset.paused = '';
        status.textContent = [row.root ? t('Coordinatrice') : '', row.current ? t('Cette session') : '', t(row.closed ? 'Fermée' : 'Ouverte')]
            .filter(Boolean).join(' · ');
        heading.append(name, status);
        const counts = document.createElement('p');
        counts.className = 'mission-counts';
        counts.textContent = row.excluded ? t('Consommation non attribuable') :
            `${row.tokens === null ? t('Tokens inconnus') : `${quantity(row.tokens)} tokens`} · ` +
            `${row.nanoAiu === null ? t('AI Credits inconnus') : `${creditAmount(row.nanoAiu)} AI Credits`}`;
        item.append(heading, counts);
        if (!row.closed) {
            const context = document.createElement('div');
            context.className = 'mission-context';
            const ratio = row.occupied !== null && row.capacity !== null ? Number(row.occupied) / Number(row.capacity) : null;
            context.textContent = t('Contexte : {value}', { value: ratio === null ? unknown : contextPercent.format(ratio) });
            if (ratio !== null) {
                const meter = document.createElement('meter');
                meter.className = 'context-gauge';
                meter.max = 100;
                meter.value = Math.min(100, ratio * 100);
                meter.setAttribute('aria-label', t('Contexte occupé : {name}', { name: name.textContent }));
                context.append(meter);
            }
            item.append(context);
        }
        const detail = document.createElement('p');
        detail.className = 'card-note';
        detail.textContent = t('{model} · Thinking : {effort} · Max. {limit}', {
            model: row.model ?? t('Modèle inconnu'), effort: row.effort ?? t('non renseigné'),
            limit: row.capacity === null ? unknown : `${quantity(row.capacity)} tokens`,
        });
        item.append(detail);
        list.append(item);
    }
}
const labels: Record<State, string> = {
    not_run: t('Non exécuté'), running: t('En cours'), available: t('Disponible'), partial: t('Partiel'),
    absent: t('Absent'), denied: t('Accès refusé'), incompatible: t('Incompatible'), expired: t('Périmé'),
    timeout: t('Délai dépassé'), error: t('Erreur'),
};
const remediation: Record<string, string> = {
    NO_METHOD: t('Méthode non accessible dans cet hôte.'),
    NO_DATA: t('Aucune donnée exploitable après lecture.'),
    ACCESS_DENIED: t('Vérifiez les droits du compte sans changer d’identité.'),
    RATE_LIMIT: t('Limite GitHub atteinte : ne relancez pas en boucle.'),
    DB_LOCKED: t('Base temporairement verrouillée : réessayez plus tard.'),
    SCHEMA_UNKNOWN: t('Schéma non reconnu : source désactivée.'),
    NO_SQLITE: t('SQLite absent dans le moteur de l’extension.'),
    UNAVAILABLE: t('Une actualisation est déjà en cours dans le fournisseur.'),
    TOO_MANY_EVENTS: t('Cette session dépasse la limite de lecture locale (50 000 lignes).'),
    TOO_MANY_SESSIONS: t('Ce modèle dépasse la limite de lecture locale (50 000 sessions).'),
    SUMMARY_SESSION_LIMIT: t('La synthèse est limitée à 10 000 sessions. Réduisez la sélection.'),
};
const outcomeLabel = (state: State, errorCode?: string) => (errorCode && remediation[errorCode]) || labels[state];
const message = get('message');
const refresh = get<HTMLButtonElement>('refresh');
const quotaGauge = get<HTMLProgressElement>('quota-gauge');
const autoStatus = get('auto-refresh-status');
const retryDelays = [15_000, 30_000, 60_000];
const retryLabel = (delay: number) => delay < 60_000 ? `${delay / 1_000} s` : `${delay / 60_000} min`;
let autoTimer: ReturnType<typeof setTimeout> | undefined;
let automaticActive = true;
let nextAutomaticAt: number | undefined;
let retryStep = 0;
let retryDelay: number | undefined;
let readingQuota = false;
let quotaRevision = 0;

function stopAutomatic(text: string) {
    clearTimeout(autoTimer);
    automaticActive = false;
    retryStep = 0;
    retryDelay = undefined;
    autoStatus.dataset.paused = '';
    autoStatus.textContent = text;
}

function resumeAutomatic() {
    automaticActive = true;
    retryStep = 0;
    retryDelay = undefined;
    delete autoStatus.dataset.paused;
    autoStatus.textContent = 'Auto · 5 min';
}

function scheduleAutomatic() {
    clearTimeout(autoTimer);
    if (!automaticActive || !state || readingQuota || document.visibilityState !== 'visible') return;
    const last = state.checks.find(check => check.id === 'D04')?.checkedAt;
    const due = nextAutomaticAt ?? (last ? Date.parse(last) + state.automaticRefreshInterval : Date.now());
    autoTimer = setTimeout(() => {
        if (!automaticActive || document.visibilityState !== 'visible') return;
        void refreshQuota(true);
    }, Math.max(0, due - Date.now()));
}

function showQuotaWindow(text: string, remaining: number | null = null, freshness = '') {
    const windowStatus = get('quota-window');
    if (windowStatus.textContent !== text) windowStatus.textContent = text;
    const updated = get('quota-freshness');
    if (updated.textContent !== freshness) updated.textContent = freshness;
    const used = get('quota-used');
    used.hidden = remaining === null;
    const percentage = remaining === null ? '' : t('{percent} utilisés', { percent: percent.format((100 - remaining) / 100) });
    if (used.textContent !== percentage) used.textContent = percentage;
    quotaGauge.hidden = remaining === null;
    if (remaining === null) quotaGauge.removeAttribute('value');
    else quotaGauge.value = remaining;
}

let closed = false;
let readingState = false;
let pending = false;
let state: View | undefined;
let rank: { page: number; hasMore: boolean; pageKey?: string } | undefined;
let appliedFilters: SessionFilters = {};
const rankForm = get<HTMLFormElement>('rank-filters');
const modelForm = get<HTMLFormElement>('model-filters');
const rankSort = get<HTMLSelectElement>('session-sort');
const projectChoice = get<HTMLSelectElement>('rank-project');
const projectNumber = get<HTMLInputElement>('rank-project-number');
const rankRows = get<HTMLOListElement>('rank-rows');
const rankStatus = get('rank-status');
const showProjectField = () => { get('rank-project-field').hidden = projectChoice.value !== 'number'; };
projectChoice.onchange = showProjectField;

const projectLabel = (project: ProjectFilter | undefined) => typeof project === 'number' ? t('Projet {number}', { number: project }) :
    t(project === 'multiple' ? 'Plusieurs projets' : project === 'unassigned' ? 'Projet non attribué' : 'Attribution indisponible');

function showRanking(result?: SessionPage, page = 0, pageKey?: string) {
    rankRows.replaceChildren();
    rankRows.hidden = true;
    get('rank-pagination').hidden = true;
    get('model-overview').hidden = true;
    get('model-status').textContent = '';
    get('model-groups').replaceChildren();
    get('model-export').hidden = true;
    get('model-csv-text').textContent = '';
    get('model-csv').hidden = true;
    rank = undefined;
    if (!result) {
        rankStatus.textContent = t('Aucune lecture effectuée.');
        return;
    }
    if (result.state === 'unavailable') {
        const { state, errorCode } = result.outcome;
        rankStatus.textContent = t('Classement indisponible : {reason}', { reason: outcomeLabel(state, errorCode) });
        return;
    }
    rank = { page, hasMore: result.hasMore, pageKey };
    const filtered = Boolean(appliedFilters.alias || appliedFilters.from || appliedFilters.until || appliedFilters.model || appliedFilters.project);
    rankStatus.textContent = result.rows.length ?
        [t('Page {page} · Source : totaux Desktop locaux', { page: page + 1 }), filtered ? t('filtres actifs') : ''].filter(Boolean).join(' · ') :
        t(page > 0 ? 'Cette page ne contient plus de session.' :
            filtered ? 'Aucune session ne correspond aux filtres.' : 'Aucune session locale admissible.');
    rankRows.start = result.start;
    for (const row of result.rows) {
        const item = document.createElement('li');
        const tokens = row.tokens === null ? t('tokens inconnus') : `${compactAmount(row.tokens)} tokens`;
        const credits = row.nanoAiu === null ? t('crédits inconnus') : t('{credits} crédits enregistrés', { credits: creditAmount(row.nanoAiu) });
        item.textContent = [`Session ${row.alias}`, tokens, credits, projectLabel(row.project),
            row.startedAt ? t('Début : {date}', { date: time(row.startedAt) }) : '',
            t('Activité : {date}', { date: time(row.lastActivity) })].filter(Boolean).join(' · ');
        if (row.startedAt && appliedFilters.from && row.startedAt < appliedFilters.from) {
            item.textContent += ` · ${t('Session commencée avant la période ; cumul non ventilé.')}`;
        }
        if (pageKey) {
            const detail = document.createElement('div');
            detail.id = `session-models-${row.alias}`;
            detail.hidden = true;
            detail.setAttribute('aria-live', 'polite');
            const button = document.createElement('button');
            button.type = 'button';
            button.setAttribute('aria-controls', detail.id);
            button.setAttribute('aria-expanded', 'false');
            button.textContent = t('Détail par modèle — Session {number}', { number: row.alias });
            button.onclick = () => {
                detail.hidden = !detail.hidden;
                button.setAttribute('aria-expanded', String(!detail.hidden));
                if (!detail.hidden) {
                    detail.textContent = t('Lecture locale en cours…');
                    void run('models', { pageKey, alias: row.alias });
                }
            };
            const controls = document.createElement('div');
            controls.append(button);
            if (row.project !== undefined) {
                const project = row.project;
                const filter = document.createElement('button');
                filter.type = 'button';
                filter.textContent = t('Filtrer : {project}', { project: projectLabel(project) });
                filter.onclick = () => {
                    projectChoice.value = typeof project === 'number' ? 'number' : project;
                    projectNumber.value = typeof project === 'number' ? String(project) : '';
                    showProjectField();
                    get('rank-load').focus();
                    rankForm.requestSubmit();
                };
                controls.append(filter);
            }
            item.append(controls, detail);
        }
        rankRows.append(item);
    }
    rankRows.hidden = !result.rows.length;
    get('rank-pagination').hidden = page === 0 && !result.hasMore;
    get('model-overview').hidden = !pageKey || result.rows.length === 0;
}

function tokensText(counts: Extract<SessionDetail, { state: 'available' }>['groups'][number]['counts']) {
    return t('Entrées : {input} (fraîches : {fresh}, cache lu : {read}, écrit : {write}). Sorties : {output} (dont raisonnement : {reasoning}).', {
        input: quantity(counts.input), fresh: quantity(counts.fresh), read: quantity(counts.cacheRead),
        write: quantity(counts.cacheWrite), output: quantity(counts.output), reasoning: quantity(counts.reasoning),
    });
}

function showModelSummary(summary: ModelSummary) {
    get('model-csv').hidden = true;
    get('model-export').hidden = true;
    const list = get('model-groups');
    list.replaceChildren();
    const status = get('model-status');
    if (summary.state === 'unavailable') {
        const { state, errorCode } = summary.outcome;
        status.textContent = t('Synthèse indisponible : {reason}', { reason: outcomeLabel(state, errorCode) });
        return;
    }
    const { from, until } = summary.period;
    const bounds = [from ? t('depuis {date}', { date: time(from) }) : '', until ? t('avant {date}', { date: time(until) }) : '']
        .filter(Boolean).join(' ');
    status.textContent = [
        t('{observed} sur {total} sessions sélectionnées ont des appels exploitables.',
            { observed: summary.observedSessions, total: summary.sessions }),
        bounds ? t('Période d’appels : {bounds}.', { bounds }) : '',
        summary.firstAt && summary.lastAt ? t('Appels observés du {first} au {last}.',
            { first: time(summary.firstAt), last: time(summary.lastAt) }) : t('Aucun appel daté dans ce résultat.'),
        summary.undated ? t(bounds ? '{count} appel(s) sans date fiable écarté(s).' :
            '{count} appel(s) sans date fiable inclus sans attribution temporelle.', { count: summary.undated }) : '',
        summary.excluded ? t('{count} relevé(s) sans identifiant ou contradictoire(s) écarté(s).', { count: summary.excluded }) : '',
        summary.hiddenModels ? t('{count} groupe(s) supplémentaire(s) non affiché(s).', { count: summary.hiddenModels }) : '',
    ].filter(Boolean).join(' ');
    const share = (bps: number | null) => bps === null ? t('inconnue') : percent.format(bps / 10_000);
    for (const group of summary.groups) {
        const { model, calls, counts } = group;
        const item = document.createElement('li');
        const heading = document.createElement('strong');
        heading.textContent = [model ?? t('Modèle non attribué'), t('{count} session(s)', { count: group.sessions }),
            t('{count} appel(s)', { count: calls })].join(' · ');
        const details = document.createElement('p');
        details.textContent = tokensText(counts);
        const efficiency = document.createElement('p');
        efficiency.textContent = t('Part des lectures de cache : {share} ({eligible}/{total} appels éligibles).', {
            share: share(group.cacheShareBps), eligible: group.cacheCalls, total: calls,
        });
        const credits = document.createElement('p');
        credits.textContent = group.measuredNanoAiu === null || group.averageNanoAiu === null ? t('Crédits non mesurés.') :
            t('{credits} crédits mesurés ({measured}/{total} appels) · {average} par appel mesuré · Part du coût mesuré : {share}.', {
                credits: creditAmount(group.measuredNanoAiu), measured: group.measuredCalls, total: calls,
                average: creditAmount(group.averageNanoAiu), share: share(group.costShareBps),
            });
        item.append(heading, details, efficiency, credits);
        list.append(item);
    }
    get('model-export').hidden = summary.groups.length === 0;
}

function showModels(container: HTMLElement, detail: SessionDetail) {
    container.replaceChildren();
    if (detail.state === 'unavailable') {
        const { state, errorCode } = detail.outcome;
        container.textContent = t('Ventilation indisponible : {reason}', { reason: outcomeLabel(state, errorCode) });
        return;
    }
    const match = { matches: t('concordent'), differs: t('diffèrent'), unknown: t('non comparables') };
    const evidence = document.createElement('p');
    evidence.textContent = [
        t('Événements locaux : {count} appels identifiés, sans les ajouter au cumul Desktop.', { count: detail.calls }),
        t('Comparaison au cumul : tokens {tokens} ; crédits {credits}.', { tokens: match[detail.tokensMatch], credits: match[detail.creditsMatch] }),
        detail.excluded > 0 ? t('{count} relevé(s) sans identifiant ou contradictoire(s) écarté(s).', { count: detail.excluded }) : '',
        detail.hiddenModels > 0 ? t('{count} groupe(s) supplémentaire(s) non affiché(s).', { count: detail.hiddenModels }) : '',
    ].filter(Boolean).join(' ');
    container.append(evidence);
    const list = document.createElement('ul');
    list.className = 'model-rows';
    for (const { model, calls, counts } of detail.groups) {
        const item = document.createElement('li');
        const name = document.createElement('strong');
        name.textContent = `${model ?? t('Modèle non attribué')} · ${t('{count} appel(s)', { count: calls })}`;
        const values = document.createElement('p');
        values.textContent = `${tokensText(counts)} ${t('Crédits enregistrés : {credits}.', {
            credits: counts.nanoAiu === null ? unknown : creditAmount(counts.nanoAiu),
        })}`;
        item.append(name, values);
        if (model) {
            const filter = document.createElement('button');
            filter.type = 'button';
            filter.textContent = t('Filtrer sur {model}', { model });
            filter.onclick = () => {
                get<HTMLInputElement>('rank-model').value = model;
                get('rank-status').scrollIntoView({ block: 'nearest' });
                get('rank-load').focus();
                rankForm.requestSubmit();
            };
            item.append(filter);
        }
        list.append(item);
    }
    container.append(list);
}

function showQuota(next: View) {
    const first = !state;
    state = next;
    const refreshResult = next.checks.find(check => check.id === 'D04');
    const refreshCheck = refreshResult?.state ?? 'not_run';
    const reading = next.window;
    const accountChanged = next.windowState === 'changed' || refreshResult?.errorCode === 'NO_IDENTITY';
    const rateLimited = refreshResult?.errorCode === 'RATE_LIMIT';
    if (automaticActive && accountChanged) {
        stopAutomatic(t('En pause · compte changé'));
    } else if (automaticActive && rateLimited) {
        stopAutomatic(t('En pause · limite GitHub'));
    } else if (automaticActive && (next.automaticPaused ||
        (next.windowState === 'unavailable' && refreshCheck !== 'not_run' && refreshCheck !== 'running'))) {
        stopAutomatic(t('En pause · relevé indisponible'));
    }
    if (readingQuota) {
        showQuotaWindow(t('Actualisation du quota en cours…'));
    } else if (next.windowState === 'expired' || (reading && Date.now() >= Date.parse(reading.expiresAt))) {
        showQuotaWindow(t('Relevé périmé. Actualisez le quota GitHub.'));
    } else if (reading) {
        const unit = reading.unit === 'ai_credits' ? 'AI Credits' : t('Requêtes premium');
        const balance = reading.remaining === null ? t('quota illimité signalé') :
            t('{percent} restants', { percent: percent.format(reading.remaining / 100) });
        const reset = reading.resetAt ? t(reading.resetEstimated ? 'Renouvellement estimé : {date}' : 'Renouvellement : {date}',
            { date: time(reading.resetAt) }) : '';
        showQuotaWindow(`${t('{unit} : {balance}', { unit, balance })}${reset ? ` · ${reset}` : ''}`, reading.remaining,
            t('Dernier relevé : {date}.', { date: time(reading.checkedAt) }));
    } else if (accountChanged) {
        showQuotaWindow(t('Compte changé ou non vérifiable. Actualisez le quota GitHub.'));
    } else if (rateLimited) {
        showQuotaWindow(t('Limite d’actualisation GitHub atteinte. Réessayez plus tard.'));
    } else if (retryDelay !== undefined) {
        showQuotaWindow(t('Un autre contrôle peut être en cours. Nouvel essai dans {delay}.', { delay: retryLabel(retryDelay) }));
    } else if (refreshCheck === 'not_run') {
        showQuotaWindow(t(automaticActive ? 'En attente du premier relevé.' : 'Actualisez le quota pour reprendre le suivi.'));
    } else {
        showQuotaWindow(t('Quota restant non disponible · {reason}.', { reason: labels[refreshCheck] }));
    }
    if (first) scheduleAutomatic();
}

function showSession(next: View) {
    const u = next.usage;
    const cxt = next.context;
    get('session-tokens').textContent = quantity(u?.tokens ?? null);
    get('session-credits').textContent = u?.nanoAiu != null ? creditAmount(u.nanoAiu) : unknown;
    const ratio = cxt?.occupied != null && cxt.capacity != null ? cxt.occupied / cxt.capacity : null;
    get('session-context').textContent = ratio === null ? unknown : contextPercent.format(ratio);
    const meter = get<HTMLMeterElement>('context-gauge');
    meter.hidden = ratio === null;
    if (ratio !== null) meter.value = Math.min(100, ratio * 100);
    get('context-detail').textContent = cxt ? t('Max. {limit} · {model} · Thinking : {effort}', {
        limit: cxt.capacity === null ? unknown : `${compactAmount(String(cxt.capacity))} tokens`,
        model: cxt.model ?? t('Modèle inconnu'), effort: cxt.effort ?? t('non renseigné'),
    }) : '';
    const sessionChecks = next.checks.filter(check => check.id === 'D07' || check.id === 'D08');
    const hasMetrics = u?.tokens != null || u?.nanoAiu != null || cxt?.occupied != null || cxt?.capacity != null;
    const sessionStatus = [
        sessionChecks.some(check => check.state === 'running') ? t('Lecture locale de la session…') :
            hasMetrics ? '' : t('Aucune métrique locale disponible.'),
        u?.modelCount ? t('{count} modèle(s)', { count: u.modelCount }) : '',
        u?.start ? t('Début : {date}', { date: time(u.start) }) : '',
        u?.partialCost && u.nanoAiu !== null ? t('Crédits : sous-total mesuré.') : '',
        next.mission?.state === 'unavailable' ? t('Mission indisponible : {reason}', {
            reason: outcomeLabel(next.mission.outcome.state, next.mission.outcome.errorCode),
        }) : '',
    ].filter(Boolean).join(' · ');
    const session = get('session-status');
    if (session.textContent !== sessionStatus) session.textContent = sessionStatus;
    showMission(next.mission);
}

function setBusy(value: boolean) {
    pending = value;
    refresh.disabled = value || readingQuota;
    for (const id of ['rank-load', 'rank-reset', 'model-load', 'model-export', 'model-save']) {
        get<HTMLButtonElement>(id).disabled = value;
    }
    for (const input of document.querySelectorAll<HTMLInputElement | HTMLSelectElement>('#rank-filters input, #rank-filters select, #model-filters input')) {
        input.disabled = value;
    }
    get<HTMLButtonElement>('rank-prev').disabled = value || !rank?.page;
    get<HTMLButtonElement>('rank-next').disabled = value || !rank?.hasMore;
    for (const button of document.querySelectorAll<HTMLButtonElement>('#rank-rows button')) button.disabled = value;
}

async function postAction(action: string, fields: Record<string, unknown> = {}) {
    const response = await fetch('action', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Copilot-Usage': '1' },
        body: JSON.stringify({ action, ...fields }),
    });
    if (!response.ok) throw new Error();
    return response.json();
}

languageSelect.disabled = false;
languageSelect.onchange = async () => {
    languageSelect.disabled = true;
    languageMessage.textContent = '';
    try {
        await postAction('language', { language: languageSelect.value });
        location.reload();
    } catch {
        languageSelect.value = language;
        languageSelect.disabled = false;
        languageMessage.textContent = t('Impossible d’enregistrer la langue. Réessayez.');
    }
};

async function refreshQuota(automatic = false) {
    if (readingQuota || (!automatic && pending)) return;
    const current = ++quotaRevision;
    readingQuota = refresh.disabled = true;
    clearTimeout(autoTimer);
    showQuotaWindow(t('Actualisation du quota en cours…'));
    try {
        const reply: { state: View; automatic?: 'deferred' | 'paused' | 'attempted' } =
            await postAction(automatic ? 'refresh-auto' : 'refresh');
        if (current !== quotaRevision) return;
        readingQuota = false;
        if (reply.automatic === 'deferred') {
            retryDelay = retryDelays[retryStep] ?? reply.state.automaticRefreshInterval;
            retryStep = Math.min(retryStep + 1, retryDelays.length);
        } else {
            retryDelay = undefined;
            if (reply.state.window) resumeAutomatic();
        }
        showQuota(reply.state);
        if (automaticActive && retryDelay !== undefined) {
            autoStatus.textContent = reply.state.window ? t('Auto · reprise dans {delay}', { delay: retryLabel(retryDelay) }) : t('Auto · en attente');
        } else if (automaticActive && reply.automatic !== 'deferred' && !reply.state.window) {
            stopAutomatic(t('En pause · relevé indisponible'));
        }
    } catch {
        if (current !== quotaRevision) return;
        stopAutomatic(t('En pause · relevé interrompu'));
        showQuotaWindow(t('Quota restant indisponible : actualisation interrompue.'));
    } finally {
        if (current === quotaRevision) {
            quotaRevision++;
            readingQuota = false;
            refresh.disabled = pending;
            if (state) nextAutomaticAt = Date.now() + (retryDelay ?? state.automaticRefreshInterval);
            scheduleAutomatic();
        }
    }
}

async function run(action: string, fields: Record<string, unknown> = {}) {
    if (pending) return;
    const detail = action === 'models' && typeof fields.alias === 'number' ? get(`session-models-${fields.alias}`) : null;
    setBusy(true);
    if (action === 'rank') rankStatus.textContent = t('Lecture locale en cours…');
    if (action === 'model-summary') {
        get('model-csv').hidden = true;
        get('model-export').hidden = true;
        get('model-groups').replaceChildren();
        get('model-status').textContent = t('Lecture des événements locaux…');
    }
    message.textContent = t('Lecture locale en cours…');
    try {
        const reply: { file?: string; directory?: string; ranking?: SessionPage;
            pageKey?: string; detail?: SessionDetail; summary?: ModelSummary; modelCsv?: string } = await postAction(action, fields);
        if (closed) return;
        if (reply.ranking) showRanking(reply.ranking, typeof fields.page === 'number' ? fields.page : 0, reply.pageKey);
        if (detail && reply.detail) showModels(detail, reply.detail);
        if (reply.summary) showModelSummary(reply.summary);
        if (reply.modelCsv) {
            get('model-csv-text').textContent = reply.modelCsv;
            get('model-csv').hidden = false;
            get('model-csv-text').focus();
        }
        message.textContent = reply.file && reply.directory ? t('Enregistré dans {directory} : {file}', {
            file: reply.file, directory: reply.directory,
        }) :
            t('Terminé.');
    } catch {
        if (!closed) {
            if (action === 'rank') {
                showRanking();
                rankStatus.textContent = t('Lecture locale interrompue.');
            }
            if (detail) detail.textContent = t('Ventilation interrompue. Rechargez la page de sessions.');
            if (action.startsWith('model-')) get('model-status').textContent = t('Action interrompue. Rechargez la page de sessions.');
            message.textContent = t('Action non terminée. Rouvrez le panneau ou réessayez.');
        }
    } finally {
        if (!closed) setBusy(false);
    }
}

const loadRanking = (page: number) => void run('rank', { sort: rankSort.value, page, filters: appliedFilters });
for (const [id, action] of [['model-export', 'model-csv-preview'], ['model-save', 'model-csv-save']]) {
    get<HTMLButtonElement>(id).onclick = () => { if (rank?.pageKey) void run(action, { pageKey: rank.pageKey }); };
}
function localDayBoundary(day: string, nextDay: boolean) {
    if (!day) return;
    const date = new Date(`${day}T00:00:00`);
    if (nextDay) {
        date.setDate(date.getDate() + 1);
        date.setHours(0, 0, 0, 0);
    }
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

modelForm.onsubmit = event => {
    event.preventDefault();
    if (!rank?.pageKey) return;
    const from = localDayBoundary(get<HTMLInputElement>('model-from').value, false);
    const until = localDayBoundary(get<HTMLInputElement>('model-through').value, true);
    if (from === null || until === null || (from && until && from >= until)) {
        message.textContent = t('Saisissez une période d’appels valide. Synthèse précédente inchangée.');
        return;
    }
    void run('model-summary', { pageKey: rank.pageKey, from, until });
};

rankForm.onsubmit = event => {
    event.preventDefault();
    const aliasInput = get<HTMLInputElement>('rank-alias');
    const alias = aliasInput.value === '' ? undefined : aliasInput.valueAsNumber;
    const from = localDayBoundary(get<HTMLInputElement>('rank-from').value, false);
    const until = localDayBoundary(get<HTMLInputElement>('rank-through').value, true);
    const model = get<HTMLInputElement>('rank-model').value.trim() || undefined;
    const project = projectChoice.value === 'number' ? projectNumber.valueAsNumber :
        projectChoice.value === 'unassigned' || projectChoice.value === 'multiple' ? projectChoice.value : undefined;
    if (typeof project === 'number' && (!Number.isSafeInteger(project) || project < 1)) {
        rankStatus.textContent = t('Saisissez un numéro de projet positif. Filtres précédents inchangés.');
        return;
    }
    if (model && !/^[a-z0-9][a-z0-9_.:-]{0,95}$/i.test(model)) {
        rankStatus.textContent = t('Saisissez un nom de modèle exact. Filtres précédents inchangés.');
        return;
    }
    if ((alias !== undefined && (!Number.isSafeInteger(alias) || alias < 1)) ||
        from === null || until === null || (from && until && from >= until)) {
        rankStatus.textContent = t('Saisissez un numéro positif et une plage de dates valide. Filtres précédents inchangés.');
        return;
    }
    appliedFilters = { alias, from, until, model, project };
    loadRanking(0);
};
get<HTMLButtonElement>('rank-reset').onclick = () => {
    const sort = rankSort.value;
    rankForm.reset();
    modelForm.reset();
    showProjectField();
    rankSort.value = sort;
    appliedFilters = {};
    loadRanking(0);
};
get<HTMLButtonElement>('rank-prev').onclick = () => { if (rank?.page) loadRanking(rank.page - 1); };
get<HTMLButtonElement>('rank-next').onclick = () => { if (rank?.hasMore) loadRanking(rank.page + 1); };
rankSort.onchange = () => { if (rank) loadRanking(0); };

refresh.onclick = () => void refreshQuota();
get<HTMLButtonElement>('open-local-sessions').onclick = () => {
    const details = get<HTMLDetailsElement>('local-sessions');
    details.open = true;
    details.querySelector('summary')?.focus();
};
document.addEventListener('visibilitychange', scheduleAutomatic);

async function readState() {
    if (!readingQuota && state?.window && Date.now() >= Date.parse(state.window.expiresAt)) {
        showQuotaWindow(t('Relevé périmé. Actualisez le quota GitHub.'));
    }
    if (closed || readingState) return;
    readingState = true;
    const quotaAtStart = quotaRevision;
    try {
        const response = await fetch('state');
        if (!response.ok) throw new Error();
        const next: View = await response.json();
        if (closed) return;
        showSession(next);
        if (quotaAtStart === quotaRevision) showQuota(next);
    } catch {
        if (!closed && quotaAtStart === quotaRevision) {
            clearInterval(localPoll);
            stopAutomatic(t('En pause · déconnecté'));
            showQuotaWindow(t('Quota restant indisponible : serveur local déconnecté.'));
            message.textContent = t('Serveur local indisponible. Rouvrez le panneau.');
        }
    } finally {
        readingState = false;
    }
}

const localPoll = setInterval(() => void readState(), 30_000);
addEventListener('pagehide', () => {
    clearInterval(localPoll);
    closed = true;
    quotaRevision++;
    stopAutomatic('');
    showQuotaWindow('');
}, { once: true });
void readState();
