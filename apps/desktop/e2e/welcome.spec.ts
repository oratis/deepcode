// The first start, and what lies beside the conversation.

import { expect, test } from '@playwright/test';

test('a key opens the app', async ({ page }) => {
  await page.goto('/preview-app.html?scenario=welcome');
  await page.getByLabel('DeepSeek API Key').fill('not-a-real-key');
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('textbox', { name: 'Message DeepCode' })).toBeVisible();
});

test('without a DeepSeek key the way leads to the providers', async ({ page }) => {
  await page.goto('/preview-app.html?scenario=welcome');
  await expect(page.getByRole('button', { name: 'Continue' })).toBeDisabled();
  await page.getByRole('button', { name: 'Use another provider' }).click();
  await expect(page.locator('.set-nav .nav-item.active')).toHaveText(/Models/);
  await expect(page.getByText('Moonshot Kimi')).toBeVisible();
});

test('a model on this computer needs no DeepSeek key', async ({ page }) => {
  await page.goto('/preview-app.html?scenario=local');
  await expect(page.getByRole('textbox', { name: 'Message DeepCode' })).toBeVisible();
  await expect(page.getByLabel('DeepSeek API Key')).toHaveCount(0);
});

test('a panel makes room for the settings, and is there again afterwards', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/preview-app.html');
  const rail = page.locator('.inspector-rail');
  const changes = page.locator('.changes-panel');
  await rail.getByRole('button', { name: /Changes/ }).click();
  await expect(changes).toBeVisible();
  await rail.getByRole('button', { name: 'Settings' }).click();
  await expect(changes).toBeHidden();
  const model = page.getByLabel('Model', { exact: true });
  await expect(model).toBeInViewport({ ratio: 1 });
  await page.getByRole('button', { name: 'Back to conversation' }).click();
  await expect(changes).toBeVisible();
  // From the settings the rail leads back to the conversation.
  await rail.getByRole('button', { name: 'Settings' }).click();
  await rail.getByRole('button', { name: /Inspector/ }).click();
  await expect(page.getByRole('textbox', { name: 'Message DeepCode' })).toBeVisible();
  await expect(changes).toBeHidden();
  await expect(page.locator('.inspector')).toBeVisible();
});

test('a file is looked for in the project', async ({ page }) => {
  await page.goto('/preview-app.html');
  await expect(page.getByRole('textbox', { name: 'Message DeepCode' })).toBeVisible();
  await page.evaluate(() => {
    type Invoke = (command: string, input?: { options?: object }) => Promise<unknown>;
    const host = window as unknown as {
      __TAURI_INTERNALS__: { invoke: Invoke };
      asked?: object;
    };
    const { invoke } = host.__TAURI_INTERNALS__;
    host.__TAURI_INTERNALS__.invoke = (command, input) => {
      if (command === 'plugin:dialog|open') host.asked = input?.options;
      return invoke(command, input);
    };
  });
  await page.locator('.inspector-rail').getByRole('button', { name: /Files/ }).click();
  await expect
    .poll(() => page.evaluate(() => (window as { asked?: object }).asked))
    .toMatchObject({ title: 'Open a file', defaultPath: expect.stringMatching(/DeepCode\/test$/) });
});
