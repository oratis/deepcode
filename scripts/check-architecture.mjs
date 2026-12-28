#!/usr/bin/env node
// What keeps the parts of DeepCode apart, checked on the sources:
//
//   - who may import whom
//   - that tools run in one place only, after the permission rules
//   - who may start a process
//   - that `@deepcode/core` offers nothing that no client needs
//   - that no function is left behind that only its tests call
//
// Part of `pnpm lint`. Docs: docs/adr/0028-one-path.md

import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import process from 'node:process';
import console from 'node:console';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

/** What each part may import of the others, besides its own files. Everything else is an error. */
const LAYERS = {
  'packages/kernel/src': ['@deepseek-ai/cordis'],
  'packages/shared-ui/src': [],
  'packages/protocol/src': [],
  'packages/core/src': ['node:', '@deepcode/kernel', '@modelcontextprotocol/sdk/', 'openai/'],
  'apps/server/src': [
    'node:',
    '@deepcode/core',
    '@deepcode/protocol',
    '@modelcontextprotocol/sdk/types.js',
    '@anthropic-ai/claude-agent-sdk',
  ],
  // Pages. They have no files, no processes and no keys, only the protocol.
  'apps/server/web': ['@deepcode/protocol', '@deepcode/core/dist/tools/presentation.js'],
  'apps/desktop/src': [
    '@deepcode/protocol',
    '@deepcode/core/dist/keybindings/vim.js',
    '@deepcode/core/dist/providers/catalog.js',
    '@deepcode/core/dist/providers/pricing.js',
    '@deepcode/core/dist/tools/presentation.js',
    '@deepcode/core/dist/util/diff.js',
    '@tauri-apps/',
    'react',
    'react-dom',
  ],
  // Clients of the app-server.
  'apps/vscode/src': ['node:', 'vscode', '@deepcode/protocol', '@deepcode/app-server/client'],
  'apps/lsp/src': ['node:', '@deepcode/protocol', '@deepcode/app-server/client', '@deepcode/core'],
  'apps/cli/src': ['node:', '@deepcode/core', '@deepcode/app-server'],
};

/** The files that call a tool: the one place where every call ends up, and wrappers it calls. */
const EXECUTORS = {
  'packages/core/src/runtime/tool-execution.ts': 'rules, hooks, approval, records, then the call',
  'packages/core/src/mcp/connections.ts': 'its tool calls that of a server once it is connected',
  'apps/server/src/workspace-tools.ts': 'its tool calls EnterWorktree and names the workspace',
};

/** Who starts a process, and why that is not a way around the sandbox. */
const PROCESSES = {
  // What the agent runs. The sandbox plan is made by the execution service.
  'packages/core/src/tools/bash.ts': 'the command of a tool call',
  'packages/core/src/tools/grep.ts': 'ripgrep, with a fixed list of options',
  'packages/core/src/shell/command.ts': 'a command in the background',
  'packages/core/src/shell/session.ts': 'a persistent shell',
  'packages/core/src/shell/process-group.ts': 'ps, to see that a group has ended',
  'packages/core/src/sandbox/netns.ts': 'the sandbox itself, on Linux',
  'packages/core/src/plugins/runtime/subprocess.ts': 'the program of a plugin, in its own sandbox',
  // What the user configured or started, after they trusted the folder.
  'packages/core/src/hooks/dispatcher.ts': 'hooks',
  'packages/core/src/mcp/client.ts': 'the headersHelper of an MCP server',
  'packages/core/src/mcp/local-transport.ts': 'an MCP server on this computer',
  'packages/core/src/credentials/index.ts': 'the macOS Keychain, and apiKeyHelper',
  'packages/core/src/workspaces/setup.ts': 'the setup of a workspace, which the user reviewed',
  'packages/core/src/harness/statusline.ts': 'the statusLine command. Nothing calls it yet',
  // Programs with fixed arguments, for what the user does.
  'packages/core/src/changes/github.ts': 'gh',
  'packages/core/src/mcp/oauth.ts': 'the browser, for a sign-in',
  'packages/core/src/payments/signer.ts': 'the wallet',
  'packages/core/src/plugins/install.ts': 'git and npm, without scripts',
  'packages/core/src/process-lock.ts': 'ps, to tell a process from a later one',
  'packages/core/src/voice/index.ts': 'whisper.cpp',
  'packages/core/src/voice/record.ts': 'the recorder',
  'packages/core/src/workspaces/git.ts': 'git, without the programs a repository can name',
  'packages/core/src/worktree/index.ts': 'git, for EnterWorktree and ExitWorktree',
  'apps/cli/src/commands.ts': 'git and gh, for slash commands',
  'apps/cli/src/scheduler.ts': 'launchctl',
  'apps/server/src/client.ts': 'the app-server',
};

