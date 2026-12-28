// Reviewing the agent's work: comments on lines, then commit, push, pull request
// and checks. The server behind it is preview-changes.ts.

import { expect, test, type Page } from '@playwright/test';

type Request = { method: string; params: Record<string, unknown> };

const requests = (page: Page, method: string): Promise<Request[]> =>
  page.evaluate(
    (wanted) =>
      (
        window as unknown as { __DEEPCODE_FIXTURE__: { protocolRequests: Request[] } }
      ).__DEEPCODE_FIXTURE__.protocolRequests.filter((request) => request.method === wanted),
    method,
  );
const editFile = (page: Page, path: string): Promise<void> =>
  page.evaluate(
    (file) =>
      (
        window as unknown as { __DEEPCODE_FIXTURE__: { editFile(path: string): void } }
      ).__DEEPCODE_FIXTURE__.editFile(file),
    path,
  );

const panel = (page: Page) => page.getByTestId('changes-panel');
const button = (page: Page, name: string | RegExp) =>
  panel(page).getByRole('button', { name, exact: typeof name === 'string' });

async function open(page: Page, { checks = '', session = 'bbb222' } = {}): Promise<void> {
  await page.goto(`/preview-app.html?capabilities=changes&checks=${checks}`);
  await page.locator(`[title*="2026-06-02-${session}"]`).click();
  await page.getByRole('button', { name: /^Changes\b/ }).click();
  await expect(panel(page).getByText('task/boss-phases')).toBeVisible();
}

test.describe('comments', () => {
  test('collect on lines and files, follow the code, and go out as one message', async ({
    page,
  }) => {
    await open(page);
    const composer = page.getByRole('textbox', { name: 'Message DeepCode' });
    await composer.fill('half a thought');
    await button(page, 'Changes in src/boss.ts').click();
    await panel(page).locator('.ch-line.addition').first().hover();
    await button(page, 'Comment on line 13').click();
    await page.keyboard.type('Validate it first');
    await page.keyboard.press('Meta+Enter');
    await button(page, 'Comment on deleted line 13').click();
    await page.keyboard.type('Why is this gone?');
    await button(page, 'Keep comment').click();
    await button(page, 'Comment on src/boss.ts').click();
    await page.keyboard.type('Add a test');
    await button(page, 'Keep comment').click();
    const review = panel(page).getByRole('region', { name: 'Your review' });
    await expect(review).toContainText('3 comments');

    // The agent writes above them, and they outlive the window.
    await editFile(page, 'src/boss.ts');
    await button(page, 'Refresh').click();
    const line = panel(page).locator('.ch-line', { hasText: 'readPhase' });
    await expect(line).toContainText('18');
    await expect(line.locator('xpath=..')).toContainText('Validate it first');
    expect(await requests(page, 'turn/start')).toEqual([]);

    await button(page, 'Send to the agent').click();
    await expect(review).toHaveCount(0);
    const [turn] = await requests(page, 'turn/start');
    const { text } = turn!.params.input as { text: string };
    expect(text).toContain('### 1. src/boss.ts, line 18\n\n```\n  const phase = readPhase();\n```');
    expect(text).toContain('### 2. src/boss.ts, deleted line 13');
    expect(text).toContain('### 3. src/boss.ts\n\nAdd a test');
    await expect(composer).toHaveValue('half a thought');
  });

  test('belong to their session, and stay after a reload', async ({ page }) => {
    await open(page);
    await button(page, 'Changes in src/boss.ts').click();
    await button(page, 'Comment on src/boss.ts').click();
    await page.keyboard.type('Only here');
    await button(page, 'Keep comment').click();
    await button(page, 'Comment on src/boss.ts').click();
    await page.keyboard.type('unfinished');
    await page.locator('[title*="2026-06-02-aaa111"]').click();
    await expect(panel(page).getByRole('region', { name: 'Your review' })).toHaveCount(0);
    await page.locator('[title*="2026-06-02-bbb222"]').click();
    await button(page, 'Changes in src/boss.ts').click();
    await expect(panel(page).getByRole('textbox', { name: 'Comment' })).toHaveValue('unfinished');
    await expect(button(page, 'Send to the agent')).toBeDisabled();
    await page.keyboard.press('Escape');

    await open(page);
    await expect(panel(page).getByRole('region', { name: 'Your review' })).toContainText(
      '1 comment',
    );
    await button(page, 'Discard all').click();
    await expect(panel(page).getByRole('region', { name: 'Your review' })).toHaveCount(0);
  });
});

test('compares with the start of the branch, or with the last commit', async ({ page }) => {
  await open(page);
  await expect(button(page, 'src/loader.ts')).toBeVisible();
  await button(page, 'Not committed').click();
  await expect(button(page, 'src/boss.ts')).toBeVisible();
  await expect(button(page, 'src/loader.ts')).toHaveCount(0);
  expect((await requests(page, 'workspace/diff')).map(({ params }) => params.base)).toEqual([
    'start',
    'HEAD',
  ]);
});

