import { MODEL_CATALOG, modelParameters } from '@deepcode/core/dist/providers/catalog.js';
// Chat presentation over one conversation in the session store. The conversation
// outlives this component: it keeps running, and keeps its transcript, draft and
// pending requests, while another one is on screen.
// The timeline stays mounted across settings navigation. Tool details are
// disclosed on demand; pending interactions stay above the composer so they
// remain reachable even when the user is reading older messages. A stop request
// only enters Cancelling; the host's terminal event unlocks the conversation.

import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import {
  DEFAULT_KEYBINDINGS,
  VimState,
  type KeyBinding,
  type VimMode,
} from '@deepcode/core/dist/keybindings/vim.js';
import { contextWindowFor } from '@deepcode/core/dist/providers/model-metadata.js';
import type { WorkspaceRecord } from '@deepcode/protocol';
import { getWorkspaceDiff } from '../lib/protocol-agent.js';
import { IconBranch } from '../components/icons.js';
import { Dropdown, type DropdownOption } from '../components/Dropdown.js';
import { Pill } from '../components/Pill.js';
import { PlusMenu } from '../components/PlusMenu.js';
import { SlashPalette } from '../components/SlashPalette.js';
import {
  EFFORTS,
  MODES,
  filterCommands,
  formatWorkspaceDiff,
  helpText as slashHelpText,
  parseSlash,
  type AgentMode,
  type Effort,
  type SlashAction,
  type SlashCommand,
} from '../lib/slash-commands.js';
import { ApprovalPrompt, QuestionPrompt } from '../components/InteractionPrompt.js';
import { MessageContent } from '../components/MessageContent.js';
import { MessageQueue } from '../components/MessageQueue.js';
import { ToolCard } from '../components/ToolCard.js';
import { ToolBody } from '../components/ToolBody.js';
import { presentToolCall } from '@deepcode/core/dist/tools/presentation.js';
import { projectName } from '../lib/project.js';
import { registerShortcut } from '../lib/keyboard.js';
import { useVoice } from '../lib/use-voice.js';
import { insertTranscript } from '../lib/voice.js';
import { conversationActivity, currentInteraction } from '../lib/conversation.js';
import type { SessionStore } from '../lib/session-store.js';
import { useConversation } from '../lib/use-sessions.js';
import { isUsable, workspaceNotice } from '../lib/workspaces.js';
import { lastAssistantIndex, type Msg } from '../lib/repl-stream.js';
import {
  credentialStatus,
  loadKeybindings,
  loadSettingsFile,
  pickFile,
  saveSettingsFile,
  type CredentialStatus,
} from '../lib/tauri-api.js';
import type { ScreenName } from '../types/screens.js';

interface ReplScreenProps {
  store: SessionStore;
  /** The conversation to show. The parent remounts (via key) to show another. */
  conversationKey: string;
  projectPath: string;
  /** Set when the conversation runs in a workspace. */
  workspace?: WorkspaceRecord;
  /** Put the cursor in the composer on arrival. */
  focusComposer?: boolean;
  /** Route to a settings-family screen — `/settings`, `/mcp`, `/about`, … */
  onNavigate: (screen: ScreenName) => void;
  /** Leave this conversation for an empty one. */
  onClear: () => void;
  /** Open a file (from a tool card's "preview" affordance) in the file panel. */
  onOpenFile?: (path: string) => void;
}

// ─── Types ────────────────────────────────────────────────────────────

// Effort / AgentMode and their value lists live with the slash commands that
// validate them, so the palette and the dropdowns can't drift apart.

function effortOptions(model: string): DropdownOption<Effort>[] {
  return (['low', 'medium', 'high', 'xhigh', 'max'] as Effort[]).map((value) => {
    const { maxTokens } = modelParameters(model, value);
    return {
      value,
      label: value === 'xhigh' ? 'Extra High' : value[0]!.toUpperCase() + value.slice(1),
      meta: `${(maxTokens / 1000).toFixed(1)}k`,
      description: `Preset output budget: ${maxTokens} tokens. Custom profiles may override it.`,
    };
  });
}