/** Exports that nothing in the product uses, and why they are there. */
const UNUSED = {
  // Entry points.
  'apps/vscode/src/extension.ts': ['activate', 'deactivate'],
  // For tests, which look at a table or a part.
  'packages/core/src/providers/deepseek.ts': ['__internals'],
  'packages/core/src/providers/model-metadata.ts': ['DEEPSEEK_MODELS'],
  'packages/core/src/config/schema.ts': ['settingsSchemaObject'],
  'packages/core/src/ledger/record-tool-call.ts': ['isRecordableTool'],
  'packages/core/src/plugins/manifest.ts': ['computeSourceHash'],
  'packages/core/src/sandbox/pipeline.ts': ['splitClauses'],
  'packages/protocol/src/codec.ts': ['PROTOCOL_METHODS'],
  'packages/protocol/src/review.ts': ['reviewApplyPrompt'],
  'apps/cli/src/completion.ts': ['COMPLETION_SHELLS'],
  'apps/lsp/src/handler.ts': ['__test'],
  // Written for features that were never connected. Whether they stay is open:
  // see the list in docs/HARNESS_IMPLEMENTATION_PROGRESS.md.
  'packages/core/src/harness/statusline.ts': ['StatusLineRunner'],
  'packages/core/src/vision/index.ts': ['StubVisionProvider', 'OpenAICompatVisionProvider'],
  'packages/core/src/plugins/marketplace.ts': ['resolveEntry', 'addMarketplace'],
  'packages/core/src/cron/triggers.ts': ['describeTrigger', 'validateTrigger'],
  'packages/shared-ui/src/index.ts': ['COLORS', 'MODE_COLORS'],
};

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SKIP = new Set(['node_modules', 'dist', 'dist-sidecar', 'target', 'src-tauri', 'e2e']);
const isTest = (file) => /\.(?:test|spec|test-util)\.|vitest|playwright/.test(file);

function sourcesIn(folder) {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) return SKIP.has(entry.name) ? [] : sourcesIn(path);
    return /\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [path] : [];
  });
}