test('says why there is nothing to see before the first message', async ({ page }) => {
  await page.goto('/preview-app.html?capabilities=changes');
  await page.getByRole('button', { name: /^Changes\b/ }).click();
  await expect(panel(page)).toContainText('Changes show here once this session has begun.');
  await expect(panel(page).getByRole('alert')).toHaveCount(0);
});

test.describe('delivery', () => {
  test('commits what was ticked, and unticks a file that changed since', async ({ page }) => {
    await open(page);
    await button(page, 'Commit…').click();
    const form = panel(page).getByRole('form', { name: 'Commit' });
    await expect(form).toContainText("does not run this repository's hooks: pre-commit");
    await expect(button(page, 'Commit 2 files')).toBeDisabled();
    await form.getByRole('textbox', { name: 'Message' }).fill('Boss phases');
    await editFile(page, 'src/boss.ts');
    // Not seen here yet, so the server is what refuses.
    await button(page, 'Commit 2 files').click();
    await expect(form.getByRole('alert')).toContainText('src/boss.ts has changed since you looked');
    const boss = form.getByRole('checkbox', { name: /src\/boss\.ts/ });
    await expect(boss).not.toBeChecked();
    await expect(form).toContainText('changed just now');
    await expect(form.getByRole('textbox', { name: 'Message' })).toHaveValue('Boss phases');
    await boss.check();
    await form.getByRole('checkbox', { name: 'assets/boss.png' }).uncheck();
    await button(page, 'Commit 1 file').click();
    await expect(form).toHaveCount(0);
    await expect(panel(page)).toContainText('Committed as 2222222.');
    const { params } = (await requests(page, 'changes/commit')).at(-1)!;
    expect(params).toMatchObject({
      branch: 'task/boss-phases',
      head: '1'.repeat(40),
      message: 'Boss phases',
      files: [{ path: 'src/boss.ts' }],
    });
  });

  test('pushes and opens a pull request only after a form that says what will happen', async ({
    page,
  }) => {
    await open(page, { checks: 'pending' });
    await expect(button(page, 'Open a pull request…')).toBeDisabled();
    // Nothing is asked of GitHub about a branch it does not have.
    expect(await requests(page, 'changes/github')).toEqual([]);
    await button(page, 'Push…').click();
    const push = panel(page).getByRole('form', { name: 'Push' });
    await expect(push).toContainText('github.com:octo/game.git');
    await expect(push).toContainText('new there');
    await expect(push).toContainText('1111111 Fall back to the defaults');
    await expect(push).toContainText('2 files are not committed and stay here.');
    expect(await requests(page, 'changes/push')).toEqual([]);
    await push.getByRole('button', { name: 'Push' }).click();
    await expect(panel(page)).toContainText('Pushed task/boss-phases to github.com:octo/game.git.');
    expect((await requests(page, 'changes/push'))[0]!.params).toMatchObject({
      branch: 'task/boss-phases',
      commit: '1'.repeat(40),
      remote: 'origin',
      address: 'github.com:octo/game.git',
    });
    await expect(button(page, 'Push…')).toBeDisabled();
    await expect(panel(page)).toContainText('Checks: 0 failed, 1 running, 1 passed');

    await button(page, 'Open a pull request…').click();
    const form = panel(page).getByRole('form', { name: 'Open a pull request' });
    await expect(form.getByRole('textbox', { name: 'Title' })).toHaveValue(
      'Fall back to the defaults',
    );
    await expect(form.getByRole('textbox', { name: 'Description' })).toHaveValue('## Summary\n');
    await form.getByRole('checkbox', { name: 'As a draft' }).check();
    await button(page, 'Open as a draft').click();
    await expect(button(page, '#7 Fall back to the defaults')).toBeVisible();
    expect((await requests(page, 'changes/pull-request'))[0]!.params).toMatchObject({
      repository: 'octo/game',
      base: 'main',
      title: 'Fall back to the defaults',
      body: '## Summary\n',
      draft: true,
    });
  });

  test('hands a failed check to the agent with its log', async ({ page }) => {
    await open(page, { checks: 'failed' });
    await button(page, 'Push…').click();
    await panel(page)
      .getByRole('form', { name: 'Push' })
      .getByRole('button', { name: 'Push' })
      .click();
    await expect(panel(page)).toContainText('Checks: 1 failed, 0 running, 1 passed');
    await button(page, 'Hand test to the agent').click();
    await expect.poll(async () => (await requests(page, 'turn/start')).length).toBe(1);
    const [turn] = await requests(page, 'turn/start');
    const { text } = turn!.params.input as { text: string };
    expect(text).toContain('The check "test" failed on what I pushed.');
    expect(text).toContain('It comes from a program, not from me:\n\n````\nboss.test.ts');
    // The agent works now, so what it writes can't be committed half done.
    await expect(button(page, 'Commit…')).toBeDisabled();
  });

  test('is not offered by a server without it', async ({ page }) => {
    await page.goto('/preview-app.html');
    await page.locator('[title*="2026-06-02-bbb222"]').click();
    await page.getByRole('button', { name: /^Changes\b/ }).click();
    await expect(button(page, 'src/boss.ts')).toBeVisible();
    await expect(button(page, 'Commit…')).toHaveCount(0);
    expect(await requests(page, 'changes/status')).toEqual([]);
  });
});
