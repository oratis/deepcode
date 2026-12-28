// Settings → Plugins: what a plugin does comes first, and then the question.

import { expect, test, type Page } from '@playwright/test';

interface Fixture {
  failNextRequest(method: string): void;
  deferNextRequest(method: string): void;
  releaseRequest(method: string): void;
}
const fixture = (page: Page, action: keyof Fixture, method: string) =>
  page.evaluate(
    ([name, what]) =>
      (window as unknown as { __DEEPCODE_FIXTURE__: Fixture }).__DEEPCODE_FIXTURE__[
        name as keyof Fixture
      ](what!),
    [action, method],
  );

const row = (page: Page, name: string) =>
  page.locator('.plugin-list > li').filter({ hasText: name });
const spec = (page: Page) => page.getByRole('textbox', { name: 'Which plugin' });

test.beforeEach(async ({ page }) => {
  await page.goto('/preview-app.html');
  await page.getByRole('textbox', { name: 'Message DeepCode' }).fill('/plugins');
  await page.keyboard.press('Enter');
  await expect(page.locator('.plugin-list').first()).toBeVisible();
});

test('an update says what is new, waits for a yes, and can be taken back', async ({ page }) => {
  await page.getByRole('button', { name: 'Look for an update of word-tools' }).click();
  const review = page.getByRole('form', { name: 'Update word-tools?' });
  await expect(review).toBeFocused();
  await expect(review).toContainText('1.1.0 → 1.2.0');
  await expect(review).toContainText('gh:somebody/word-tools');
  const added = review.locator('section').filter({ hasText: 'New since the installed version' });
  await expect(added.getByRole('listitem')).toHaveText([
    /The program can ask to run commands/,
    /Runs on PostToolUse \(Edit\): sh "\$DEEPCODE_PLUGIN_ROOT\/format\.sh"/,
    /Starts or contacts a tool server, outside the sandbox: dictionary: npx/,
  ]);
  await review.getByText('Everything it does (7)').click();
  await expect(review.getByText('Adds the skill proofread')).toBeVisible();
  // Nothing is installed by looking.
  await expect(row(page, 'word-tools')).toContainText('1.1.0');
  await review.getByRole('button', { name: 'Update' }).click();
  await expect(page.getByRole('status')).toHaveText(
    'word-tools 1.2.0 is installed. It counts from your next message.',
  );
  await expect(row(page, 'word-tools')).toContainText('1.2.0');

  await page.getByRole('button', { name: 'Look for an update of word-tools' }).click();
  await expect(page.getByRole('status')).toContainText('There is nothing to do.');
  await page.getByRole('button', { name: 'Take word-tools back to 1.1.0' }).click();
  await expect(page.getByRole('status')).toHaveText('word-tools is back at 1.1.0.');
});

test('getting one can be cancelled, and what is refused says why', async ({ page }) => {
  await spec(page).fill('./here');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('alert')).toContainText('the whole path of a folder');

  await fixture(page, 'deferNextRequest', 'plugins/inspect');
  await spec(page).fill('gh:somebody/word-tools');
  await page.getByRole('button', { name: 'Look at it' }).click();
  await expect(page.getByRole('status')).toHaveText(
    'Getting gh:somebody/word-tools. Nothing of it runs.',
  );
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(spec(page)).toBeFocused();
  await fixture(page, 'releaseRequest', 'plugins/inspect');
  await expect(page.getByRole('button', { name: 'Look at it' })).toBeEnabled();
  await expect(page.getByRole('form', { name: /word-tools/ })).toHaveCount(0);

  // The form stays where it is if installing does not work.
  await page.getByRole('button', { name: 'Look at it' }).click();
  const review = page.getByRole('form', { name: 'Update word-tools?' });
  await expect(review).toBeVisible();
  await fixture(page, 'failNextRequest', 'plugins/install');
  await review.getByRole('button', { name: 'Update' }).click();
  await expect(review.getByRole('alert')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(row(page, 'word-tools')).toContainText('1.1.0');
});

test('one is switched off, one is uninstalled, one is approved again', async ({ page }) => {
  const use = page.getByRole('switch', { name: 'Use old-friend' });
  await use.click();
  await expect(use).not.toBeChecked();

  // Nobody knows where it came from, so there is nowhere to look.
  await expect(row(page, 'old-friend').getByRole('button')).toHaveText(['Uninstall']);
  await page.getByRole('button', { name: 'Uninstall old-friend' }).click();
  const question = page.getByRole('form', { name: 'Uninstall old-friend?' });
  await question.getByRole('button', { name: 'Uninstall' }).click();
  await expect(page.getByRole('status')).toHaveText('old-friend is uninstalled.');
  await expect(row(page, 'old-friend')).toHaveCount(0);

  await expect(row(page, 'tinkered')).toContainText('not the ones you approved');
  await page.getByRole('button', { name: 'Look at the files of tinkered' }).click();
  const review = page.getByRole('form', { name: 'Update tinkered?' });
  await expect(review.getByRole('note')).toContainText('Nobody approved them yet');
  await review.getByRole('button', { name: 'Update' }).click();
  await expect(page.getByRole('button', { name: 'Look at the files of tinkered' })).toHaveCount(0);
  await expect(page.getByRole('switch', { name: 'Use tinkered' })).toBeChecked();
});

test('it fits a narrow window', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 700 });
  await page.getByRole('button', { name: 'Look for an update of word-tools' }).click();
  await expect(page.getByRole('form', { name: 'Update word-tools?' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(800);
});
