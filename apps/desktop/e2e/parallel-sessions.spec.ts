// Several sessions at once, against the preview's scripted app-server.
// `?scenario=parallel` offers workspaces and the needs-me queue; without it the
// server offers neither, and sessions still have to run side by side.

import { expect, test, type Locator, type Page } from '@playwright/test';

const PARALLEL = '/preview-app.html?scenario=parallel';

async function open(page: Page, url: string): Promise<void> {
  await page.goto(url);
  await expect(page.locator('.app-shell')).toBeVisible();
}

async function fixture(page: Page, action: string, argument?: unknown): Promise<void> {
  await page.evaluate(
    async ([name, arg]) => {
      const host = window as unknown as {
        __DEEPCODE_FIXTURE__: Record<string, (arg?: unknown) => unknown>;
      };
      await host.__DEEPCODE_FIXTURE__[name as string]!(arg);
    },
    [action, argument] as const,
  );
}

function sent(page: Page, method: string): Promise<Array<Record<string, unknown>>> {
  return page.evaluate((wanted) => {
    const host = window as unknown as {
      __DEEPCODE_FIXTURE__: {
        protocolRequests: Array<{ method: string; params: Record<string, unknown> }>;
      };
    };
    return host.__DEEPCODE_FIXTURE__.protocolRequests
      .filter(({ method }) => method === wanted)
      .map(({ params }) => params);
  }, method);
}

/** What the preview's backend was asked to show. */
const seen = (page: Page, field: 'notices' | 'waitingCount'): Promise<unknown> =>
  page.evaluate(
    (name) =>
      (window as unknown as { __DEEPCODE_FIXTURE__: Record<string, unknown> }).__DEEPCODE_FIXTURE__[
        name
      ],
    field,
  );

const composer = (page: Page): Locator => page.getByRole('textbox', { name: 'Message DeepCode' });
const transcript = (page: Page): Locator => page.locator('.conversation-view');
const header = (page: Page): Locator => page.locator('.chat-header');
const row = (page: Page, title: string): Locator =>
  page.locator('.sidebar .item').filter({ hasText: title });
const goTo = (page: Page, title: string): Promise<void> =>
  row(page, title).locator('.sb-session-main').click();

async function send(page: Page, text: string): Promise<void> {
  await composer(page).fill(text);
  await composer(page).press('Enter');
}

const say = (page: Page, threadId: string, delta: string): Promise<void> =>
  fixture(page, 'event', { type: 'item.delta', itemId: 'assistant', threadId, delta });

