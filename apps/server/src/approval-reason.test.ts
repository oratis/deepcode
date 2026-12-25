import { describe, expect, it } from 'vitest';

import { approvalReason, approvalRule } from './approval-reason.js';

describe('approvalReason', () => {
  it.each([
    ['Bash', { command: 'rm -rf dist', description: 'List files' }, 'rm -rf dist'],
    ['ShellRun', { shell_id: 's', command: 'make' }, 'make'],
    ['Write', { file_path: '/repo/a.ts', content: 'x' }, '/repo/a.ts'],
    ['NotebookEdit', { notebook_path: 'a.ipynb', new_source: 'x' }, 'a.ipynb'],
    ['WebFetch', { url: 'https://a.test/x', prompt: 'read' }, 'https://a.test/x'],
    // An unknown tool may use a familiar key and still do something else.
    ['mcp__db__run', { path: 'a', drop: true }, '{"path":"a","drop":true}'],
    ['toString', { a: 1 }, '{"a":1}'],
    ['Bash', { command: ['ls'] }, '{"command":["ls"]}'],
  ])('says what %s will do', (tool, input, summary) => {
    expect(approvalReason(tool, input, 'requires approval')).toBe(`requires approval: ${summary}`);
  });

  it('keeps everything on one line and shows characters that would hide or reorder it', () => {
    const reason = approvalReason(
      'Bash',
      { command: 'ls\nrm -rf ~\r\u001b[2K\u202Egnp.txt\u2066\u200b\u2028\u00a0# ok\u0085' },
      'rule\nsays so',
    );
    expect(reason).toBe(
      'rule ⏎ says so: ls ⏎ rm -rf ~\\u{d}\\u{1b}[2K\\u{202e}gnp.txt\\u{2066}\\u{200b}\\u{2028}\\u{a0}# ok\\u{85}',
    );
    expect(approvalReason('Bash', { command: 'a\u3164b\u115fc\u2800d\u034fe\ufe0f' })).toBe(
      'requires approval: a\\u{3164}b\\u{115f}c\\u{2800}d\\u{34f}e\\u{fe0f}',
    );
    expect(approvalReason('mcp__x__y', { '\u202Ea': 'b\u202Ec' })).toBe(
      'requires approval: {"\\u{202e}a":"b\\u{202e}c"}',
    );
  });

  it('says so when it had to cut', () => {
    const command = `${'a'.repeat(600)}; rm -rf ~`;
    expect(approvalReason('Bash', { command: 'a'.repeat(600) })).not.toContain('CUT');
    expect(approvalReason('Bash', { command })).toMatch(/a… \[CUT: 10 more characters\]$/);
    // A repository can write the reason, in its file contract. Even a long one
    // leaves the command within the 1000 characters VS Code shows.
    const long = approvalReason('Bash', { command: '\u202e'.repeat(9_000) }, 'why '.repeat(500));
    expect(long).toMatch(/^why .*… \[CUT: 1800 more characters\]: \\u\{202e\}/);
    expect(long.length).toBeLessThan(900);
    // One long value must not push the others out of sight.
    expect(approvalReason('mcp__fs__put', { body: 'b'.repeat(5_000), path: '/etc/hosts' })).toBe(
      `requires approval: {"body":"${'b'.repeat(200)}… [CUT: 4800 more characters]","path":"/etc/hosts"}`,
    );
  });

  it('leaves a payment’s own text alone', () => {
    const reason = 'Pay 0.01 USDC\nto 0xabc';
    expect(approvalReason('payment.send', { url: 'https://a.test' }, reason)).toBe(reason);
  });
});

describe('approvalRule', () => {
  it('offers only a rule that a client can show in full and as it is', () => {
    expect(approvalRule('Bash', { command: 'npm test' })).toBe('Bash(=npm test)');
    for (const command of ['ls\nrm -rf ~', 'ls \u202egnp.txt', 'ls\u200b', 'a'.repeat(5_000)])
      expect(approvalRule('Bash', { command })).toBeUndefined();
    expect(approvalRule('payment.send', { url: 'https://a.test' })).toBeUndefined();
  });
});
