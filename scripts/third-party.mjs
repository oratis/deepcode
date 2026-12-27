// What of others goes into the packages that DeepCode ships: their licences for
// the people who get it, and a bill of materials (CycloneDX) for each release.
//
// The bundler says what is really inside, so nothing is listed by hand.

import { Buffer } from 'node:buffer';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

/**
 * A package that is inside. `integrity` is what the lockfile says about the
 * archive it came from: `sha512-…` in base64, or the SHA-256 of a crate in hex.
 *
 * @typedef {{ ecosystem: 'npm' | 'cargo' | 'generic', name: string, version: string,
 *   license: string, homepage?: string, integrity?: string, authors?: string[],
 *   notices: Array<{ file: string, text: string }> }} Component
 */

/** Anything else needs a decision, and then a line here. */
const ALLOWED = new Set([
  '0BSD',
  'Apache-2.0',
  'Apache-2.0 WITH LLVM-exception',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'BSL-1.0',
  'CC0-1.0',
  'CDLA-Permissive-2.0',
  'ISC',
  'MIT',
  'MIT-0',
  // Asks to keep its own files open. They are used as they are published.
  'MPL-2.0',
  'Unicode-3.0',
  'Unlicense',
  'Zlib',
]);

/** Whether one of the ways to use it, as an SPDX expression names them, is fine with us. */
export function isAllowed(expression) {
  // Old crates write "MIT/Apache-2.0" for a choice.
  const tokens = expression
    .replace(/\s*\/\s*/g, ' OR ')
    .replace(/[()]/g, ' $& ')
    .trim()
    .split(/\s+/);
  let at = 0;
  const one = () => {
    if (tokens[at] === '(') {
      at++;
      const inside = any();
      if (tokens[at++] !== ')') throw new Error(`Unknown licence expression: ${expression}`);
      return inside;
    }
    let name = tokens[at++] ?? '';
    if (tokens[at] === 'WITH') {
      name += ` WITH ${tokens[at + 1]}`;
      at += 2;
    }
    return ALLOWED.has(name);
  };
  const all = () => {
    let ok = one();
    while (tokens[at] === 'AND') {
      at++;
      ok = one() && ok;
    }
    return ok;
  };
  function any() {
    let ok = all();
    while (tokens[at] === 'OR') {
      at++;
      ok = all() || ok;
    }
    return ok;
  }
  const ok = any();
  if (at !== tokens.length) throw new Error(`Unknown licence expression: ${expression}`);
  return ok;
}

const NOTICE = /^(?:un)?(?:licen[cs]e|copying|notice|copyright)s?(?:[._-].*)?$/i;

/** The licence files in a folder, in a fixed order. */
export async function noticesIn(directory) {
  const files = (await readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && NOTICE.test(entry.name))
    .map(({ name }) => name)
    .sort();
  return Promise.all(
    files.map(async (file) => ({ file, text: await readFile(join(directory, file), 'utf8') })),
  );
}

/**
 * The npm packages that these files belong to. Files of this repository are not
 * of others.
 *
 * @param {Iterable<string>} files Absolute paths.
 * @param {string} lockfile The text of `pnpm-lock.yaml`.
 * @returns {Promise<Component[]>}
 */
export async function npmPackages(files, lockfile) {
  const folders = new Set();
  for (const file of files) {
    // The innermost one: a package can bring its own copy of another.
    const path = file.replaceAll('\\', '/');
    const at = path.lastIndexOf('/node_modules/');
    if (at < 0) continue;
    const [scope, name] = path.slice(at + '/node_modules/'.length).split('/');
    folders.add(join(path.slice(0, at), 'node_modules', scope, scope.startsWith('@') ? name : ''));
  }
  const packages = new Map();
  for (const folder of folders) {
    const own = JSON.parse(await readFile(join(folder, 'package.json'), 'utf8'));
    const id = `${own.name}@${own.version}`;
    const notices = await noticesIn(folder);
    if (!notices.length) throw new Error(`${id} has no licence file`);
    packages.set(id, {
      ecosystem: 'npm',
      name: own.name,
      version: own.version,
      license: own.license,
      homepage: own.homepage,
      integrity: integrityOf(lockfile, id),
      notices,
    });
  }
  return checked([...packages.values()]);
}

function integrityOf(lockfile, id) {
  const line = [`\n  ${id}:\n`, `\n  '${id}':\n`].find((one) => lockfile.includes(one));
  const entry = line && lockfile.slice(lockfile.indexOf(line) + line.length).split('\n')[0];
  const integrity = /integrity: (sha512-[\w+/=]+)/.exec(entry ?? '')?.[1];
  if (!integrity) throw new Error(`${id} is not in pnpm-lock.yaml`);
  return integrity;
}

/** The files that went into a bundle of esbuild. */
export const inputsOf = (metafile, root) =>
  Object.keys(metafile.inputs).map((input) => resolve(root, input));

/** The same from the source map of a bundle. */
export async function sourcesOf(map) {
  const { sources, sourceRoot = '' } = JSON.parse(await readFile(map, 'utf8'));
  return sources.map((source) => resolve(dirname(map), sourceRoot, source));
}

