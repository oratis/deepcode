// What the user chose for this app on this computer. Not in settings.json:
// the CLI and the editors have no use for it, and a project must not set it.

export type UpdatePolicy = 'auto' | 'check' | 'off';

export interface Preferences {
  /** Tell when a turn finished or failed. */
  notifyFinished: boolean;
  /** Tell when a turn waits for an approval or an answer. */
  notifyNeedsMe: boolean;
  updates: UpdatePolicy;
}

const KEY = 'deepcode.desktop.preferences';
const DEFAULTS: Preferences = { notifyFinished: true, notifyNeedsMe: true, updates: 'auto' };
export const UPDATE_POLICIES: readonly UpdatePolicy[] = ['auto', 'check', 'off'];

export function loadPreferences(storage: Pick<Storage, 'getItem'> = localStorage): Preferences {
  let stored: Partial<Record<keyof Preferences, unknown>> = {};
  try {
    stored = (JSON.parse(storage.getItem(KEY) ?? '{}') ?? {}) as typeof stored;
  } catch {
    // Damaged: the defaults apply until something is chosen again.
  }
  const flag = (value: unknown, otherwise: boolean): boolean =>
    typeof value === 'boolean' ? value : otherwise;
  return {
    notifyFinished: flag(stored.notifyFinished, DEFAULTS.notifyFinished),
    notifyNeedsMe: flag(stored.notifyNeedsMe, DEFAULTS.notifyNeedsMe),
    updates: UPDATE_POLICIES.find((policy) => policy === stored.updates) ?? DEFAULTS.updates,
  };
}

export function savePreferences(
  patch: Partial<Preferences>,
  storage: Pick<Storage, 'getItem' | 'setItem'> = localStorage,
): Preferences {
  const next = { ...loadPreferences(storage), ...patch };
  storage.setItem(KEY, JSON.stringify(next));
  return next;
}
