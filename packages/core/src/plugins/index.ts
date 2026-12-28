// Plugins: what is installed, how it gets there, and how a session runs it.
// Decisions: docs/design/plugin-security.md, docs/adr/0019-plugin-installation.md

export {
  discoverPlugins,
  collectPluginContributions,
  readManifest,
  isPluginName,
  computeSourceHash,
  loadTrustState,
  saveTrustState,
  pluginsDir,
  trustFilePath,
  type PluginManifest,
  type InstalledPlugin,
  type PluginIssue,
  type PluginTrust,
  type TrustState,
  type DiscoverOptions,
} from './manifest.js';

export {
  PluginSubprocess,
  spawnAllPlugins,
  shutdownAllPlugins,
  generatePluginToken,
  type RpcRequest,
  type RpcResponse,
  type PluginSubprocessOpts,
  type SpawnAllOpts,
} from './runtime/subprocess.js';

export { PluginProgram, pluginToolName } from './runtime/program.js';
export type {
  Plugin,
  PluginCard,
  PluginCommandResult,
  PluginToolContext,
  PluginToolFunction,
  PluginToolResult,
} from './author.js';

export {
  wirePlugins,
  hasInstalledPlugins,
  type WirePluginsOpts,
  type WiredPlugin,
  type WireResult,
  type PluginCapabilityBridge,
} from './wireup.js';

export {
  installFromGithub,
  installFromNpm,
  installFromSpec,
  installLocal,
  preparePlugin,
  rollbackPlugin,
  uninstallPlugin,
  type InstallOptions,
  type PluginCandidate,
  type PluginInstallOptions,
  type PluginWarning,
  type RemoteInstallOpts,
} from './install.js';

export { listPlugins, preparePluginUpdate, type ListedPlugin } from './installed.js';

export {
  describePermission,
  PLUGIN_REQUESTS,
  type PluginPermission,
  type PluginRequest,
} from './permissions.js';

export {
  verifyEntrySignature,
  isRevoked,
  fetchIndex,
  fetchRevoked,
  resolveEntry,
  loadMarketplaceConfig,
  saveMarketplaceConfig,
  addMarketplace,
  marketplacesPath,
  type MarketplaceEntry,
  type MarketplaceIndex,
  type RevokedEntry,
  type RevokedList,
  type MarketplaceConfig,
} from './marketplace.js';

export { createPluginCapabilityBridge } from './capability-bridge.js';
