// The licences of others that go out with DeepCode, and what must stop a release.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  billOfMaterials,
  crates,
  inputsOf,
  isAllowed,
  noticesText,
  npmPackages,
  sourcesOf,
} from './third-party.mjs';

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'third-party-'));
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

function write(path: string, text: string) {
  const file = join(folder, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}
function npm(path: string, own: Record<string, unknown>, licence?: string) {
  write(`${path}/package.json`, JSON.stringify(own));
  if (licence) write(`${path}/LICENSE`, licence);
  return join(folder, path, 'dist/index.js');
}
const lockOf = (...ids: string[]) =>
  'packages:\n' +
  ids
    .map(
      (id) =>
        `\n  ${id.startsWith('@') ? `'${id}'` : id}:\n    resolution: {integrity: sha512-${Buffer.from(id).toString('base64')}}\n`,
    )
    .join('');

describe('which licences are fine', () => {
  it.each([
    ['MIT', true],
    ['MIT/Apache-2.0', true],
    ['Apache-2.0 / MIT', true],
    ['MIT OR Apache-2.0 OR LGPL-2.1-or-later', true],
    ['(MIT OR Apache-2.0) AND Unicode-3.0', true],
    ['Apache-2.0 WITH LLVM-exception', true],
    ['GPL-3.0-only', false],
    ['GPL-3.0-only OR MIT', true],
    ['MIT AND GPL-3.0-only', false],
    // AND binds more than OR.
    ['GPL-3.0-only AND MIT OR ISC', true],
    ['GPL-3.0-only AND (MIT OR ISC)', false],
    ['MIT WITH LLVM-exception', false],
    ['SEE LICENSE IN LICENSE.md', false],
    ['UNLICENSED', false],
  ])('%s: %s', (expression, expected) => {
    let ok = false;
    try {
      ok = isAllowed(expression);
    } catch (error) {
      expect(String(error)).toContain('Unknown licence expression');
    }
    expect(ok).toBe(expected);
  });
});

describe('what is in a bundle', () => {
  it('names each package once, the one that brings its own copy too, and nothing of ours', async () => {
    const outer = npm(
      'node_modules/outer',
      { name: 'outer', version: '1.0.0', license: 'MIT' },
      'a',
    );
    const inner = npm(
      'node_modules/outer/node_modules/@scope/inner',
      { name: '@scope/inner', version: '2.0.0', license: 'ISC' },
      'b',
    );
    const found = await npmPackages(
      [outer, join(dirname(outer), 'other.js'), inner, join(folder, 'packages/core/src/index.ts')],
      lockOf('outer@1.0.0', '@scope/inner@2.0.0'),
    );
    expect(found.map(({ name, version }) => `${name}@${version}`)).toEqual([
      '@scope/inner@2.0.0',
      'outer@1.0.0',
    ]);
  });

  it('stops for a licence nobody decided about, for none, and for a package that is not locked', async () => {
    const gpl = npm(
      'node_modules/gpl',
      { name: 'gpl', version: '1.0.0', license: 'GPL-3.0-only' },
      'x',
    );
    await expect(npmPackages([gpl], lockOf('gpl@1.0.0'))).rejects.toThrow(
      'gpl@1.0.0: GPL-3.0-only',
    );
    const none = npm('node_modules/none', { name: 'none', version: '1.0.0' }, 'x');
    await expect(npmPackages([none], lockOf('none@1.0.0'))).rejects.toThrow(
      'none@1.0.0: undefined',
    );
    const silent = npm('node_modules/silent', { name: 'silent', version: '1.0.0', license: 'MIT' });
    await expect(npmPackages([silent], lockOf('silent@1.0.0'))).rejects.toThrow('no licence file');
    const other = npm(
      'node_modules/other',
      { name: 'other', version: '1.0.0', license: 'MIT' },
      'x',
    );
    await expect(npmPackages([other], lockOf('other@1.0.1'))).rejects.toThrow('not in pnpm-lock');
  });

  it('reads the files from what the bundler and a source map say', async () => {
    expect(inputsOf({ inputs: { 'node_modules/a/index.js': {} } }, folder)).toEqual([
      join(folder, 'node_modules/a/index.js'),
    ]);
    const map = write(
      'dist/assets/a.js.map',
      JSON.stringify({ sources: ['../../node_modules/a/x.js'] }),
    );
    expect(await sourcesOf(map)).toEqual([join(folder, 'node_modules/a/x.js')]);
  });

  it('takes the crates that are linked in, not those that only build', async () => {
    const crate = (name: string, license = 'MIT') => {
      write(`${name}/LICENSE-MIT`, 'text');
      return {
        id: name,
        name,
        version: '1.0.0',
        license,
        authors: ['A <a@example.com>'],
        manifest_path: write(`${name}/Cargo.toml`, ''),
      };
    };
    const metadata = {
      packages: [crate('app'), crate('linked'), crate('below'), crate('builds', 'GPL-3.0-only')],
      resolve: {
        root: 'app',
        nodes: [
          {
            id: 'app',
            deps: [
              { pkg: 'linked', dep_kinds: [{ kind: null }] },
              { pkg: 'builds', dep_kinds: [{ kind: 'build' }, { kind: 'dev' }] },
            ],
          },
          {
            id: 'linked',
            deps: [{ pkg: 'below', dep_kinds: [{ kind: 'build' }, { kind: null }] }],
          },
          { id: 'below', deps: [{ pkg: 'linked', dep_kinds: [{ kind: null }] }] },
          { id: 'builds', deps: [] },
        ],
      },
    };
    const hash = 'a'.repeat(64);
    const found = await crates(
      metadata,
      `[[package]]\nname = "linked"\nversion = "1.0.0"\nsource = "x"\nchecksum = "${hash}"\n`,
    );
    expect(found.map(({ name, integrity }) => [name, integrity])).toEqual([
      ['below', undefined],
      ['linked', hash],
    ]);
  });
});

const component = (name: string, text: string | null, more = {}) => ({
  ecosystem: 'npm' as const,
  name,
  version: '1.0.0',
  license: 'MIT',
  notices: text === null ? [] : [{ file: 'LICENSE', text }],
  ...more,
});

describe('what goes out', () => {
  it('has a shared text once, with everybody who holds a right in it', () => {
    const text = noticesText([
      component('a', 'MIT License\n\nCopyright (c) 2020 Ann\n\nPermission is granted.\n'),
      component('b', 'MIT License\r\n\r\nCopyright (c) 2021 Ben\r\n\r\nPermission\r\nis granted.'),
      component('c', 'Another licence\n\nThe copyright notice must stay.'),
      component('d', null, { authors: ['Dan'], license: 'ISC' }),
    ]);
    expect(text.match(/Permission/g)).toHaveLength(1);
    expect(text).toContain(
      '- a@1.0.0\n  Copyright (c) 2020 Ann\n- b@1.0.0\n  Copyright (c) 2021 Ben',
    );
    // Not a holder, but part of the text.
    expect(text).toContain('The copyright notice must stay.');
    expect(text).toContain('- d 1.0.0: Dan');
    for (const name of 'abcd') expect(text).toContain(`\n- ${name} 1.0.0: `);
  });

  it('has a bill of materials that names packages and archives', () => {
    const bill = billOfMaterials({ name: '@deepcode/x', version: '1.2.3' }, [
      component('@scope/a', 'x', { integrity: `sha512-${Buffer.from('hi').toString('base64')}` }),
      component('b', 'x', {
        ecosystem: 'cargo',
        license: 'MIT/Apache-2.0',
        integrity: 'ab'.repeat(32),
      }),
      component('node', 'x', { ecosystem: 'generic' }),
    ]);
    expect(bill).toMatchObject({
      bomFormat: 'CycloneDX',
      specVersion: '1.6',
      metadata: { component: { name: '@deepcode/x', version: '1.2.3' } },
      components: [
        {
          type: 'library',
          purl: 'pkg:npm/%40scope/a@1.0.0',
          hashes: [{ alg: 'SHA-512', content: '6869' }],
        },
        {
          purl: 'pkg:cargo/b@1.0.0',
          licenses: [{ expression: 'MIT OR Apache-2.0' }],
          hashes: [{ alg: 'SHA-256', content: 'ab'.repeat(32) }],
        },
        { type: 'application', purl: 'pkg:generic/node@1.0.0' },
      ],
    });
    expect(bill.components[2]).not.toHaveProperty('hashes');
  });

  it('goes into the Mac app too, and every bill into the release', () => {
    const root = resolve(import.meta.dirname, '..');
    const read = (path: string) => readFileSync(join(root, path), 'utf8');
    const { resources } = JSON.parse(read('apps/desktop/src-tauri/tauri.conf.json')).bundle;
    expect(Object.values(resources)).toContain('THIRD_PARTY_NOTICES.md');
    const { scripts } = JSON.parse(read('apps/desktop/package.json'));
    expect(scripts['build:tauri-assets']).toContain('node scripts/third-party.mjs');
    const release = read('.github/workflows/release.yml');
    for (const product of ['cli/dist/npm/*', 'deepcode-vscode-*', 'deepcode-desktop-*'])
      expect(release).toContain(`${product}.cdx.json`);
    expect(release).toContain('            release-artifacts/*.cdx.json\n');
  });
});
