// The settings most people change, as a form. Everything else in the file is
// left alone; the JSON view has all of it. Only settings that do something are here.

import { useId, type JSX, type ReactNode } from 'react';
import { ModelCatalog } from '@deepcode/core/dist/providers/catalog.js';
import { Card } from './Screen.js';
import { effortLabels, modeOptions } from '../lib/choices.js';
import { t } from '../lib/i18n.js';
import { models } from '../lib/models.js';
import { settingAt } from '../lib/settings-form.js';

interface SettingsFormProps {
  settings: Record<string, unknown>;
  disabled: boolean;
  /** Each value goes to its path; `undefined` takes the setting out of the file. */
  onChange: (changes: Record<string, unknown>) => void;
}

type Option = readonly [value: string, label: string];

const TURNS = ['1', '2', '3', '4', '6', '8', '12'];
const MILLIONS = [1, 2, 5, 10, 20, 50];

export function SettingsForm({ settings, disabled, onChange }: SettingsFormProps): JSX.Element {
  const text = (path: string): string => {
    const value = settingAt(settings, path);
    return value === undefined ? '' : String(value);
  };
  const select = (
    path: string,
    label: string,
    options: Option[],
    hint: ReactNode,
    fallback?: string,
  ): JSX.Element => (
    <Choice
      label={label}
      hint={hint}
      value={text(path)}
      options={[
        ['', fallback ? t('Default ({value})', { value: fallback }) : t('Default')],
        ...options,
      ]}
      disabled={disabled}
      onChange={(value) => onChange({ [path]: value || undefined })}
    />
  );
  const efforts = effortLabels();
  const modes = modeOptions();
  const mode = modes.find(({ value }) => value === (text('permissions.defaultMode') || 'default'));
  // Before `mode` there was a switch. It still counts where no mode is set.
  const legacySandbox = settingAt(settings, 'sandbox.enabled');
  const sandbox =
    text('sandbox.mode') ||
    (legacySandbox === true
      ? 'workspace-write'
      : legacySandbox === false
        ? 'danger-full-access'
        : '');
  const hooksOff = settingAt(settings, 'disableAllHooks') === true;

  return (
    <>
      <Card title={t('New sessions')}>
        <p className="muted setting-note">
          {t(
            'What a session starts with. The conversation on screen keeps what its composer shows. The terminal uses these too.',
          )}
        </p>
        {select(
          'model',
          t('Model'),
          models().models.map(({ id }) => [id, id]),
          t('Keys for the providers are under Models.'),
          new ModelCatalog({ ...settings, model: undefined }).defaultModel,
        )}
        {select(
          'effortLevel',
          t('Effort'),
          Object.entries(efforts),
          t('How long a model thinks, and how much it may write. The composer changes this too.'),
          t('{here} here, {there} in the terminal', { here: efforts.high, there: efforts.medium }),
        )}
        {select(
          'permissions.defaultMode',
          t('Mode'),
          modes
            .filter(({ value }) => value !== 'default')
            .map(({ value, label }) => [value, label]),
          mode?.description,
        )}
      </Card>

      <Card title={t('How turns run')}>
        <p className="muted setting-note">
          {t(
            'From the next turn on. A project you trust can bring its own, except for the number of turns and tokens.',
          )}
        </p>
        {select(
          'outputStyle',
          t('Answer style'),
          [
            ['explanatory', t('Explanatory')],
            ['learning', t('Learning')],
            ['proactive', t('Proactive')],
          ],
          t('How answers are written. Styles of your own can be named in the JSON view.'),
          t('Concise'),
        )}
        <Choice
          label={t('Sandbox for commands')}
          hint={
            sandbox === 'danger-full-access' ? (
              <span className="setting-warning">
                {t('Commands can change and read any file you can, and reach any server.')}
              </span>
            ) : (
              t('What a command may write to. macOS and Linux only.')
            )
          }
          value={sandbox}
          options={[
            ['', t('Default ({value})', { value: t('Project and temporary files') })],
            ['read-only', t('Nothing')],
            ['workspace-write', t('Project and temporary files')],
            ['danger-full-access', t('Everything: no sandbox')],
          ]}
          disabled={disabled}
          onChange={(value) =>
            onChange({ 'sandbox.mode': value || undefined, 'sandbox.enabled': undefined })
          }
        />
        <Choice
          label={t('Turns at once')}
          hint={t('In all sessions together. More of them wait.')}
          value={text('workspaces.maxParallelTurns')}
          options={[
            ['', t('Default ({value})', { value: '4' })],
            ...TURNS.map((count): Option => [count, count]),
          ]}
          disabled={disabled}
          onChange={(value) =>
            onChange({ 'workspaces.maxParallelTurns': value ? Number(value) : undefined })
          }
        />
        <Choice
          label={t('Tokens per turn')}
          hint={t(
            'Sent and received, sub-agents included. The turn stops when they are used up, and you can go on with a message.',
          )}
          value={text('limits.tokenBudget')}
          options={[
            ['', t('No limit')],
            ...MILLIONS.map((count): Option => [
              String(count * 1e6),
              t('{count} million', { count }),
            ]),
          ]}
          disabled={disabled}
          onChange={(value) =>
            onChange({ 'limits.tokenBudget': value ? Number(value) : undefined })
          }
        />
        <div className="setting">
          <label htmlFor="setting-hooks">{t('Hooks')}</label>
          <div>
            <label className="setting-check">
              <input
                id="setting-hooks"
                type="checkbox"
                checked={!hooksOff}
                disabled={disabled}
                onChange={(event) =>
                  onChange({ disableAllHooks: event.target.checked ? undefined : true })
                }
              />
              {t('Run them')}
            </label>
            <small>
              {hooksOff ? (
                <span className="setting-warning">
                  {t('A hook that blocks something does not block it now.')}
                </span>
              ) : (
                t('Commands of yours that run before or after a tool, a turn or a session.')
              )}
            </small>
          </div>
        </div>
      </Card>
    </>
  );
}

interface ChoiceProps {
  label: string;
  hint: ReactNode;
  value: string;
  options: Option[];
  disabled: boolean;
  onChange: (value: string) => void;
}

function Choice({ label, hint, value, options, disabled, onChange }: ChoiceProps): JSX.Element {
  const id = useId();
  const known = options.some(([option]) => option === value);
  return (
    <div className="setting">
      <label htmlFor={id}>{label}</label>
      <div>
        <select
          id={id}
          className="input"
          value={value}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
        >
          {options.map(([option, text]) => (
            <option key={option} value={option}>
              {text}
            </option>
          ))}
          {/* Set by hand to something not on the list. It stays until changed. */}
          {!known && <option value={value}>{value}</option>}
        </select>
        {hint && <small>{hint}</small>}
      </div>
    </div>
  );
}
