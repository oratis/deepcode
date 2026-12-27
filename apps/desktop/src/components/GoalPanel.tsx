// The goal of the session on screen: say what you want, agree on what counts as
// reached and on a budget, see how it goes, and decide in the end.
// Decision: docs/adr/0023-goals.md

import { useId, useState, type JSX, type ReactNode } from 'react';
import { GOAL_LIMITS, type Goal, type GoalReport, type GoalSpec } from '@deepcode/protocol';
import { modeLabel, modeOptions } from '../lib/choices.js';
import { reasonOf } from '../lib/errors.js';
import {
  canAdd,
  DEFAULT_TOKENS,
  draftOf,
  headline,
  mostYuan,
  sameSpec,
  specFrom,
  tokensFrom,
  type GoalDraft,
} from '../lib/goal.js';
import { t, tKnown } from '../lib/i18n.js';
import type { AgentMode } from '../lib/slash-commands.js';
import { yuan } from '../lib/spend.js';
import type { SessionGoal } from '../lib/use-host.js';
import { ActionForm } from './ActionForm.js';
import { MessageContent } from './MessageContent.js';
import './goal.css';

export interface GoalStart {
  spec: GoalSpec;
  tokens: number;
  mode: AgentMode;
  note?: string;
}

interface GoalPanelProps {
  state: SessionGoal;
  /** What the first field starts with. */
  wish: string;
  /** The conversation runs a turn. */
  busy: boolean;
  /** As the conversation has them. */
  mode: AgentMode;
  model: string;
  /** Have the agent make a proposal. */
  onAsk: (wish: string) => Promise<void>;
  onStart: (start: GoalStart) => Promise<void>;
  onStop: () => Promise<void>;
  /** It is reached, or given up. */
  onClose: (reached: boolean) => Promise<void>;
  onCollapse: () => void;
}

export function GoalPanel(props: GoalPanelProps): JSX.Element {
  const { state, onStart, onCollapse } = props;
  const { goal, error } = state;
  /** The user writes the spec, instead of what else there would be. */
  const [writing, setWriting] = useState(false);
  /** The user is done with one that was reached. */
  const [anew, setAnew] = useState(false);
  const start = async (params: GoalStart): Promise<void> => {
    await onStart(params);
    setWriting(false);
    setAnew(false);
  };
  const current = anew ? null : goal;

  function body(): ReactNode {
    if (current === undefined) return error === null && <p className="gl-note">{t('Loading…')}</p>;
    if (current?.state === 'running') return <Running goal={current} onStop={props.onStop} />;
    if (writing || (current?.state === 'draft' && current.spec))
      return (
        <SpecForm
          {...props}
          goal={current}
          onStart={start}
          onCancel={writing ? () => setWriting(false) : undefined}
        />
      );
    if (!current || current.state === 'draft')
      return <WishForm {...props} asked={current !== null} onWrite={() => setWriting(true)} />;
    return (
      <Ended
        // What was typed belongs to how it stood then.
        key={current.turns}
        {...props}
        goal={current}
        onStart={start}
        onChange={() => setWriting(true)}
        onNew={() => setAnew(true)}
      />
    );
  }

  return (
    <aside className="inspector goal-panel" aria-label={t('Goal')} data-testid="goal-panel">
      <div className="inspector-head">
        <span className="inspector-title">{t('Goal')}</span>
        <button
          type="button"
          className="rail-btn"
          aria-label={t('Collapse the goal')}
          title={t('Collapse')}
          onClick={onCollapse}
        >
          ›
        </button>
      </div>
      {error && (
        <p className="ch-error" role="alert">
          {t('Could not read the goal: {error}', { error })}
        </p>
      )}
      {body()}
    </aside>
  );
}

