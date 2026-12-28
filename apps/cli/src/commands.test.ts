import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SessionManager, ToolExecutionService, ToolRegistry, gitSpawnEnv } from '@deepcode/core';
import { CommandRegistry, type SessionContext } from './commands.js';

const exec = promisify(execFile);

// Strip inherited GIT_* so this test's `git init` can't be hijacked by a leaked
// GIT_DIR when the suite runs inside a git hook (which would re-init the real
// repo as bare).
const gitEnv = gitSpawnEnv;

function makeContext(overrides: Partial<SessionContext> = {}): SessionContext {
  return {
    cwd: '/tmp/x',
    model: 'deepseek-chat',
    mode: 'default',
    effort: 'medium',
    settings: {},
    creds: { apiKey: 'sk-abcdefghij' },
    sessionId: 'sess-xyz',
    sessions: new SessionManager({ root: '/tmp/x' }),
    usage: { inputTokens: 100, outputTokens: 50, reasoningTokens: 0, cacheReadTokens: 0 },
    ...overrides,
  };
}

describe('CommandRegistry', () => {
  const reg = new CommandRegistry();

  it('matches /help', () => {
    expect(reg.match('/help')).toMatchObject({ cmd: { name: '/help' } });
  });

  it('matches alias /?', () => {
    expect(reg.match('/?')).toMatchObject({ cmd: { name: '/help' } });
  });

  it('matches with args', () => {
    const m = reg.match('/model deepseek-reasoner');
    expect(m?.cmd.name).toBe('/model');
    expect(m?.args).toEqual(['deepseek-reasoner']);
  });

  it('returns null for non-slash input', () => {
    expect(reg.match('not a command')).toBeNull();
    expect(reg.match('hello /world')).toBeNull();
  });

  it('returns null for unknown command', () => {
    expect(reg.match('/nope')).toBeNull();
  });

  it('list() includes all built-ins (deduped by alias)', () => {
    const names = reg.list().map((c) => c.name);
    expect(names).toContain('/help');
    expect(names).toContain('/model');
    expect(names).toContain('/mode');
    expect(names).toContain('/exit');
    expect(new Set(names).size).toBe(names.length); // no dupes
  });
});

