import { createMockProvider, expect, test } from './fixtures';

test('send a message to the assistant and read the reply', async ({ page, request }) => {
  await createMockProvider(request, 'Assistant mock');
  await page.goto('/assistant');
  const box = page.getByRole('textbox', { name: 'Type a message...' });
  await box.fill('hello from the browser tests');
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(page.getByText('Mock reply: hello from the browser tests')).toBeVisible({ timeout: 20_000 });
});