function WishForm({
  wish,
  busy,
  asked,
  onAsk,
  onClose,
  onWrite,
}: Pick<GoalPanelProps, 'wish' | 'busy' | 'onAsk' | 'onClose'> & {
  /** The agent knows that it is to make a proposal. */
  asked: boolean;
  onWrite: () => void;
}): JSX.Element {
  const [text, setText] = useState(wish);
  return (
    <>
      <p className="gl-note" role="status">
        {!asked
          ? t(
              'Say what you want to reach. The agent proposes what counts as reached; you change it, set a budget and start. Then it works turn after turn until it is done or the budget is used up.',
            )
          : busy
            ? t('The agent is working out a proposal. It only reads for this.')
            : t(
                'There is no proposal yet. Answer the agent in the conversation, or write it yourself.',
              )}
      </p>
      {!(asked && busy) && (
        <ActionForm
          label={t('Goal')}
          submit={t('Ask for a proposal')}
          working={t('Sending…')}
          disabled={!text.trim() || busy}
          action={() => onAsk(text.trim())}
        >
          <label>
            {t('What do you want to reach?')}
            <textarea
              rows={5}
              value={text}
              maxLength={GOAL_LIMITS.note}
              onChange={(e) => setText(e.target.value)}
            />
          </label>
        </ActionForm>
      )}
      <div className="ch-actions gl-more">
        <button type="button" className="ch-link" onClick={onWrite}>
          {t('Write it myself')}
        </button>
        {asked && (
          <Act run={() => onClose(false)} className="ch-link">
            {t('No goal after all')}
          </Act>
        )}
      </div>
    </>
  );
}

function SpecForm({
  goal,
  mode,
  model,
  onStart,
  onClose,
  onCancel,
}: Pick<GoalPanelProps, 'mode' | 'model' | 'onStart' | 'onClose'> & {
  goal: Goal | null;
  /** Back to what was there. Absent for a proposal, which has nothing before it. */
  onCancel?: () => void;
}): JSX.Element {
  const [base, setBase] = useState(goal?.spec);
  const [draft, setDraft] = useState(() => draftOf(goal?.spec));
  const limits = useLimits(goal, mode);
  const proposed = goal?.state === 'draft' ? goal.spec : undefined;
  const take = (): void => {
    setBase(proposed);
    setDraft(draftOf(proposed));
  };
  const other = proposed && !sameSpec(proposed, base);
  // Nothing of the user's is lost, so the newer one simply takes its place.
  if (other && sameSpec(specFrom(draft) ?? undefined, base)) take();
  const spec = specFrom(draft);
  const set = (patch: Partial<GoalDraft>): void => setDraft((now) => ({ ...now, ...patch }));
  return (
    <>
      <p className="gl-note">{t('The agent works towards exactly this. Change what you like.')}</p>
      {other && (
        <p className="ch-note warn" role="status">
          {t('The agent has made another proposal.')}{' '}
          <button type="button" className="ch-link" onClick={take}>
            {t('Replace mine with it')}
          </button>
        </p>
      )}
      <ActionForm
        label={t('Goal')}
        submit={goal && goal.turns > 0 ? t('Go on') : t('Start')}
        working={t('Starting…')}
        disabled={!spec || limits.tokens === null}
        action={() => onStart({ spec: spec!, tokens: limits.tokens!, mode: limits.mode })}
        onClose={onCancel}
      >
        <label>
          {t('What is to be reached')}
          <textarea
            rows={4}
            value={draft.objective}
            maxLength={GOAL_LIMITS.objective}
            onChange={(e) => set({ objective: e.target.value })}
          />
        </label>
        <div className="gl-points" role="group" aria-label={t('It is reached when')}>
          <span aria-hidden="true">{t('It is reached when')}</span>
          {draft.criteria.map((text, at) => (
            <div key={at} className="gl-point">
              <textarea
                rows={2}
                aria-label={t('Point {number}', { number: at + 1 })}
                value={text}
                maxLength={GOAL_LIMITS.criterion}
                onChange={(e) =>
                  set({ criteria: draft.criteria.map((of, i) => (i === at ? e.target.value : of)) })
                }
              />
              {draft.criteria.length > 1 && (
                <button
                  type="button"
                  className="ch-btn"
                  aria-label={t('Remove point {number}', { number: at + 1 })}
                  onClick={() => set({ criteria: draft.criteria.filter((_, i) => i !== at) })}
                >
                  ×
                </button>
              )}
            </div>
          ))}
          {canAdd(draft) && (
            <button
              type="button"
              className="ch-link"
              onClick={() => set({ criteria: [...draft.criteria, ''] })}
            >
              {t('Add a point')}
            </button>
          )}
        </div>
        <label>
          {t('Not part of it, or to be left as it is')}
          <textarea
            rows={2}
            value={draft.bounds}
            placeholder={t('Optional')}
            maxLength={GOAL_LIMITS.bounds}
            onChange={(e) => set({ bounds: e.target.value })}
          />
        </label>
        <LimitFields {...limits} model={model} />
      </ActionForm>
      {!onCancel && (
        <Act run={() => onClose(false)} className="ch-link">
          {t('Discard the proposal')}
        </Act>
      )}
    </>
  );
}