test.describe('on a server without the optional features', () => {
  test.beforeEach(({ page }) => open(page, '/preview-app.html'));

  test('offers neither workspaces nor the queue, and asks for neither', async ({ page }) => {
    await expect(page.getByRole('button', { name: /Needs me/ })).toHaveCount(0);
    await expect(page.locator('.sidebar')).not.toContainText(/workspace/i);
    await expect(page.locator('.rail-btn')).toHaveCount(4);
    expect(await sent(page, 'attention/list')).toEqual([]);
    expect(await sent(page, 'workspaces/list')).toEqual([]);
  });

  test('keeps an approval waiting while another session is used', async ({ page }) => {
    await send(page, 'Add a boss phase');
    await expect(page.getByRole('button', { name: 'Allow once' })).toBeVisible();

    await page.getByRole('button', { name: /New session/ }).click();
    await expect(page.getByRole('heading', { name: 'What are we building?' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Allow once' })).toHaveCount(0);
    await expect(row(page, 'Add a boss phase')).toContainText('Needs approval');
    await send(page, 'fixture:hold');
    await expect(header(page)).toContainText('Working');
    await expect(row(page, 'fixture:hold')).toContainText('Working');

    await goTo(page, 'Add a boss phase');
    await expect(transcript(page).getByText('Add a boss phase', { exact: true })).toHaveCount(1);
    await expect(transcript(page).getByText(/I’ll update the game safely\./)).toHaveCount(1);
    await page.getByRole('button', { name: 'Allow once' }).click();
    await expect(transcript(page).getByText(/The boss encounter is ready\./)).toHaveCount(1);
    await expect(header(page)).toContainText('Completed');
    expect(await sent(page, 'approval/respond')).toMatchObject([
      { threadId: 'preview-thread-1', turnId: 'preview-turn-1' },
    ]);

    // The other one neither stopped nor heard any of it.
    expect(await sent(page, 'turn/interrupt')).toEqual([]);
    await goTo(page, 'fixture:hold');
    await expect(header(page)).toContainText('Working');
    await expect(transcript(page)).not.toContainText('boss');
  });

  test('sends what was written during a turn after it, one at a time', async ({ page }) => {
    const queue = page.getByRole('region', { name: 'Queued messages' });
    const turns = async () =>
      (await sent(page, 'turn/start')).map(({ input }) => (input as { text: string }).text);
    await send(page, 'fixture:hold');
    await expect(header(page)).toContainText('Working');
    for (const text of ['fixture:hold second', 'third']) await send(page, text);
    await composer(page).fill('/model glm-4.6');
    await composer(page).press('Enter');
    await expect(transcript(page)).toContainText('/model works once this turn has ended.');
    await composer(page).fill('not sent yet');
    await expect(queue.getByRole('listitem')).toHaveCount(2);
    await queue.getByRole('button', { name: 'Remove queued message 2' }).click();
    expect(await turns()).toEqual(['fixture:hold']);

    await fixture(page, 'endTurn', { threadId: 'preview-thread-1' });
    await expect(queue).toHaveCount(0);
    await expect.poll(turns).toEqual(['fixture:hold', 'fixture:hold second']);
    await expect(composer(page)).toHaveValue('not sent yet');
    // Nobody left, so there was nothing to tell.
    expect(await seen(page, 'notices')).toEqual([]);
  });

  test('does not send the draft when a click on Stop ends the turn', async ({ page }) => {
    await send(page, 'fixture:hold');
    await expect(header(page)).toContainText('Working');
    await composer(page).fill('not sent yet');
    await page.getByRole('button', { name: 'Stop', exact: true }).dblclick();
    await expect(header(page)).toContainText('Interrupted');
    await expect(composer(page)).toHaveValue('not sent yet');
    await expect(page.getByRole('button', { name: 'Send message' })).toBeEnabled();
    expect(await sent(page, 'turn/start')).toHaveLength(1);
  });

  test('tells about sessions that are not on screen, and waits with an update', async ({
    page,
  }) => {
    await page.goto('/preview-app.html?update=0.7.0');
    await expect(page.locator('.update-banner')).toContainText('Relaunch to use it.');
    await page.reload();
    await send(page, 'Add a boss phase');
    await expect(page.getByRole('button', { name: 'Allow once' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Relaunch now' })).toBeDisabled();
    await expect.poll(() => seen(page, 'waitingCount')).toBe(1);

    await page.getByRole('button', { name: /New session/ }).click();
    await send(page, 'fixture:hold');
    await goTo(page, 'Add a boss phase');
    await fixture(page, 'endTurn', { threadId: 'preview-thread-2' });
    await expect.poll(() => seen(page, 'notices')).toEqual(['finished en']);
    await page.getByRole('button', { name: 'Reject' }).click();
    await expect.poll(() => seen(page, 'waitingCount')).toBe(0);
  });

  test('goes on in a fork and leaves the original alone', async ({ page }) => {
    const original = row(page, '制作一个打飞机的小游戏').first();
    await original.hover();
    await original.getByRole('button', { name: /^Fork session/ }).click();
    const fork = row(page, '制作一个打飞机的小游戏 (fork)');
    await expect(fork.locator('.sb-session-main')).toHaveAttribute('aria-current', 'page');
    await send(page, 'fixture:hold');
    await expect(fork).toContainText('Working');
    expect((await sent(page, 'turn/start')).map(({ threadId }) => threadId)).toEqual([
      '2026-06-02-aaa111-fork',
    ]);
  });

  test('sorts interleaved output into its own transcript', async ({ page }) => {
    await send(page, 'fixture:hold');
    await expect(header(page)).toContainText('Working');
    await page.getByRole('button', { name: /New session/ }).click();
    await send(page, 'fixture:hold');
    await expect(header(page)).toContainText('Working');
    const [a, b] = ['preview-thread-1', 'preview-thread-2'];
    for (const n of [1, 2, 3]) {
      await say(page, a!, `first-${n} `);
      await say(page, b!, `second-${n} `);
    }
    await expect(transcript(page)).toContainText('second-1 second-2 second-3');
    await expect(transcript(page)).not.toContainText('first-');

    // A background ending is shown until the session is opened.
    await fixture(page, 'endTurn', { threadId: a, status: 'failed' });
    const failed = page.locator('.sidebar .item').filter({ hasText: 'Failed' });
    await expect(failed).toHaveCount(1);
    await failed.locator('.sb-session-main').click();
    await expect(transcript(page)).toContainText('Working on it. first-1 first-2 first-3');
    await expect(transcript(page)).not.toContainText('second-');
    await expect(failed).toHaveCount(0);
  });

  test('is ready again after a turn that ended before its start was answered', async ({ page }) => {
    await send(page, 'fixture:fast');
    await expect(transcript(page)).toContainText('Done before you knew it.');
    await expect(header(page)).toContainText('Completed');
    await expect(composer(page)).toBeEnabled();
    await send(page, 'fixture:fast');
    await expect(transcript(page).getByText('Done before you knew it.')).toHaveCount(2);
  });
});

test.describe('with workspaces and the needs-me queue', () => {
  test.beforeEach(async ({ page }) => {
    await open(page, PARALLEL);
    await expect(page.getByRole('button', { name: 'Needs me, 2 waiting' })).toBeVisible();
  });
  const panel = (page: Page): Locator => page.getByRole('complementary', { name: 'Needs me' });
  const showPanel = (page: Page): Promise<void> =>
    page.getByRole('button', { name: /^Needs me,/ }).click();

  test('answers sessions from the queue without leaving the one on screen', async ({ page }) => {
    await composer(page).fill('a draft I am in the middle of');
    await showPanel(page);
    await expect(panel(page).locator('.attention-item')).toHaveCount(5);
    await expect(panel(page).locator('h5')).toHaveText([
      'Waiting on you · 2',
      'Failed · 1',
      'Finished · 1',
      'Running · 1',
    ]);

    await panel(page)
      .getByRole('region', { name: 'Approval for Add a second phase to the boss' })
      .getByRole('button', { name: 'Reject' })
      .click();
    await expect(page.getByRole('button', { name: 'Needs me, 1 waiting' })).toBeVisible();
    const question = panel(page).getByRole('form', {
      name: 'Question from Make it playable on a phone',
    });
    await question.getByRole('radio', { name: /Drag anywhere/ }).check();
    await question.getByRole('button', { name: 'Send answer' }).click();
    await expect(page.getByRole('button', { name: 'Needs me, 0 waiting' })).toBeVisible();

    expect(await sent(page, 'approval/respond')).toEqual([
      {
        threadId: 'parallel-approval',
        turnId: 'parallel-approval-now',
        requestId: 'parallel-approval-request',
        decision: 'deny',
      },
    ]);
    expect(await sent(page, 'user-input/respond')).toMatchObject([
      { threadId: 'parallel-question', answer: 'Drag anywhere' },
    ]);
    await expect(composer(page)).toHaveValue('a draft I am in the middle of');
  });

  test('stores the rule on screen when asked to allow always', async ({ page }) => {
    await showPanel(page);
    const approval = panel(page).getByRole('region', {
      name: 'Approval for Add a second phase to the boss',
    });
    const rule = 'Bash(=pnpm test --filter game)';
    await expect(approval).toContainText(`adds the rule ${rule} for this project`);
    await approval.getByRole('button', { name: 'Always allow' }).click();
    await expect(page.getByRole('button', { name: 'Needs me, 1 waiting' })).toBeVisible();
    expect(await sent(page, 'approval/respond')).toMatchObject([{ decision: 'always', rule }]);
  });

  test('clears what is over, and keeps an item whose reply failed', async ({ page }) => {
    await showPanel(page);
    await panel(page).getByRole('button', { name: 'Clear Loop the background music' }).click();
    await expect(panel(page).getByRole('region', { name: 'Failed' })).toHaveCount(0);
    expect(await sent(page, 'attention/ack')).toEqual([{ id: 'failed:parallel-failed-first' }]);
    await panel(page).getByRole('button', { name: 'Clear done' }).click();
    await expect(panel(page).getByRole('region', { name: 'Finished' })).toHaveCount(0);
    await expect(panel(page)).toBeFocused();

    await fixture(page, 'failNextRequest', 'approval/respond');
    const approval = panel(page).getByRole('region', { name: /^Approval for/ });
    await approval.getByRole('button', { name: 'Allow once' }).click();
    await expect(approval.getByRole('alert')).toContainText('Fixture request failed');
    await expect(approval.getByRole('button', { name: 'Allow once' })).toBeEnabled();
  });

  test('reads the list once per change and ignores a late notice', async ({ page }) => {
    await showPanel(page);
    const before = (await sent(page, 'attention/list')).length;
    await fixture(page, 'staleAttention');
    await fixture(page, 'endTurn', { threadId: 'parallel-running' });
    await expect(panel(page).getByRole('region', { name: 'Finished' })).toContainText(
      'Add sound to every weapon',
    );
    expect((await sent(page, 'attention/list')).length).toBe(before + 1);
  });

  test('opens a waiting session, where the same request can be answered', async ({ page }) => {
    await showPanel(page);
    await panel(page)
      .getByRole('button', { name: 'Open session Add a second phase to the boss' })
      .click();
    const prompt = transcript(page).getByRole('region', { name: 'Tool approval' });
    await expect(prompt).toContainText('requires approval: pnpm test --filter game');
    await expect(header(page)).toContainText('task/boss-phase');
    await prompt.getByRole('button', { name: 'Allow once' }).click();
    await expect(prompt).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Needs me, 1 waiting' })).toBeVisible();
    await expect(header(page)).toContainText('Completed');
  });

  test('groups sessions by workspace and explains a setup that did not run', async ({ page }) => {
    const touch = page.getByRole('region', { name: 'Workspace touch-controls' });
    await expect(touch).toContainText('task/touch-controls');
    await expect(touch).toContainText('Setup not approved');
    await expect(touch).toContainText('Needs an answer');
    await expect(page.getByRole('region', { name: 'Workspace boss-phase' })).toContainText(
      '3 changed · 2 ahead',
    );
    await touch.locator('.sb-session-main').click();
    await expect(page.locator('.workspace-notice')).toContainText(
      'The setup script has not been approved, so it has not run.',
    );
  });

  test('starts a session in a new workspace, bringing the typed text', async ({ page }) => {
    await composer(page).fill('Try a dark theme');
    await page.getByRole('button', { name: 'New session in a new workspace' }).click();
    const form = page.getByRole('form', { name: 'New workspace' });
    await form.getByRole('textbox', { name: 'Task name' }).fill('boss-phase');
    await page.keyboard.press('Enter');
    await expect(form.getByRole('alert')).toHaveText(
      'A workspace named boss-phase already exists.',
    );
    await form.getByRole('textbox', { name: 'Task name' }).fill('dark-theme');
    await page.keyboard.press('Enter');

    await expect(form).toHaveCount(0);
    await expect(header(page)).toContainText('task/dark-theme');
    await expect(composer(page)).toHaveValue('Try a dark theme');
    await expect(composer(page)).toBeFocused();
    await composer(page).press('Enter');
    await expect(page.getByRole('button', { name: 'Allow once' })).toBeVisible();
    expect(await sent(page, 'thread/start')).toMatchObject([
      { cwd: '/Users/oratis/.deepcode/worktrees/dark-theme' },
    ]);
    await expect(page.getByRole('region', { name: 'Workspace dark-theme' })).toContainText(
      'Needs approval',
    );
  });

  test('leaves the screen alone when the user went on while the workspace was made', async ({
    page,
  }) => {
    const create = async (name: string): Promise<void> => {
      await fixture(page, 'deferNextRequest', 'workspaces/create');
      await page.getByRole('button', { name: 'New session in a new workspace' }).click();
      await page.getByRole('textbox', { name: 'Task name' }).fill(name);
      await page.keyboard.press('Enter');
    };
    const finish = async (name: string): Promise<void> => {
      await fixture(page, 'releaseRequest', 'workspaces/create');
      await expect(page.getByRole('region', { name: `Workspace ${name}` })).toBeVisible();
      await expect(page.getByRole('form', { name: 'New workspace' })).toHaveCount(0);
    };

    // Reading another session.
    await create('dark-theme');
    await goTo(page, 'Explain how scoring works');
    await finish('dark-theme');
    await expect(transcript(page)).toContainText('Score is kept in');
    await expect(header(page)).not.toContainText('task/dark-theme');

    // The same session, but about to type in it.
    await create('light-theme');
    await composer(page).click();
    await finish('light-theme');
    await page.keyboard.type('and the bonus?');
    await expect(composer(page)).toHaveValue('and the bonus?');
    await expect(header(page)).not.toContainText('task/light-theme');

    // Another session, still loading when the workspace is ready.
    await create('blue-theme');
    await fixture(page, 'deferNextRequest', 'thread/resume');
    await goTo(page, 'Add a second phase to the boss');
    await expect(page.locator('.sidebar').getByRole('status')).toContainText('Opening session');
    await finish('blue-theme');
    await fixture(page, 'releaseRequest', 'thread/resume');
    await expect(header(page)).toContainText('task/boss-phase');

    // Somewhere else in the app.
    await create('sepia-theme');
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await finish('sepia-theme');
    await expect(composer(page)).toHaveCount(0);
  });

  test('stays usable while a workspace is slowly made or archived', async ({ page }) => {
    page.on('dialog', (dialog) => void dialog.accept());
    const form = page.getByRole('form', { name: 'New workspace' });
    const start = async (name: string): Promise<void> => {
      await fixture(page, 'deferNextRequest', 'workspaces/create');
      await page.getByRole('button', { name: 'New session in a new workspace' }).click();
      await page.getByRole('textbox', { name: 'Task name' }).fill(name);
      await page.keyboard.press('Enter');
      await page.getByRole('button', { name: 'Hide' }).click();
      await expect(form).toHaveCount(0);
    };
    // Closed before it was done: it shows up in the list and takes nothing over.
    await start('dark-theme');
    await page.getByRole('button', { name: 'New session in a new workspace' }).click();
    await fixture(page, 'releaseRequest', 'workspaces/create');
    await expect(page.getByRole('region', { name: 'Workspace dark-theme' })).toBeVisible();
    await expect(header(page)).not.toContainText('task/dark-theme');
    await expect(form).toBeVisible();
    await page.keyboard.press('Escape');
    // A failure is still reported.
    await fixture(page, 'failNextRequest', 'workspaces/create');
    await start('light-theme');
    await fixture(page, 'releaseRequest', 'workspaces/create');
    const alert = page.locator('.sidebar').getByRole('alert');
    await expect(alert).toContainText('The workspace was not created');

    await fixture(page, 'endTurn', { threadId: 'parallel-question' });
    await fixture(page, 'deferNextRequest', 'workspaces/archive');
    await page.getByRole('button', { name: 'Archive workspace touch-controls' }).click();
    const leaving = page.getByRole('region', { name: 'Workspace touch-controls' });
    await expect(leaving).toContainText('Archiving…');
    await expect(leaving.locator('.sb-session-main')).toBeDisabled();
    await goTo(page, 'Explain how scoring works');
    await expect(transcript(page)).toContainText('Score is kept in');
    await expect(composer(page)).toBeEnabled();
    await fixture(page, 'releaseRequest', 'workspaces/archive');
    await expect(leaving).toHaveCount(0);
    await expect(transcript(page)).toContainText('Score is kept in');
  });

  test('lets a project be picked while a workspace is archived', async ({ page }) => {
    page.on('dialog', (dialog) => void dialog.accept());
    const region = page.getByRole('region', { name: 'Workspace touch-controls' });
    await fixture(page, 'endTurn', { threadId: 'parallel-question' });
    await region.locator('.sb-session-main').click();
    await expect(header(page)).toContainText('task/touch-controls');
    const picker = page.getByRole('heading', { name: 'Pick a project folder.' });
    const archiveThenSwitch = async (): Promise<void> => {
      await fixture(page, 'deferNextRequest', 'workspaces/archive');
      await page.getByRole('button', { name: 'Archive workspace touch-controls' }).click();
      await page.getByRole('button', { name: 'Switch project folder' }).click();
      await expect(picker).toBeVisible();
      await fixture(page, 'releaseRequest', 'workspaces/archive');
    };

    await fixture(page, 'failNextRequest', 'workspaces/archive');
    await archiveThenSwitch();
    await page.getByRole('button', { name: /folder/i }).click();
    const alert = page.locator('.sidebar').getByRole('alert');
    await expect(alert).toContainText('touch-controls was not archived');

    await region.locator('.sb-session-main').click();
    await archiveThenSwitch();
    await page.waitForTimeout(200);
    await expect(picker).toBeVisible();
  });

  test('archives a workspace, or says why the server would not', async ({ page }) => {
    page.on('dialog', (dialog) => void dialog.accept());
    const archive = (name: string): Locator =>
      page.getByRole('button', { name: `Archive workspace ${name}` });
    await expect(archive('boss-phase')).toBeDisabled(); // its turn is not over
    await fixture(page, 'endTurn', { threadId: 'parallel-approval' });
    await archive('boss-phase').click();
    const refusal = page.locator('.sidebar').getByRole('alert');
    await expect(refusal).toContainText('boss-phase was not archived');
    await expect(refusal).toContainText('3 files with uncommitted changes');

    await page
      .getByRole('region', { name: 'Workspace touch-controls' })
      .locator('.sb-session-main')
      .click();
    await fixture(page, 'endTurn', { threadId: 'parallel-question' });
    await archive('touch-controls').click();
    await expect(page.locator('.sidebar').getByRole('status')).toContainText(
      'Branch task/touch-controls is kept.',
    );
    await expect(page.getByRole('region', { name: 'Workspace touch-controls' })).toHaveCount(0);
    // Its folder is gone, so the conversation on screen moved back to the project.
    await expect(header(page)).not.toContainText('task/touch-controls');
    await expect(composer(page)).toBeEnabled();
  });

  test('can be worked by keyboard alone', async ({ page }) => {
    await page.getByRole('button', { name: /^Needs me,/ }).focus();
    await page.keyboard.press('Enter');
    const allow = panel(page).getByRole('button', { name: 'Allow once' });
    for (let i = 0; i < 40; i++) {
      if (await allow.evaluate((button) => button === document.activeElement)) break;
      await page.keyboard.press('Shift+Tab');
    }
    await expect(allow).toBeFocused();
    await expect(allow).toBeEnabled();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('button', { name: 'Needs me, 1 waiting' })).toBeVisible();
    await expect(panel(page)).toBeFocused();
  });

  test('does not approve what a click or key press was not meant for', async ({ page }) => {
    // Straight into the page, as a real double-click is: Playwright would wait
    // until the button is ready.
    const press = (target: Locator): Promise<void> =>
      target.evaluate((button: HTMLButtonElement) => button.click());
    const decided = async (): Promise<unknown[]> =>
      (await sent(page, 'approval/respond')).map(({ requestId }) => requestId);
    const ask = (requestId: string): Promise<void> =>
      fixture(page, 'event', {
        type: 'approval.requested',
        threadId: 'parallel-approval',
        turnId: 'parallel-approval-now',
        requestId,
        toolName: 'Bash',
        reason: `requires approval: ${requestId}`,
      });
    await goTo(page, 'Add a second phase to the boss');
    const prompt = transcript(page).getByRole('region', { name: 'Tool approval' });
    const allow = prompt.getByRole('button', { name: 'Allow once' });
    await ask('second');
    await expect(prompt).toContainText('requires approval: second');
    await press(allow);
    expect(await decided()).toEqual([]);
    await expect(allow).toBeEnabled();

    // Answering it brings back the first request, in the same place.
    await press(allow);
    await expect(prompt).toContainText('pnpm test --filter game');
    await press(allow);
    await allow.focus();
    await page.keyboard.press('Enter');
    await page.keyboard.press('Space');
    expect(await decided()).toEqual(['second']);
    // Declining needs no such care.
    await press(prompt.getByRole('button', { name: 'Reject' }));
    await expect.poll(decided).toEqual(['second', 'parallel-approval-request']);
  });

  test('does not approve an item that moved under the pointer', async ({ page }) => {
    await fixture(page, 'event', {
      type: 'approval.requested',
      threadId: 'parallel-running',
      turnId: 'parallel-running-now',
      requestId: 'later',
      toolName: 'Bash',
      reason: 'requires approval: rm -rf assets',
    });
    await showPanel(page);
    const approval = (title: string): Locator =>
      panel(page)
        .getByRole('region', { name: `Approval for ${title}` })
        .getByRole('button', { name: 'Allow once' });
    const later = approval('Add sound to every weapon');
    await expect(later).toBeEnabled();
    const top = async (): Promise<number> => (await later.boundingBox())!.y;
    const before = await top();
    await later.focus();
    // The same press a moment ago would have been fine: the list moves now.
    await fixture(page, 'endTurn', { threadId: 'parallel-approval', status: 'failed' });
    await expect.poll(top).toBeLessThan(before);
    await expect(later).toBeFocused();
    await page.keyboard.press('Enter');
    await later.evaluate((button: HTMLButtonElement) => button.click());
    expect(await sent(page, 'approval/respond')).toEqual([]);
    await later.click(); // waits until it is ready
    await expect.poll(() => sent(page, 'approval/respond')).toMatchObject([{ requestId: 'later' }]);
  });

  test('fits a narrow window', async ({ page }) => {
    await page.setViewportSize({ width: 800, height: 700 });
    await showPanel(page);
    await expect(panel(page).getByRole('button', { name: 'Allow once' })).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
    // The panel lies over the conversation here, so opening one uncovers it.
    await panel(page)
      .getByRole('button', { name: 'Open session Add a second phase to the boss' })
      .click();
    await expect(panel(page)).toHaveCount(0);
    await expect(transcript(page)).toContainText('This turn was already running');
    await expect(composer(page)).toBeVisible();
  });
});

test('a message of another session says whose it is, and leads there', async ({ page }) => {
  await open(page, PARALLEL);
  await goTo(page, 'Explain how scoring works');
  await fixture(page, 'message', {
    to: 'parallel-finished',
    from: 'parallel-running',
    text: 'Which file has the sound list?',
  });
  const message = transcript(page).locator('.msg.user').last();
  await expect(message).toContainText('Written by the agent of another session:');
  await expect(message).toContainText('Which file has the sound list?');
  await expect(transcript(page)).toContainText('I look into it.');
  // The turn is the user's to stop, like any other.
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible();
  await message.getByRole('button', { name: 'Add sound to every weapon' }).click();
  await expect(header(page)).toContainText('sound-effects-and-music');
});

for (const colorScheme of ['light', 'dark'] as const) {
  test.describe(`with the system set to ${colorScheme}`, () => {
    test.use({ colorScheme });
    test('records the parallel views', async ({ page }, testInfo) => {
      const shot = (name: string): Promise<Buffer> =>
        page.screenshot({ path: testInfo.outputPath(`${name}-${colorScheme}.png`) });
      await open(page, PARALLEL);
      await expect(page.getByRole('region', { name: 'Workspace boss-phase' })).toBeVisible();
      await page.getByRole('button', { name: /^Needs me,/ }).click();
      await goTo(page, 'Add a second phase to the boss');
      await expect(transcript(page).getByRole('region', { name: 'Tool approval' })).toBeVisible();
      await shot('queue');
      await goTo(page, 'Make it playable on a phone');
      await expect(page.locator('.workspace-notice')).toBeVisible();
      await page.getByRole('button', { name: 'New session in a new workspace' }).click();
      await page.getByRole('button', { name: /^Needs me,/ }).click();
      await shot('workspace');
      await page.setViewportSize({ width: 800, height: 700 });
      await page.getByRole('button', { name: /^Needs me,/ }).click();
      await shot('narrow');
      await page.setViewportSize({ width: 1280, height: 800 });
      await open(page, '/preview-app.html');
      await shot('no-capabilities');
    });
  });
}
