import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { files } from './bundle-files.mjs';

const legacyFiles = files.filter(name => name !== 'i18n.js');
const marker = '.copilot-usage-owner';
const signature = 'Arboratum-Open/copilot-usage installer v1\n';
const home = process.env.COPILOT_HOME || join(homedir(), '.copilot');
const extensions = join(home, 'extensions');
const target = join(extensions, 'copilot-usage');
const previous = join(home, '.copilot-usage-previous');
const lock = join(home, '.copilot-usage-lock');

async function stat(path) {
    try {
        return await lstat(path);
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
}

async function owned(path) {
    const info = await stat(path);
    if (!info) return false;
    if (!info.isDirectory()) throw new Error('Dossier cible étranger : opération refusée.');
    const entries = await readdir(path, { withFileTypes: true });
    const legacy = entries.length === legacyFiles.length + 1;
    const expected = legacy ? legacyFiles : files;
    if (entries.length !== expected.length + 1 ||
        entries.some(entry => !entry.isFile() || ![marker, ...expected].includes(entry.name)) ||
        !entries.some(entry => entry.name === marker) || await readFile(join(path, marker), 'utf8') !== signature) {
        throw new Error('Extension étrangère ou modifiée : opération refusée.');
    }
    return legacy ? 'legacy' : 'current';
}

async function remove(path) {
    const installed = await owned(path);
    if (!installed) throw new Error('Extension absente : opération refusée.');
    for (const name of [marker, ...(installed === 'legacy' ? legacyFiles : files)]) await unlink(join(path, name));
    await rmdir(path);
}

async function main() {
    const [action, ...options] = process.argv.slice(2);
    if (!isAbsolute(home) || !['install', 'uninstall', 'restore'].includes(action) ||
        options.length > 1 || options.some(option => option !== '--dry-run')) throw new Error('Commande ou COPILOT_HOME invalide.');
    for (const path of [home, extensions]) {
        const info = await stat(path);
        if (info && !info.isDirectory()) throw new Error('Dossier Copilot redirigé ou invalide.');
    }
    if (action === 'install') for (const name of files) await stat(new URL(`../dist/${name}`, import.meta.url)).then(info => {
        if (!info?.isFile()) throw new Error('Bundle absent ou invalide. Exécutez npm run build.');
    });
    const installed = await owned(target);
    const backup = await owned(previous);
    if (action === 'restore' && !backup) throw new Error('Aucune version précédente.');
    process.stdout.write(`${action} : ${target}${installed ? ' (installée)' : ' (absente)'} ; sauvegarde : ${backup ? 'oui' : 'non'}\n`);
    if (options.includes('--dry-run') || (action === 'uninstall' && !installed)) return;
    await mkdir(extensions, { recursive: true, mode: 0o700 });
    await mkdir(lock, { mode: 0o700 });
    try {
        if (installed !== await owned(target) || backup !== await owned(previous)) throw new Error('Installation modifiée simultanément.');
        if (action === 'uninstall') {
            await remove(target);
            return;
        }
        if (action === 'restore') {
            if (installed) await rename(target, join(lock, 'current'));
            let restored = false;
            try {
                await rename(previous, target);
                restored = true;
                if (installed) await rename(join(lock, 'current'), previous);
            } catch (error) {
                if (restored) await rename(target, previous);
                if (installed) await rename(join(lock, 'current'), target);
                throw error;
            }
            return;
        }
        const staging = await mkdtemp(join(lock, 'bundle-'));
        const parked = join(lock, 'current');
        const old = join(lock, 'previous');
        let parkedPrevious = false;
        let parkedCurrent = false;
        let replaced = false;
        try {
            for (const name of files) await copyFile(new URL(`../dist/${name}`, import.meta.url), join(staging, name));
            await writeFile(join(staging, marker), signature, { mode: 0o600 });
            try {
                if (installed && backup) {
                    await rename(previous, old);
                    parkedPrevious = true;
                }
                if (installed) {
                    await rename(target, parked);
                    parkedCurrent = true;
                }
                await rename(staging, target);
                replaced = true;
                if (parkedCurrent) await rename(parked, previous);
            } catch (error) {
                if (replaced) await rename(target, staging);
                if (parkedCurrent) await rename(parked, target);
                if (parkedPrevious) await rename(old, previous);
                throw error;
            }
            if (parkedPrevious) await remove(old);
        } finally {
            if (await stat(staging)) await rm(staging, { recursive: true });
        }
    } finally {
        await rmdir(lock);
    }
}

try {
    await main();
} catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
}