function Running({ goal, onStop }: { goal: Goal; onStop: () => Promise<void> }): JSX.Element {
  return (
    <>
      <p className="gl-headline" role="status">
        <span className="spinner" /> {t(headline(goal))}
      </p>
      <Meter goal={goal} />
      <div className="ch-actions">
        <Act run={onStop} className="ch-btn">
          {t('Stop')}
        </Act>
      </div>
      <Spec spec={goal.spec} />
    </>
  );
}

function Ended({
  goal,
  mode,
  model,
  onStart,
  onClose,
  onChange,
  onNew,
}: Pick<GoalPanelProps, 'mode' | 'model' | 'onStart' | 'onClose'> & {
  goal: Goal;
  onChange: () => void;
  onNew: () => void;
}): JSX.Element {
  const { state, stopped, report, spec } = goal;
  const [note, setNote] = useState('');
  const [goingOn, setGoingOn] = useState(state !== 'reported');
  const limits = useLimits(goal, mode);
  const over = state === 'reached';
  return (
    <>
      <p className="gl-headline" role="status">
        {t(headline(goal))}
      </p>
      {stopped?.message && (
        <p className="ch-note error" role="alert">
          {stopped.message}
        </p>
      )}
      {report && (
        <div className="gl-report">
          <MessageContent text={report.summary} />
        </div>
      )}
      <Meter goal={goal} />
      <Spec spec={spec} report={state === 'blocked' ? undefined : report} />
      {state === 'reported' && (
        <>
          <p className="gl-note">
            {t('The agent checked this itself. Look at the changes before you agree.')}
          </p>
          <div className="ch-actions">
            <Act run={() => onClose(true)} className="ch-btn primary">
              {t('It is reached')}
            </Act>
            {!goingOn && (
              <button type="button" className="ch-btn" onClick={() => setGoingOn(true)}>
                {t('Not yet…')}
              </button>
            )}
          </div>
        </>
      )}
      {!over && goingOn && (
        <ActionForm
          label={t('Go on')}
          submit={t('Go on')}
          working={t('Starting…')}
          disabled={!spec || limits.tokens === null}
          action={() =>
            onStart({
              ...{ spec: spec!, tokens: limits.tokens!, mode: limits.mode },
              ...(note.trim() && { note: note.trim() }),
            })
          }
        >
          <label>
            {t('What the agent should know')}
            <textarea
              rows={3}
              value={note}
              placeholder={state === 'blocked' ? undefined : t('Optional')}
              maxLength={GOAL_LIMITS.note}
              onChange={(e) => setNote(e.target.value)}
            />
          </label>
          <LimitFields {...limits} model={model} />
        </ActionForm>
      )}
      <div className="ch-actions gl-more">
        {over ? (
          <button type="button" className="ch-btn" onClick={onNew}>
            {t('New goal')}
          </button>
        ) : (
          <>
            <button type="button" className="ch-link" onClick={onChange}>
              {t('Change the goal')}
            </button>
            <Act run={() => onClose(false)} className="ch-link">
              {t('Give it up')}
            </Act>
          </>
        )}
      </div>
    </>
  );
}

/** How much, and what it may do without asking. Both are the user's to say, each time. */
function useLimits(goal: Goal | null, mode: AgentMode) {
  const before = goal?.input?.mode as AgentMode | undefined;
  const [chosen, setMode] = useState<AgentMode>(before ?? (mode === 'plan' ? 'default' : mode));
  const [text, setText] = useState(String(DEFAULT_TOKENS));
  return { mode: chosen, setMode, text, setText, tokens: tokensFrom(text) };
}

