// `deepcode skills list` — the skills a session here would load, with a --json
// mode for scripting. Spec: docs/DEVELOPMENT_PLAN.md §3.13

import { loadSettings, loadSkills } from '@deepcode/core';
import type { Writable } from 'node:stream';
import { resolveBuiltinSkillsDir } from './builtin-skills.js';

export interface ListCmdDeps {
  cwd: string;
  home?: string;
  output?: Writable;
  errOutput?: Writable;
  /** Emit machine-readable JSON instead of the human table. */
  json?: boolean;
}

interface SkillRow {
  name: string;
  description?: string;
  source: string;
  path: string;
}

export async function listSkills(deps: ListCmdDeps): Promise<SkillRow[]> {
  const builtinDir = await resolveBuiltinSkillsDir();
  const settings = await loadSettings({ cwd: deps.cwd, home: deps.home });
  const skills = await loadSkills({
    cwd: deps.cwd,
    home: deps.home,
    builtinDir,
    overrides: settings.merged.skillOverrides,
  });
  return skills.map((s) => ({
    name: s.qualifiedName,
    description: s.frontmatter.description,
    source: s.source,
    path: s.path,
  }));
}

export async function runSkillsCommand(sub: string[], deps: ListCmdDeps): Promise<number> {
  const out = deps.output ?? process.stdout;
  if (sub[0] && sub[0] !== 'list') {
    out.write('Usage: deepcode skills list [--json]\n');
    return 2;
  }
  const rows = await listSkills(deps);
  if (deps.json || sub.includes('--json')) {
    out.write(JSON.stringify(rows, null, 2) + '\n');
    return 0;
  }
  if (rows.length === 0) {
    out.write('No skills found (built-in, ~/.deepcode/skills, or .deepcode/skills).\n');
    return 0;
  }
  for (const s of rows) {
    out.write(`${s.name}  [${s.source}]` + (s.description ? `  — ${s.description}` : '') + `\n`);
  }
  return 0;
}
