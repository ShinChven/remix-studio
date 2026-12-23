import { createMockProvider, expect, test } from './fixtures';

test('send a message to the assistant and read the reply', async ({ page, request }) => {
  await createMockProvider(request, 'Assistant mock');
  await page.goto('/assistant');
  const box = page.getByRole('textbox', { name: 'Type a message...' });
  await box.fill('hello from the browser tests');
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(page.getByText('Mock reply: hello from the browser tests')).toBeVisible({ timeout: 20_000 });
});

test('set instructions and manage memories from the side panel', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/assistant');

  await page.getByRole('button', { name: /^Instructions/ }).click();
  const instructions = page.getByRole('dialog', { name: 'Instructions' });
  await instructions.getByRole('textbox').fill('Answer in French.');
  await instructions.getByRole('button', { name: 'Save' }).click();
  await expect(instructions).toBeHidden();
  await expect(page.getByRole('button', { name: /^Instructions/ })).toContainText('Edit');

  await page.getByRole('button', { name: /^Memory/ }).click();
  const memory = page.getByRole('dialog', { name: 'Memory' });
  await memory.getByRole('textbox', { name: 'New memory' }).fill('Prefers square images');
  await memory.getByRole('button', { name: 'Add' }).click();
  await expect(memory.getByText('Prefers square images')).toBeVisible();
  await memory.getByRole('button', { name: 'Edit memory' }).click();
  await memory.getByRole('textbox', { name: 'Edit memory' }).fill('Prefers wide images');
  await memory.getByRole('button', { name: 'Save' }).click();
  await expect(memory.getByText('Prefers wide images')).toBeVisible();

  await page.reload();
  await expect(page.getByRole('button', { name: /^Memory/ })).toContainText('1');
  await page.getByRole('button', { name: /^Instructions/ }).click();
  await expect(instructions.getByRole('textbox')).toHaveValue('Answer in French.');
  await instructions.getByRole('button', { name: 'Cancel' }).click();

  await page.getByRole('button', { name: /^Memory/ }).click();
  await memory.getByRole('button', { name: 'Delete memory' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete memory' }).click();
  await expect(memory.getByText('Nothing remembered yet.')).toBeVisible();
});
