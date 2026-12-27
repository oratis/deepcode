// The page of `deepcode web`, next to the compiled server that hands it out.

import { copyFile, mkdir, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = resolve(root, 'dist/web');
await mkdir(output, { recursive: true });
await build({
  entryPoints: [resolve(root, 'web/main.ts')],
  outfile: resolve(output, 'main.js'),
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['chrome120', 'firefox121', 'safari17.4'],
  minify: true,
});
for (const file of ['index.html', 'style.css'])
  await copyFile(resolve(root, 'web', file), resolve(output, file));
const { size } = await stat(resolve(output, 'main.js'));
process.stdout.write(`Built the web page (${size} bytes)\n`);
