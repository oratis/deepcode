// An install in one step, for tests that are about something else.

import { preparePlugin, type PluginInstallOptions } from './install.js';
import type { InstalledPlugin } from './manifest.js';

export async function installFromSpec(
  spec: string,
  options: PluginInstallOptions = {},
): Promise<InstalledPlugin> {
  const candidate = await preparePlugin(spec, options);
  try {
    return await candidate.install();
  } finally {
    await candidate.discard();
  }
}
