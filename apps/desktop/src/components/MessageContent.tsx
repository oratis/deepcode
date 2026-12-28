import { type Phrase, t, useLanguage } from '../lib/i18n.js';
import { memo, useState, type JSX, type ReactNode } from 'react';
import { openUrl } from '../lib/tauri-api.js';
import './message-content.css';

/** Quotes and lists inside each other. Deeper than this is shown as text. */
const MAX_DEPTH = 6;

interface Fence {
  marker: string;
  length: number;
  language: string;
}

function openingFence(line: string): Fence | null {
  const match = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
  if (!match) return null;
  return {
    marker: match[1]![0]!,
    length: match[1]!.length,
    language: match[2]!.trim().slice(0, 40),
  };
}

function closingFence(line: string, fence: Fence): boolean {
  const trimmed = line.trim();
  return (
    trimmed.length >= fence.length && [...trimmed].every((character) => character === fence.marker)
  );
}

function heading(line: string): RegExpMatchArray | null {
  return line.match(/^ {0,3}(#{1,6})[ \t]+(.+)$/);
}

const isRule = (line: string): boolean => /^ {0,3}([-*_])[ \t]*(?:\1[ \t]*){2,}$/.test(line);
const isQuote = (line: string): boolean => /^ {0,3}>/.test(line);
const isBlank = (line: string): boolean => line.trim() === '';
const indentOf = (line: string): number => line.length - line.trimStart().length;

interface ListItem {
  ordered: boolean;
  start: number;
  text: string;
  indent: number;
  /** Where the text begins, which is how far its other lines are indented. */
  offset: number;
}

function listItem(line: string): ListItem | null {
  const match = line.match(/^( {0,3})([-+*]|(\d{1,9})[.)])([ \t]+)(.*)$/);
  if (!match || isRule(line)) return null;
  const [, indent, marker, number, gap, text] = match;
  return {
    ordered: number !== undefined,
    start: Number(number ?? 1),
    text: text!,
    indent: indent!.length,
    offset: indent!.length + marker!.length + gap!.length,
  };
}

/** The cells of a table row. A `|` counts unless it is escaped or inside code. */
function tableCells(line: string): string[] {
  const cells = [''];
  let code = false;
  const row = line.trim().replace(/^\|/, '');
  for (let i = 0; i < row.length; i++) {
    if (row[i] === '\\' && row[i + 1] === '|') {
      cells[cells.length - 1] += '|';
      i++;
    } else if (row[i] === '|' && !code) cells.push('');
    else {
      if (row[i] === '`') code = !code;
      cells[cells.length - 1] += row[i];
    }
  }
  if (cells.length > 1 && isBlank(cells.at(-1)!)) cells.pop();
  return cells.map((cell) => cell.trim());
}

type Align = 'left' | 'center' | 'right' | undefined;

/** How each column is aligned, if a table with these headings starts here. */
function tableColumns(line: string, next: string | undefined): Align[] | null {
  if (!line.includes('|') || !next?.includes('|') || !/^[\s|:-]+$/.test(next)) return null;
  const rules = tableCells(next);
  if (rules.length !== tableCells(line).length) return null;
  if (!rules.every((rule) => /^:?-+:?$/.test(rule))) return null;
  return rules.map((rule) => {
    if (rule.endsWith(':')) return rule.startsWith(':') ? 'center' : 'right';
    return rule.startsWith(':') ? 'left' : undefined;
  });
}

/** Only a web address, and none that hides a password or a different host in it. */
function webAddress(text: string): URL | null {
  if (!URL.canParse(text)) return null;
  const url = new URL(text);
  const web = url.protocol === 'https:' || url.protocol === 'http:';
  return web && !url.username && !url.password ? url : null;
}

/**
 * A link for the system browser. The model writes these, maybe after reading
 * something hostile, so a label never stands in for the host it leads to.
 */
function WebLink({ url, label }: { url: URL; label?: ReactNode }): JSX.Element {
  return (
    <a
      href={url.href}
      title={url.href}
      onClick={(event) => {
        event.preventDefault();
        openUrl(url.href).catch((error: unknown) => console.error(t('Could not open link'), error));
      }}
      onAuxClick={(event) => event.preventDefault()}
    >
      {label ?? url.href}
      {label !== undefined && <span className="message-link-host"> ({url.host})</span>}
    </a>
  );
}

const LINK = /!?\[([^[\]\n]{1,500})\]\(([^\s()<>]{1,2000}(?:\([^\s()<>]*\)[^\s()<>]*)*)\)/y;
/** ASCII only: Chinese text often follows an address without a space. */
const BARE = /https?:\/\/[!#-;=?-_a-z{}~]{1,2000}/iy;

function matchAt(pattern: RegExp, text: string, at: number): RegExpExecArray | null {
  pattern.lastIndex = at;
  return pattern.exec(text);
}

const isWord = (character: string | undefined): boolean =>
  character !== undefined && /\w/.test(character);

/** What wraps text, longest marker first. */
const WRAPPERS = [
  { marker: '**', Tag: 'strong', tight: false },
  { marker: '~~', Tag: 'del', tight: true },
  { marker: '*', Tag: 'em', tight: true },
  { marker: '_', Tag: 'em', tight: true },
] as const;

/** Where `marker` closes. `tight` ones stay clear of spaces and of names like a_b_c. */
function closing(text: string, marker: string, from: number, tight: boolean): number {
  for (let at = text.indexOf(marker, from); at !== -1; at = text.indexOf(marker, at + 1)) {
    if (!tight) return at;
    const doubled = marker.length === 1 && (text[at + 1] === marker || text[at - 1] === marker);
    if (!doubled && !/\s/.test(text[at - 1]!) && !isWord(text[at + marker.length])) return at;
  }
  return -1;
}

/** A deliberately small inline grammar. React escapes every text node. */
function inline(text: string, inside = ''): ReactNode[] {
  const nodes: ReactNode[] = [];
  // Markers that do not close any more. Looking again each time would be slow.
  const open = new Set<string>();
  let start = 0;
  let cursor = 0;
  const take = (end: number, node: ReactNode): void => {
    if (cursor > start) nodes.push(text.slice(start, cursor));
    nodes.push(node);
    cursor = end;
    start = end;
  };

  while (cursor < text.length) {
    const character = text[cursor]!;
    if (character === '\\' && /[\\`*_[\]~|]/.test(text[cursor + 1] ?? '')) {
      take(cursor + 2, text[cursor + 1]);
      continue;
    }
    if (character === '`') {
      const marker = matchAt(/`+/y, text, cursor)![0];
      const from = cursor + marker.length;
      const end = open.has(marker) ? -1 : text.indexOf(marker, from);
      if (end === -1) {
        open.add(marker);
        cursor = from;
      } else {
        const code = text.slice(from, end);
        take(end + marker.length, <code key={cursor}>{code}</code>);
      }
      continue;
    }
    if (character === '[' || (character === '!' && text[cursor + 1] === '[')) {
      const link = matchAt(LINK, text, cursor);
      const url = link && webAddress(link[2]!);
      if (url) {
        const label = link[1] === link[2] ? undefined : link[1];
        take(cursor + link[0].length, <WebLink key={cursor} url={url} label={label} />);
        continue;
      }
    }
    if (character === 'h' && !isWord(text[cursor - 1])) {
      const bare = matchAt(BARE, text, cursor)?.[0];
      // The end of the sentence is not part of the address.
      const address = bare?.replace(
        bare.includes('(') ? /[.,;:!?*_'\]}]+$/ : /[.,;:!?*_'\])}]+$/,
        '',
      );
      const url = address && webAddress(address);
      if (url) {
        take(cursor + address.length, <WebLink key={cursor} url={url} />);
        continue;
      }
    }
    const wrapper = WRAPPERS.find(({ marker }) => text.startsWith(marker, cursor));
    if (wrapper) {
      const { marker, Tag, tight } = wrapper;
      const from = cursor + marker.length;
      const opens =
        !inside.includes(`${marker} `) &&
        !open.has(marker) &&
        // Not in the middle of a name, a path or a glob.
        (!tight || (!/[\w/\\.=]/.test(text[cursor - 1] ?? '') && /\S/.test(text[from] ?? ' ')));
      const end = opens ? closing(text, marker, from + 1, tight) : -1;
      if (end === -1) {
        if (opens) open.add(marker);
        cursor = from;
      } else {
        const content = inline(text.slice(from, end), `${inside}${marker} `);
        take(end + marker.length, <Tag key={cursor}>{content}</Tag>);
      }
      continue;
    }
    cursor++;
  }
  if (start < text.length) nodes.push(text.slice(start));
  return nodes;
}

function CodeBlock({ language, code }: { language: string; code: string }): JSX.Element {
  const [result, setResult] = useState<Phrase | null>(null);
  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(code);
      setResult('Copied');
    } catch {
      setResult('Could not copy');
    }
    setTimeout(() => setResult(null), 1_500);
  }
  return (
    <div className="message-code-block">
      <div className="message-code-head">
        <div className="message-code-language">{language || t('Code')}</div>
        <button type="button" aria-label={t('Copy code')} onClick={() => void copy()}>
          <span aria-live="polite">{t(result ?? 'Copy')}</span>
        </button>
      </div>
      <pre>
        <code>{code}</code>
      </pre>
    </div>
  );
}

function blocks(lines: string[], depth = 0): ReactNode[] {
  const nodes: ReactNode[] = [];
  let cursor = 0;

  while (cursor < lines.length) {
    const line = lines[cursor]!;
    const key = cursor;
    if (isBlank(line)) {
      cursor++;
      continue;
    }

    const fence = openingFence(line);
    if (fence) {
      const code: string[] = [];
      cursor++;
      while (cursor < lines.length && !closingFence(lines[cursor]!, fence)) {
        code.push(lines[cursor++]!);
      }
      if (cursor < lines.length) cursor++;
      nodes.push(<CodeBlock key={key} language={fence.language} code={code.join('\n')} />);
      continue;
    }

    const title = heading(line);
    if (title) {
      const Heading = `h${title[1]!.length}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
      nodes.push(<Heading key={key}>{inline(title[2]!)}</Heading>);
      cursor++;
      continue;
    }

    if (isRule(line)) {
      nodes.push(<hr key={key} />);
      cursor++;
      continue;
    }

    if (isQuote(line) && depth < MAX_DEPTH) {
      const quoted: string[] = [];
      while (cursor < lines.length && isQuote(lines[cursor]!))
        quoted.push(lines[cursor++]!.replace(/^ {0,3}> ?/, ''));
      nodes.push(<blockquote key={key}>{blocks(quoted, depth + 1)}</blockquote>);
      continue;
    }

    const columns = tableColumns(line, lines[cursor + 1]);
    if (columns) {
      const row = (cells: string[], Cell: 'th' | 'td', at: number): JSX.Element => (
        <tr key={at}>
          {columns.map((textAlign, column) => (
            <Cell key={column} style={textAlign && { textAlign }}>
              {inline(cells[column] ?? '')}
            </Cell>
          ))}
        </tr>
      );
      const body: JSX.Element[] = [];
      cursor += 2;
      while (cursor < lines.length && !isBlank(lines[cursor]!) && lines[cursor]!.includes('|')) {
        body.push(row(tableCells(lines[cursor]!), 'td', cursor));
        cursor++;
      }
      nodes.push(
        <div className="message-table" key={key}>
          <table>
            <thead>{row(tableCells(line), 'th', key)}</thead>
            {body.length > 0 && <tbody>{body}</tbody>}
          </table>
        </div>,
      );
      continue;
    }

    const first = depth < MAX_DEPTH ? listItem(line) : null;
    if (first) {
      const items: ReactNode[] = [];
      while (cursor < lines.length) {
        const item = listItem(lines[cursor]!);
        if (!item || item.ordered !== first.ordered) break;
        const at = cursor++;
        const content = [item.text];
        while (cursor < lines.length) {
          // A gap belongs to the item when what follows it does.
          let next = cursor;
          while (next < lines.length && isBlank(lines[next]!)) next++;
          const following = lines[next];
          if (following === undefined || indentOf(following) < item.indent + 2) break;
          for (; cursor < next; cursor++) content.push('');
          content.push(following.slice(Math.min(indentOf(following), item.offset)));
          cursor++;
        }
        const task = item.text.match(/^\[([ xX])\][ \t]+(.*)$/);
        if (task) content[0] = `${task[1] === ' ' ? '☐' : '☑'} ${task[2]}`;
        items.push(<li key={at}>{itemContent(content, depth + 1)}</li>);
        // Items may have a blank line between them.
        let next = cursor;
        while (next < lines.length && isBlank(lines[next]!)) next++;
        if (next < lines.length && listItem(lines[next]!)?.ordered === first.ordered) cursor = next;
      }
      nodes.push(
        first.ordered ? (
          <ol key={key} start={first.start}>
            {items}
          </ol>
        ) : (
          <ul key={key}>{items}</ul>
        ),
      );
      continue;
    }

    const paragraph = [line];
    cursor++;
    while (cursor < lines.length) {
      const next = lines[cursor]!;
      if (
        isBlank(next) ||
        openingFence(next) ||
        heading(next) ||
        isRule(next) ||
        (depth < MAX_DEPTH && (isQuote(next) || listItem(next))) ||
        tableColumns(next, lines[cursor + 1])
      )
        break;
      paragraph.push(next);
      cursor++;
    }
    nodes.push(<p key={key}>{inline(paragraph.join('\n'))}</p>);
  }
  return nodes;
}

/** The first line of an item stands on its own, without the space of a paragraph. */
function itemContent(lines: string[], depth: number): ReactNode {
  const [first, ...rest] = lines;
  if (blockStart(first!)) return blocks(lines, depth);
  let end = 0;
  while (end < rest.length && !isBlank(rest[end]!) && !blockStart(rest[end]!)) end++;
  return (
    <>
      {inline([first, ...rest.slice(0, end)].join('\n'))}
      {blocks(rest.slice(end), depth)}
    </>
  );
}

function blockStart(line: string): boolean {
  return Boolean(
    openingFence(line) || heading(line) || isRule(line) || isQuote(line) || listItem(line),
  );
}

/**
 * Readable assistant prose without interpreting HTML or loading anything.
 * Headings, lists, quotes, tables, emphasis, code and web links; an image is
 * shown as a link to it. An unfinished fence consumes the remaining text, so
 * incremental responses remain readable.
 */
export const MessageContent = memo(function MessageContent({
  text,
}: {
  text: string;
}): JSX.Element {
  useLanguage(); // It draws again by itself: the text stays the same.
  return <div className="message-content">{blocks(text.replace(/\r\n?/g, '\n').split('\n'))}</div>;
});
