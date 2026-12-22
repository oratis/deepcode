// The two things an agent can stop to ask for. Shown above the composer of the
// conversation that asked, and in the needs-me panel for every other one.

import { useId, type JSX } from 'react';

interface PromptProps {
  /** Accessible name; must tell this request from others on screen. */
  label: string;
  /** A reply is being sent, or the turn is stopping. */
  disabled: boolean;
  error: string | null;
}

export function ApprovalPrompt({
  label,
  disabled,
  error,
  toolName,
  reason,
  status,
  onDecide,
}: PromptProps & {
  toolName: string;
  reason: string;
  status: string;
  onDecide: (decision: 'allow' | 'deny') => void;
}): JSX.Element {
  return (
    <section className="interaction-panel" aria-label={label}>
      <div className="interaction-heading">Permission needed · {toolName}</div>
      <p>{reason}</p>
      <p className="interaction-scope">
        Allow this request once. Manage persistent rules in Settings → Permissions.
      </p>
      {error && <p role="alert">{error}</p>}
      <div className="approval-row">
        <button
          type="button"
          className="btn btn-primary"
          disabled={disabled}
          onClick={() => onDecide('allow')}
        >
          Allow once
        </button>
        <button
          type="button"
          className="btn btn-secondary"
          disabled={disabled}
          onClick={() => onDecide('deny')}
        >
          Reject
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
      <div className="interaction-heading">Your input is needed</div>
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
        aria-label="Your answer"
        placeholder="Or write your own answer…"
        value={answer}
        disabled={disabled}
        onChange={(event) => onEdit({ answer: event.target.value })}
      />
      {error && <p role="alert">{error}</p>}
      <button type="submit" className="btn btn-primary" disabled={disabled || !reply}>
        Send answer
      </button>
    </form>
  );
}
