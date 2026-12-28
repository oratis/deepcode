import { expect, test } from '@playwright/test';

test('a card of a plugin is a table; the text for the model is one click away', async ({
  page,
}, info) => {
  await page.goto('/preview-toolcards.html');
  const card = page.locator('.tool-card', { hasText: 'Test coverage' });
  await expect(card.locator('tr')).toHaveCount(3);
  await expect(card.getByRole('row', { name: 'branches 63% (126 of 200)' })).toBeVisible();
  await expect(card.getByRole('img', { name: 'Bad', exact: true })).toBeVisible();
  await expect(card.getByText('lines: 91.2%')).toBeHidden();
  await card.getByRole('button', { name: 'Show what the model got' }).click();
  await expect(card.getByText('lines: 91.2%')).toBeVisible();
  await card.scrollIntoViewIfNeeded();
  await info.attach('card', { body: await card.screenshot(), contentType: 'image/png' });
  if (process.env.UI_EVIDENCE_DIR)
    await card.screenshot({ path: `${process.env.UI_EVIDENCE_DIR}/card.png` });
});
