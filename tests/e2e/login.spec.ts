import { ADMIN, expect, test } from './fixtures';

test.use({ storageState: { cookies: [], origins: [] } });

test('a signed-out visitor is sent to the login page', async ({ page }) => {
  await page.goto('/projects');
  await expect(page).toHaveURL(/\/login/);
  await expect(page.getByRole('heading', { name: 'Welcome Back' })).toBeVisible();
});

test('a wrong password shows an error and stays on the login page', async ({ page }) => {
  await page.goto('/login');
  await page.getByLabel('Email Address').fill(ADMIN.email);
  await page.getByRole('textbox', { name: 'Password' }).fill('definitely-wrong');
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page.getByText(/invalid credentials/i)).toBeVisible();
  await expect(page).toHaveURL(/\/login/);
});

test('signing in opens the app', async ({ page }) => {
  await page.goto('/login');
  await page.getByLabel('Email Address').fill(ADMIN.email);
  await page.getByRole('textbox', { name: 'Password' }).fill(ADMIN.password);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Projects' }).first()).toBeVisible();
});