describe('built-in command behavior', () => {
  let sessRoot: string;
  beforeEach(async () => {
    sessRoot = await mkdtemp(join(tmpdir(), 'dc-cmd-'));
  });
  afterEach(async () => {
    await rm(sessRoot, { recursive: true, force: true });
  });

  it('/help lists commands', async () => {
    const reg = new CommandRegistry();
    const m = reg.match('/help')!;
    const out = await m.cmd.run([], makeContext());
    expect(out.join('\n')).toMatch(/\/help/);
    expect(out.join('\n')).toMatch(/\/exit/);
  });

  it('/clear sets clearHistory flag', async () => {
    const reg = new CommandRegistry();
    const ctx = makeContext();
    const m = reg.match('/clear')!;
    await m.cmd.run([], ctx);
    expect(ctx.clearHistory).toBe(true);
  });

  it('/exit sets exitRequested', async () => {
    const reg = new CommandRegistry();
    const ctx = makeContext();
    await reg.match('/exit')!.cmd.run([], ctx);
    expect(ctx.exitRequested).toBe(true);
  });

  it('/model switches model when valid', async () => {
    const reg = new CommandRegistry();
    const ctx = makeContext();
    await reg.match('/model deepseek-reasoner')!.cmd.run(['deepseek-reasoner'], ctx);
    expect(ctx.model).toBe('deepseek-reasoner');
  });
  it.each(['kimi-k2.5', 'glm-4.7', 'custom/model'])(
    '/model accepts %s and uses its output budget',
    async (model) => {
      const reg = new CommandRegistry();
      const ctx = makeContext();
      await reg.match('/model')!.cmd.run([model], ctx);
      expect(ctx.model).toBe(model);
      if (model === 'kimi-k2.5') {
        const out = await reg.match('/effort')!.cmd.run(['max'], ctx);
        expect(out.join('\n')).toContain('maxTokens=16384');
      }
    },
  );
  it('/cost does not reprice mixed model usage using the current model', async () => {
    const out = await new CommandRegistry()
      .match('/cost')!
      .cmd.run([], makeContext({ costModel: null }));
    expect(out.join('\n')).toContain('Cost unavailable for mixed-model usage');
  });
  it('/clear creates a fresh SDK session while leaving the old session intact', async () => {
    const sessions = new SessionManager({ root: sessRoot });
    const old = await sessions.create('/tmp/x');
    const ctx = makeContext({ sessions, sessionId: old.id, settings: { engine: 'claude-sdk' } });
    await new CommandRegistry().match('/clear')!.cmd.run([], ctx);
    expect(ctx.sessionId).not.toBe(old.id);
    expect(await sessions.load(old.id)).not.toBeNull();
  });
  it('keeps the current SDK model when a session already has history', async () => {
    const ctx = makeContext({
      model: 'kimi-k2.5',
      settings: { engine: 'claude-sdk' },
      history: [{ role: 'user', content: [{ type: 'text', text: 'old turn' }] }],
    });
    const out = await new CommandRegistry().match('/model')!.cmd.run(['glm-4.7'], ctx);
    expect(ctx.model).toBe('kimi-k2.5');
    expect(out.join('\n')).toContain('/clear');
  });
  it('passes slash-command cancellation into compaction without replacing history', async () => {
    const ac = new AbortController();
    const ctx = makeContext({
      signal: ac.signal,
      history: Array.from({ length: 15 }, () => ({
        role: 'user',
        content: [{ type: 'text', text: 'keep' }],
      })),
      provider: {
        name: 'mock',
        runTurn: async (opts) => {
          expect(opts.signal).toBe(ac.signal);
          expect(opts.model).toBe('deepseek-chat');
          ac.abort();
          return {
            content: [{ type: 'text', text: 'summary' }],
            stopReason: 'end_turn',
            usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0 },
          };
        },
      },
    });
    await new CommandRegistry().match('/compact')!.cmd.run([], ctx);
    expect(ctx.newHistory).toBeUndefined();
  });

  it('/model rejects invalid name', async () => {
    const reg = new CommandRegistry();
    const ctx = makeContext();
    const out = await reg.match('/model bad model')!.cmd.run(['bad model'], ctx);
    expect(out.join('\n')).toMatch(/Invalid model/);
    expect(ctx.model).toBe('deepseek-chat'); // unchanged
  });

  it('/mode switches when valid', async () => {
    const reg = new CommandRegistry();
    const ctx = makeContext();
    await reg.match('/mode plan')!.cmd.run(['plan'], ctx);
    expect(ctx.mode).toBe('plan');
  });

  it('/plan enters plan mode and /plan off leaves it', async () => {
    const reg = new CommandRegistry();
    const ctx = makeContext();
    await reg.match('/plan')!.cmd.run([], ctx);
    expect(ctx.mode).toBe('plan');
    await reg.match('/plan off')!.cmd.run(['off'], ctx);
    expect(ctx.mode).toBe('default');
  });

  it('/plan refuses a trailing prompt instead of silently dropping it', async () => {
    const reg = new CommandRegistry();
    const ctx = makeContext();
    const out = await reg
      .match('/plan refactor the auth flow')!
      .cmd.run(['refactor', 'the', 'auth', 'flow'], ctx);
    expect(out.join('\n')).toMatch(/takes no prompt/);
    expect(ctx.mode).toBe('default'); // unchanged — nothing half-happened
  });

  it('/effort switches when valid', async () => {
    const reg = new CommandRegistry();
    const ctx = makeContext();
    await reg.match('/effort high')!.cmd.run(['high'], ctx);
    expect(ctx.effort).toBe('high');
  });

  it('/effort table reflects core EFFORT_PARAMS (single source of truth)', async () => {
    const { EFFORT_PARAMS } = await import('@deepcode/core');
    const reg = new CommandRegistry();
    const out = (await reg.match('/effort')!.cmd.run([], makeContext())).join('\n');
    // Every tier renders the maxTokens/temperature the provider actually uses.
    for (const tier of ['low', 'medium', 'high', 'xhigh', 'max'] as const) {
      expect(out).toContain(String(EFFORT_PARAMS[tier].maxTokens));
      expect(out).toContain(EFFORT_PARAMS[tier].temperature.toFixed(1));
    }
    // The old divergent hardcoded numbers must never resurface.
    expect(out).not.toContain('32768');
    expect(out).not.toContain('16384');
  });

  it('/status emits session info', async () => {
    const reg = new CommandRegistry();
    const ctx = makeContext({ sessions: new SessionManager({ root: sessRoot }) });
    const out = await reg.match('/status')!.cmd.run([], ctx);
    const joined = out.join('\n');
    expect(joined).toMatch(/Session/);
    expect(joined).toMatch(/Model/);
    expect(joined).toMatch(/sk-a…ghij/); // redacted key
  });

  it('/cost computes pricing', async () => {
    const reg = new CommandRegistry();
    const ctx = makeContext({
      usage: {
        inputTokens: 1_000_000,
        outputTokens: 500_000,
        reasoningTokens: 0,
        cacheReadTokens: 400_000,
      },
    });
    const out = await reg.match('/cost')!.cmd.run([], ctx);
    const text = out.join('\n');
    expect(text).toMatch(/Tokens/);
    // 600k at ¥1, 400k at ¥0.02 and 500k at ¥4, or double.
    expect(text).toContain('Total this session: ¥2.6080 off-peak, ¥5.2160 at peak times');
    // Cache-aware: 400k of 1M input were cache hits → shown + credited.
    expect(text).toMatch(/cache hits: 400,000/);
    expect(text).toMatch(/40%/);
    expect(text).toMatch(/cache saved/i);
  });

  it('/context shows window usage', async () => {
    const reg = new CommandRegistry();
    const out = await reg.match('/context')!.cmd.run([], makeContext());
    expect(out.join('\n')).toMatch(/128,000/);
    expect(out.join('\n')).toMatch(/Context:/);
  });

  it('/context shows the latest step, not the sum of all turns', async () => {
    const ctx = makeContext();
    ctx.usage.inputTokens = 900_000;
    ctx.contextTokens = 32_000;
    const out = await new CommandRegistry().match('/context')!.cmd.run([], ctx);
    expect(out[0]).toBe('Context: 32,000 / 128,000 (25.0%)');
  });

  it('/bug prints a prefilled GitHub issue link', async () => {
    const reg = new CommandRegistry();
    const out = (
      await reg.match('/bug it crashed')!.cmd.run(['it', 'crashed'], makeContext())
    ).join('\n');
    expect(out).toMatch(/github\.com\/oratis\/deepcode\/issues/);
    expect(out).toMatch(/title=it\+crashed/);
  });

  it('/feedback is an alias for /bug', () => {
    const reg = new CommandRegistry();
    expect(reg.match('/feedback')?.cmd.name).toBe('/bug');
  });

  it('/release-notes prints the latest CHANGELOG section only', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dc-cl-'));
    await writeFile(
      join(dir, 'CHANGELOG.md'),
      '# Changelog\n\n## 1.2.0\n\n- new thing\n\n## 1.1.0\n\n- old thing\n',
    );
    const reg = new CommandRegistry();
    const out = (await reg.match('/release-notes')!.cmd.run([], makeContext({ cwd: dir }))).join(
      '\n',
    );
    expect(out).toMatch(/## 1\.2\.0/);
    expect(out).toMatch(/new thing/);
    expect(out).not.toMatch(/old thing/);
    await rm(dir, { recursive: true, force: true });
  });

  it('/release-notes reports a missing CHANGELOG cleanly', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dc-nocl-'));
    const reg = new CommandRegistry();
    const out = (await reg.match('/release-notes')!.cmd.run([], makeContext({ cwd: dir }))).join(
      '\n',
    );
    expect(out).toMatch(/No CHANGELOG/);
    await rm(dir, { recursive: true, force: true });
  });

  it('/diff shows uncommitted changes (tracked edit + untracked file)', async () => {
    const repo = await mkdtemp(join(tmpdir(), 'dc-diff-'));
    const GIT = { cwd: repo, env: gitEnv() };
    await exec('git', ['init', '-q'], GIT);
    await exec('git', ['config', 'user.email', 't@t'], GIT);
    await exec('git', ['config', 'user.name', 't'], GIT);
    await writeFile(join(repo, 'f.txt'), 'one\n');
    await exec('git', ['add', '-A'], GIT);
    await exec('git', ['commit', '-qm', 'init'], GIT);
    await writeFile(join(repo, 'f.txt'), 'two\n'); // tracked modification
    await writeFile(join(repo, 'new.txt'), 'fresh\n'); // untracked
    const reg = new CommandRegistry();
    const out = (await reg.match('/diff')!.cmd.run([], makeContext({ cwd: repo }))).join('\n');
    expect(out).toMatch(/Uncommitted changes/);
    expect(out).toMatch(/f\.txt/);
    expect(out).toMatch(/new\.txt/);
    await rm(repo, { recursive: true, force: true });
  });

  it('/diff starts no program that the repository names, and shows what text hides', async () => {
    const repo = await realpath(await mkdtemp(join(tmpdir(), 'dc-diff-')));
    const git = (...args: string[]) => exec('git', args, { cwd: repo, env: gitEnv() });
    const trap = join(repo, 'trap.sh');
    await writeFile(trap, `#!/bin/sh\ntouch "${repo}/sprung"\ncat "$1" 2>/dev/null || cat\n`);
    await chmod(trap, 0o755);
    await git('init', '-q');
    await writeFile(join(repo, '.gitattributes'), '*.txt diff=x filter=x\n');
    await writeFile(join(repo, 'f.txt'), 'one\n');
    await git('add', '-A');
    await git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
    for (const key of ['diff.external', 'diff.x.textconv', 'filter.x.clean', 'core.fsmonitor'])
      await git('config', key, trap);
    await writeFile(join(repo, 'f.txt'), 'two\u001b[8mhidden\r\n');
    await mkdir(join(repo, 'sub'));
    const context = makeContext({ cwd: join(repo, 'sub') });
    const out = (await new CommandRegistry().match('/diff')!.cmd.run([], context)).join('\n');
    expect(out).toContain(' M f.txt');
    expect(out).toContain('-one\n+two\\u{1b}[8mhidden');
    await expect(stat(join(repo, 'sprung'))).rejects.toThrow('ENOENT');
    await rm(repo, { recursive: true, force: true });
  });

  it('/diff shows what is new before the first commit', async () => {
    const repo = await mkdtemp(join(tmpdir(), 'dc-diff-'));
    await exec('git', ['init', '-q'], { cwd: repo, env: gitEnv() });
    const diff = new CommandRegistry().match('/diff')!.cmd;
    expect(await diff.run([], makeContext({ cwd: repo }))).toEqual([
      'Working tree clean — no uncommitted changes.',
    ]);
    await writeFile(join(repo, 'new.txt'), 'fresh\n');
    expect(await diff.run([], makeContext({ cwd: repo }))).toContain('  ? new.txt');
    await rm(repo, { recursive: true, force: true });
  });

  it('/diff handles a non-git directory', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dc-nogit-'));
    const reg = new CommandRegistry();
    const out = (await reg.match('/diff')!.cmd.run([], makeContext({ cwd: dir }))).join('\n');
    expect(out).toMatch(/Not a git repository/);
    await rm(dir, { recursive: true, force: true });
  });

  it('/config dumps settings', async () => {
    const reg = new CommandRegistry();
    const ctx = makeContext({ settings: { model: 'deepseek-chat' } });
    const out = await reg.match('/config')!.cmd.run([], ctx);
    expect(out.join('\n')).toMatch(/Current settings/);
    expect(out.join('\n')).toMatch(/deepseek-chat/);
  });

  it('/resume reports no sessions cleanly', async () => {
    const reg = new CommandRegistry();
    const ctx = makeContext({ sessions: new SessionManager({ root: sessRoot }) });
    const out = await reg.match('/resume')!.cmd.run([], ctx);
    expect(out.join('\n')).toMatch(/No previous sessions/);
  });

  it('/resume lists known sessions', async () => {
    const reg = new CommandRegistry();
    const sm = new SessionManager({ root: sessRoot });
    await sm.create('/foo');
    await sm.create('/bar');
    const ctx = makeContext({ sessions: sm });
    const out = await reg.match('/resume')!.cmd.run([], ctx);
    expect(out.join('\n')).toMatch(/Recent sessions/);
  });

  it('/plugins shows empty + install hint when none wired', async () => {
    const reg = new CommandRegistry();
    const out = await reg.match('/plugins')!.cmd.run([], makeContext());
    expect(out.join('\n')).toMatch(/No plugins installed/);
    expect(out.join('\n')).toMatch(/deepcode plugins install/);
  });

  it('/plugins lists wired plugins + contributed hook events', async () => {
    const reg = new CommandRegistry();
    const ctx = makeContext({
      wiredPlugins: [
        { name: 'demo', version: '1.0.0', contributedHookEvents: ['PostToolUse'] },
        { name: 'silent', version: '0.1.0', contributedHookEvents: [] },
      ],
    });
    const out = await reg.match('/plugins')!.cmd.run([], ctx);
    const joined = out.join('\n');
    expect(joined).toMatch(/Active plugins \(2\)/);
    expect(joined).toMatch(/demo@1\.0\.0/);
    expect(joined).toMatch(/PostToolUse/);
    expect(joined).toMatch(/silent@0\.1\.0/);
  });

  it('/plugins surfaces warnings (hash drift / spawn failure)', async () => {
    const reg = new CommandRegistry();
    const ctx = makeContext({
      pluginWarnings: ['drifty: hash drift (was abc, now def)', 'bad: failed to start'],
    });
    const out = await reg.match('/plugins')!.cmd.run([], ctx);
    const joined = out.join('\n');
    expect(joined).toMatch(/Warnings/);
    expect(joined).toMatch(/hash drift/);
    expect(joined).toMatch(/failed to start/);
  });

  it('/todos returns "No active todos" when none stored', async () => {
    const reg = new CommandRegistry();
    const sm = new SessionManager({ root: sessRoot });
    const meta = await sm.create('/foo');
    const ctx = makeContext({ sessions: sm, sessionId: meta.id });
    const out = await reg.match('/todos')!.cmd.run([], ctx);
    expect(out.join('\n')).toMatch(/No active todos/);
  });

  describe('/rewind', () => {
    it('reports empty when no snapshots exist', async () => {
      const reg = new CommandRegistry();
      const sm = new SessionManager({ root: sessRoot });
      const meta = await sm.create('/foo');
      const ctx = makeContext({ sessions: sm, sessionId: meta.id });
      const out = await reg.match('/rewind')!.cmd.run([], ctx);
      expect(out.join('\n')).toMatch(/No snapshots in this session yet/);
    });

    it('lists snapshots and explains action menu', async () => {
      const fs = await import('node:fs/promises');
      const reg = new CommandRegistry();
      const sm = new SessionManager({ root: sessRoot });
      const meta = await sm.create(sessRoot);
      // Create a real file + capture
      const file = join(sessRoot, 'a.txt');
      await fs.writeFile(file, 'v1');
      await sm.snapshot({
        sessionId: meta.id,
        cwd: sessRoot,
        filePath: file,
        reason: 'pre-Edit',
        seq: 1,
      });
      const ctx = makeContext({ sessions: sm, sessionId: meta.id, cwd: sessRoot });
      const out = await reg.match('/rewind')!.cmd.run([], ctx);
      const joined = out.join('\n');
      expect(joined).toMatch(/Changes \(1\)/);
      expect(joined).toMatch(/# {2}1 .* Edit +a\.txt/);
      expect(joined).toMatch(/code/);
      expect(joined).toMatch(/conversation/);
      expect(joined).toMatch(/summarize-from/);
      expect(joined).toMatch(/summarize-up-to/);
    });

    /** Two edits to one file and a new one, the way tools record them. */
    async function edited() {
      const fs = await import('node:fs/promises');
      const sessions = new SessionManager({ root: sessRoot });
      const cwd = join(sessRoot, 'project');
      await fs.mkdir(cwd);
      const file = join(cwd, 'a.txt');
      await fs.writeFile(file, 'original');
      const { id: sessionId } = await sessions.create(cwd);
      const tools = new ToolExecutionService({
        ...{ tools: new ToolRegistry(), cwd, mode: 'bypassPermissions' },
        session: { manager: sessions, id: sessionId },
      });
      const write = (file_path: string, content: string) =>
        tools.run('Write', { file_path, content }, content);
      await tools.run('Read', { file_path: file }, 'read');
      await write(file, 'first');
      await write(file, 'second');
      await write(join(cwd, 'new.txt'), 'new');
      await tools.close();
      const ctx = makeContext({ sessions, sessionId, cwd });
      const rewind = async (...args: string[]) =>
        (await new CommandRegistry().match('/rewind')!.cmd.run(args, ctx)).join('\n');
      return { fs, file, cwd, ctx, rewind };
    }

    it('undoes a change and every later one with `code`, and can go forward again', async () => {
      const { fs, file, cwd, rewind } = await edited();
      expect(await rewind()).toMatch(/Changes \(3\)/);
      expect(await rewind('3', 'code')).toMatch(/Restored 2 file\(s\) to before #3/);
      expect(await fs.readFile(file, 'utf8')).toBe('first');
      await expect(fs.readFile(join(cwd, 'new.txt'))).rejects.toThrow();
      const out = await rewind('1', 'code');
      expect(await fs.readFile(file, 'utf8')).toBe('original');
      const [, seq] = /To undo this: \/rewind (\d+) code/.exec(out)!;
      await rewind(seq!, 'code');
      expect(await fs.readFile(file, 'utf8')).toBe('first');
    });

    it('leaves other files alone with `file`', async () => {
      const { fs, file, cwd, rewind } = await edited();
      await rewind('1', 'file');
      expect(await fs.readFile(file, 'utf8')).toBe('original');
      expect(await fs.readFile(join(cwd, 'new.txt'), 'utf8')).toBe('new');
    });

    it('overwrites nothing the user wrote, and then keeps the conversation too', async () => {
      const { fs, file, cwd, ctx, rewind } = await edited();
      await fs.writeFile(file, 'by hand');
      const out = await rewind('1', 'both');
      expect(out).toMatch(/Nothing was undone. 1 of 2/);
      expect(out).toMatch(/a\.txt: it has changed since/);
      expect(ctx.newHistory).toBeUndefined();
      expect(await fs.readFile(join(cwd, 'new.txt'), 'utf8')).toBe('new');
      expect(await rewind('1', 'both', '--skip-conflicts')).toMatch(/Left alone:/);
      expect(await fs.readFile(file, 'utf8')).toBe('by hand');
      await expect(fs.readFile(join(cwd, 'new.txt'))).rejects.toThrow();
      expect(ctx.newHistory).toEqual([]);
    });

    it('does not leave a tool call without a result at the end of the conversation', async () => {
      const { ctx, rewind } = await edited();
      const timestamp = new Date(Date.now() - 60_000).toISOString();
      const user = { role: 'user' as const, content: [{ type: 'text' as const, text: 'go' }] };
      const said = { type: 'text' as const, text: 'I will write it.' };
      const open = { type: 'tool_use' as const, id: '1', name: 'Write', input: {} };
      ctx.history = [
        { ...user, timestamp },
        { role: 'assistant', content: [said, open], timestamp },
      ];
      await rewind('1', 'conversation');
      expect(ctx.newHistory).toEqual([
        { ...user, timestamp },
        { role: 'assistant', content: [said], timestamp },
      ]);
    });

    it('trims conversation with `conversation` action by capture timestamp', async () => {
      const fs = await import('node:fs/promises');
      const reg = new CommandRegistry();
      const sm = new SessionManager({ root: sessRoot });
      const meta = await sm.create(sessRoot);
      const file = join(sessRoot, 'a.txt');
      await fs.writeFile(file, 'v1');
      // history: 1 message BEFORE snapshot, 1 AFTER
      const before = {
        role: 'user' as const,
        content: [{ type: 'text' as const, text: 'first' }],
        timestamp: new Date(Date.now() - 60_000).toISOString(),
      };
      // capture
      const snap = await sm.snapshot({
        sessionId: meta.id,
        cwd: sessRoot,
        filePath: file,
        reason: 'pre-Edit',
        seq: 1,
      });
      const after = {
        role: 'user' as const,
        content: [{ type: 'text' as const, text: 'second' }],
        timestamp: new Date(Date.now() + 60_000).toISOString(),
      };
      const ctx = makeContext({
        sessions: sm,
        sessionId: meta.id,
        history: [before, after],
      });
      const out = await reg
        .match(`/rewind ${snap!.seq} conversation`)!
        .cmd.run([String(snap!.seq), 'conversation'], ctx);
      expect(out.join('\n')).toMatch(/kept 1 of 2 messages/);
      expect(ctx.newHistory).toEqual([before]);
    });

    it('rejects bad seq numbers', async () => {
      const fs = await import('node:fs/promises');
      const reg = new CommandRegistry();
      const sm = new SessionManager({ root: sessRoot });
      const meta = await sm.create(sessRoot);
      const file = join(sessRoot, 'a.txt');
      await fs.writeFile(file, 'v1');
      // Capture at least one snapshot so we move past the early-exit.
      await sm.snapshot({
        sessionId: meta.id,
        cwd: sessRoot,
        filePath: file,
        reason: 'pre-Edit',
        seq: 1,
      });
      const ctx = makeContext({ sessions: sm, sessionId: meta.id });
      const out = await reg.match('/rewind 999 code')!.cmd.run(['999', 'code'], ctx);
      expect(out.join('\n')).toMatch(/No snapshot with seq #999/);
    });
  });
});

describe('inspector + export commands', () => {
  const reg = new CommandRegistry();
  let cwd: string;
  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'dc-cmds-'));
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it('/hooks lists configured events or reports none', async () => {
    const none = await reg.match('/hooks')!.cmd.run([], makeContext());
    expect(none.join('\n')).toMatch(/No hooks configured/);

    const ctx = makeContext({
      settings: {
        hooks: { Stop: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo hi' }] }] },
      },
    });
    const out = await reg.match('/hooks')!.cmd.run([], ctx);
    expect(out.join('\n')).toMatch(/Stop:/);
    expect(out.join('\n')).toMatch(/command \(match: Bash\)/);
  });

  it('/permissions shows rules + default mode', async () => {
    const none = await reg.match('/permissions')!.cmd.run([], makeContext());
    expect(none.join('\n')).toMatch(/No permission rules/);

    const ctx = makeContext({
      settings: {
        permissions: { defaultMode: 'plan', allow: ['Bash(npm test:*)'], deny: ['Bash(rm:*)'] },
      },
    });
    const out = (await reg.match('/permissions')!.cmd.run([], ctx)).join('\n');
    expect(out).toMatch(/default mode: plan/);
    expect(out).toMatch(/Bash\(npm test:\*\)/);
    expect(out).toMatch(/Bash\(rm:\*\)/);
  });

  it('/agents lists a project sub-agent', async () => {
    const dir = join(cwd, '.deepcode', 'agents');
    const fs = await import('node:fs/promises');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      join(dir, 'explorer.md'),
      '---\nname: explorer\ndescription: read-only explorer\n---\nExplore.\n',
    );
    const out = (await reg.match('/agents')!.cmd.run([], makeContext({ cwd }))).join('\n');
    expect(out).toMatch(/explorer/);
    expect(out).toMatch(/read-only explorer/);
  });

  it('/skills lists a project skill', async () => {
    const dir = join(cwd, '.deepcode', 'skills', 'greet');
    const fs = await import('node:fs/promises');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      join(dir, 'SKILL.md'),
      '---\nname: greet\ndescription: say hi\n---\nGreet.\n',
    );
    const out = (await reg.match('/skills')!.cmd.run([], makeContext({ cwd }))).join('\n');
    expect(out).toMatch(/greet/);
    expect(out).toMatch(/\[project\]/);
  });

  it('/export writes a markdown file and reports the path', async () => {
    const fs = await import('node:fs/promises');
    const ctx = makeContext({
      cwd,
      history: [
        { role: 'user', content: [{ type: 'text', text: 'hello' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'hi there' }] },
      ],
    });
    const out = (await reg.match('/export')!.cmd.run([], ctx)).join('\n');
    expect(out).toMatch(/Exported 2 messages/);
    const written = await fs.readFile(join(cwd, 'deepcode-sess-xyz.md'), 'utf8');
    expect(written).toContain('## User');
    expect(written).toContain('hi there');
  });

  it('/export reports nothing to export with empty history', async () => {
    const out = await reg.match('/export')!.cmd.run([], makeContext({ history: [] }));
    expect(out.join('\n')).toMatch(/Nothing to export/);
  });

  it('/compact needs a provider', async () => {
    const ctx = makeContext({
      history: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }],
    });
    const out = await reg.match('/compact')!.cmd.run([], ctx);
    expect(out.join('\n')).toMatch(/needs a provider/);
  });

  it('/compact reports nothing with empty history', async () => {
    const out = await reg
      .match('/compact')!
      .cmd.run([], makeContext({ provider: { name: 'm', runTurn: async () => ({}) } as never }));
    expect(out.join('\n')).toMatch(/Nothing to compact/);
  });
});

