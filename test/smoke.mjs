import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { chromium } from 'playwright-core';

test('install, activate the installed bundle with a simulated SDK, exercise 320 px UI and restore', async t => {
    const home = await mkdtemp(join(tmpdir(), 'copilot-usage-install-'));
    const env = { HOME: home, USERPROFILE: home, XDG_DATA_HOME: join(home, 'data'), LOCALAPPDATA: join(home, 'local') };
    const original = Object.entries(env).map(([name]) => [name, process.env[name]]);
    Object.assign(process.env, env);
    t.after(() => {
        for (const [name, value] of original) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
    });
    t.after(() => rm(home, { recursive: true }));
    const dir = join(home, 'extensions', 'copilot-usage');
    const run = (...args) => execFileSync(process.execPath, ['scripts/install.mjs', ...args], { env: { ...process.env, COPILOT_HOME: home } });
    run('install', '--dry-run');
    await assert.rejects(readdir(dir), { code: 'ENOENT' });
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'extension.mjs'), 'foreign');
    assert.notEqual(spawnSync(process.execPath, ['scripts/install.mjs', 'install'], { env: { ...process.env, COPILOT_HOME: home } }).status, 0);
    assert.equal(await readFile(join(dir, 'extension.mjs'), 'utf8'), 'foreign');
    await rm(dir, { recursive: true });
    run('install');
    await rm(join(dir, 'i18n.js'));
    await writeFile(join(dir, 'style.css'), '\n/* previous smoke version */', { flag: 'a' });
    run('install');
    assert.doesNotMatch(await readFile(join(dir, 'style.css'), 'utf8'), /previous smoke version/);
    run('restore');
    assert.match(await readFile(join(dir, 'style.css'), 'utf8'), /previous smoke version/);
    await assert.rejects(readFile(join(dir, 'i18n.js')), { code: 'ENOENT' });
    run('restore');

    const canvasKey = Symbol.for('copilot-usage:mock-canvas');
    const hooks = registerHooks({
        resolve(specifier, context, next) {
            if (specifier === '@microsoft/copilot-sdk/extension') {
                const mock = `export const createCanvas = x => x;
                    export const joinSession = async ({canvases}) => {
                        globalThis[Symbol.for('copilot-usage:mock-canvas')] = canvases.definitions[0];
                    };
                    export class CanvasError extends Error {}`;
                return { url: 'data:text/javascript,' + encodeURIComponent(mock), shortCircuit: true };
            }
            return next(specifier, context);
        },
    });
    try {
        await import(pathToFileURL(join(dir, 'extension.mjs')));
    } finally {
        hooks.deregister();
    }
    const canvas = globalThis[canvasKey];
    delete globalThis[canvasKey];
    assert.equal(canvas.id, 'copilot-usage');
    const input = { mode: 'fixture' };
    const ctx = { instanceId: 'narrow', sessionId: 'fixture', session: { sessionId: 'fixture', rpc: {} }, input };
    const opened = await canvas.open(ctx);
    t.after(() => canvas.onClose(ctx));
    assert.equal(opened.title, 'Usage');
    assert.deepEqual(await canvas.open(ctx), opened);
    const before = await fetch(new URL('state', opened.url)).then(r => r.json());
    assert.ok(before.checks.filter(c => !['D07', 'D08'].includes(c.id)).every(c => c.state === 'not_run'));
    const spoof = await fetch(new URL('action', opened.url), { method: 'POST', headers: { Origin: 'https://example.test' } });
    assert.equal(spoof.status, 403);
    const post = input => fetch(new URL('action', opened.url), {
        method: 'POST', headers: { Origin: new URL(opened.url).origin, 'Content-Type': 'application/json', 'X-Copilot-Usage': '1' },
        body: JSON.stringify(input),
    });
    assert.equal((await post({ action: 'language', language: 'de' })).status, 400);
    const { pageKey, ranking } = await post({ action: 'rank', sort: 'tokens', page: 0 }).then(r => r.json());
    assert.doesNotMatch(JSON.stringify(ranking), /fixture-|sessionId/);
    assert.equal((await post({ action: 'models', pageKey, alias: 3 })).status, 404);
    await post({ action: 'rank', sort: 'credits', page: 0 });
    assert.equal((await post({ action: 'models', pageKey, alias: 1 })).status, 409);
    assert.equal((await post({ action: 'rank', sort: 'credits', page: 0, filters: { alias: -1 } })).status, 400);
    const executablePath = process.env.CHROME_PATH || {
        darwin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        linux: '/usr/bin/chromium',
        win32: join(process.env.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    }[process.platform];
    const browser = await chromium.launch({ executablePath });
    let releaseStartup = () => {};
    const startupGate = new Promise(resolve => { releaseStartup = resolve; });
    try {
        const page = await browser.newPage({
            viewport: { width: 320, height: 800 }, colorScheme: 'dark', locale: 'fr-BE', timezoneId: 'Europe/Brussels',
        });
        await page.clock.install({ time: new Date() });
        let autoRequests = 0;
        let held = false;
        const isAutomatic = request => request.method() === 'POST' && request.postDataJSON()?.action === 'refresh-auto';
        page.on('request', request => { if (isAutomatic(request)) autoRequests++; });
        await page.route('**/action', async route => {
            if (!held && isAutomatic(route.request())) {
                held = true;
                await startupGate;
            }
            await route.continue();
        });
        const startup = page.waitForRequest(isAutomatic);
        const gauge = page.getByRole('progressbar', { name: 'Part restante du quota Copilot' });
        const autoStatus = page.locator('#auto-refresh-status');
        const refresh = page.getByRole('button', { name: 'Actualiser le quota GitHub', exact: true });
        const started = performance.now();
        await page.goto(opened.url);
        assert.equal(await page.title(), 'Usage');
        await page.locator('html[lang="fr-BE"]').waitFor();
        await page.getByRole('heading', { name: 'Copilot Usage', exact: true }).waitFor();
        await page.locator('#session-tokens').filter({ hasText: /^1 K$/ }).waitFor();
        await page.locator('#session-credits').filter({ hasText: /^0,1$/ }).waitFor();
        await page.locator('#session-context').filter({ hasText: /^2,5\s*%$/ }).waitFor();
        await page.getByText('Max. 10 K tokens · Modèle démo · Thinking : high').waitFor();
        const contextMeter = page.getByRole('meter', { name: 'Contexte occupé' });
        assert.equal(await contextMeter.evaluate(el => el.value), 2.5);
        const elapsed = Math.round(performance.now() - started);
        assert.ok(elapsed < 2000, `Premier panneau : ${elapsed} ms`);
        t.diagnostic(`Premier panneau Chromium, 320 px : ${elapsed} ms`);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        await startup;
        assert.equal(await gauge.isVisible(), false);
        assert.equal(await page.getByRole('button', { name: 'Voir le classement' }).isEnabled(), true);
        releaseStartup();
        await page.getByText(/AI Credits : 27,22\s*% restants · Renouvellement/).waitFor();
        await page.locator('#quota-used').filter({ hasText: /72,78\s*% utilisés/ }).waitFor();
        assert.equal(await gauge.evaluate(el => el.value), 27.22);
        assert.equal(await autoStatus.textContent(), 'Auto · 5 min');
        assert.equal(await page.getByRole('checkbox', { name: /Actualiser/ }).count(), 0);
        assert.equal(autoRequests, 1);
        await page.clock.fastForward(298_000);
        assert.equal(autoRequests, 1);
        const autoResponse = page.waitForResponse(response => isAutomatic(response.request()));
        await page.clock.fastForward(2_100);
        assert.equal((await autoResponse).ok(), true);
        await gauge.waitFor();
        assert.equal(autoRequests, 2);
        const setVisibility = value => page.evaluate(value => {
            Object.defineProperty(document, 'visibilityState', { configurable: true, value });
            document.dispatchEvent(new Event('visibilitychange'));
        }, value);
        await setVisibility('hidden');
        await page.clock.fastForward(300_000);
        assert.equal(autoRequests, 2);
        const resumed = page.waitForResponse(response => isAutomatic(response.request()));
        await setVisibility('visible');
        assert.equal((await resumed).ok(), true);
        await gauge.waitFor();
        assert.equal(autoRequests, 3);
        const dark = await page.locator('.quota-card').evaluate(el => getComputedStyle(el).backgroundColor);
        await page.emulateMedia({ colorScheme: 'light' });
        assert.notEqual(await page.locator('.quota-card').evaluate(el => getComputedStyle(el).backgroundColor), dark);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        await page.keyboard.press('Tab');
        assert.equal(await page.evaluate(() => document.activeElement?.id), 'language');
        await page.keyboard.press('Tab');
        assert.equal(await page.evaluate(() => document.activeElement?.id), 'refresh');
        await page.keyboard.press('Tab');
        assert.equal(await page.evaluate(() => document.activeElement?.id), 'open-local-sessions');
        assert.equal(await page.getByRole('button', { name: 'Diagnostic', exact: true }).count(), 0);
        assert.equal(await page.getByText('Diagnostic et export', { exact: true }).count(), 0);
        await page.keyboard.press('Enter');
        assert.equal(await page.evaluate(() => document.activeElement?.parentElement?.id), 'local-sessions');
        await page.getByRole('button', { name: 'Charger les sessions' }).click();
        await page.locator('#rank-rows li').first().getByText(/Session 1/).waitFor();
        await page.getByRole('button', { name: 'Filtrer : Projet 1' }).click();
        await page.getByText(/filtres actifs/).waitFor();
        assert.equal(await page.locator('#rank-rows > li').count(), 1);
        assert.equal(await page.getByLabel('N° de projet').inputValue(), '1');
        await page.getByRole('button', { name: 'Réinitialiser les filtres' }).click();
        await page.getByText('Page 1 · Source : totaux Desktop locaux', { exact: true }).waitFor();
        await page.getByRole('button', { name: 'Calculer la synthèse locale' }).click();
        await page.getByText('2 sur 2 sessions sélectionnées ont des appels exploitables.').waitFor();
        await page.getByText('modele-demo-a · 2 session(s) · 2 appel(s)').waitFor();
        await page.getByRole('button', { name: 'Aperçu CSV des groupes affichés' }).click();
        await page.locator('#model-csv-text').waitFor({ state: 'visible' });
        assert.match(await page.locator('#model-csv-text').textContent(), /Modele 1,2,2,6400/);
        assert.doesNotMatch(await page.locator('#model-csv-text').textContent(), /modele-demo/);
        const rankingText = await page.locator('#rank-rows').textContent();
        await page.getByLabel('Appels depuis').fill('2026-01-02');
        await page.getByLabel('Appels jusqu’au').fill('2026-01-02');
        await page.getByRole('button', { name: 'Calculer la synthèse locale' }).click();
        await page.getByText('1 sur 2 sessions sélectionnées ont des appels exploitables.').waitFor();
        await page.getByText('modele-demo-b · 1 session(s) · 1 appel(s)').waitFor();
        assert.equal(await page.locator('#rank-rows').textContent(), rankingText);
        assert.equal(await page.locator('#model-csv').isVisible(), false);
        await page.getByLabel('Trier par').selectOption('credits');
        await page.locator('#rank-rows li').first().getByText(/Session 2/).waitFor();
        await page.getByRole('button', { name: 'Détail par modèle — Session 2' }).click();
        await page.getByText('modele-demo-a · 1 appel(s)').waitFor();
        await page.getByText('modele-demo-b · 1 appel(s)').waitFor();
        await page.getByText(/tokens concordent ; crédits concordent/).waitFor();
        await page.getByRole('button', { name: 'Filtrer sur modele-demo-b' }).click();
        await page.getByText(/filtres actifs/).waitFor();
        assert.equal(await page.locator('#rank-rows > li').count(), 1);
        assert.match(await page.locator('#rank-rows > li').textContent(), /Session 2.*1 K tokens/);
        assert.equal(await page.getByLabel('Modèle exact').inputValue(), 'modele-demo-b');
        await page.getByLabel('Dernière activité depuis').fill('2026-01-02');
        await page.getByLabel('Dernière activité jusqu’au').fill('2026-01-02');
        await page.getByRole('button', { name: 'Charger les sessions' }).click();
        await page.getByText(/filtres actifs/).waitFor();
        assert.equal(await page.locator('#rank-rows > li').count(), 1);
        assert.match(await page.locator('#rank-rows > li').textContent(), /Session 2/);
        await page.getByLabel('N° de session').fill('1');
        await page.getByRole('button', { name: 'Charger les sessions' }).click();
        await page.getByText('Aucune session ne correspond aux filtres.').waitFor();
        await page.getByRole('button', { name: 'Réinitialiser les filtres' }).click();
        await page.getByText('Page 1 · Source : totaux Desktop locaux', { exact: true }).waitFor();
        for (const [day, from, until] of [
            ['2026-03-29', '2026-03-28T23:00:00.000Z', '2026-03-29T22:00:00.000Z'],
            ['2026-10-25', '2026-10-24T22:00:00.000Z', '2026-10-25T23:00:00.000Z'],
        ]) {
            await page.getByLabel('Dernière activité depuis').fill(day);
            await page.getByLabel('Dernière activité jusqu’au').fill(day);
            const [response] = await Promise.all([
                page.waitForResponse(r => r.request().postDataJSON()?.action === 'rank'),
                page.getByRole('button', { name: 'Charger les sessions' }).click(),
            ]);
            assert.deepEqual(response.request().postDataJSON().filters, { from, until });
            await page.getByText('Aucune session ne correspond aux filtres.').waitFor();
        }
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        const { preview } = await post({ action: 'preview' }).then(r => r.json());
        assert.match(preview, /"decision": "D"/);
        assert.doesNotMatch(preview,
            /27\.22|remainingPercentage|218340|http:\/\/|fixture.*sessionId|lastActivity|nanoAiu|modele-demo/);
        await post({ action: 'clear' });
        await page.reload();
        await autoStatus.filter({ hasText: /En pause/ }).waitFor();
        assert.equal(await gauge.isVisible(), false);
        await page.clock.fastForward(300_000);
        assert.equal(autoRequests, 3);
        await page.clock.setSystemTime(new Date());
        await refresh.click();
        await gauge.waitFor();
        assert.equal(await autoStatus.textContent(), 'Auto · 5 min');
        assert.equal(autoRequests, 3);
        await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
        await page.clock.fastForward(600_000);
        assert.equal(autoRequests, 3);

        const clockNow = await page.evaluate(() => Date.now());
        await page.clock.pauseAt(clockNow + 1000);
        let displayState;
        await page.route('**/state', route => route.fulfill({ json: displayState }));
        for (const [tokens, credits, renderedTokens, renderedCredits, occupied, capacity, ratio] of [
            ['999950', '1234000000000', '1 M', '1,2 K', 105, 100, '105 %'],
            ['1234000000', '1', '1,2 G', '< 0,01', 0, 100, '0 %'],
            ['4567000000000', '0', '4,6 B', '0', 5, null, 'inconnu'],
        ]) {
            displayState = { ...before, automaticPaused: true, usage: { tokens, nanoAiu: credits },
                context: { occupied, capacity, model: 'Modèle démo', effort: null } };
            await page.reload();
            await page.getByText(renderedTokens, { exact: true }).waitFor();
            assert.equal(await page.locator('#session-credits').textContent(), renderedCredits);
            assert.equal((await page.locator('#session-context').textContent()).replace(/\s/g, ' '), ratio);
            assert.equal(await contextMeter.isVisible(), capacity !== null);
            if (capacity !== null) assert.equal(await contextMeter.evaluate(el => el.value), Math.min(occupied, capacity));
        }
        displayState.usage.tokens = '5000';
        await page.clock.fastForward(29_999);
        assert.equal(await page.locator('#session-tokens').textContent(), '4,6 B');
        await page.clock.runFor(1);
        await page.locator('#session-tokens').filter({ hasText: /^5 K$/ }).waitFor();

        const parent = { name: 'Coordination démo', root: true, current: true, closed: false, excluded: false,
            tokens: '1200', nanoAiu: '750000000', occupied: '2500', capacity: '10000', model: 'Modèle A', effort: 'high' };
        displayState.mission = { state: 'available', tokens: '6000', nanoAiu: '1750000000', tokensPartial: false, creditsPartial: false,
            rows: [parent, { ...parent, name: 'Session terminée', root: false, current: false, closed: true,
                tokens: '4800', nanoAiu: '1000000000', occupied: null, model: 'Modèle B', effort: 'low' }] };
        await page.clock.fastForward(30_000);
        await page.getByRole('heading', { name: 'Mission active' }).waitFor();
        assert.equal(await page.locator('#mission-tokens').textContent(), '6 K');
        assert.equal(await page.locator('#mission-credits').textContent(), '1,75');
        const missionRows = page.locator('#mission-sessions > li');
        assert.equal(await missionRows.count(), 2);
        assert.equal(await missionRows.first().getByRole('meter').evaluate(el => el.value), 25);
        assert.equal(await missionRows.last().getByRole('meter').count(), 0);
        assert.match(await missionRows.last().textContent(), /Fermée.*4,8 K tokens.*1 AI Credits.*Modèle B.*Thinking : low.*Max\. 10 K tokens/);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        parent.occupied = '5000';
        displayState.mission.tokens = '7000';
        await page.clock.fastForward(29_999);
        assert.equal(await page.locator('#mission-tokens').textContent(), '6 K');
        await page.clock.runFor(1);
        await page.locator('#mission-tokens').filter({ hasText: /^7 K$/ }).waitFor();
        assert.equal(await missionRows.first().getByRole('meter').evaluate(el => el.value), 50);

        const retryPage = await browser.newPage({ locale: 'fr-BE' });
        const now = Date.now();
        await retryPage.clock.install({ time: now });
        await retryPage.clock.pauseAt(now + 1000);
        const successful = await post({ action: 'refresh' }).then(r => r.json());
        let latest = before;
        let attempts = 0;
        await retryPage.route('**/state', route => route.fulfill({ json: latest }));
        await retryPage.route('**/action', route => {
            assert.ok(isAutomatic(route.request()));
            attempts++;
            if (attempts === 5) latest = successful.state;
            return route.fulfill({ json: { state: latest, automatic: attempts === 5 ? 'attempted' : 'deferred' } });
        });
        await retryPage.goto(opened.url);
        await retryPage.locator('#session-tokens').filter({ hasText: /^1 K$/ }).waitFor();
        await retryPage.clock.runFor(1);
        for (const [index, [delay, label]] of [[15_000, '15 s'], [30_000, '30 s'], [60_000, '1 min'], [300_000, '5 min']].entries()) {
            await retryPage.getByText(`Un autre contrôle peut être en cours. Nouvel essai dans ${label}.`).waitFor();
            await retryPage.clock.fastForward(delay - 1);
            assert.equal(attempts, index + 1);
            await retryPage.clock.runFor(1);
        }
        await retryPage.getByRole('progressbar', { name: 'Part restante du quota Copilot' }).waitFor();
        assert.equal(attempts, 5);
        await retryPage.clock.fastForward(299_999);
        assert.equal(attempts, 5);
        await retryPage.clock.runFor(1);
        await retryPage.getByText('Auto · reprise dans 15 s').waitFor();
        assert.equal(attempts, 6);

        const english = await browser.newPage({ locale: 'en-US', viewport: { width: 320, height: 800 }, timezoneId: 'UTC' });
        let mission = null;
        await english.route('**/state', route => route.fulfill({
            json: { ...successful.state, usage: before.usage, context: before.context, mission },
        }));
        await english.goto(opened.url);
        await english.getByRole('heading', { name: 'Active session' }).waitFor();
        await english.getByRole('progressbar', { name: 'Remaining Copilot quota' }).waitFor();
        await english.getByText(/AI Credits: 27\.22% remaining · Resets:/).waitFor();
        assert.equal(await english.locator('#session-credits').textContent(), '0.1');
        await english.getByRole('button', { name: 'View session ranking' }).click();
        await english.getByRole('button', { name: 'Load sessions' }).click();
        await english.getByRole('button', { name: 'Model breakdown — Session 1' }).click();
        await english.getByText(/Comparison with totals — tokens:/).waitFor();
        await english.getByRole('button', { name: 'Calculate local summary' }).click();
        await english.getByText('2 of 2 selected sessions have usable calls.').waitFor();
        await english.getByRole('button', { name: 'Preview CSV for displayed groups' }).click();
        await english.getByRole('button', { name: 'Save CSV locally' }).click();
        const [csvRoot, csvLabel] = {
            darwin: [join(home, 'Library', 'Application Support'), '~/Library/Application Support/Copilot Usage'],
            linux: [env.XDG_DATA_HOME, '$XDG_DATA_HOME/Copilot Usage'],
            win32: [env.LOCALAPPDATA, '%LOCALAPPDATA%\\Copilot Usage'],
        }[process.platform];
        const saved = english.getByRole('status').filter({ hasText: `Saved in ${csvLabel}:` });
        await saved.waitFor();
        const [file] = (await saved.textContent()).match(/copilot-usage-models-[\w.-]+\.csv$/);
        const csv = await readFile(join(csvRoot, 'Copilot Usage', file), 'utf8');
        assert.equal(csv, await english.locator('#model-csv-text').textContent());
        assert.doesNotMatch(csv, /modele-demo|fixture/);
        mission = displayState.mission;
        await english.reload();
        await english.getByRole('heading', { name: 'Active mission' }).waitFor();
        assert.equal(await english.locator('#mission-credits').textContent(), '1.75');
        await english.getByRole('list', { name: 'Mission sessions' }).getByText('Closed', { exact: true }).waitFor();
        assert.equal(await english.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

        const fallback = await browser.newPage({ locale: 'de-DE' });
        await fallback.addInitScript(() => Object.defineProperty(navigator, 'languages', { value: ['de-DE'] }));
        await fallback.goto(opened.url);
        await fallback.getByRole('button', { name: 'Refresh GitHub quota' }).waitFor();
        assert.equal(await fallback.locator('html').getAttribute('lang'), 'en');

        await english.getByRole('combobox', { name: 'Language' }).selectOption('fr');
        await english.getByRole('heading', { name: 'Mission active' }).waitFor();
        assert.equal(await english.locator('#mission-credits').textContent(), '1,75');
        assert.equal(await english.getByRole('combobox', { name: 'Langue' }).inputValue(), 'fr');
        assert.equal(await english.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

        const secondCtx = { ...ctx, instanceId: 'other-panel' };
        const secondPanel = await canvas.open(secondCtx);
        try {
            await fallback.goto(secondPanel.url);
            await fallback.locator('html[lang="fr"]').waitFor();
            assert.equal(await fallback.getByRole('combobox', { name: 'Langue' }).inputValue(), 'fr');
            const manual = await browser.newPage({ locale: 'fr-BE' });
            await manual.goto(secondPanel.url);
            const language = manual.getByRole('combobox', { name: 'Langue' });
            const rejectSave = route => route.request().postDataJSON()?.action === 'language' ?
                route.fulfill({ status: 500 }) : route.fallback();
            await manual.route('**/action', rejectSave);
            await language.selectOption('en');
            await manual.getByText('Impossible d’enregistrer la langue. Réessayez.').waitFor();
            assert.equal(await language.inputValue(), 'fr');
            await manual.unroute('**/action', rejectSave);
            await language.selectOption('en');
            await manual.getByRole('heading', { name: 'Active session' }).waitFor();
            await manual.locator('#session-credits').filter({ hasText: /^0\.1$/ }).waitFor();
            await manual.getByRole('combobox', { name: 'Language' }).selectOption('auto');
            await manual.locator('html[lang="fr-BE"]').waitFor();
            assert.equal(await manual.getByRole('combobox', { name: 'Langue' }).inputValue(), 'auto');
        } finally {
            await canvas.onClose(secondCtx);
        }
    } finally {
        releaseStartup();
        await browser.close();
    }
    await canvas.onClose(ctx);
    await assert.rejects(fetch(opened.url));
    for (let i = 0; i < 10; i++) {
        const panel = await canvas.open(ctx);
        const result = await canvas.actions[0].handler(ctx);
        assert.equal(result.checks.find(c => c.id === 'D02').state, 'available');
        await canvas.onClose(ctx);
        await assert.rejects(fetch(panel.url));
    }
    run('uninstall');
    await assert.rejects(readdir(dir), { code: 'ENOENT' });
});
