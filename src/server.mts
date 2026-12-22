import { randomUUID } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { readFile, mkdir, lstat, open, rename, unlink, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { homedir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import type { AddressInfo } from 'node:net';
import { Diagnostic } from './diagnostic.mjs';
import { dateBounds, modelsCsv, modelSummary, pageSize, rankSessions, readMission, sessionFilters, sessionModels, sessionSorts,
    type ModelSummary, type RankedSession, type SessionFilters } from './local.mjs';
import { ids, oneOf, record } from './model.mjs';

const assets = new Map([
    ['', ['index.html', 'text/html; charset=utf-8']],
    ['style.css', ['style.css', 'text/css; charset=utf-8']],
    ['view.js', ['view.js', 'text/javascript; charset=utf-8']],
    ['i18n.js', ['i18n.js', 'text/javascript; charset=utf-8']],
]);
const headers = {
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'",
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
};

async function body(req: IncomingMessage) {
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
        length += chunk.length;
        if (length > 4096) throw new RangeError();
        chunks.push(chunk);
    }
    return record(JSON.parse(Buffer.concat(chunks).toString('utf8')));
}

export function usageStorage(platform = process.platform, home = homedir(), env = process.env) {
    const name = 'Copilot Usage';
    if (platform === 'darwin') {
        return { path: posix.join(home, 'Library', 'Application Support', name), label: `~/Library/Application Support/${name}` };
    }
    if (platform === 'linux') {
        const xdg = env.XDG_DATA_HOME;
        if (xdg && posix.isAbsolute(xdg)) return { path: posix.join(xdg, name), label: `$XDG_DATA_HOME/${name}` };
        return { path: posix.join(home, '.local', 'share', name), label: `~/.local/share/${name}` };
    }
    if (platform === 'win32') {
        const local = env.LOCALAPPDATA;
        if (local && win32.isAbsolute(local) && win32.parse(local).root.length > 1) {
            return { path: win32.join(local, name), label: `%LOCALAPPDATA%\\${name}` };
        }
        return { path: win32.join(home, 'AppData', 'Local', name), label: `%USERPROFILE%\\AppData\\Local\\${name}` };
    }
    throw new Error('Plateforme de stockage non prise en charge');
}

const languages = ['auto', 'fr', 'en'] as const;
export type LanguagePreference = typeof languages[number];
const windows = process.platform === 'win32';

function privatePermissions(stat: BigIntStats) {
    // On Windows the per-user Local AppData directory supplies the inherited ACL.
    const uid = process.getuid?.();
    return windows || (uid !== undefined && stat.uid === BigInt(uid) && (stat.mode & 0o077n) === 0n);
}
async function checkPrivateDirectory(path: string) {
    const stat = await lstat(path, { bigint: true });
    if (!stat.isDirectory() || !privatePermissions(stat)) throw new Error('Dossier non privé');
}

async function ensurePrivateDirectory(path: string) {
    await mkdir(path, { mode: 0o700, recursive: true });
    await checkPrivateDirectory(path);
}

async function openPrivateFile(path: string, flags: number) {
    if (windows) {
        try {
            if (!(await lstat(path)).isFile()) throw new Error('Fichier non ordinaire');
        } catch (error) {
            if (!(flags & constants.O_CREAT) || record(error)?.code !== 'ENOENT') throw error;
        }
    }
    const file = await open(path, windows ? flags : flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
        const stat = await file.stat({ bigint: true });
        const entry = windows ? await lstat(path, { bigint: true }) : stat;
        if (!stat.isFile() || !privatePermissions(stat) || !entry.isFile() || entry.dev !== stat.dev || entry.ino !== stat.ino) {
            throw new Error('Fichier non privé');
        }
        return { file, size: stat.size };
    } catch (error) {
        await file.close();
        throw error;
    }
}

async function readLanguage(): Promise<LanguagePreference> {
    const { path: directory } = usageStorage();
    try {
        await checkPrivateDirectory(directory);
        const { file, size } = await openPrivateFile(join(directory, 'language'), constants.O_RDONLY);
        try {
            if (size > 4n) throw new Error('Préférence de langue invalide');
            const language = await file.readFile('utf8');
            if (!oneOf(language, languages)) throw new Error('Préférence de langue inconnue');
            return language;
        } finally {
            await file.close();
        }
    } catch (error) {
        if (record(error)?.code === 'ENOENT') return 'auto';
        throw error;
    }
}

async function saveLanguage(language: LanguagePreference) {
    const { path: directory } = usageStorage();
    await ensurePrivateDirectory(directory);
    const temporary = join(directory, `.language-${randomUUID()}`);
    await writeFile(temporary, language, { flag: 'wx', mode: 0o600 });
    try {
        await rename(temporary, join(directory, 'language'));
    } catch (error) {
        await unlink(temporary);
        throw error;
    }
}

export async function claimAutomaticRefresh(directory = usageStorage().path) {
    const Store = process.getBuiltinModule('node:sqlite')?.DatabaseSync;
    if (!Store) throw new Error('SQLite indisponible');
    await ensurePrivateDirectory(directory);
    const path = join(directory, 'quota-refresh.sqlite3');
    const { file } = await openPrivateFile(path, constants.O_CREAT | constants.O_RDWR);
    await file.close();
    const db = new Store(path);
    try {
        // SQLite releases this lock when the connection closes, even if the extension is killed.
        db.exec('BEGIN IMMEDIATE');
    } catch (error) {
        db.close();
        if (record(error)?.errcode === 5) return undefined;
        throw error;
    }
    return () => db.close();
}

async function saveReport(data: string, format: 'diagnostic' | 'models' = 'diagnostic') {
    const { path } = usageStorage();
    await ensurePrivateDirectory(path);
    const file = `copilot-usage-${format}-${new Date().toISOString().replaceAll(':', '-')}.${format === 'models' ? 'csv' : 'json'}`;
    await writeFile(join(path, file), format === 'models' ? data : `${data}\n`, { flag: 'wx', mode: 0o600 });
    return file;
}

export async function startServer(diagnostic: Diagnostic, persist = saveReport) {
    const token = `/${randomUUID()}/`;
    const save = async (data: string, format?: 'models') => ({ file: await persist(data, format), directory: usageStorage().label });
    let preview: string | undefined;
    let activePage: { key: string; sessions: Map<number, { id: string; row: RankedSession }>; filters: SessionFilters;
        summary?: ModelSummary; csv?: string } | undefined;
    let revision = 0;
    let summaryRevision = 0;
    let closed = false;
    let localEnabled = true;
    const view = async () => {
        const generation = revision;
        const [state, mission] = await Promise.all([
            diagnostic.view(), localEnabled && diagnostic.mode === 'real' ? readMission(diagnostic.sessionId) : null,
        ]);
        return { ...state, mission: generation === revision && !closed ? mission : null };
    };
    const server = createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, async (req, res) => {
        const respond = (status: number, value: unknown, mime = 'application/json; charset=utf-8') => {
            res.writeHead(status, { ...headers, 'Content-Type': mime });
            res.end(Buffer.isBuffer(value) ? value : JSON.stringify(value));
        };
        const route = req.url?.startsWith(token) ? req.url.slice(token.length) : undefined;
        if (closed || req.headers.host !== host || route === undefined) return respond(404, { error: 'NOT_FOUND' });
        if (req.method === 'GET') {
            if (route === 'language') {
                try {
                    return respond(200, { language: await readLanguage() });
                } catch {
                    return respond(500, { error: 'LANGUAGE_UNAVAILABLE' });
                }
            }
            if (route === 'state') {
                const generation = revision;
                if (localEnabled) await diagnostic.verifySession();
                if (closed || generation !== revision) return respond(409, { error: 'CANCELLED' });
                return respond(200, await view());
            }
            const asset = assets.get(route);
            if (!asset) return respond(404, { error: 'NOT_FOUND' });
            try {
                return respond(200, await readFile(new URL(asset[0], import.meta.url)), asset[1]);
            } catch {
                return respond(500, { error: 'ASSET_UNAVAILABLE' });
            }
        }
        if (req.method !== 'POST' || route !== 'action') return respond(405, { error: 'METHOD' });
        if (req.headers.origin !== `http://${host}` || req.headers['content-type'] !== 'application/json' ||
            req.headers['x-copilot-usage'] !== '1') return respond(403, { error: 'ORIGIN' });
        let input;
        try {
            input = await body(req);
        } catch {
            return respond(400, { error: 'INPUT' });
        }
        const generation = revision;
        const action = input?.action;
        try {
            if (action === 'language' && oneOf(input?.language, languages)) {
                await saveLanguage(input.language);
                return respond(200, { language: input.language });
            } else if (action === 'clear') {
                revision++;
                preview = undefined;
                activePage = undefined;
                localEnabled = false;
                diagnostic.clear();
            } else if (action === 'verify') {
                localEnabled = true;
                await diagnostic.verify();
            }
            else if (action === 'retry' && oneOf(input?.id, ids) && input.id !== 'D04' && input.id !== 'D11') await diagnostic.run(input.id);
            else if (action === 'refresh') await diagnostic.run('D04');
            else if (action === 'refresh-auto') {
                const automatic = await diagnostic.refreshAutomatically(diagnostic.mode === 'fixture' ? async () => () => {} : claimAutomaticRefresh);
                if (generation !== revision || closed) return respond(409, { error: 'CANCELLED' });
                return respond(200, { automatic, state: await view() });
            }
            else if (action === 'rank' && oneOf(input?.sort, sessionSorts) && typeof input.page === 'number' &&
                Number.isSafeInteger(input.page) && input.page >= 0 && input.page <= Math.floor(Number.MAX_SAFE_INTEGER / pageSize)) {
                const filters = sessionFilters(input.filters);
                if (!filters) return respond(400, { error: 'INPUT' });
                const sessions = new Map<number, { id: string; row: RankedSession }>();
                const ranking = await rankSessions(input.sort, input.page, {
                    fixture: diagnostic.mode === 'fixture', filters,
                    bind: (row, id) => sessions.set(row.alias, { id, row }),
                });
                if (generation !== revision || closed) return respond(409, { error: 'CANCELLED' });
                activePage = ranking.state === 'available' ? { key: randomUUID(), sessions, filters } : undefined;
                return respond(200, { ranking, pageKey: activePage?.key });
            } else if (action === 'models' && typeof input?.alias === 'number' && Number.isSafeInteger(input.alias)) {
                const page = activePage;
                if (!page || input.pageKey !== page.key) return respond(409, { error: 'CANCELLED' });
                const target = page.sessions.get(input.alias);
                if (!target) return respond(404, { error: 'NOT_FOUND' });
                const detail = await sessionModels(target.id, target.row, diagnostic.mode === 'fixture');
                if (generation !== revision || closed || page !== activePage) return respond(409, { error: 'CANCELLED' });
                return respond(200, { detail });
            } else if (action === 'model-summary' || action === 'model-csv-preview' || action === 'model-csv-save') {
                const page = activePage;
                if (!page || input?.pageKey !== page.key) return respond(409, { error: 'CANCELLED' });
                if (action === 'model-summary') {
                    const period = dateBounds(input.from, input.until);
                    if (!period) return respond(400, { error: 'INPUT' });
                    const requested = ++summaryRevision;
                    page.summary = undefined;
                    page.csv = undefined;
                    const summary = await modelSummary(page.filters, { fixture: diagnostic.mode === 'fixture', period });
                    if (generation !== revision || closed || page !== activePage || requested !== summaryRevision) {
                        return respond(409, { error: 'CANCELLED' });
                    }
                    page.summary = summary;
                    return respond(200, { summary });
                }
                if (action === 'model-csv-preview' && page.summary?.state === 'available' && page.summary.groups.length) {
                    page.csv = modelsCsv(page.summary);
                    return respond(200, { modelCsv: page.csv });
                }
                if (action === 'model-csv-save' && page.csv) return respond(200, await save(page.csv, 'models'));
                return respond(400, { error: 'INPUT' });
            } else if (action === 'compare') return respond(200, { comparison: diagnostic.compare(input), state: await view() });
            else if (action === 'preview') {
                preview = JSON.stringify(diagnostic.report(), null, 2);
                return respond(200, { preview });
            } else if (action === 'save' && preview) {
                return respond(200, await save(preview));
            } else return respond(400, { error: 'INPUT' });
        } catch {
            return respond(500, { error: 'ACTION_FAILED' });
        }
        if (action !== 'clear' && generation !== revision) return respond(409, { error: 'CANCELLED' });
        return respond(200, { state: await view() });
    });
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            server.off('error', reject);
            resolve();
        });
    });
    const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
    return {
        diagnostic, url: `http://${host}${token}`,
        async close() {
            closed = true;
            activePage = undefined;
            try {
                diagnostic.clear();
            } finally {
                await new Promise<void>(resolve => {
                    server.close(() => resolve());
                    server.closeAllConnections();
                });
            }
        },
    };
}
