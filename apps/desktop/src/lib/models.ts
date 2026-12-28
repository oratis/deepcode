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

export function settingsChanged(settings: Record<string, unknown>): void {
  // What is wrong with them is for the settings screen and the next turn to say.
  const usable = providerErrors(settings).length === 0;
  current = new ModelCatalog(usable ? (settings as { providers?: ProviderProfiles }) : {});
}