/** @returns {string[]} What is wrong with the sources below `base`. */
export function check(base, rules = { LAYERS, EXECUTORS, PROCESSES, UNUSED }) {
  const files = ['packages', 'apps'].flatMap((name) => sourcesIn(join(base, name)));
  const own = new Set(files);
  const sourceOf = (name) => (name === 'app-server' ? 'apps/server/src' : `packages/${name}/src`);
  const paths = { '@deepcode/core/dist/*': [`${sourceOf('core')}/*`] };
  for (const name of ['core', 'protocol', 'kernel', 'shared-ui', 'app-server']) {
    paths[`@deepcode/${name}`] = [`${sourceOf(name)}/index.ts`];
    paths[`@deepcode/${name}/*`] = [`${sourceOf(name)}/*.ts`, `${sourceOf(name)}/*/index.ts`];
  }
  const program = ts.createProgram(files, {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.ReactJSX,
    strict: true,
    skipLibCheck: true,
    noEmit: true,
    types: [],
    baseUrl: base,
    paths,
  });
  const checker = program.getTypeChecker();
  const sources = program.getSourceFiles().filter(({ fileName }) => own.has(fileName));
  const nameOf = (file) => relative(base, file.fileName);
  const original = (symbol) =>
    symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;

  const errors = [];
  const processes = new Set();
  const executors = new Set();
  /** Every specifier that is imported, by any file: types and tests count. */
  const imported = new Set();
  /** By symbol: the files that use it, besides its own. */
  const users = new Map();

  for (const file of sources) {
    const name = nameOf(file);
    const test = isTest(name);
    const at = (node) => `${name}:${file.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
    const layer = Object.keys(rules.LAYERS).find((folder) => name.startsWith(`${folder}/`));

    if (!layer && !test && /^[^/]+\/[^/]+\/src\//.test(name))
      errors.push(`${name} belongs to no part. Say in LAYERS what it may import.`);

    const imports = (node, specifier, typeOnly) => {
      if (!name.startsWith('packages/core/')) imported.add(specifier);
      if (test || typeOnly) return;
      if (specifier.startsWith('.')) {
        const target = relative(base, resolve(dirname(file.fileName), specifier));
        if (layer && !target.startsWith(`${layer}/`))
          errors.push(`${at(node)} imports ${specifier}, a file outside of ${layer}.`);
        return;
      }
      if (specifier === 'node:child_process') processes.add(name);
      const allowed = layer && rules.LAYERS[layer];
      const fits = (prefix) =>
        specifier === prefix || specifier.startsWith(/[:/]$/.test(prefix) ? prefix : `${prefix}/`);
      if (allowed && !allowed.some(fits))
        errors.push(`${at(node)} imports ${specifier}. ${layer} may not.`);
    };
    const uses = (symbol) => {
      const target = original(symbol);
      const home = target?.declarations?.[0]?.getSourceFile();
      if (!home || home === file || !own.has(home.fileName)) return;
      if (!users.has(target)) users.set(target, new Set());
      users.get(target).add(name);
    };

    const visit = (node) => {
      if (ts.isExportDeclaration(node) || ts.isImportDeclaration(node)) {
        const { moduleSpecifier, importClause, exportClause } = node;
        const named = importClause?.namedBindings ?? exportClause;
        const elements = (!importClause?.name && named?.elements) || [];
        const typeOnly =
          node.isTypeOnly ||
          importClause?.isTypeOnly ||
          (elements.length > 0 && elements.every((element) => element.isTypeOnly));
        if (moduleSpecifier) imports(node, moduleSpecifier.text, typeOnly);
        return; // Neither uses what it names.
      }
      if (ts.isCallExpression(node)) {
        const { expression } = node;
        const [first] = node.arguments;
        if (expression.kind === ts.SyntaxKind.ImportKeyword && first && ts.isStringLiteral(first))
          imports(node, first.text, false);
        if (
          !test &&
          ts.isPropertyAccessExpression(expression) &&
          checker.getSymbolAtLocation(expression.name)?.declarations?.[0]?.parent.name?.text ===
            'ToolHandler'
        ) {
          executors.add(name);
          if (!(name in rules.EXECUTORS))
            errors.push(`${at(node)} calls a tool by itself, past the permission rules.`);
        }
      }
      if (ts.isImportTypeNode(node)) imports(node, node.argument.literal.text, true);
      if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
        const key = (node.propertyName ?? node.name).text;
        if (key) uses(checker.getTypeAtLocation(node.parent).getProperty(key));
      }
      // In `{ name }` the name stands for a property, and for the value it gets.
      if (ts.isShorthandPropertyAssignment(node))
        uses(checker.getShorthandAssignmentValueSymbol(node));
      if (ts.isIdentifier(node)) uses(checker.getSymbolAtLocation(node));
      ts.forEachChild(node, visit);
    };
    visit(file);
  }

  for (const name of processes)
    if (!(name in rules.PROCESSES))
      errors.push(`${name} starts processes. Say in PROCESSES what for, or use what is there.`);

  const { exports: offered } = JSON.parse(
    readFileSync(join(base, 'packages/core/package.json'), 'utf8'),
  );
  for (const path of Object.keys(offered)) {
    const specifier = `@deepcode/core${path.slice(1)}`;
    if (/\.json$|\*/.test(path) || imported.has(specifier)) continue;
    errors.push(`packages/core/package.json exports ${path}, which nothing imports.`);
  }

  const isValue = (symbol) => symbol.flags & ts.SymbolFlags.Value;
  const unused = {};
  for (const file of sources) {
    const name = nameOf(file);
    const module = checker.getSymbolAtLocation(file);
    if (isTest(name) || !module || !/^(?:packages|apps)\/[^/]+\/src\//.test(name)) continue;
    let text;
    for (const exported of checker.getExportsOfModule(module)) {
      const symbol = original(exported);
      const by = [...(users.get(symbol) ?? [])];
      if (
        name === 'packages/core/src/index.ts' &&
        symbol.declarations?.[0]?.getSourceFile() !== file
      ) {
        if (isValue(symbol) && by.every((user) => user.startsWith('packages/core/')))
          errors.push(`${name} exports ${exported.name}, which nothing outside of core uses.`);
        continue;
      }
      if (!isValue(symbol) || symbol.declarations?.[0]?.getSourceFile() !== file) continue;
      if (by.some((user) => !isTest(user))) continue;
      text ??= file.getFullText();
      if (
        text.match(new RegExp(`(?<![\\w$])${exported.name.replace('$', '\\$')}(?![\\w$])`, 'g'))
          .length > 1
      )
        continue;
      (unused[name] ??= []).push(exported.name);
      if (!rules.UNUSED[name]?.includes(exported.name))
        errors.push(`${name} exports ${exported.name}, which nothing but tests uses.`);
    }
  }

  // The lists above must not outlive what they are about.
  for (const [list, found] of [
    ['EXECUTORS', executors],
    ['PROCESSES', processes],
  ])
    for (const name of Object.keys(rules[list]))
      if (!found.has(name)) errors.push(`${name} is in ${list}, and need not be.`);
  for (const [name, exports] of Object.entries(rules.UNUSED))
    for (const one of exports)
      if (!unused[name]?.includes(one))
        errors.push(`${name} ${one} is in UNUSED, and need not be.`);
  return errors;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const errors = check(root);
  for (const error of errors) console.error(error);
  if (errors.length) process.exit(1);
  console.log('Architecture checks passed.');
}
