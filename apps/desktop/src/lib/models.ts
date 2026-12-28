// The models there are for this user, their own providers included. It follows
// the settings file: whatever reads or writes that says so here.

import {
  ModelCatalog,
  providerErrors,
  type ProviderProfiles,
} from '@deepcode/core/dist/providers/catalog.js';

let current = new ModelCatalog();

export function models(): ModelCatalog {
  return current;
}

/**
 * Whether nothing can run until the user has given a key for DeepSeek. The CLI
 * asks for one by the same rule. Another provider says itself what it is missing.
 */
export function needsDeepSeekKey(settings: Record<string, unknown>): boolean {
  if (settings.apiKeyHelper) return false;
  const catalog = catalogOf(settings);
  return !catalog.defaultModel || catalog.providerOf(catalog.defaultModel) === 'deepseek';
}

export function settingsChanged(settings: Record<string, unknown>): void {
  current = catalogOf(settings);
}

function catalogOf(settings: Record<string, unknown>): ModelCatalog {
  // What is wrong with them is for the settings screen and the next turn to say.
  const usable = providerErrors(settings).length === 0;
  return new ModelCatalog(usable ? (settings as { providers?: ProviderProfiles }) : {});
}
