// The two things an agent can stop to ask for. Shown above the composer of the
// conversation that asked, and in the needs-me panel for every other one.

import { type Phrase, rich, t } from '../lib/i18n.js';
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type RefObject,
} from 'react';
import { PAYMENT_ACTION } from '../lib/conversation.js';

interface PromptProps {
  /** Accessible name; must tell this request from others on screen. */
  label: string;
  /** A reply is being sent, or the turn is stopping. */
  disabled: boolean;
  error: string | null;
}

/** Longer than a double-click, whose second half belongs to what was here before. */
const APPROVE_DELAY_MS = 500;

/** True once the element has been in the same place for a moment. */
function useSteady(ref: RefObject<HTMLElement | null>): boolean {
  const [steady, setSteady] = useState(false);
  const place = useRef('');
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  // After every render: whatever moves a prompt, such as another one leaving
  // the list above it, renders it again.
  useLayoutEffect(() => {
    const { top, left } = ref.current!.getBoundingClientRect();
    const now = `${top},${left}`;
    if (now === place.current) return;
    place.current = now;
    setSteady(false);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setSteady(true), APPROVE_DELAY_MS);
  });
  useEffect(
    () => () => {
      clearTimeout(timer.current);
      place.current = '';
    },
    [],
  );
  return steady;
}

/** What a rule covers, in words. The server only offers these kinds. */
function ruleScope(rule: string): Phrase {
  if (rule.startsWith('WebFetch(')) return 'It covers every page on this host.';
  if (/^(mcp|plugin)__/.test(rule)) return 'It covers every call of this tool, with any input.';
  return rule.startsWith('Bash(')
    ? 'It covers this exact command only.'
    : 'It covers every change to this file.';
}

/** Give it the request's id as `key`, so the next request never inherits a ready button. */
export function ApprovalPrompt({
  label,
  disabled,
  error,
  toolName,
  reason,
  rule,
  status,
  onDecide,
}: PromptProps & {
  toolName: string;
  reason: string;
  /** What "Always allow" stores. Without it that choice is not there. */
  rule?: string;
  status: string;
  onDecide: (decision: 'allow' | 'deny' | 'always') => void;
}): JSX.Element {
  const allow = useRef<HTMLButtonElement>(null);
  const steady = useSteady(allow);
  // A payment can be for one request or a whole budget, and no rule can allow
  // it; its reason says which, so nothing here may say otherwise.
  const payment = toolName === PAYMENT_ACTION;
  return (
    <section className="interaction-panel" aria-label={label}>
      <div className="interaction-heading">{t('Permission needed · {toolName}', { toolName })}</div>
      <p>{reason}</p>
      {!payment && !rule && (
        <p className="interaction-scope">
          {t('Allow this request once. Manage persistent rules in Settings → Permissions.')}
        </p>
      )}
      {rule && (
        <p className="interaction-scope">
          {rich('Always allow adds the rule {rule} for this project.', {
            rule: <code>{rule}</code>,
          })}{' '}
          {t(ruleScope(rule))}
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      <div className="approval-row">
        <button
          ref={allow}
          type="button"
          className="btn btn-primary"
          disabled={disabled}
          // Not `disabled`: that would take the focus away from the keyboard.
          aria-disabled={!steady}
          onClick={() => {
            if (steady) onDecide('allow');
          }}
        >
          {payment ? t('Allow') : t('Allow once')}
        </button>
        {rule && (
          <button
            type="button"
            className="btn btn-secondary"
            disabled={disabled}
            aria-disabled={!steady}
            onClick={() => {
              if (steady) onDecide('always');
            }}
          >
            {t('Always allow')}
          </button>
        )}
        <button
          type="button"
          className="btn btn-secondary"
          disabled={disabled}
          onClick={() => onDecide('deny')}
        >
          {t('Reject')}
        </button>
        <span className="muted">{status}</span>
      </div>
    </section>
  );
}

export function QuestionPrompt({
  label,
  disabled,
  error,
  question,
  options,
  multiSelect = false,
  choices,
  answer,
  onEdit,
  onAnswer,
}: PromptProps & {
  question: string;
  options: Array<{ label: string; description: string }>;
  multiSelect?: boolean;
  choices: string[];
  answer: string;
  onEdit: (patch: { choices?: string[]; answer?: string }) => void;
  onAnswer: (answer: string) => void;
}): JSX.Element {
  // Two prompts can be on screen at once; their radio groups must not merge.
  const group = useId();
  const reply = [...choices, answer.trim()].filter(Boolean).join(', ');
  return (
    <form
      className="interaction-panel"
      aria-label={label}
      onSubmit={(event) => {
        event.preventDefault();
        if (reply) onAnswer(reply);
      }}
    >
      <div className="interaction-heading">{t('Your input is needed')}</div>
      <p>{question}</p>
      <div className="question-options">
        {options.map((option) => (
          <label key={option.label}>
            <input
              type={multiSelect ? 'checkbox' : 'radio'}
              name={group}
              checked={choices.includes(option.label)}
              disabled={disabled}
              onChange={() =>
                onEdit({
                  choices: !multiSelect
                    ? [option.label]
                    : choices.includes(option.label)
                      ? choices.filter((choice) => choice !== option.label)
                      : [...choices, option.label],
                })
              }
            />
            <span>
              {option.label}
              <small>{option.description}</small>
            </span>
          </label>
        ))}
      </div>
      <input
        className="input"
        aria-label={t('Your answer')}
        placeholder={t('Or write your own answer…')}
        value={answer}
        disabled={disabled}
        onChange={(event) => onEdit({ answer: event.target.value })}
      />
      {error && <p role="alert">{error}</p>}
      <button type="submit" className="btn btn-primary" disabled={disabled || !reply}>
        {t('Send answer')}
      </button>
    </form>
  );
}