function LimitFields({
  mode,
  setMode,
  text,
  setText,
  tokens,
  model,
}: ReturnType<typeof useLimits> & { model: string }): JSX.Element {
  const id = useId();
  const options = modeOptions().filter(({ value }) => value !== 'plan');
  const most = tokens === null ? null : mostYuan(tokens, model);
  return (
    <>
      <label>
        {t('Permission mode')}
        <select
          value={mode}
          aria-describedby={`${id}-mode`}
          onChange={(e) => setMode(e.target.value as AgentMode)}
        >
          {options.map(({ value, label }) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <p className={'ch-note' + (mode === 'bypassPermissions' ? ' warn' : '')} id={`${id}-mode`}>
        {options.find(({ value }) => value === mode)?.description}
        {mode === 'default' && ` ${t('Until you answer, the goal waits.')}`}
      </p>
      <label>
        {t('Budget in tokens')}
        <input
          inputMode="numeric"
          value={text}
          aria-describedby={`${id}-tokens`}
          onChange={(e) => setText(e.target.value)}
        />
      </label>
      <p className="ch-note" id={`${id}-tokens`}>
        {tokens === null
          ? t('A whole number above 0.')
          : most === null
            ? t('{tokens} tokens with {model}, sent and received, sub-agents included.', {
                ...{ tokens: tokens.toLocaleString(), model },
              })
            : t(
                '{tokens} tokens with {model}, sent and received, sub-agents included: {cost} at most, and usually far less, as most of it is read again from the cache.',
                { tokens: tokens.toLocaleString(), model, cost: yuan(most) },
              )}
      </p>
    </>
  );
}

function Meter({ goal: { used, budget, turns, input } }: { goal: Goal }): JSX.Element {
  const share = budget > 0 ? Math.min(1, used / budget) : 0;
  return (
    <div className="gl-meter">
      <div
        className="progress"
        role="meter"
        aria-label={t('Budget used')}
        aria-valuemin={0}
        aria-valuemax={budget}
        aria-valuenow={Math.min(used, budget)}
      >
        <div className="fill" style={{ width: `${share * 100}%` }} />
      </div>
      <p className="ch-note">
        {t('{used} of {budget} tokens · turns: {turns}', {
          ...{ used: used.toLocaleString(), budget: budget.toLocaleString(), turns },
        })}
        {input?.mode && ` · ${modeLabel(input.mode)}`}
      </p>
    </div>
  );
}

function Spec({ spec, report }: { spec?: GoalSpec; report?: GoalReport }): JSX.Element | null {
  if (!spec) return null;
  return (
    <div className="gl-spec">
      <h5>{t('What is to be reached')}</h5>
      <p>{spec.objective}</p>
      <h5>{t('It is reached when')}</h5>
      <ol>
        {spec.criteria.map((text, at) => {
          const check = report?.checks[at];
          return (
            <li key={at}>
              {text}
              {check && (
                <p className={'ch-note' + (check.met ? '' : ' warn')}>
                  {check.met ? '✓' : `○ ${t('Open')}`} {check.evidence}
                </p>
              )}
            </li>
          );
        })}
      </ol>
      {spec.bounds && (
        <>
          <h5>{t('Not part of it, or to be left as it is')}</h5>
          <p>{spec.bounds}</p>
        </>
      )}
    </div>
  );
}

/** A button that runs once per click, and says why it did not work. */
function Act({
  run,
  className,
  children,
}: {
  run: () => Promise<void>;
  className: string;
  children: ReactNode;
}): JSX.Element {
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <>
      <button
        type="button"
        className={className}
        disabled={running}
        onClick={() => {
          setRunning(true);
          setError(null);
          run()
            .catch((cause) => setError(tKnown(reasonOf(cause))))
            .finally(() => setRunning(false));
        }}
      >
        {children}
      </button>
      {error && (
        <span className="ch-note error" role="alert">
          {error}
        </span>
      )}
    </>
  );
}
