import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';

import {
  billOfMaterials,
  inputsOf,
  noticesText,
  npmPackages,
} from '../../../scripts/third-party.mjs';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const root = resolve(packageRoot, '..', '..');
const outputRoot = resolve(packageRoot, 'dist');
const settingsSchema = await readFile(
  resolve(packageRoot, '..', '..', 'packages', 'core', 'schemas', 'settings.schema.json'),
  'utf8',
);
await mkdir(outputRoot, { recursive: true });

const bundles = await Promise.all([
  build({
    absWorkingDir: root,
    metafile: true,
    entryPoints: [resolve(packageRoot, 'src', 'extension.ts')],
    outfile: resolve(outputRoot, 'extension.cjs'),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    external: ['vscode', '@anthropic-ai/claude-agent-sdk'],
    define: {
      __DEEPCODE_SETTINGS_SCHEMA__: JSON.stringify(settingsSchema),
      'import.meta.url': '__deepcode_import_meta_url',
    },
    banner: {
      js: 'const __deepcode_import_meta_url = require("node:url").pathToFileURL(__filename).href;',
    },
    minify: true,
    sourcemap: true,
    legalComments: 'none',
  }),
  build({
    absWorkingDir: root,
    metafile: true,
    entryPoints: [resolve(packageRoot, '..', 'server', 'src', 'editor-entry.ts')],
    outfile: resolve(outputRoot, 'app-server.cjs'),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    banner: {
      js: '/* Software of others in here: see THIRD_PARTY_NOTICES.md next to this file. */',
    },
    minify: true,
    external: ['@anthropic-ai/claude-agent-sdk'],
    sourcemap: false,
    legalComments: 'none',
    define: {
      __DEEPCODE_SETTINGS_SCHEMA__: JSON.stringify(settingsSchema),
      'import.meta.url': 'undefined',
    },
  }),
]);

const inside = await npmPackages(
  bundles.flatMap(({ metafile }) => inputsOf(metafile, root)),
  await readFile(resolve(root, 'pnpm-lock.yaml'), 'utf8'),
);
const manifest = JSON.parse(await readFile(resolve(packageRoot, 'package.json'), 'utf8'));
await writeFile(resolve(outputRoot, 'THIRD_PARTY_NOTICES.md'), noticesText(inside));
await writeFile(
  resolve(outputRoot, 'sbom.cdx.json'),
  JSON.stringify(billOfMaterials(manifest, inside), null, 2) + '\n',
);

const [extension, appServer] = await Promise.all([
  stat(resolve(outputRoot, 'extension.cjs')),
  stat(resolve(outputRoot, 'app-server.cjs')),
]);
process.stdout.write(
  `Built VS Code extension (${extension.size} bytes) + app-server (${appServer.size} bytes)\n`,
);
