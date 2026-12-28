// One task several times over, against the preview's scripted app-server.

import { expect, test, type Locator, type Page } from '@playwright/test';

type Fixture = Record<string, (arg?: unknown) => unknown> & {
  protocolRequests: Array<{ method: string; params: Record<string, unknown> }>;
};

const fixture = (page: Page, action: string, argument?: unknown): Promise<void> =>
  page.evaluate(
    async ([name, arg]) => {
      const host = window as unknown as { __DEEPCODE_FIXTURE__: Fixture };
      await host.__DEEPCODE_FIXTURE__[name as string]!(arg);
    },
    [action, argument] as const,
  );
const sent = (page: Page, method: string): Promise<Array<Record<string, unknown>>> =>
  page.evaluate(
    (wanted) =>
      (window as unknown as { __DEEPCODE_FIXTURE__: Fixture }).__DEEPCODE_FIXTURE__.protocolRequests
        .filter((request) => request.method === wanted)
        .map(({ params }) => params),
    method,
  );

const composer = (page: Page): Locator => page.getByRole('textbox', { name: 'Message DeepCode' });
const form = (page: Page): Locator => page.getByRole('form', { name: 'Several attempts' });
const card = (page: Page, number: number): Locator =>
  page.getByRole('listitem', { name: `Attempt ${number}`, exact: true });

async function openForm(page: Page): Promise<void> {
  await page.getByTitle('Attach / commands / memory').click();
  await page.getByRole('menuitem', { name: /Several attempts/ }).click();
}

async function start(page: Page, count: 2 | 3 | 4): Promise<void> {
  await composer(page).fill('Check the name at login');
  await openForm(page);
  await form(page)
    .getByRole('radio', { name: String(count) })
    .check();
  await form(page)
    .getByRole('button', { name: `Start ${count} attempts` })
    .click();
  await expect(card(page, count)).toBeVisible();
}

test.beforeEach(async ({ page }) => {
  await page.goto('/preview-app.html?capabilities=workspaces,attempts,attention');
  await expect(page.locator('.app-shell')).toBeVisible();
});

test('starts them with a model each, in the mode of the composer', async ({ page }) => {
  await openForm(page);
  // Without a task there is nothing to attempt.
  await expect(form(page).getByRole('button', { name: 'Start 2 attempts' })).toBeDisabled();
  await composer(page).fill('Check the name at login\nWith tests.');
  await expect(form(page)).toContainText('changes that are not committed are not in them');
  await expect(form(page)).toContainText('Permission mode of all of them: Default');
  await form(page).getByRole('radio', { name: '3' }).check();
  const second = form(page).getByLabel('Model of attempt 2');
  const other = await second
    .locator('option:not(:checked)')
    .first()
    .evaluate((option: HTMLOptionElement) => option.value);
  await second.selectOption(other);
  await form(page).getByRole('button', { name: 'Start 3 attempts' }).click();

  await expect(page.getByRole('listitem', { name: /^Attempt \d$/ })).toHaveCount(3);
  const [params] = await sent(page, 'attempts/start');
  expect(params).toMatchObject({
    source: '/Users/oratis/Projects/DeepCode/test',
    input: { text: 'Check the name at login\nWith tests.', mode: 'default' },
  });
  const models = (params!.attempts as Array<{ model: string }>).map(({ model }) => model);
  expect(models).toEqual([expect.any(String), other, models[0]]);
  expect(other).not.toBe(models[0]);
  // The text went to them.
  await page.getByRole('button', { name: '← Back to conversation' }).click();
  await expect(composer(page)).toHaveValue('');
});

test('says why they were not started, and keeps the text', async ({ page }) => {
  await composer(page).fill('Check the name at login');
  await openForm(page);
  await fixture(page, 'failNextRequest', 'attempts/start');
  await form(page).getByRole('button', { name: 'Start 2 attempts' }).click();
  await expect(form(page).getByRole('alert')).toHaveText('Fixture request failed');
  await expect(composer(page)).toHaveValue('Check the name at login');
});

test('is not for a conversation that has begun', async ({ page }) => {
  await composer(page).fill('fixture:fast');
  await composer(page).press('Enter');
  await expect(page.locator('.conversation-view')).toContainText('Done before you knew it.');
  await page.getByTitle('Attach / commands / memory').click();
  await expect(page.getByRole('menuitem', { name: /Several attempts/ })).toBeDisabled();
});

