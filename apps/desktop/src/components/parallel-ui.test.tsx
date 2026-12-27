import type { AttentionItem, WorkspaceRecord } from '@deepcode/protocol';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AttentionPanel } from './AttentionPanel.js';
import { InspectorRail } from './InspectorRail.js';
import { Sidebar } from './Sidebar.js';

const workspace: WorkspaceRecord = {
  id: 'w1',
  name: 'search-index',
  source: '/repo',
  path: '/data/worktrees/search-index',
  branch: 'task/search-index',
  baseRef: 'HEAD',
  baseCommit: 'abc',
  state: 'ready',
  setup: 'awaiting-trust',
  createdAt: '',
  updatedAt: '',
};

const nothing = () => undefined;
const never = () => new Promise<never>(nothing);

describe('without the optional capabilities', () => {
  const rail = (attention?: Parameters<typeof InspectorRail>[0]['attention']): string =>
    renderToStaticMarkup(
      <InspectorRail
        attention={attention}
        inspectorActive={false}
        filesActive={false}
        changesActive={false}
        settingsActive={false}
        onToggleInspector={nothing}
        onToggleFiles={nothing}
        onToggleChanges={nothing}
        onSettings={nothing}
      />,
    );

  it('offers no queue entry in the rail', () => {
    expect(rail()).not.toContain('Needs me');
    expect(rail().match(/rail-label/g)).toHaveLength(4);
  });

  it('counts what is waiting, in the name and on the icon', () => {
    const html = rail({ active: false, waiting: 2, onToggle: nothing });
    expect(html).toContain('aria-label="Needs me, 2 waiting"');
    expect(html).toContain('<span class="dot-badge waiting">2</span>');
    expect(rail({ active: false, waiting: 0, onToggle: nothing })).not.toContain('dot-badge');
  });

  const sidebar = (workspaces?: Parameters<typeof Sidebar>[0]['workspaces']): string =>
    renderToStaticMarkup(
      <Sidebar
        projectPath="/repo"
        onFind={nothing}
        activeSessionId={null}
        statuses={{}}
        refreshKey={0}
        lockReason={null}
        actionError={null}
        onActionError={nothing}
        workspaces={workspaces}
        onPickSession={nothing}
        onNewSession={nothing}
        onSwitchProject={nothing}
        onSessionRemoved={nothing}
        onBrowseSessions={nothing}
        onMutation={nothing}
        onNewSessionIn={nothing}
        onNewWorkspace={never}
        onWorkspaceArchived={nothing}
        onCompare={nothing}
      />,
    );

  it('offers no workspace entry in the sidebar', () => {
    expect(sidebar()).not.toMatch(/workspace/i);
  });

  it('shows a workspace with its branch, progress and an unapproved setup', () => {
    const html = sidebar({
      list: [workspace],
      status: { w1: { workspaceId: 'w1', dirtyFiles: 3, ahead: 1 } },
      error: null,
      reload: never,
      create: never,
      archive: never,
    });
    expect(html).toContain('New session in a new workspace');
    expect(html).toContain('aria-label="Workspace search-index"');
    expect(html).toContain('task/search-index');
    expect(html).toContain('3 changed · 1 ahead');
    expect(html).toContain('Setup not approved');
  });
});

describe('AttentionPanel', () => {
  const base = { turnId: 't', cwd: workspace.path, since: '2026-12-22T00:00:00.000Z' };
  const items: AttentionItem[] = [
    {
      ...base,
      kind: 'approval',
      id: '1',
      threadId: 'a',
      title: 'Speed up search',
      requestId: 'r1',
      toolName: 'Bash',
      reason: 'requires approval: pnpm test',
    },
    {
      ...base,
      kind: 'question',
      id: '2',
      threadId: 'b',
      requestId: 'r2',
      question: 'Which index?',
      options: [{ label: 'Trigram', description: 'Smaller' }],
    },
    { ...base, kind: 'finished', id: '3', threadId: 'c', title: 'Fix the docs' },
    { ...base, kind: 'running', id: '4', threadId: 'd', title: 'Long job' },
  ];
  const render = (list: AttentionItem[]): string =>
    renderToStaticMarkup(
      <AttentionPanel
        attention={{ items: list, error: null, refresh: never, clear: never }}
        workspaces={[workspace]}
        activeSessionId="c"
        onReply={never}
        onOpen={nothing}
        onCollapse={nothing}
      />,
    );

  it('leaves it to a payment’s reason to say what is allowed', () => {
    const reason = 'Let this session pay for model requests without asking each time';
    const html = render([{ ...items[0]!, toolName: 'payment.send', reason } as AttentionItem]);
    expect(html).toContain(reason);
    expect(html).toContain('>Allow</button>');
    expect(html).not.toMatch(/once|persistent rules/);
    expect(render(items)).toContain('Allow this request once.');
  });

  it('offers "always" only with the rule it stores in view', () => {
    const withRule = (rule: string) => render([{ ...items[0]!, rule } as AttentionItem]);
    expect(render(items)).not.toContain('Always allow');
    const html = withRule('Bash(=pnpm test)');
    expect(html).toContain('>Always allow</button>');
    expect(html).toContain('<code>Bash(=pnpm test)</code> for this project.');
    expect(html).toContain('this exact command only');
    expect(withRule('WebFetch(domain:a.test)')).toContain('every page on this host');
    expect(withRule('mcp__db__query')).toContain('every call of this tool, with any input');
    expect(withRule('Edit(=a.ts)')).toContain('every change to this file');
  });

  it('gives each item the actions its kind allows, under names that tell them apart', () => {
    const html = render(items);
    expect(html).toContain('aria-label="Approval for Speed up search"');
    expect(html).toContain('aria-label="Question from b"');
    expect(html).toContain('aria-label="Clear Fix the docs"');
    expect(html).not.toContain('aria-label="Clear Long job"');
    expect(html).not.toContain('aria-label="Clear Speed up search"');
    expect(html).toContain('aria-label="Open session Long job"');
    expect(html).toContain('search-index');
  });

  it('says so when nothing needs the user', () => {
    expect(render([])).toContain('Nothing needs you.');
  });
});
