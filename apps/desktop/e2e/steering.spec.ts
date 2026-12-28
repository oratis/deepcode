// A message for the turn that is under way, from the composer and the queue.

import { expect, test, type Page } from '@playwright/test';

const read = (page: Page) =>
  page.evaluate(() =>
    (
      window as unknown as { __DEEPCODE_FIXTURE__: { readInbox(): Promise<void> } }
    ).__DEEPCODE_FIXTURE__.readInbox(),
  );
const composer = (page: Page) => page.getByRole('textbox', { name: 'Message DeepCode' });
const queue = (page: Page) => page.getByRole('region', { name: 'Queued messages' });

async function hold(page: Page, capabilities: string): Promise<void> {
  await page.goto(`/preview-app.html?capabilities=${capabilities}`);
  await composer(page).fill('fixture:hold');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: 'Stop' })).toBeEnabled();
}

test('goes into the running turn, which says when it has read it', async ({ page }) => {
  await hold(page, 'steering');
  await composer(page).fill('use pnpm');
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(composer(page)).toHaveValue('');
  await expect(queue(page)).toContainText('use pnpm');
  await expect(queue(page)).toContainText('Read after this step');
  await expect(queue(page).getByRole('button')).toHaveCount(0);

  await read(page);
  await expect(queue(page)).toHaveCount(0);
  await expect(page.locator('.conversation-view')).toContainText('use pnpm');
});

test('can be sent from the queue, or typed and sent with a button', async ({ page }) => {
  await hold(page, 'steering');
  await composer(page).fill('first');
  await page.keyboard.press('Enter');
  await composer(page).fill('second');
  await page.getByRole('button', { name: 'Send now', exact: true }).last().click();
  await expect(queue(page).getByRole('listitem')).toHaveCount(2);
  await queue(page).getByRole('button', { name: 'Send queued message 1 now' }).click();
  await expect(queue(page).getByText('Read after this step')).toHaveCount(2);
  await read(page);
  await expect(queue(page)).toHaveCount(0);
});

test('is not offered by a server that can not do it', async ({ page }) => {
  await hold(page, 'none');
  await composer(page).fill('first');
  await expect(page.getByRole('button', { name: 'Queue', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send now' })).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(queue(page)).toContainText('first');
  await expect(queue(page).getByRole('button', { name: 'Send queued message 1 now' })).toHaveCount(
    0,
  );
});