const MODEL_OPTIONS: DropdownOption<string>[] = MODEL_CATALOG.map((model) => ({
  value: model.id,
  label: model.id,
  meta: `${Math.round(model.contextWindow / 1000)}k`,
  description: `${model.provider} · ${model.reasoning ? 'Reasoning' : 'General'}`,
}));

/** Says which models have no stored key. One from the environment may still work. */
export function modelOptions(status: CredentialStatus | null): DropdownOption<string>[] {
  if (!status) return MODEL_OPTIONS;
  const stored = new Set([...status.providers, ...(status.hasKey ? ['deepseek'] : [])]);
  return MODEL_CATALOG.map(({ provider }, index) =>
    stored.has(provider)
      ? MODEL_OPTIONS[index]!
      : {
          ...MODEL_OPTIONS[index]!,
          description: `${MODEL_OPTIONS[index]!.description} · No stored key (Settings → Models)`,
        },
  );
}

const MODE_OPTIONS: DropdownOption<AgentMode>[] = [
  {
    value: 'default',
    label: 'Default',
    meta: '●',
    description: 'Ask before every tool call that needs approval.',
  },
  {
    value: 'acceptEdits',
    label: 'Accept edits',
    meta: '✎',
    description: 'Auto-approve Edit/Write; still ask for Bash and dangerous tools.',
  },
  {
    value: 'plan',
    label: 'Plan mode',
    meta: '◐',
    description: 'Read-only — write tools blocked. Use for exploring.',
  },
  {
    value: 'auto',
    label: 'Auto',
    meta: '◈',
    description: 'Classify each tool call and apply the configured automatic policy.',
  },
  {
    value: 'dontAsk',
    label: "Don't ask",
    meta: '↯',
    description: 'Deny calls that require approval. Existing allow rules still apply.',
  },
  {
    value: 'bypassPermissions',
    label: 'Bypass',
    meta: '⚡',
    description: 'Skip approval prompts. Sandbox, file contract and hook restrictions still apply.',
  },
];

// ─── Component ────────────────────────────────────────────────────────

