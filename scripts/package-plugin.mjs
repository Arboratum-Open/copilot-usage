import { copyFile, mkdir, readFile, readdir } from 'node:fs/promises';
import { files } from './bundle-files.mjs';

const root = new URL('../', import.meta.url);
const pluginPath = './plugins/copilot-usage';
const plugin = new URL(`${pluginPath}/`, root);
const bundle = new URL('com.github.copilot/extensions/copilot-usage/', plugin);
const readJson = async url => JSON.parse(await readFile(url, 'utf8'));
const manifest = await readJson(new URL('plugin.json', plugin));
const catalog = await readJson(new URL('.github/plugin/marketplace.json', root));
const { version } = await readJson(new URL('package.json', root));
const listing = catalog.plugins.find(item => item.name === manifest.name);
if (manifest.version !== version || listing?.version !== version || listing.source !== pluginPath) {
    throw new Error('Versions ou chemin du plugin incohérents.');
}
const preview = await readFile(new URL('assets/preview.png', plugin));
if (manifest.extensions?.['com.github.copilot']?.logo !== 'assets/preview.png' || preview.length < 24 ||
    preview.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' ||
    preview.readUInt32BE(16) !== 1280 || preview.readUInt32BE(20) !== 720) {
    throw new Error('Aperçu du plugin invalide : PNG 1280 × 720 attendu.');
}

const check = process.argv[2] === '--check';
if (process.argv.length > (check ? 3 : 2)) throw new Error('Usage : npm run package:plugin -- [--check]');
const entries = [...files.map(name => [`dist/${name}`, new URL(name, bundle)]), ['LICENSE', new URL('LICENSE', plugin)]];
if (!check) await mkdir(bundle, { recursive: true });
for (const [source, target] of entries) {
    const from = new URL(source, root);
    if (!check) await copyFile(from, target);
    else if (!(await readFile(from)).equals(await readFile(target))) {
        throw new Error(`Paquet obsolète : ${source}. Exécutez npm run package:plugin.`);
    }
}
const bundled = await readdir(bundle, { withFileTypes: true });
if (bundled.length !== files.length || bundled.some(entry => !entry.isFile() || !files.includes(entry.name))) {
    throw new Error('Le paquet contient des fichiers inattendus.');
}
