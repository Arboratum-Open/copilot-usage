import { execFileSync } from 'node:child_process';
import { copyFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
execFileSync(process.execPath, [fileURLToPath(new URL('node_modules/typescript/bin/tsc', root))], {
    cwd: root, stdio: 'inherit',
});
for (const name of ['extension.json', 'index.html', 'style.css']) {
    await copyFile(new URL(`src/${name}`, root), new URL(`dist/${name}`, root));
}