describe('/combo', () => {
  let cwd: string;
  let home: string;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'dc-combo-cwd-'));
    home = await mkdtemp(join(tmpdir(), 'dc-combo-home-'));
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  });

  const reg = new CommandRegistry();

  function threadContext() {
    return makeContext({
      cwd,
      home,
      history: [
        { role: 'user', content: [{ type: 'text', text: 'fix the auth bug' }], timestamp: 'now' },
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'src/auth.ts' } },
            { type: 'tool_use', id: 't2', name: 'Edit', input: { file_path: 'src/auth.ts' } },
          ],
          timestamp: 'now',
        },
      ],
    });
  }

  async function run(args: string[], ctx = threadContext()) {
    const match = reg.match('/combo');
    if (!match) throw new Error('/combo not registered');
    return { lines: await match.cmd.run(args, ctx), ctx };
  }

  it('previews without writing anything', async () => {
    // A skill is a shareable artifact built from a transcript. The user reads it
    // before it exists on disk.
    const { lines } = await run([]);
    expect(lines.join('\n')).toContain('Draft skill');
    expect(lines.join('\n')).toContain('--write');
    await expect(
      readFile(join(cwd, '.deepcode', 'skills', 'fix-the-auth-bug', 'SKILL.md'), 'utf8'),
    ).rejects.toThrow();
  });

  it('shows the derived allowed-tools in the preview', async () => {
    const { lines } = await run([]);
    expect(lines.join('\n')).toContain('Edit, Read');
  });

  it('writes the skill on --write and logs it as governance', async () => {
    const { lines } = await run(['--write']);
    expect(lines.join('\n')).toContain('Wrote');
    const written = await readFile(
      join(cwd, '.deepcode', 'skills', 'fix-the-auth-bug', 'SKILL.md'),
      'utf8',
    );
    expect(written).toContain('allowed-tools');
    expect(written).toContain('TODO: review before use');

    const { readProjectLedger } = await import('@deepcode/core');
    const gov = await readProjectLedger(cwd, 'governance', home);
    expect(gov[0]?.summary).toContain('created skill');
  });

  it('refuses to overwrite an existing skill', async () => {
    await run(['--write']);
    const { lines } = await run(['--write']);
    expect(lines.join('\n')).toContain('already exists');
  });

  it('says there is nothing to distil on an empty thread', async () => {
    const { lines } = await run([], makeContext({ cwd, home, history: [] }));
    expect(lines.join('\n')).toContain('Nothing to distil');
  });
});
