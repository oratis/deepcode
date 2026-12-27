// The licences of everything in the Mac app, and its bill of materials: the
// page, the app-server, the Rust program, and the Node runtime.
//
// Runs after the page and the app-server were built, on the machine that then
// builds the Rust program for the same target.

import { execFileSync } from 'node:child_process';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import {
  billOfMaterials,
  crates,
  noticesText,
  npmPackages,
  sourcesOf,
} from '../../../scripts/third-party.mjs';

const desktop = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const root = resolve(desktop, '../..');
const output = join(root, 'apps/server/dist-sidecar');
const read = (...path) => readFile(join(root, ...path), 'utf8');

const assets = join(desktop, 'dist/assets');
const maps = (await readdir(assets)).filter((file) => file.endsWith('.js.map'));
if (!maps.length) throw new Error('Build the page first. Its source maps say what is in it.');
const page = (await Promise.all(maps.map((map) => sourcesOf(join(assets, map))))).flat();
const server = JSON.parse(await readFile(join(output, 'inputs.json'), 'utf8'));

const target = process.env.DEEPCODE_TARGET ?? process.env.TAURI_ENV_TARGET_TRIPLE ?? hostTarget();
const metadata = JSON.parse(
  execFileSync(
    'cargo',
    [
      ...['metadata', '--locked', '--format-version', '1'],
      // Both halves of a universal app link the same crates but for a few that
      // look at the processor. Without a filter, those of both are in.
      ...(target.startsWith('universal') ? [] : ['--filter-platform', target]),
    ],
    { cwd: join(desktop, 'src-tauri'), maxBuffer: 256 * 1024 * 1024 },
  ).toString(),
);

const components = [
  ...(await npmPackages([...page, ...server], await read('pnpm-lock.yaml'))),
  ...(await crates(metadata, await read('apps/desktop/src-tauri/Cargo.lock'))),
  await nodeRuntime(),
];
const { version } = JSON.parse(await read('apps/desktop/package.json'));
await writeFile(join(output, 'THIRD_PARTY_NOTICES.md'), noticesText(components));
await writeFile(
  join(output, 'sbom.cdx.json'),
  JSON.stringify(billOfMaterials({ name: '@deepcode/desktop', version }, components), null, 2) +
    '\n',
);
process.stdout.write(`Licences of ${components.length} packages in the app for ${target}\n`);

/** The one that prepare-runtime.mjs puts into the app. */
async function nodeRuntime() {
  const binary = process.env.DEEPCODE_NODE_RUNTIME ?? process.execPath;
  const version = execFileSync(binary, ['--version']).toString().trim().slice(1);
  const file = resolve(dirname(binary), '../LICENSE');
  const text = await readFile(file, 'utf8').catch(() => {
    throw new Error(`The licence of Node is missing: ${file}. Use an archive from nodejs.org.`);
  });
  return {
    ecosystem: 'generic',
    name: 'node',
    version,
    license: 'MIT',
    homepage: 'https://nodejs.org',
    notices: [{ file: 'LICENSE', text }],
  };
}

function hostTarget() {
  return /^host: (.*)$/m.exec(execFileSync('rustc', ['-vV']).toString())[1];
}
