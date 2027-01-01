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

test('a workflow image step can take a stored file that nothing uses any more', async ({ page, request }) => {
  const projectId = `e2e-assets-${Date.now()}`;
  const workflow = [{ id: 'wf-image', type: 'image', value: '' }];
  expect((await request.post('/api/projects', { data: { id: projectId, name: 'E2E Assets', type: 'image', createdAt: Date.now(), workflow, jobs: [], album: [] } })).ok()).toBe(true);
  const pixel = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const upload = await request.post('/api/images', { data: { base64: pixel, projectId } });
  expect(upload.ok()).toBe(true);
  const { key } = await upload.json();
  const fileName = key.split('/').pop();

  await page.goto(`/project/${projectId}`);
  await page.getByRole('button', { name: 'Library', exact: true }).click();
  const picker = page.getByRole('dialog', { name: 'Pick Workflow Item' });
  await picker.getByText('Assets', { exact: true }).click();
  await expect(picker.locator('.v2-pick')).toHaveCount(1);
  await picker.getByRole('button', { name: fileName }).click();
  await expect(picker).toBeHidden();

  // The step keeps the file itself, which now counts as in use.
  await expect.poll(async () => (await (await request.get(`/api/projects/${projectId}/workflow`)).json())[0]?.value ?? '').toContain(key);
  const assets = await (await request.get(`/api/projects/${projectId}/assets?refresh=1&tab=in_use`)).json();
  expect(assets.items.map((item: { primaryKey: string }) => item.primaryKey)).toContain(key);
});

test('a click on a job prompt leaves the text selectable, and the copy buttons copy it', async ({ page, request, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const projectId = `e2e-copy-${Date.now()}`;
  const prompt = 'a lighthouse at dusk with heavy rain';
  const workflow = [{ id: 'wf-text', type: 'text', value: prompt }];
  expect((await request.post('/api/projects', { data: { id: projectId, name: 'E2E Copy', type: 'image', createdAt: Date.now(), workflow, jobs: [], album: [] } })).ok()).toBe(true);
  const providerId = await createMockProvider(request);
  expect((await request.put(`/api/projects/${projectId}`, { data: { providerId, modelConfigId: 'openai-gpt-image-1-mini', workflow } })).ok()).toBe(true);
  expect((await request.post(`/api/projects/${projectId}/jobs/generate`, { data: { count: 1, seed: 1 } })).ok()).toBe(true);

  await page.goto(`/project/${projectId}`);
  await page.locator('.v2-jobrow__head').click();
  const details = page.locator('.v2-job-details');
  const text = details.locator('.v2-code-block');
  const selection = () => page.evaluate(() => window.getSelection()?.toString() ?? '');
  const clipboard = () => page.evaluate(() => navigator.clipboard.readText());

  await text.click({ position: { x: 30, y: 18 } });
  expect(await selection()).toBe('');
  await text.dblclick({ position: { x: 50, y: 18 } });
  expect((await selection()).trim()).toBe('lighthouse');

  await details.getByRole('button', { name: 'Copy', exact: true }).click();
  await expect.poll(clipboard).toBe(prompt);

  // The prompt editor copies what is in the box, also over plain HTTP where the Clipboard API is missing.
  await page.locator('.v2-step__text').click();
  const editor = page.getByRole('dialog', { name: 'Edit Prompt' });
  await editor.getByRole('textbox').fill('an edited prompt');
  await page.evaluate(() => Object.defineProperty(window, 'isSecureContext', { value: false }));
  await editor.getByRole('button', { name: 'Copy', exact: true }).click();
  await expect.poll(clipboard).toBe('an edited prompt');
});

test('the selection toolbar sits at the bottom edge of the window, with the snackbar above it', async ({ page, request }) => {
  const projectId = `e2e-select-${Date.now()}`;
  const workflow = [{ id: 'wf-1', type: 'text', value: 'a lighthouse at dusk' }];
  const providerId = await createMockProvider(request);
  expect((await request.post('/api/projects', { data: { id: projectId, name: 'E2E Selection', type: 'image', createdAt: Date.now(), workflow, jobs: [], album: [] } })).ok()).toBe(true);
  expect((await request.put(`/api/projects/${projectId}`, { data: { providerId, modelConfigId: 'openai-gpt-image-1-mini', workflow } })).ok()).toBe(true);
  expect((await request.post(`/api/projects/${projectId}/jobs/generate`, { data: { count: 2, seed: 1 } })).ok()).toBe(true);

  const toolbar = page.getByRole('toolbar', { name: /selected/ });
  const gapBelow = () => toolbar.evaluate((element) => Math.round(window.innerHeight - element.getBoundingClientRect().bottom));

  // One short list on a page of its own, and one in a project pane, at each window size.
  for (const path of ['/providers', `/project/${projectId}?tab=draft`]) {
    for (const size of [{ width: 1440, height: 1000 }, { width: 800, height: 1000 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(size);
      await page.goto(path);
      const box = page.locator('main input[type="checkbox"]').first();
      await expect(box).toBeAttached();
      await box.evaluate((element: HTMLInputElement) => element.click());
      await expect(toolbar).toBeVisible();
      await expect.poll(gapBelow, { message: `${path} at ${size.width}` }).toBe(16);
      const bounds = (await toolbar.boundingBox())!;
      expect(bounds.x).toBeGreaterThanOrEqual(0);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(size.width);
      await expect.poll(() => page.locator('.m3-snackbar-host').evaluate((element) => Math.round(window.innerHeight - element.getBoundingClientRect().bottom))).toBe(16 + 64 + 8);
      await page.keyboard.press('Escape');
      await expect(toolbar).toHaveCount(0);
    }
  }
});
