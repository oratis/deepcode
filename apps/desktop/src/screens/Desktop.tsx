// Settings → This app: theme, notifications and updates. Kept with the app, not in
// settings.json (see preferences.ts).

import { applyLanguage, type Phrase, t } from '../lib/i18n.js';
import { useState, useSyncExternalStore, type JSX } from 'react';
import { Card, Screen } from '../components/Screen.js';
import { applyTheme } from '../lib/appearance.js';
import { reasonOf } from '../lib/errors.js';
import {
  loadPreferences,
  savePreferences,
  type LanguageChoice,
  type Theme,
  type UpdatePolicy,
} from '../lib/preferences.js';
import { showNotice } from '../lib/tauri-api.js';
import { updater, type UpdateState } from '../lib/updater.js';

const THEMES: Array<{ value: Theme; label: Phrase; hint?: Phrase }> = [
  { value: 'dark', label: 'Dark' },
  { value: 'light', label: 'Light' },
  { value: 'system', label: 'Like the system', hint: 'Changes when macOS does.' },
];

/** Each in its own language, so that whoever cannot read the current one finds it. */
const LANGUAGES: Array<{ value: LanguageChoice; name: string; hint?: string }> = [
  { value: 'en', name: 'English' },
  { value: 'zh', name: '简体中文' },
];

const POLICIES: Array<{ value: UpdatePolicy; label: Phrase; hint: Phrase }> = [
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
        t(
          'Sent. If nothing appeared, allow DeepCode in System Settings → Notifications, and check that a Focus is not on.',
        ),
      );
    } catch (cause) {
      setTested(t('Could not send one: {reason}', { reason: reasonOf(cause) }));
    }
  }

  async function check(): Promise<void> {
    setChecking(true);
    setChecked(null);
    try {
      if (!(await updater.check())) setChecked(t('This is the latest version.'));
    } catch (cause) {
      setChecked(t('Could not check: {reason}', { reason: reasonOf(cause) }));
    } finally {
      setChecking(false);
    }
  }

  return (
    <Screen title={t('This app')} subtitle={t('Appearance, language, notifications and updates')}>
      <div style={{ maxWidth: 820, margin: '0 auto' }}>
        <Card title={t('Appearance')}>
          <fieldset className="choices">
            <legend className="muted">{t('Theme')}</legend>
            {THEMES.map(({ value, label, hint }) => (
              <label key={value}>
                <input
                  type="radio"
                  name="theme"
                  checked={preferences.theme === value}
                  onChange={() => {
                    change({ theme: value });
                    applyTheme(value);
                  }}
                />
                <span>
                  {t(label)}
                  {hint && <small>{t(hint)}</small>}
                </span>
              </label>
            ))}
          </fieldset>
          <fieldset className="choices">
            <legend className="muted">
              {t('Language')} · {t('What the model and the tools say is not translated.')}
            </legend>
            {[
              ...LANGUAGES,
              {
                value: 'system' as const,
                name: t('Like the system'),
                hint: t('Chinese when macOS is in Chinese, otherwise English.'),
              },
            ].map(({ value, name, hint }) => (
              <label key={value}>
                <input
                  type="radio"
                  name="language"
                  checked={preferences.language === value}
                  onChange={() => {
                    change({ language: value });
                    applyLanguage(value);
                  }}
                />
                <span>
                  {name}
                  {hint && <small>{hint}</small>}
                </span>
              </label>
            ))}
          </fieldset>
        </Card>

        <Card title={t('Notifications')}>
          <fieldset className="choices">
            <legend className="muted">
              {t(
                'Not for the conversation you are looking at. They say what happened, never code, file names or messages.',
              )}
            </legend>
            <label>
              <input
                type="checkbox"
                checked={preferences.notifyNeedsMe}
                onChange={(event) => change({ notifyNeedsMe: event.target.checked })}
              />
              <span>
                {t('When a session needs me')}{' '}
                <small>{t('It waits for an approval or an answer.')}</small>
              </span>
            </label>
            <label>
              <input
                type="checkbox"
                checked={preferences.notifyFinished}
                onChange={(event) => change({ notifyFinished: event.target.checked })}
              />
              <span>
                {t('When a turn is over')}{' '}
                <small>{t('It finished or failed, and no queued message follows it.')}</small>
              </span>
            </label>
          </fieldset>
          <button type="button" className="btn btn-secondary" onClick={() => void test()}>
            {t('Send a test notification')}
          </button>
          {tested && (
            <p role="status" className="muted choices-result">
              {tested}
            </p>
          )}
        </Card>

        <Card title={t('Updates')}>
          <fieldset className="choices">
            <legend className="muted">
              {t(
                'Applies from the next launch. An update is never installed while a turn is running.',
              )}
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
                  {t(label)}
                  <small>{t(hint)}</small>{' '}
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
            {checking ? t('Checking…') : t('Check now')}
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
      return t('DeepCode {version} is available. Install it from the bar at the top.', {
        version: state.version,
      });
    case 'downloading':
      return t('Downloading DeepCode {version}…', { version: state.version });
    case 'waiting':
      return t('DeepCode {version} is downloaded and waits for running turns to end.', {
        version: state.version,
      });
    case 'installing':
      return t('Installing DeepCode {version}…', { version: state.version });
    case 'ready':
      return t('DeepCode {version} is installed. Relaunch to use it.', { version: state.version });
    case 'failed':
      return t('DeepCode {version} was not installed: {reason}', {
        version: state.version,
        reason: state.reason,
      });
  }
}
