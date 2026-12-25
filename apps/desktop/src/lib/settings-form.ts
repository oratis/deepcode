import { t } from './i18n.js';
// Changing single settings, leaving the rest of the file as it is.

type Settings = Record<string, unknown>;

const isObject = (value: unknown): value is Settings =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function settingAt(settings: Settings, path: string): unknown {
  let value: unknown = settings;
  for (const key of path.split('.')) value = isObject(value) ? value[key] : undefined;
  return value;
}

/** A copy with the setting at `a.b` changed; `undefined` takes it out, and an object left empty with it. */
export function withSetting(settings: Settings, path: string, value: unknown): Settings {
  const [key, ...rest] = path.split('.') as [string, ...string[]];
  const next = { ...settings };
  if (rest.length === 0) {
    if (value === undefined) delete next[key];
    else next[key] = value;
    return next;
  }
  const inner = next[key] ?? {};
  // Someone wrote something else there. Not ours to throw away.
  if (!isObject(inner))
    throw new Error(t('"{key}" in the settings file is not an object.', { key }));
  const changed = withSetting(inner, rest.join('.'), value);
  if (Object.keys(changed).length > 0) next[key] = changed;
  else delete next[key];
  return next;
}
