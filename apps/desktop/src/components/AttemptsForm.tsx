// Above the composer: do what is written there several times over.

import { useState, type JSX } from 'react';
import { MAX_ATTEMPTS, MIN_ATTEMPTS, type AttemptsStartParams } from '@deepcode/protocol';
import type { DropdownOption } from './Dropdown.js';
import { ActionForm } from './ActionForm.js';
import { modeLabel } from '../lib/choices.js';
import { t } from '../lib/i18n.js';
import type { AgentMode, Effort } from '../lib/slash-commands.js';
import './attempts.css';

interface AttemptsFormProps {
  /** Any folder of the repository. */
  source: string;
  text: string;
  model: string;
  effort: Effort;
  mode: AgentMode;
  models: DropdownOption<string>[];
  onStart: (params: AttemptsStartParams) => Promise<void>;
  onClose: () => void;
}

const COUNTS = Array.from(
  { length: MAX_ATTEMPTS - MIN_ATTEMPTS + 1 },
  (_, index) => MIN_ATTEMPTS + index,
);

export function AttemptsForm({
  source,
  text,
  model,
  effort,
  mode,
  models,
  onStart,
  onClose,
}: AttemptsFormProps): JSX.Element {
  const [count, setCount] = useState(MIN_ATTEMPTS);
  const [chosen, setChosen] = useState<string[]>(() => Array(MAX_ATTEMPTS).fill(model) as string[]);
  return (
    <ActionForm
      label={t('Several attempts')}
      submit={t('Start {count} attempts', { count })}
      working={t('Creating the workspaces…')}
      disabled={!text.trim()}
      takesFocus
      onClose={onClose}
      action={() =>
        onStart({
          source,
          input: { text: text.trim(), effort, mode },
          attempts: chosen.slice(0, count).map((of) => ({ model: of })),
        })
      }
    >
      <p className="at-note">
        {t(
          'The agent does this task several times, each time in a folder and branch of its own. You compare them and keep one. They start from the last commit: changes that are not committed are not in them.',
        )}
      </p>
      <div className="at-choices" role="radiogroup" aria-label={t('How many')}>
        <span aria-hidden="true">{t('How many')}</span>
        {COUNTS.map((of) => (
          <label key={of}>
            <input
              type="radio"
              name="attempts"
              checked={of === count}
              onChange={() => setCount(of)}
            />
            {of}
          </label>
        ))}
      </div>
      <div className="at-models">
        {chosen.slice(0, count).map((value, index) => (
          <label key={index}>
            {t('Model of attempt {number}', { number: index + 1 })}
            <select
              value={value}
              onChange={(e) =>
                setChosen((all) => all.map((of, at) => (at === index ? e.target.value : of)))
              }
            >
              {models.map(({ value: id, label, description }) => (
                <option key={id} value={id} title={description}>
                  {label}
                </option>
              ))}
            </select>
          </label>
        ))}
      </div>
      <p className="at-note">
        {t(
          'Permission mode of all of them: {mode}. Each one costs as much as a session of its own.',
          {
            mode: modeLabel(mode),
          },
        )}
      </p>
    </ActionForm>
  );
}
