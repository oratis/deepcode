import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';

import { inputsOf, noticesText, npmPackages } from '../../../scripts/third-party.mjs';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const root = resolve(packageRoot, '..', '..');
const output = resolve(packageRoot, 'dist-sidecar', 'app-server.cjs');
const settingsSchema = await readFile(
  resolve(packageRoot, '..', '..', 'packages', 'core', 'schemas', 'settings.schema.json'),
  'utf8',
);
await mkdir(dirname(output), { recursive: true });
const { metafile } = await build({
  absWorkingDir: root,
  metafile: true,
  entryPoints: [resolve(packageRoot, 'src', 'sidecar-entry.ts')],
  outfile: output,
  bundle: true,
  external: ['@anthropic-ai/claude-agent-sdk'],
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  minify: true,
  sourcemap: false,
  legalComments: 'none',
  define: {
    __DEEPCODE_SETTINGS_SCHEMA__: JSON.stringify(settingsSchema),
    'import.meta.url': 'undefined',
  },
  banner: {
    js:
      '#!/usr/bin/env node\n' +
      '/* Software of others in here: see THIRD_PARTY_NOTICES.md next to this file. */',
  },
});
const inputs = inputsOf(metafile, root);
await writeFile(
  resolve(dirname(output), 'THIRD_PARTY_NOTICES.md'),
  noticesText(await npmPackages(inputs, await readFile(resolve(root, 'pnpm-lock.yaml'), 'utf8'))),
);
// For apps/desktop/scripts/third-party.mjs, which writes them again for the whole app.
await writeFile(resolve(dirname(output), 'inputs.json'), JSON.stringify(inputs));

const bytes = (await stat(output)).size;
process.stdout.write(`Built ${output} (${bytes} bytes)\n`);