test('compares what they did, file by file', async ({ page }) => {
  await start(page, 2);
  await expect(card(page, 1)).toContainText('Finished');
  await expect(card(page, 1)).toContainText('No new dependency');
  await expect(card(page, 2)).toContainText('Working…');
  await fixture(page, 'endTurn', { threadId: 'attempt-thread-2' });
  // Without waiting for the next look: a turn that ends says so.
  await expect(card(page, 2)).toContainText('Finished', { timeout: 2_000 });
  await expect(card(page, 2)).toContainText('Files: 2');

  const files = page.getByRole('region', { name: 'Changed files' });
  await expect(files.getByRole('row')).toHaveText([
    /File.*Attempt 1.*Attempt 2/s,
    /src\/login\.ts.*\+2 −1.*\+1 −1/s,
    /src\/guard\.ts.*–.*\+1 −1/s,
  ]);
  await files.getByRole('button', { name: 'src/login.ts' }).click();
  await expect(page.getByRole('region', { name: 'src/login.ts in attempt 1' })).toContainText(
    'if (!known(user))',
  );
  await expect(page.getByRole('region', { name: 'src/login.ts in attempt 2' })).toContainText(
    'return guard(user);',
  );
  await files.getByRole('button', { name: 'src/guard.ts' }).click();
  await expect(page.getByRole('region', { name: 'src/guard.ts in attempt 1' })).toContainText(
    'Not changed',
  );
  expect(await sent(page, 'workspace/diff')).toHaveLength(3);
});

test('keeps one, after saying what becomes of the others', async ({ page }) => {
  await start(page, 3);
  await card(page, 1).getByRole('button', { name: 'Keep this one…' }).click();
  const keep = page.getByRole('form', { name: 'Keep attempt 1' });
  await expect(keep).toContainText('committed to their branches');
  await expect(keep.getByRole('listitem')).toHaveText([
    'Attempt 2: task/set-1-2 · still at work, and stopped first',
    'Attempt 3: task/set-1-3 · still at work, and stopped first',
  ]);
  await keep.getByRole('button', { name: 'Cancel' }).click();
  expect(await sent(page, 'attempts/keep')).toEqual([]);

  await fixture(page, 'attemptStuck', { number: 3, reason: 'A merge is unfinished here.' });
  await card(page, 1).getByRole('button', { name: 'Keep this one…' }).click();
  await keep.getByRole('button', { name: 'Keep attempt 1' }).click();
  await expect(page.getByRole('main')).toContainText(
    'Attempt 2 is put away. Everything it did is on branch task/set-1-2.',
  );
  await expect(page.getByRole('main')).toContainText(
    'Attempt 3 was not put away, and nothing of it is lost: A merge is unfinished here.',
  );
  expect(await sent(page, 'attempts/keep')).toEqual([
    { set: 'set-1', workspaceId: 'ws-set-1-1', others: ['ws-set-1-2', 'ws-set-1-3'] },
  ]);
  await expect(card(page, 2)).toContainText('Put away');
  // Once more, for the one that is left.
  await card(page, 1).getByRole('button', { name: 'Keep this one…' }).click();
  await keep.getByRole('button', { name: 'Keep attempt 1' }).click();
  await expect(card(page, 3)).toContainText('Put away');
  await expect(page.getByRole('button', { name: 'Keep this one…' })).toHaveCount(0);
  await card(page, 1).getByRole('button', { name: 'Open session' }).click();
  await expect(page.locator('.conversation-view')).toContainText('No new dependency');
});

test('can be compared again from the sidebar, and leaves a folder that is gone', async ({
  page,
}) => {
  await start(page, 2);
  await card(page, 2).getByRole('button', { name: 'Open session' }).click();
  await expect(composer(page)).toBeVisible();
  const group = page.getByRole('region', { name: 'Workspace Check the name at login (2)' });
  await expect(group).toContainText('Attempt 2 of 2');
  await group.getByRole('button', { name: 'Compare' }).click();
  await card(page, 1).getByRole('button', { name: 'Keep this one…' }).click();
  await page.getByRole('button', { name: 'Keep attempt 1' }).click();
  // The comparison stays on screen. The conversation behind it was in that folder.
  await expect(card(page, 2)).toContainText('Put away');
  await expect(group).toHaveCount(0);
  await page.getByRole('button', { name: '← Back to conversation' }).click();
  await expect(page.locator('.conversation-view')).toContainText('What are we building?');
});
