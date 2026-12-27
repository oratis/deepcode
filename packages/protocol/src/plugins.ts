// Plugins on this computer: which there are, and installing one after a look at
// what it does. Decision: docs/adr/0019-plugin-installation.md

/** One thing a plugin can do, read from its files. */
export interface PluginAbility {
  kind: 'program' | 'request' | 'tool' | 'hook' | 'server' | 'skill' | 'agent' | 'command';
  /** Which one, in full. */
  value: string;
}

export interface PluginInfo {
  name: string;
  version: string;
  description?: string;
  /** Not known for one that an older DeepCode installed. */
  source?: string;
  abilities: PluginAbility[];
  /** The version before, if there is one to go back to. */
  previous?: string;
}

/** Something under the plugins that is not loaded. */
export interface PluginIssue {
  name: string;
  /**
   * `changed`: not the files that the user approved. `unapproved`: nobody
   * approved it. `missing`: approved, but the files are gone.
   */
  kind: 'changed' | 'unapproved' | 'unreadable' | 'missing';
  /** Its folder, to look at it again. */
  path: string;
  text: string;
}

/** What deserves a second look. */
export interface PluginWarning {
  /**
   * About the files under this name: `changed` since they were approved,
   * `unapproved`, or `here`, which are those that are being looked at. About the
   * new ones: `older`, `different` ones of the same version, or `elsewhere` from.
   */
  kind: 'changed' | 'unapproved' | 'here' | 'older' | 'different' | 'elsewhere';
  /** The installed version, or where it came from. */
  value?: string;
  text: string;
}

export interface PluginsListResult {
  /** Those a session loads, unless a setting switches them off. */
  plugins: PluginInfo[];
  issues: PluginIssue[];
}

/**
 * `spec` is `gh:owner/repo[@tag]`, `<package>[@version]@npm` or the whole path of
 * a folder. `name` is an installed plugin, for what is there now where it came from.
 */
export type PluginsInspectParams = { spec: string } | { name: string };

/** What was fetched. Nothing of it is in use, and nothing of it has run. */
export interface PluginsInspectResult {
  /** For `plugins/install`. Ends with the next look, and with `plugins/discard`. */
  id: string;
  name: string;
  version: string;
  description?: string;
  /** Who made it, as the plugin itself says. */
  author?: string;
  source: string;
  abilities: PluginAbility[];
  /** The installed version, and whether it is the very same files. */
  installed?: { version: string; same: boolean };
  /** What it can do that the installed version can't. Everything if there is none. */
  added: PluginAbility[];
  /** What only the installed version can do. */
  removed: PluginAbility[];
  warnings: PluginWarning[];
}
