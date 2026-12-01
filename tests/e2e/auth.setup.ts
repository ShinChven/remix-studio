// Signs in once through the login page and saves the session for the other tests.
import { ADMIN, expect, test as setup } from './fixtures';

setup('sign in as the test admin', async ({ page }) => {
  await page.goto('/login');
  await page.getByLabel('Email Address').fill(ADMIN.email);
  await page.getByRole('textbox', { name: 'Password' }).fill(ADMIN.password);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
  await page.context().storageState({ path: 'tests/e2e/.auth/admin.json' });
});