/**
 * The crates that are linked into the program for one platform, without what
 * only builds it.
 *
 * @param {any} metadata What `cargo metadata --filter-platform <target>` prints.
 * @param {string} lockfile The text of `Cargo.lock`.
 * @returns {Promise<Component[]>}
 */
export async function crates(metadata, lockfile) {
  const nodes = new Map(metadata.resolve.nodes.map((node) => [node.id, node]));
  const inside = new Set();
  const visit = (id) => {
    if (inside.has(id)) return;
    inside.add(id);
    for (const { pkg, dep_kinds: kinds } of nodes.get(id).deps)
      if (kinds.some(({ kind }) => kind === null)) visit(pkg);
  };
  visit(metadata.resolve.root);
  inside.delete(metadata.resolve.root);
  const locked = new Map(
    lockfile
      .split('[[package]]')
      .map((entry) => [
        ['name', 'version'].map((key) => new RegExp(`^${key} = "(.*)"$`, 'm').exec(entry)?.[1]),
        /^checksum = "([0-9a-f]{64})"$/m.exec(entry)?.[1],
      ])
      .map(([id, checksum]) => [id.join('@'), checksum]),
  );
  return checked(
    await Promise.all(
      metadata.packages
        .filter(({ id }) => inside.has(id))
        .map(async (crate) => ({
          ecosystem: 'cargo',
          name: crate.name,
          version: crate.version,
          license: crate.license,
          homepage: crate.repository ?? undefined,
          authors: crate.authors,
          integrity: locked.get(`${crate.name}@${crate.version}`),
          // Some have none, and only name the licence in their manifest.
          notices: await noticesIn(dirname(crate.manifest_path)),
        })),
    ),
  );
}

function checked(components) {
  const refused = components.filter(({ license }) => !license || !isAllowed(license));
  if (refused.length)
    throw new Error(
      'Decide about these licences first, in scripts/third-party.mjs:\n' +
        refused.map((one) => `  ${one.name}@${one.version}: ${one.license}`).join('\n'),
    );
  return components.sort((a, b) => compare(a.name, b.name) || compare(a.version, b.version));
}

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

const COPYRIGHT = /^\W*(?:©|\(c\)|copyright\b).*(?:\d{4}|\(c\)|©)/i;

/**
 * All licences as Markdown. A text that several packages share is there once,
 * with the copyright lines of each of them.
 *
 * @param {readonly Component[]} components
 */
export function noticesText(components) {
  const texts = new Map();
  for (const { name, version, notices } of components)
    for (const { text } of notices) {
      const lines = text.replaceAll('\r', '').split('\n');
      const holders = lines.filter((line) => COPYRIGHT.test(line)).map((line) => line.trim());
      const body = lines
        .filter((line) => !COPYRIGHT.test(line))
        .join('\n')
        .trim();
      const key = body.replace(/\s+/g, ' ');
      if (!texts.has(key)) texts.set(key, { body, users: [] });
      texts.get(key).users.push({ id: `${name}@${version}`, holders });
    }
  const list = components.map(
    ({ name, version, license, homepage }) =>
      `- ${name} ${version}: ${license}${homepage ? ` (${homepage})` : ''}`,
  );
  const sections = [...texts.values()].map(({ body, users }, index) => {
    const who = users.map(({ id, holders }) => `- ${[id, ...new Set(holders)].join('\n  ')}`);
    // Their text may have any Markdown in it.
    return `## Licence text ${index + 1}\n\n${who.join('\n')}\n\n\`\`\`\`text\n${body}\n\`\`\`\`\n`;
  });
  const bare = components
    .filter(({ notices }) => !notices.length)
    .map((one) => `- ${one.name} ${one.version}: ${one.authors?.join(', ') || 'no authors named'}`);
  return (
    '# Software of others in this package\n\n' +
    `DeepCode itself is under the MIT licence. It contains:\n\n${list.join('\n')}\n\n` +
    (bare.length
      ? 'These came without a licence file. Their manifests name the licence, as above, ' +
        `and these authors:\n\n${bare.join('\n')}\n\n`
      : '') +
    sections.join('\n')
  );
}

/**
 * A bill of materials: https://cyclonedx.org/docs/1.6/json/
 *
 * @param {{ name: string, version: string }} product
 * @param {readonly Component[]} components
 */
export function billOfMaterials({ name, version }, components) {
  const purl = (one) =>
    `pkg:${one.ecosystem}/${one.name.split('/').map(encodeURIComponent).join('/')}` +
    `@${encodeURIComponent(one.version)}`;
  const hashOf = (integrity) =>
    integrity.startsWith('sha512-')
      ? { alg: 'SHA-512', content: Buffer.from(integrity.slice(7), 'base64').toString('hex') }
      : { alg: 'SHA-256', content: integrity };
  return {
    bomFormat: 'CycloneDX',
    specVersion: '1.6',
    version: 1,
    metadata: { component: { type: 'application', 'bom-ref': name, name, version } },
    components: components.map((one) => ({
      type: one.ecosystem === 'generic' ? 'application' : 'library',
      'bom-ref': purl(one),
      name: one.name,
      version: one.version,
      purl: purl(one),
      licenses: [{ expression: one.license.replace(/\s*\/\s*/g, ' OR ') }],
      ...(one.integrity && { hashes: [hashOf(one.integrity)] }),
    })),
  };
}
