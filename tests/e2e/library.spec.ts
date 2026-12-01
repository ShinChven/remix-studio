import { expect, test } from './fixtures';

test('create a text library from the form and find it in the list', async ({ page }) => {
  const name = `E2E Library ${Date.now()}`;
  await page.goto('/library/new');
  const create = page.getByRole('button', { name: 'Create Library' });
  await expect(create).toBeDisabled();
  await page.getByRole('textbox', { name: 'Library Name' }).fill(name);
  await page.getByRole('textbox', { name: 'Description' }).fill('Made by the browser tests');
  await expect(page.getByRole('radio', { name: 'Text' })).toBeChecked();
  await create.click();
  await expect(page).toHaveURL(/\/library\//);
  await page.goto('/libraries');
  await expect(page.getByText(name)).toBeVisible();
});
