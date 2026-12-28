// Tool-card bodies, one per render intent.
//
// Which body a call gets is decided in core (`tools/presentation.ts`), not here.
// This module only knows how to draw the three shapes — the mapping from tool to
// shape is the tool's own declaration, so adding a tool does not mean editing
// this file, the CLI, and the extension.

import { t } from '../lib/i18n.js';
import { useState, type JSX } from 'react';
import { computeLineDiff } from '../lib/diff.js';
import type {
  ResultCard,
  ToolLocation,
  ToolPresentation,
} from '@deepcode/core/dist/tools/presentation.js';

/** How much of a tool's text output a card shows before cutting it off. */
const MAX_BODY_CHARS = 1500;

function OutputText({ text }: { text: string }): JSX.Element {
  const [full, setFull] = useState(false);
  const clipped = text.length > MAX_BODY_CHARS;
  return (
    <>
      <div className="tc-output">
        {full || !clipped
          ? text
          : [
              text.slice(0, 1000),
              t('… {count} characters omitted …', { count: text.length - MAX_BODY_CHARS }),
              text.slice(-500),
            ].join('\n')}
      </div>
      {clipped && (
        <button type="button" className="tc-output-toggle" onClick={() => setFull(!full)}>
          {full
            ? t('Show less')
            : t('Show full output ({count} characters)', { count: text.length.toLocaleString() })}
        </button>
      )}
    </>
  );
}

/**
 * A change as added and removed lines.
 *
 * A `Write` (or a `NotebookEdit`) states only the new text, so `before` is
 * empty and every line reads as an addition. That is accurate: the tool's
 * arguments genuinely do not say what was there before.
 */
function DiffBody({ before, after }: { before: string; after: string }): JSX.Element {
  const lines = computeLineDiff(before, after);
  return (
    <>
      {lines.map((line, i) => (
        <div
          key={i}
          className={
            line.kind === 'add' ? 'diff-add' : line.kind === 'del' ? 'diff-del' : undefined
          }
        >
          {line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '}
          {line.text}
        </div>
      ))}
    </>
  );
}

/**
 * The places a search found, each one openable.
 *
 * Entries come from the tool's structured result data, resolved by the tool
 * itself from its own parsed rows — never re-parsed out of the formatted text,
 * whose `:` separator is ambiguous when a path contains one. Without an
 * `onOpenFile` the list still renders; the rows are just not buttons.
 */
function LocationsBody({
  locations,
  onOpenFile,
}: {
  locations: ToolLocation[];
  onOpenFile?: (path: string) => void;
}): JSX.Element {
  return (
    <>
      {locations.map((loc, i) => {
        const label = `${loc.display ?? loc.path}${loc.line !== undefined ? `:${loc.line}` : ''}`;
        return (
          <div key={i} className="tc-loc-row">
            {onOpenFile ? (
              <button type="button" className="tc-loc" onClick={() => onOpenFile(loc.path)}>
                {label}
              </button>
            ) : (
              <span className="tc-loc">{label}</span>
            )}
            {loc.preview !== undefined && loc.preview !== '' && (
              <span className="tc-loc-preview"> {loc.preview}</span>
            )}
          </div>
        );
      })}
    </>
  );
}

/** A command and what it printed, styled as a shell transcript. */
function TerminalBody({ command, output }: { command: string; output?: string }): JSX.Element {
  return (
    <>
      <div className="tc-prompt">
        <span className="tc-sigil">$</span> {command}
      </div>
      {output ? (
        <div className="tc-stream">
          <OutputText text={output} />
        </div>
      ) : null}
    </>
  );
}

const CARD_MARKS = { ok: '✓', warn: '!', bad: '✕' };
const CARD_WORDS = { ok: 'Good', warn: 'Not quite good', bad: 'Bad' } as const;

/** What a tool shows people, and behind it what it told the model. */
function CardBody({ card, text }: { card: ResultCard; text?: string }): JSX.Element {
  const [open, setOpen] = useState(false);
  const mark = (status?: ResultCard['status']): JSX.Element | null =>
    status ? (
      <span className={`tc-card-mark ${status}`} role="img" aria-label={t(CARD_WORDS[status])}>
        {CARD_MARKS[status]}
      </span>
    ) : null;
  return (
    <>
      <div className="tc-card-title">
        {mark(card.status)} {card.title}
      </div>
      {card.rows.length > 0 && (
        <table className="tc-card-rows">
          <tbody>
            {card.rows.map((row, index) => (
              <tr key={index}>
                <th scope="row">{row.label}</th>
                <td>
                  {row.value} {mark(row.status)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {text && (
        <>
          <button type="button" className="tc-output-toggle" onClick={() => setOpen(!open)}>
            {t(open ? 'Hide what the model got' : 'Show what the model got')}
          </button>
          {open && <OutputText text={text} />}
        </>
      )}
    </>
  );
}

/**
 * Render a tool call's body according to the intent its tool declared.
 *
 * @param presentation What core derived from the call's arguments.
 * @param card What the tool shows instead, if it has something for people.
 * @param resultText The tool's output, once it has any.
 * @param locations Openable entries from the result's structured data. A call
 *   whose intent is `locations` but that has none — still running, restored
 *   from a session log, or genuinely empty — falls back to the text body.
 * @param onOpenFile Opens a path in the file panel, when the host offers one.
 * @returns The body, or null when there is nothing to show yet.
 */
export function ToolBody({
  presentation,
  card,
  resultText,
  locations,
  onOpenFile,
}: {
  presentation: ToolPresentation;
  card?: ResultCard;
  resultText?: string;
  locations?: ToolLocation[];
  onOpenFile?: (path: string) => void;
}): JSX.Element | null {
  if (card) return <CardBody card={card} text={resultText} />;
  if (presentation.kind === 'diff' && presentation.diff) {
    return (
      <>
        <div className="tc-section-label">{t('Requested change')}</div>
        <DiffBody before={presentation.diff.before} after={presentation.diff.after} />
        {resultText && (
          <>
            <div className="tc-section-label">{t('Result')}</div>
            <OutputText text={resultText} />
          </>
        )}
      </>
    );
  }
  if (presentation.kind === 'terminal' && presentation.command !== undefined) {
    return <TerminalBody command={presentation.command} output={resultText} />;
  }
  if (presentation.kind === 'locations' && locations && locations.length > 0) {
    return <LocationsBody locations={locations} onOpenFile={onOpenFile} />;
  }
  return resultText ? <OutputText text={resultText} /> : null;
}
