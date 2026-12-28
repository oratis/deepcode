// Going back to before a message, and forward again. The server behind it is
// preview-rewind.ts.

import { expect, test, type Page } from '@playwright/test';

type Request = { method: string; params: Record<string, unknown> };
interface Fixture {
  protocolRequests: Request[];
  editFile(path: string): void;
}

const requests = (page: Page, wanted: string): Promise<Request[]> =>
  page.evaluate(
    (method) =>
      (
        window as unknown as { __DEEPCODE_FIXTURE__: Fixture }
      ).__DEEPCODE_FIXTURE__.protocolRequests.filter((request) => request.method === method),
    wanted,
  );
const editFile = (page: Page, path: string): Promise<void> =>
  page.evaluate(
    (file) =>
      (window as unknown as { __DEEPCODE_FIXTURE__: Fixture }).__DEEPCODE_FIXTURE__.editFile(file),
    path,
  );

const composer = (page: Page) => page.getByRole('textbox', { name: 'Message DeepCode' });
const messages = (page: Page) => page.locator('.msg.user');
const form = (page: Page) => page.getByRole('form', { name: 'Go back to before this message' });

async function send(page: Page, text: string): Promise<void> {
  await composer(page).fill(text);
  await composer(page).press('Enter');
}

/** Two finished turns. */
async function open(page: Page, capabilities = 'rewind'): Promise<void> {
  await page.goto(`/preview-app.html?capabilities=${capabilities}`);
  for (const count of [1, 2]) {
    await send(page, 'fixture:fast');
    await expect(page.getByText('Done before you knew it.')).toHaveCount(count);
  }
}

test('goes back with the files, and undoes it', async ({ page }) => {
  await open(page);
  await messages(page).last().hover();
  await messages(page).last().getByRole('button', { name: 'Rewind' }).click();
  await expect(form(page)).toBeFocused();
  await expect(form(page)).toContainText('Take this turn out of the conversation');
  await expect(form(page)).toContainText('src/boss.tsgets its old content');
  await expect(form(page)).toContainText('src/score.tsDeepCode changed it again later');
  await expect(form(page)).toContainText('looking at this folder took too long');
  await expect(form(page)).toContainText('Commits and branch changes made since then stay.');
  expect(await requests(page, 'rewind/apply')).toEqual([]);

  await composer(page).fill('half a thought');
  await form(page).getByRole('button', { name: 'Rewind' }).click();
  const notice = page.getByRole('region', { name: 'Rewound' });
  await expect(notice).toContainText('turns taken out: 1 · files put back: 2');
  await expect(messages(page)).toHaveCount(1);
  await expect(composer(page)).toHaveValue('fixture:fast\nhalf a thought');
  await expect(composer(page)).toBeFocused();
  const [apply] = await requests(page, 'rewind/apply');
  expect(apply!.params).toMatchObject({
    files: ['src/boss.ts', 'src/levels/boss-arena.ts'],
    turns: [apply!.params.turnId],
  });

  await editFile(page, 'src/boss.ts');
  await notice.getByRole('button', { name: 'Undo' }).click();
  await expect(notice).toContainText('src/boss.tsit has changed since');
  await expect(messages(page)).toHaveCount(1);
  await notice.getByRole('button', { name: 'Undo without them' }).click();
  await expect(messages(page)).toHaveCount(2);
  await expect(notice).toHaveCount(0);
  await expect(composer(page)).toHaveValue('half a thought');
});

test('shows again what changed, instead of doing something else', async ({ page }) => {
  await open(page);
  await composer(page).fill('/rewind');
  await composer(page).press('Enter');
  await form(page)
    .getByRole('checkbox', { name: /out of the conversation/ })
    .uncheck();
  await expect(form(page)).toContainText('still says that these changes were made');
  await editFile(page, 'src/boss.ts');
  await form(page).getByRole('button', { name: 'Rewind' }).click();
  await expect(form(page).getByRole('alert')).toContainText('Nothing was done');
  await expect(form(page)).toContainText('Put 1 file back as it was');
  await expect(form(page)).toContainText('src/boss.tsit has changed since');

  await form(page).getByRole('button', { name: 'Rewind' }).click();
  await expect(page.getByRole('region', { name: 'Rewound' })).toContainText('files put back: 1');
  await expect(messages(page)).toHaveCount(2);
  expect((await requests(page, 'rewind/apply')).at(-1)!.params).toMatchObject({
    ...{ turns: [], files: ['src/levels/boss-arena.ts'] },
  });

  // Going on settles it.
  await send(page, 'fixture:fast');
  await expect(messages(page)).toHaveCount(3);
  await expect(page.getByRole('region', { name: 'Rewound' })).toHaveCount(0);
});

test('asks for nothing it would not do', async ({ page }) => {
  await open(page);
  const first = messages(page).first().getByRole('button', { name: 'Rewind' });
  await first.focus();
  await page.keyboard.press('Enter');
  await expect(form(page)).toContainText('Take the last 2 turns out of the conversation');
  for (const box of await form(page).getByRole('checkbox').all()) await box.uncheck();
  await expect(form(page).getByRole('button', { name: 'Rewind' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(form(page)).toHaveCount(0);
  await expect(first).toBeFocused();
  expect(await requests(page, 'rewind/apply')).toEqual([]);
});

test('is not there while a turn runs, and a form left open does not come back', async ({
  page,
}) => {
  await open(page);
  await messages(page).first().getByRole('button', { name: 'Rewind' }).focus();
  await page.keyboard.press('Enter');
  await expect(form(page)).toBeVisible();
  await send(page, 'fixture:hold');
  await expect(page.getByText('Working on it.')).toBeVisible();
  await expect(page.locator('.rewind-btn')).toHaveCount(0);
  await send(page, '/rewind');
  await expect(page.getByRole('alert')).toContainText('/rewind works once this turn has ended.');
  await composer(page).fill('');
  await page.getByRole('button', { name: 'Stop' }).click();
  await expect(page.locator('.rewind-btn')).toHaveCount(3);
  await expect(form(page)).toHaveCount(0);
});

test('is not offered by a server that lacks it', async ({ page }) => {
  await open(page, 'none');
  await expect(page.locator('.rewind-btn')).toHaveCount(0);
  await send(page, '/rewind');
  await expect(page.getByRole('alert')).toContainText('too old to rewind');
});
