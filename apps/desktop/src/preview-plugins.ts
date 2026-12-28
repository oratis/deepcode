// DEV-ONLY. `plugins/*` in preview-app.tsx: one place to get plugins from, where
// "somebody/word-tools" has a newer version than the one that is installed.

import type {
  PluginAbility,
  PluginInfo,
  PluginIssue,
  PluginsInspectResult,
  PluginsListResult,
} from '@deepcode/protocol';

const REVIEW: PluginAbility[] = [
  { kind: 'program', value: 'index.js' },
  { kind: 'request', value: 'read' },
  { kind: 'tool', value: 'count_words' },
  { kind: 'skill', value: 'proofread' },
];
const NEW: PluginAbility[] = [
  { kind: 'request', value: 'run' },
  { kind: 'hook', value: 'PostToolUse (Edit): sh "$DEEPCODE_PLUGIN_ROOT/format.sh"' },
  { kind: 'server', value: 'dictionary: npx -y dictionary-server@2 --lang en' },
];
const SOURCE = 'gh:somebody/word-tools';

export class PreviewPlugins {
  readonly plugins: PluginInfo[] = [
    {
      ...{ name: 'word-tools', version: '1.1.0', source: SOURCE, abilities: REVIEW },
      description: 'Counts words, and reads your texts for mistakes.',
    },
    {
      ...{ name: 'old-friend', version: '0.3.0' },
      abilities: [{ kind: 'command', value: '/hello' }],
    },
  ];
  readonly issues: PluginIssue[] = [
    {
      ...{ name: 'tinkered', kind: 'changed', path: '/Users/oratis/.deepcode/plugins/tinkered' },
      text: 'hash drift (was 1f2e, now 9c0b)',
    },
  ];
  private looked: PluginsInspectResult | undefined;
  private looks = 0;

  answer(method: string, params: Record<string, unknown>): object | Error {
    const name = String(params.name);
    const at = this.plugins.findIndex((plugin) => plugin.name === name);
    switch (method) {
      case 'plugins/inspect':
        return this.inspect(String(params.spec ?? this.plugins[at]?.source));
      case 'plugins/discard':
        this.looked = undefined;
        return { discarded: true };
      case 'plugins/install': {
        const looked = this.looked;
        if (looked?.id !== params.id)
          return new Error('This is not what you looked at last. Look at it again.');
        this.looked = undefined;
        this.put(looked!);
        break;
      }
      case 'plugins/rollback': {
        const { version, previous } = this.plugins[at]!;
        this.plugins[at] = { ...this.plugins[at]!, version: previous!, previous: version };
        break;
      }
      case 'plugins/uninstall':
        for (const list of [this.plugins, this.issues])
          list.splice(0, list.length, ...(list.filter((one) => one.name !== name) as never[]));
        break;
    }
    return { plugins: this.plugins, issues: this.issues } satisfies PluginsListResult;
  }

  private put({ name, version, source, abilities, description }: PluginsInspectResult): void {
    const at = this.plugins.findIndex((plugin) => plugin.name === name);
    const previous = this.plugins[at]?.version;
    const now = { name, version, source, abilities, description, ...(previous && { previous }) };
    this.plugins.splice(at < 0 ? this.plugins.length : at, 1, now);
    const issue = this.issues.findIndex((one) => one.name === name);
    if (issue >= 0) this.issues.splice(issue, 1);
  }

  private inspect(source: string): PluginsInspectResult | Error {
    const id = `look-${++this.looks}`;
    if (source === SOURCE) {
      const { version } = this.plugins.find(({ name }) => name === 'word-tools') ?? {};
      const abilities = [...REVIEW, ...NEW];
      return (this.looked = {
        ...{ id, name: 'word-tools', version: '1.2.0', source, author: 'Somebody', abilities },
        description: 'Counts words, and reads your texts for mistakes.',
        ...(version && { installed: { version, same: version === '1.2.0' } }),
        ...{ added: version ? NEW : abilities, removed: [], warnings: [] },
      });
    }
    if (source.endsWith('/tinkered')) {
      const abilities: PluginAbility[] = [{ kind: 'program', value: 'index.js' }];
      return (this.looked = {
        ...{ id, name: 'tinkered', version: '1.0.0', source, abilities, added: abilities },
        ...{ removed: [], installed: { version: '1.0.0', same: false } },
        warnings: [{ kind: 'here', text: 'Nobody approved them yet.' }],
      });
    }
    return new Error('Expected gh:owner/repo, a package with @npm, or the whole path of a folder.');
  }
}
