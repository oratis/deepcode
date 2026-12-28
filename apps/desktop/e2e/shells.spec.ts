// Shells the agent left open: seen above the composer, and closed from there.

import { expect, test, type Page } from '@playwright/test';

interface Fixture {
  openShell(command: string, busy?: boolean): Promise<void>;
  failNextRequest(method: string): void;
}
const fixture = (page: Page) => ({
  open: (command: string, busy = false) =>
    page.evaluate(
      ([line, running]) =>
        (window as unknown as { __DEEPCODE_FIXTURE__: Fixture }).__DEEPCODE_FIXTURE__.openShell(
          line as string,
          running as boolean,
        ),
      [command, busy],
    ),
  failNext: (method: string) =>
    page.evaluate(
      (name) =>
        (
          window as unknown as { __DEEPCODE_FIXTURE__: Fixture }
        ).__DEEPCODE_FIXTURE__.failNextRequest(name),
      method,
    ),
});

const strip = (page: Page) => page.locator('.open-shells');

async function start(page: Page, capabilities: string): Promise<void> {
  await page.goto(`/preview-app.html?capabilities=${capabilities}`);
  await page.getByRole('textbox', { name: 'Message DeepCode' }).fill('fixture:fast');
  await page.keyboard.press('Enter');
  await expect(page.getByText('Done before you knew it.')).toBeVisible();
}

test('shows what still runs after a turn, and ends it', async ({ page }) => {
  await start(page, 'shells');
  await expect(strip(page)).toHaveCount(0);
  await fixture(page).open('npm run dev');
  await fixture(page).open('npm test', true);
  await strip(page).getByText('Open shells: 2').click();
  const rows = strip(page).getByRole('listitem');
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText('npm run dev');
  await expect(rows.last()).toContainText('Running a command');

  await fixture(page).failNext('shells/close');
  await strip(page).getByRole('button', { name: 'Close shell-1' }).click();
  await expect(strip(page).getByRole('alert')).toContainText('Fixture request failed');
  await expect(rows).toHaveCount(2);

  await strip(page).getByRole('button', { name: 'Close shell-1' }).click();
  await expect(rows).toHaveCount(1);
  await expect(strip(page).getByRole('alert')).toHaveCount(0);
  await strip(page).getByRole('button', { name: 'Close shell-2' }).click();
  await expect(strip(page)).toHaveCount(0);
});

test('belongs to its session', async ({ page }) => {
  await start(page, 'shells');
  await fixture(page).open('npm run dev');
  await expect(strip(page)).toBeVisible();
  await page.getByText('hi', { exact: true }).click();
  await expect(strip(page)).toHaveCount(0);
});

test('is not there when the server closes shells with the turn', async ({ page }) => {
  await start(page, 'none');
  await fixture(page).open('npm run dev');
  await expect(strip(page)).toHaveCount(0);
});
