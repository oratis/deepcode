import { execFileSync } from 'node:child_process';
import { chmod, copyFile, cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

import {
  billOfMaterials,
  inputsOf,
  noticesText,
  npmPackages,
} from '../../../scripts/third-party.mjs';

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const root = resolve(cliRoot, '../..');
const output = join(cliRoot, 'dist/npm');
const staging = join(output, 'package');
const source = JSON.parse(await readFile(join(cliRoot, 'package.json'), 'utf8'));
const server = JSON.parse(await readFile(join(root, 'apps/server/package.json'), 'utf8'));
await rm(output, { recursive: true, force: true });
await mkdir(join(staging, 'dist'), { recursive: true });

// Keep the workspace's tsc output untouched. Only this self-contained staging
// package may be published: the private @deepcode workspaces are bundled here.
const result = await build({
  absWorkingDir: root,
  entryPoints: [join(cliRoot, 'src/cli.ts')],
  outfile: join(staging, 'dist/cli.js'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  minify: true,
  metafile: true,
  legalComments: 'eof',
  external: ['@anthropic-ai/claude-agent-sdk'],
  define: {
    __DEEPCODE_BUNDLED_CLI__: 'true',
    __DEEPCODE_SETTINGS_SCHEMA__: JSON.stringify(
      await readFile(join(root, 'packages/core/schemas/settings.schema.json'), 'utf8'),
    ),
  },
  // Bundled CommonJS dependencies still need Node's require in this ESM entry.
  banner: {
    js: 'import { createRequire as __deepcodeCreateRequire } from "node:module";\nconst require = __deepcodeCreateRequire(import.meta.url);',
  },
});
await chmod(join(staging, 'dist/cli.js'), 0o755);
// The client only. It starts the CLI next to it, which has everything else.
const sdk = await build({
  absWorkingDir: root,
  metafile: true,
  entryPoints: [join(root, 'apps/server/src/sdk.ts')],
  outfile: join(staging, 'dist/sdk.js'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
});
await sdkTypes();
await cp(join(root, 'apps/server/dist/web'), join(staging, 'dist/web'), { recursive: true });
await cp(join(root, 'packages/core/skills'), join(staging, 'skills'), { recursive: true });
await cp(join(root, 'packages/core/schemas'), join(staging, 'schemas'), { recursive: true });
await Promise.all([
  copyFile(join(cliRoot, 'README.md'), join(staging, 'README.md')),
  copyFile(join(root, 'LICENSE'), join(staging, 'LICENSE')),
  copyFile(join(root, 'CHANGELOG.md'), join(staging, 'CHANGELOG.md')),
]);

const manifest = {
  name: source.name,
  version: source.version,
  description: source.description,
  license: source.license,
  type: 'module',
  bin: { deepcode: './dist/cli.js' },
  main: './dist/cli.js',
  exports: {
    '.': './dist/cli.js',
    './sdk': { types: './dist/sdk.d.ts', default: './dist/sdk.js' },
    // For who writes a plugin. Types only: a plugin runs without the package.
    './plugin': { types: './dist/plugin.d.ts' },
    // As before there were exports.
    './*': './*',
  },
  files: [
    'dist/',
    'skills/',
    'schemas/',
    'README.md',
    'LICENSE',
    'CHANGELOG.md',
    'THIRD_PARTY_NOTICES.md',
  ],
  engines: source.engines,
  repository: { type: 'git', url: 'https://github.com/oratis/deepcode.git' },
  optionalDependencies: server.optionalDependencies,
};
await writeFile(join(staging, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
const inside = await npmPackages(
  [result, sdk].flatMap(({ metafile }) => inputsOf(metafile, root)),
  await readFile(join(root, 'pnpm-lock.yaml'), 'utf8'),
);
await writeFile(join(staging, 'THIRD_PARTY_NOTICES.md'), noticesText(inside));
await writeFile(
  join(output, `deepcode-cli-${source.version}.cdx.json`),
  JSON.stringify(billOfMaterials(source, inside), null, 2) + '\n',
);
const packed = JSON.parse(
  execFileSync(
    'npm',
    [
      'pack',
      '--offline',
      '--ignore-scripts',
      '--json',
      '--userconfig',
      '/dev/null',
      '--cache',
      join(output, 'cache'),
      '--pack-destination',
      output,
    ],
    {
      cwd: staging,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  ),
)[0];
await writeFile(
  join(output, 'package-report.json'),
  JSON.stringify(
    {
      version: source.version,
      tarball: join(output, packed.filename),
      integrity: packed.integrity,
      size: packed.size,
      unpackedSize: packed.unpackedSize,
    },
    null,
    2,
  ) + '\n',
);
process.stdout.write(`Packed ${packed.filename} (${packed.size} bytes)\n`);

/** What `tsc` wrote, but with the protocol inside: its workspace is not published. */
async function sdkTypes() {
  const write = async (from, to) => {
    const text = await readFile(from, 'utf8');
    const own = text
      .replaceAll("'@deepcode/protocol'", "'./protocol/index.js'")
      .replace(/^\/\/# sourceMappingURL=.*$/m, '');
    if (/from '@deepcode/.test(own)) throw new Error(`${from} needs a private package`);
    await writeFile(join(staging, 'dist', to), own);
  };
  const protocol = join(root, 'packages/protocol/dist');
  await mkdir(join(staging, 'dist/protocol'));
  await write(join(root, 'apps/server/dist/sdk.d.ts'), 'sdk.d.ts');
  await write(join(root, 'packages/core/dist/plugins/author.d.ts'), 'plugin.d.ts');
  for (const file of await readdir(protocol))
    if (file.endsWith('.d.ts')) await write(join(protocol, file), `protocol/${file}`);
}
