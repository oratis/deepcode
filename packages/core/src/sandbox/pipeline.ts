// Pipeline analysis — looks at a shell command string and breaks it into
// distinct clauses connected by `&&`, `||`, `;`, `|`, `&` or a line break. Useful for hardening
// excluded-command bypass so `git status && rm -rf /` does NOT bypass.
// Spec: docs/security-model.md (M3.5-ext gap)
//
// This is intentionally minimal — we don't aim for full POSIX shell parsing.
// We do honor single quotes, double quotes, and backslash escapes when
// scanning, so a literal `&&` inside a string doesn't count.

export interface Clause {
  command: string;
  /** Index in the original string where the clause starts. */
  start: number;
  /** Operator that came BEFORE this clause (empty for first clause). */
  precedingOp: '' | '&&' | '||' | ';' | '|' | '&' | '\n';
}

export function splitClauses(input: string): Clause[] {
  return scan(input).clauses;
}

/**
 * `opaque` when there is something the clauses don't show: a command inside
 * another one, a function, a heredoc, or quoting, expansions and comments this
 * scanner reads differently from a shell.
 */
function scan(input: string): { clauses: Clause[]; opaque: boolean } {
  let opaque = false;
  const clauses: Clause[] = [];
  let i = 0;
  let buf = '';
  let clauseStart = 0;
  let precedingOp: Clause['precedingOp'] = '';
  let inSingle = false;
  let inDouble = false;
  while (i < input.length) {
    const ch = input[i]!;
    const next = input[i + 1] ?? '';

    if (!inSingle && ch === '\\') {
      // A shell drops both before it looks at what follows; `\>` is no redirection.
      if (/[\n<>]/.test(next)) opaque = true;
      buf += ch + next;
      i += 2;
      continue;
    }
    if (!inSingle && (ch === '`' || (ch === '$' && /[({]/.test(next)))) opaque = true;
    if (!inSingle && !inDouble) {
      if (ch === '(' || (ch === '$' && next === "'")) opaque = true;
      if (ch === '<' && next === '<') opaque = true;
      if (ch === '#' && /^$|\s/.test(input[i - 1] ?? '')) opaque = true;
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle;
      buf += ch;
      i++;
      continue;
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble;
      buf += ch;
      i++;
      continue;
    }
    if (inSingle || inDouble) {
      buf += ch;
      i++;
      continue;
    }
    // Two-char operators
    if (ch === '&' && next === '&') {
      pushClause();
      precedingOp = '&&';
      i += 2;
      continue;
    }
    if (ch === '|' && next === '|') {
      pushClause();
      precedingOp = '||';
      i += 2;
      continue;
    }
    // Single-char
    if (ch === ';') {
      pushClause();
      precedingOp = ';';
      i++;
      continue;
    }
    if (ch === '|') {
      pushClause();
      precedingOp = '|';
      i++;
      continue;
    }
    // `2>&1` and `>&-` are redirections.
    if (ch === '\n' || (ch === '&' && !/[<>]&[\d-]/.test(input.slice(i - 1, i + 2)))) {
      pushClause();
      precedingOp = ch;
      i++;
      continue;
    }
    buf += ch;
    i++;
  }
  pushClause();
  return { clauses, opaque };

  function pushClause(): void {
    const trimmed = trimBlanks(buf);
    if (trimmed.length > 0) {
      clauses.push({ command: trimmed, start: clauseStart, precedingOp });
    }
    buf = '';
    clauseStart = i + 1;
  }
}

/** Not trim(): to a shell, a carriage return or a wide space is part of a name. */
function trimBlanks(text: string): string {
  let end = text.length;
  while (end > 0 && ' \t\n'.includes(text[end - 1]!)) end--;
  return text.slice(0, end).replace(/^[ \t\n]+/, '');
}

/**
 * Returns true if EVERY clause's leading token (the command name) appears in
 * the excluded list. If ANY clause has a non-excluded leader, or may hide one,
 * return false — the call must be sandboxed.
 *
 * This is the right semantics for the "excluded command" bypass: the entire
 * pipeline must be excluded, not just the first clause.
 */
export function allClausesExcluded(input: string, excluded: string[]): boolean {
  if (excluded.length === 0) return false;
  const { clauses, opaque } = scan(input);
  if (opaque || clauses.length === 0) return false;
  return clauses.every((c) => {
    const leader = c.command.split(/[ \t\n]/, 1)[0] ?? '';
    return excluded.includes(leader);
  });
}
