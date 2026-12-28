// What applies in a folder: the settings of the user and of the project, minus
// what a project may not decide before the user trusts it. One place, so that
// no way into DeepCode can forget the trust gate or the review of hooks.
// Decision: docs/adr/0014-one-composition.md

import { HookTrustStore } from '../config/hook-trust.js';
import { loadSettings, type LoadedSettings } from '../config/loader.js';
import { gateUntrustedSettings } from '../config/trust-gate.js';
import { DirectoryTrustStore } from '../config/trust-store.js';
import type { DeepCodeSettings } from '../config/types.js';
import type { RuntimeDiagnostic } from './diagnostic.js';
import { loadProfileLayers } from './profile-loader.js';
import type { ProfileLayer, RuntimeProfileId } from './profile.js';

export interface WorkspaceConfigOptions {
  cwd: string;
  /** Override $HOME for tests. */
  home?: string;
  /** The DeepCode data directory, if it isn't `.deepcode` in the home folder. */
  directory?: string;
  /** `--settings <file>` */
  settingsPath?: string;
  profileId: RuntimeProfileId;
}

export interface WorkspaceConfig {
  /** The settings that apply here. */
  settings: DeepCodeSettings;
  /** The layers as they are on disk. Not for anything that could run code. */
  loaded: LoadedSettings;
  trusted: boolean;
  profileId: RuntimeProfileId;
  profileLayers: ProfileLayer[];
  /** What was left out, and what to do about it. */
  diagnostics: RuntimeDiagnostic[];
}

export async function loadWorkspaceConfig(
  options: WorkspaceConfigOptions,
): Promise<WorkspaceConfig> {
  const { cwd, home, directory, profileId } = options;
  const loaded = await loadSettings(options);
  const trust = await new DirectoryTrustStore({ home, directory }).statusFor(cwd);
  const trusted = trust === 'trusted';
  const profileLayers = await loadProfileLayers({
    ...{ profileId, cwd, home, directory },
    workspaceTrusted: trusted,
  });
  const { settings, gated } = gateUntrustedSettings(loaded, trust);
  const { hooks, reviews } = await new HookTrustStore({ home, directory }).review(
    cwd,
    loaded,
    settings.hooks,
  );
  const diagnostics: RuntimeDiagnostic[] = [];
  const warn = (code: string, message: string): void => {
    diagnostics.push({ source: 'config', code, severity: 'warning', message });
  };
  if (gated.length > 0)
    warn(
      'untrusted_directory',
      `Untrusted directory — ignoring project ${gated.join(', ')} (can execute code). ` +
        'Run `deepcode trust` here to enable them.',
    );
  const pending = reviews.filter((review) => !review.trusted).length;
  if (pending > 0)
    warn(
      'hooks_not_reviewed',
      `${pending} project command hook(s) disabled; review with \`deepcode hooks list\`.`,
    );
  return {
    settings: { ...settings, hooks },
    ...{ loaded, trusted, profileId, profileLayers, diagnostics },
  };
}