export function ReplScreen({
  store,
  conversationKey: key,
  projectPath,
  workspace,
  focusComposer = false,
  onNavigate,
  onClear,
  onOpenFile,
}: ReplScreenProps): JSX.Element {
  const conversation = useConversation(store, key);
  const { messages, busy, cancelling, activeTurnId, usage, costYuan, model, mode, effort } =
    conversation;
  const interaction = currentInteraction(conversation);
  const interactionBusy = interaction?.responding ?? false;
  const input = conversation.draft;
  const setInput = useCallback((draft: string) => store.edit(key, { draft }), [store, key]);
  // Slash palette: derived list + which row the arrow keys are on.
  const [slashIndex, setSlashIndex] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [vimEnabled, setVimEnabled] = useState(false);
  const [vimMode, setVimMode] = useState<VimMode>('INSERT');
  const vimStateRef = useRef<VimState | null>(null);
  const bindingsRef = useRef<KeyBinding[]>(DEFAULT_KEYBINDINGS);
  const listRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const followOutput = useRef(true);
  const [awayFromBottom, setAwayFromBottom] = useState(false);

  useEffect(() => {
    if (focusComposer) composerRef.current?.focus();
  }, [focusComposer]);

  const [credentials, setCredentials] = useState<CredentialStatus | null>(null);
  useEffect(() => {
    // Only for the hint in the model list, so without it there is no hint.
    credentialStatus().then(setCredentials, () => undefined);
  }, []);

  // ── Voice input (🎙) — record + transcribe locally, splice into the composer ──
  const handleTranscript = useCallback(
    (text: string) => {
      const ta = composerRef.current;
      if (!ta) {
        // Finished after its conversation left the screen: the words belong there.
        const draft = store.getState().conversations[key]?.draft ?? '';
        setInput(insertTranscript(draft, draft.length, text).value);
        return;
      }
      const { value, caret } = insertTranscript(ta.value, ta.selectionStart, text);
      setInput(value);
      ta.focus();
      requestAnimationFrame(() => {
        try {
          ta.setSelectionRange(caret, caret);
        } catch {
          /* element gone */
        }
      });
    },
    [store, key, setInput],
  );
  const voice = useVoice(handleTranscript);

  // ── Load settings + keybindings on mount ──
  useEffect(() => {
    void (async () => {
      try {
        const s = (await loadSettingsFile()) as {
          effortLevel?: string;
          model?: string;
          permissions?: { defaultMode?: string };
        };
        const defaultMode = s.permissions?.defaultMode;
        store.configure(key, {
          ...((EFFORTS as string[]).includes(s.effortLevel ?? '')
            ? { effort: s.effortLevel as Effort }
            : {}),
          ...(s.model ? { model: s.model } : {}),
          ...((MODES as string[]).includes(defaultMode ?? '')
            ? { mode: defaultMode as AgentMode }
            : {}),
        });
      } catch {
        /* defaults */
      }
      try {
        const kb = await loadKeybindings();
        bindingsRef.current = [...DEFAULT_KEYBINDINGS, ...(kb.bindings ?? [])];
        if (kb.vim) {
          setVimEnabled(true);
          vimStateRef.current = new VimState();
          setVimMode(vimStateRef.current.mode);
        }
      } catch {
        /* defaults */
      }
    })();
  }, [store, key]);

  useEffect(() => {
    if (followOutput.current) listRef.current?.scrollTo({ top: listRef.current.scrollHeight });
    // A request takes its room from the transcript, so follow that as well.
  }, [messages, interaction?.requestId]);

  useEffect(
    () =>
      registerShortcut('meta+.', () => {
        void store.stop(key);
      }),
    [store, key],
  );

  // ── Effort persist ──
  async function handleEffortChange(next: Effort): Promise<void> {
    store.edit(key, { effort: next });
    try {
      const cur = (await loadSettingsFile()) as Record<string, unknown>;
      await saveSettingsFile({ ...cur, effortLevel: next });
    } catch (err) {
      console.warn('persist effort:', err);
    }
  }

  // ── Vim ──
  function chordFromEvent(e: React.KeyboardEvent<HTMLTextAreaElement>): string {
    const parts: string[] = [];
    if (e.ctrlKey) parts.push('ctrl');
    if (e.shiftKey) parts.push('shift');
    if (e.altKey) parts.push('alt');
    if (e.metaKey) parts.push('meta');
    let key = e.key;
    if (key === 'Escape') key = 'esc';
    else if (key.length === 1) key = key.toLowerCase();
    parts.push(key);
    return parts.join('+');
  }
  function applyAction(action: string): void {
    const ta = composerRef.current;
    if (!ta) return;
    switch (action) {
      case 'cursor-line-start':
      case 'cursor-buffer-start':
        ta.setSelectionRange(0, 0);
        break;
      case 'cursor-line-end':
      case 'cursor-buffer-end':
        ta.setSelectionRange(ta.value.length, ta.value.length);
        break;
      case 'kill-line':
      case 'kill-to-end': {
        const cur = ta.selectionStart;
        if (vimStateRef.current) vimStateRef.current.yanked = ta.value.slice(cur);
        setInput(ta.value.slice(0, cur));
        break;
      }
      case 'kill-to-start': {
        const cur = ta.selectionStart;
        if (vimStateRef.current) vimStateRef.current.yanked = ta.value.slice(0, cur);
        setInput(ta.value.slice(cur));
        break;
      }
      case 'yank-line':
        if (vimStateRef.current) vimStateRef.current.yanked = ta.value;
        break;
      case 'paste-after': {
        const cur = ta.selectionStart;
        const y = vimStateRef.current?.yanked ?? '';
        setInput(ta.value.slice(0, cur) + y + ta.value.slice(cur));
        break;
      }
    }
  }
  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>): void {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    // The palette owns the arrow keys, Tab and Escape while it is open —
    // before vim bindings, which would otherwise swallow them.
    if (slashMatches.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSlashIndex((i) => (i + 1) % slashMatches.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSlashIndex((i) => (i - 1 + slashMatches.length) % slashMatches.length);
        return;
      }
      if (
        e.key === 'Tab' ||
        (e.key === 'Enter' && !e.shiftKey && input.trim() !== slashMatches[slashActive]?.name)
      ) {
        e.preventDefault();
        completeSlash(slashMatches[slashActive]!);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setSlashDismissed(true);
        return;
      }
    }

    // Enter submits when vim is off; in vim INSERT mode also submits.
    if (e.key === 'Enter' && !e.shiftKey) {
      if (!vimEnabled || vimStateRef.current?.mode === 'INSERT') {
        e.preventDefault();
        void handleSubmit(e as unknown as React.FormEvent);
        return;
      }
    }
    if (!vimEnabled || !vimStateRef.current) return;
    const chord = chordFromEvent(e);
    const before = vimStateRef.current.mode;
    const action = vimStateRef.current.feed(chord, bindingsRef.current);
    const after = vimStateRef.current.mode;
    if (action) {
      e.preventDefault();
      applyAction(action);
    } else if (before === 'NORMAL') {
      if (
        e.key !== 'ArrowLeft' &&
        e.key !== 'ArrowRight' &&
        e.key !== 'ArrowUp' &&
        e.key !== 'ArrowDown' &&
        e.key !== 'Backspace'
      ) {
        e.preventDefault();
      }
    }
    if (after !== before) setVimMode(after);
  }

  // ── Slash commands ──

  function say(text: string, level?: 'error'): void {
    store.note(key, text, level);
  }

  async function runSlash(action: SlashAction): Promise<void> {
    switch (action.kind) {
      case 'help':
        say(slashHelpText());
        return;
      case 'clear':
        onClear();
        return;
      case 'set-model':
        store.edit(key, { model: action.value });
        say(`Model → ${action.value}`);
        return;
      case 'set-mode':
        store.edit(key, { mode: action.value });
        say(`Mode → ${action.value}`);
        return;
      case 'set-effort':
        await handleEffortChange(action.value);
        say(`Effort → ${action.value}`);
        return;
      case 'cost': {
        const total = usage.inputTokens + usage.outputTokens;
        say(
          `Spend this conversation: ${costYuan === null ? 'unavailable' : `¥${costYuan.toFixed(4)}`}\n` +
            `Tokens: ${usage.inputTokens.toLocaleString()} in · ` +
            `${usage.outputTokens.toLocaleString()} out · ${total.toLocaleString()} total`,
        );
        return;
      }
      case 'context': {
        const window = contextWindowFor(model);
        const used = usage.inputTokens + usage.outputTokens;
        const pct = window > 0 ? Math.round((used / window) * 100) : 0;
        say(
          `Context: ${used.toLocaleString()} / ${window.toLocaleString()} tokens (${pct}%)\n` +
            `Model: ${model}`,
        );
        return;
      }
      case 'diff':
        try {
          const result = await getWorkspaceDiff(conversation.threadId);
          say(formatWorkspaceDiff(result));
        } catch (err) {
          say(`Could not read the working tree: ${(err as Error).message ?? err}`, 'error');
        }
        return;
      case 'navigate':
        onNavigate(action.screen);
        return;
      case 'error':
        say(action.message, 'error');
        return;
    }
  }

  function completeSlash(command: SlashCommand): void {
    setInput(command.args ? `${command.name} ` : command.name);
    setSlashIndex(0);
    // A command taking arguments stays open for typing; one that doesn't is
    // ready to send, so get the palette out of the way.
    if (!command.args) setSlashDismissed(true);
    composerRef.current?.focus();
  }

  // ── Send ──
  async function handleSubmit(e: React.FormEvent): Promise<void> {
    e.preventDefault();
    const text = input.trim();
    if (!text || unavailable) return;
    setSlashDismissed(false);
    setSlashIndex(0);

    // Slash commands run here, not in the model. Echo the command so the
    // transcript shows what was asked for — except /clear, which leaves this
    // transcript for a new one.
    const command = parseSlash(text);
    if (command && controlsLocked && command.kind.startsWith('set-')) {
      say(`${text.split(' ')[0]} works once this turn has ended.`, 'error');
      return;
    }
    if (command) {
      setInput('');
      if (command.kind !== 'clear') store.echo(key, text);
      await runSlash(command);
      return;
    }
    followOutput.current = true;
    setAwayFromBottom(false);
    await store.submit(key, text);
  }

  // A workspace whose folder is gone has nowhere to run a turn.
  const unavailable = workspace !== undefined && !isUsable(workspace);
  // Lock all the toolbar controls (mode / model / effort) once a turn
  // is in flight or pending approval — changing them mid-turn would
  // contradict the system prompt already sent.
  const controlsLocked = busy || interaction !== null || unavailable;

  // Writing goes on meanwhile: what is sent then waits for the turn to end.
  const waits = busy || interaction !== null;

  const slashMatches = slashDismissed || unavailable ? [] : filterCommands(input);
  const slashActive = Math.min(slashIndex, Math.max(0, slashMatches.length - 1));

  // Only the last assistant turn is "active" — its cursor blinks while the rest
  // stay static. Guards against a second cursor if a turn was left streaming.
  const activeAssistantIdx = lastAssistantIndex(messages);

  // ── Context bar fill ──
  const contextWindow = contextWindowFor(model);
  const usedTokens = usage.inputTokens + usage.outputTokens;
  const fillPct = Math.min(100, (usedTokens / contextWindow) * 100);

  const notice = workspace && workspaceNotice(workspace);
  const modeLabel = MODE_OPTIONS.find((option) => option.value === mode)?.label ?? mode;

  return (
    <>
      <div className="chat-header">
        <span className="crumb">
          <b>{projectName(projectPath)}</b>
          {' · '}
          <span title={projectPath} className="muted">
            {abbreviatePath(projectPath)}
          </span>
        </span>
        <div className="right">
          {workspace && (
            <span className="branch-chip" title={`Workspace ${workspace.name}`}>
              <IconBranch />
              {workspace.branch}
            </span>
          )}
          <Pill>{modeLabel}</Pill>
          <span className={`activity-status ${busy ? 'active' : ''}`} role="status">
            {conversationActivity(conversation)}
          </span>
        </div>
      </div>
      {notice && (
        <p className={`workspace-notice ${notice.tone}`} role="status">
          {notice.text}
        </p>
      )}

      <div
        className="chat-stream"
        ref={listRef}
        role="region"
        aria-label="Conversation"
        onScroll={() => {
          const el = listRef.current;
          if (!el) return;
          followOutput.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
          setAwayFromBottom(!followOutput.current);
        }}
      >
        {messages.length === 0 && (
          <div className="chat-welcome">
            <div className="welcome-eyebrow">DEEPCODE · {projectName(projectPath)}</div>
            <h1>What are we building?</h1>
            <p>
              Explore your project, make a change, or trace a problem.
              <br />
              Review tool requests as the work progresses.
            </p>
            <div className="welcome-actions">
              {['Explain this codebase', 'Find and fix a bug', 'Review my changes'].map(
                (prompt) => (
                  <button
                    type="button"
                    key={prompt}
                    onClick={() => {
                      setInput(prompt);
                      composerRef.current?.focus();
                    }}
                  >
                    {prompt}
                    <span aria-hidden="true">↗</span>
                  </button>
                ),
              )}
            </div>
          </div>
        )}
        {messages.map((m, i) => renderMessage(m, i, i === activeAssistantIdx, onOpenFile))}

        {busy && conversation.partial && (
          <p className="turn-joined">
            This turn was already running when the session was opened. What it did before that
            appears when it ends.
          </p>
        )}
        {busy && !interaction && (
          <div className="turn-progress">
            <span className="spinner" />
            {cancelling ? 'Stopping the current turn…' : 'Working on your request…'}
          </div>
        )}
      </div>

      <div className="composer">
        {awayFromBottom && (
          <button
            type="button"
            className="jump-latest"
            onClick={() => {
              followOutput.current = true;
              setAwayFromBottom(false);
              listRef.current?.scrollTo({ top: listRef.current.scrollHeight });
            }}
          >
            ↓ Latest activity
          </button>
        )}
        {interaction?.kind === 'approval' && (
          <ApprovalPrompt
            key={interaction.requestId}
            label="Tool approval"
            toolName={interaction.toolName}
            reason={interaction.reason}
            rule={interaction.rule}
            disabled={interactionBusy || cancelling}
            error={interaction.error}
            status={
              cancelling
                ? 'Cancelling…'
                : interactionBusy
                  ? 'Sending decision…'
                  : 'Waiting for your decision'
            }
            onDecide={(decision) => void store.approve(key, interaction.requestId, decision)}
          />
        )}
        {interaction?.kind === 'question' && (
          <QuestionPrompt
            key={interaction.requestId}
            label="Agent question"
            question={interaction.question}
            options={interaction.options}
            multiSelect={interaction.multiSelect}
            choices={interaction.choices}
            answer={interaction.answer}
            disabled={interactionBusy || cancelling}
            error={interaction.error}
            onEdit={(patch) => store.editAnswer(key, interaction.requestId, patch)}
            onAnswer={(answer) => void store.answer(key, interaction.requestId, answer)}
          />
        )}
        <MessageQueue
          queue={conversation.queue}
          paused={conversation.queuePaused}
          busy={busy}
          disabled={unavailable}
          onResume={() => store.resumeQueue(key)}
          onEdit={(id) => {
            store.unqueue(key, id, { edit: true });
            composerRef.current?.focus();
          }}
          onRemove={(id) => store.unqueue(key, id)}
        />
        <form onSubmit={handleSubmit}>
          <div className="box">
            <SlashPalette
              commands={slashMatches}
              activeIndex={slashActive}
              onPick={completeSlash}
              onHover={setSlashIndex}
            />
            <textarea
              ref={composerRef}
              aria-label="Message DeepCode"
              value={input}
              onChange={(e) => {
                setInput(e.target.value);
                // Re-open the palette when the user edits back into a command.
                setSlashDismissed(false);
                setSlashIndex(0);
              }}
              onKeyDown={handleKeyDown}
              placeholder={
                unavailable
                  ? 'This workspace is not available'
                  : interaction?.kind === 'question'
                    ? 'Answer above. A message typed here is sent after this turn…'
                    : interaction
                      ? 'Decide above. A message typed here is sent after this turn…'
                      : busy
                        ? 'Write the next message. It is sent after this turn…'
                        : 'Ask about your code, or / for commands…'
              }
              disabled={unavailable}
              rows={Math.min(6, Math.max(1, input.split('\n').length))}
            />
            <div className="toolbar">
              <PlusMenu
                disabled={unavailable}
                items={[
                  {
                    icon: '📎',
                    label: 'Attach file',
                    description: 'Insert @<path> for the agent to read',
                    onClick: async () => {
                      const filePath = await pickFile({ defaultPath: projectPath });
                      if (!filePath) return;
                      const ta = composerRef.current;
                      if (!ta) return;
                      const ref = `@${filePath}`;
                      const cursor = ta.selectionStart;
                      const before = ta.value.slice(0, cursor);
                      const after = ta.value.slice(cursor);
                      const prefix = before.length === 0 || before.endsWith(' ') ? '' : ' ';
                      const suffix = after.startsWith(' ') || after.length === 0 ? ' ' : ' ';
                      setInput(before + prefix + ref + suffix + after);
                      ta.focus();
                    },
                  },
                  {
                    icon: '/',
                    label: 'Slash command',
                    description: 'Browse available commands',
                    onClick: () => {
                      const ta = composerRef.current;
                      if (!ta) return;
                      if (!input.startsWith('/')) setInput('/' + input);
                      ta.focus();
                    },
                  },
                ]}
              />

              <button
                type="button"
                className={
                  'mic-btn' +
                  (voice.state === 'recording'
                    ? ' recording'
                    : voice.state === 'transcribing'
                      ? ' transcribing'
                      : '')
                }
                disabled={
                  unavailable || voice.available === false || voice.state === 'transcribing'
                }
                title={
                  voice.available === false
                    ? 'Voice not set up — ' + (voice.problems[0] ?? 'see docs/VOICE_INPUT.md')
                    : voice.state === 'recording'
                      ? 'Stop & transcribe'
                      : voice.state === 'transcribing'
                        ? 'Transcribing…'
                        : 'Dictate with local whisper.cpp'
                }
                onClick={() => voice.toggle()}
              >
                {voice.state === 'recording' ? '⏹' : voice.state === 'transcribing' ? '…' : '🎙'}
              </button>
              {voice.error && (
                <span className="voice-error" title={voice.error}>
                  ⚠ voice
                </span>
              )}

              <Dropdown<typeof mode>
                value={mode}
                onChange={(next) => store.edit(key, { mode: next })}
                disabled={controlsLocked}
                triggerClass={
                  'mode-badge ' +
                  (mode === 'bypassPermissions' ? 'bypass' : mode === 'plan' ? 'plan' : 'default')
                }
                renderTrigger={(opt) => (
                  <span>
                    {opt.meta} {opt.label}
                  </span>
                )}
                title="Mode controls how tool calls are approved"
                panelWidth={300}
                options={MODE_OPTIONS}
              />

              {vimEnabled && (
                <span
                  className={
                    'vim-chip ' +
                    (vimMode === 'NORMAL' ? 'normal' : vimMode === 'VISUAL' ? 'visual' : '')
                  }
                  title="Vim mode is on"
                >
                  -- {vimMode} --
                </span>
              )}
              <span className="spacer" />

              <Dropdown<typeof model>
                value={model}
                onChange={(next) => store.edit(key, { model: next })}
                disabled={controlsLocked}
                dot
                title="Model"
                panelWidth={280}
                options={modelOptions(credentials)}
                renderTrigger={(opt) => (
                  <>
                    <span>{opt.label}</span>
                    <span className="meta">{opt.meta}</span>
                  </>
                )}
              />

              <Dropdown<Effort>
                value={effort}
                onChange={(v) => void handleEffortChange(v)}
                disabled={controlsLocked}
                title="Effort — maxTokens + temperature"
                panelWidth={280}
                options={effortOptions(model)}
                renderTrigger={(opt) => (
                  <>
                    <span>{opt.label}</span>
                    <span className="meta">{opt.meta}</span>
                  </>
                )}
              />

              {/* An element of its own, left of where Send comes back: a click on
                  Stop that ends the turn, or the second half of a double click,
                  must not send what is in the composer. */}
              {busy && (
                <button
                  type="button"
                  onClick={() => void store.stop(key)}
                  className="send-btn stop"
                  title="Stop (⌘.)"
                  aria-label={cancelling ? 'Cancelling' : 'Stop'}
                  disabled={cancelling || !activeTurnId}
                >
                  ■
                </button>
              )}
              {waits ? (
                input.trim() !== '' && (
                  <button type="submit" className="queue-btn" title="Send after this turn (Enter)">
                    Queue
                  </button>
                )
              ) : (
                <button
                  type="submit"
                  className="send-btn"
                  disabled={!input.trim() || controlsLocked}
                  title="Send (Enter)"
                  aria-label="Send message"
                >
                  ↵
                </button>
              )}
            </div>
          </div>
        </form>
        <div className="ctx-bar">
          <span title="Latest reported input and output tokens; an estimate of context usage">
            Context ≈ {usedTokens.toLocaleString()} / {contextWindow.toLocaleString()}
          </span>
          <div className="progress">
            <div className="fill" style={{ width: `${fillPct}%` }} />
          </div>
          <span>{fillPct.toFixed(1)}%</span>
          <span style={{ marginLeft: 'auto', color: 'var(--text-3)' }}>
            {costYuan === null ? 'Cost unavailable' : `¥ ${costYuan.toFixed(4)}`}
          </span>
        </div>
      </div>
    </>
  );
}

