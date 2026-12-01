import { createMockProvider, expect, test } from './fixtures';

test('create an image project, generate with the mock provider, and see the result in the album', async ({ page, request }) => {
  test.setTimeout(60_000);
  const name = `E2E Project ${Date.now()}`;
  await page.goto('/projects');
  await page.getByRole('button', { name: 'New Project' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'New Project' });
  await expect(dialog.getByRole('radio', { name: 'Image' })).toBeChecked();
  await dialog.getByRole('textbox', { name: 'Project Name' }).fill(name);
  await dialog.getByRole('button', { name: 'Start Project' }).click();
  await expect(page).toHaveURL(/\/project\//);
  const projectId = decodeURIComponent(new URL(page.url()).pathname.split('/')[2]);

  // Point the project at the mock provider and give it a prompt, then run it.
  const providerId = await createMockProvider(request);
  expect((await request.put(`/api/projects/${projectId}`, {
    data: { providerId, modelConfigId: 'openai-gpt-image-1-mini', workflow: [{ id: 'wf-1', type: 'text', value: 'a lighthouse at dusk' }] },
  })).ok()).toBe(true);
  expect((await request.post(`/api/projects/${projectId}/jobs/generate`, { data: { count: 1, seed: 1 } })).ok()).toBe(true);
  expect((await request.post(`/api/projects/${projectId}/jobs/start`, { data: { mode: 'allDrafts' } })).status()).toBe(202);

  await expect.poll(async () => {
    const album = await (await request.get(`/api/projects/${projectId}/album`)).json();
    return (Array.isArray(album) ? album : album.items).length;
  }, { timeout: 20_000 }).toBe(1);

  await page.reload();
  await expect(page.getByRole('heading', { name }).first()).toBeVisible();
  await expect(page.locator('main img').first()).toBeVisible();
});
