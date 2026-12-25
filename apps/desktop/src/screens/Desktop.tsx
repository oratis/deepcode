// Settings → This app: notifications and updates. Kept with the app, not in
// settings.json (see preferences.ts).

import { useState, useSyncExternalStore, type JSX } from 'react';
import { Card, Screen } from '../components/Screen.js';
import { reasonOf } from '../lib/errors.js';
import { loadPreferences, savePreferences, type UpdatePolicy } from '../lib/preferences.js';
import { showNotice } from '../lib/tauri-api.js';
import { updater, type UpdateState } from '../lib/updater.js';

const POLICIES: Array<{ value: UpdatePolicy; label: string; hint: string }> = [
  {
    value: 'auto',
    label: 'Install automatically',
    hint: 'Looked for at launch, downloaded, and installed once no turn is running. You relaunch.',
  },
  {
    value: 'check',
    label: 'Only tell me',
    hint: 'Looked for at launch. Nothing is downloaded until you say so.',
  },
  { value: 'off', label: 'Off', hint: 'Nothing is looked for until you press Check now.' },
];

export function DesktopScreen(): JSX.Element {
  const [preferences, setPreferences] = useState(() => loadPreferences());
  const [tested, setTested] = useState<string | null>(null);
  const [checked, setChecked] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const update = useSyncExternalStore(updater.subscribe, updater.getState);

  const change = (patch: Parameters<typeof savePreferences>[0]): void =>
    setPreferences(savePreferences(patch));

  async function test(): Promise<void> {
    try {
      await showNotice('test');
      setTested(
        'Sent. If nothing appeared, allow DeepCode in System Settings → Notifications, and check that a Focus is not on.',
      );
    } catch (cause) {
      setTested(`Could not send one: ${reasonOf(cause)}`);
    }
  }

  async function check(): Promise<void> {
    setChecking(true);
    setChecked(null);
    try {
      if (!(await updater.check())) setChecked('This is the latest version.');
    } catch (cause) {
      setChecked(`Could not check: ${reasonOf(cause)}`);
    } finally {
      setChecking(false);
    }
  }

  return (
    <Screen title="This app" subtitle="Notifications and updates">
      <div style={{ maxWidth: 820, margin: '0 auto' }}>
        <Card title="Notifications">
          <fieldset className="choices">
            <legend className="muted">
              Not for the conversation you are looking at. They say what happened, never code, file
              names or messages.
            </legend>
            <label>
              <input
                type="checkbox"
                checked={preferences.notifyNeedsMe}
                onChange={(event) => change({ notifyNeedsMe: event.target.checked })}
              />
              <span>
                When a session needs me
                <small>It waits for an approval or an answer.</small>
              </span>
            </label>
            <label>
              <input
                type="checkbox"
                checked={preferences.notifyFinished}
                onChange={(event) => change({ notifyFinished: event.target.checked })}
              />
              <span>
                When a turn is over
                <small>It finished or failed, and no queued message follows it.</small>
              </span>
            </label>
          </fieldset>
          <button type="button" className="btn btn-secondary" onClick={() => void test()}>
            Send a test notification
          </button>
          {tested && (
            <p role="status" className="muted choices-result">
              {tested}
            </p>
          )}
        </Card>

        <Card title="Updates">
          <fieldset className="choices">
            <legend className="muted">
              Applies from the next launch. An update is never installed while a turn is running.
            </legend>
            {POLICIES.map(({ value, label, hint }) => (
              <label key={value}>
                <input
                  type="radio"
                  name="update-policy"
                  checked={preferences.updates === value}
                  onChange={() => change({ updates: value })}
                />
                <span>
                  {label}
                  <small>{hint}</small>
                </span>
              </label>
            ))}
          </fieldset>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={checking}
            onClick={() => void check()}
          >
            {checking ? 'Checking…' : 'Check now'}
          </button>
          {(checked ?? progress(update)) && (
            <p role="status" className="muted choices-result">
              {checked ?? progress(update)}
            </p>
          )}
        </Card>
      </div>
    </Screen>
  );
}

function progress(state: UpdateState): string | null {
  switch (state.phase) {
    case 'none':
      return null;
    case 'available':
      return `DeepCode ${state.version} is available. Install it from the bar at the top.`;
    case 'downloading':
      return `Downloading DeepCode ${state.version}…`;
    case 'waiting':
      return `DeepCode ${state.version} is downloaded and waits for running turns to end.`;
    case 'installing':
      return `Installing DeepCode ${state.version}…`;
    case 'ready':
      return `DeepCode ${state.version} is installed. Relaunch to use it.`;
    case 'failed':
      return `DeepCode ${state.version} was not installed: ${state.reason}`;
  }
}