// ─── Message renderer ─────────────────────────────────────────────────

function renderMessage(
  m: Msg,
  i: number,
  isActive: boolean,
  onOpenFile?: (path: string) => void,
): JSX.Element | null {
  if (m.role === 'user') {
    return (
      <div className="msg user" key={i}>
        <div className="avatar">YO</div>
        <div className="body">
          <div className="author">You</div>
          <div className="content">{m.text}</div>
        </div>
      </div>
    );
  }
  if (m.role === 'system') {
    // One-liners are a thin centred hint. Command output (/help, /diff, /cost)
    // is multi-line and column-aligned, so it gets a left-aligned monospace
    // block instead — centring it and collapsing the newlines turned the help
    // table into a paragraph.
    const block = m.text.includes('\n');
    return (
      <div
        key={i}
        role={m.level === 'error' ? 'alert' : undefined}
        style={{
          fontSize: block ? 12 : 11.5,
          color: m.level === 'error' ? 'var(--error)' : 'var(--text-3)',
          textAlign: block ? 'left' : 'center',
          whiteSpace: block ? 'pre-wrap' : undefined,
          maxWidth: block ? 760 : undefined,
          marginInline: block ? 'auto' : undefined,
          padding: '6px 12px',
          fontFamily: block || m.level === 'error' ? 'JetBrains Mono, monospace' : 'inherit',
          background: m.level === 'error' ? 'rgba(255, 84, 112, 0.06)' : 'transparent',
          borderRadius: 'var(--radius-sm)',
          lineHeight: 1.5,
        }}
      >
        {m.text}
      </div>
    );
  }
  // assistant
  return (
    <div className="msg assistant" key={i}>
      <div className="avatar">DC</div>
      <div className="body">
        <div className="author">DeepCode</div>
        <div className="content">
          {m.turn.reasoning ? <ReasoningBlock text={m.turn.reasoning} /> : null}
          <MessageContent text={m.turn.text} />
          {m.turn.streaming && isActive && <span className="streaming-cursor" />}
          {m.turn.tools.map((t) => {
            const presentation = presentToolCall(t.name, t.input ?? {});
            return (
              <div key={t.toolId}>
                <ToolCard
                  name={t.name}
                  // A terminal body opens with the command as its prompt line,
                  // in full, so repeating it in the header is noise.
                  target={t.target}
                  status={{
                    kind: t.status === 'ok' ? 'ok' : t.status === 'err' ? 'err' : 'info',
                    label:
                      t.status === 'running'
                        ? '… running'
                        : t.status === 'ok'
                          ? '✓ done'
                          : t.status === 'err'
                            ? '✕ error'
                            : t.status === 'interrupted'
                              ? 'interrupted · result unknown'
                              : 'result unavailable',
                  }}
                  layout={presentation.kind}
                  body={
                    <ToolBody
                      presentation={presentation}
                      resultText={t.resultText}
                      locations={t.locations}
                      onOpenFile={onOpenFile}
                    />
                  }
                  onOpen={
                    onOpenFile && typeof t.input?.file_path === 'string'
                      ? () => onOpenFile(String(t.input.file_path))
                      : undefined
                  }
                />
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

// ─── UI helpers ───────────────────────────────────────────────────────
// (Stream mutators live in ../lib/repl-stream.ts so they can be unit-tested.)

/** Abbreviate a long path by replacing $HOME prefix with "~". */
function abbreviatePath(p: string): string {
  // Best-effort home detection — works for /Users/<n>/... on macOS
  const m = p.match(/^\/Users\/[^/]+/);
  if (m) return '~' + p.slice(m[0].length);
  return p;
}

/**
 * The model's reasoning, as a collapsed side channel.
 *
 * Collapsed by default: reasoner output is long and is not the answer. Open on
 * click, and while a turn is still streaming it is often the only thing to look
 * at, so the summary line reports its length rather than staying silent.
 */
function ReasoningBlock({ text }: { text: string }): JSX.Element {
  const [open, setOpen] = useState(false);
  const lines = text.split('\n').length;
  return (
    <details className="reasoning" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        thinking
        <span className="reasoning-meta">
          {' · '}
          {lines} line{lines === 1 ? '' : 's'}
        </span>
      </summary>
      <div className="reasoning-body">{text}</div>
    </details>
  );
}
