import { IMAGE_MODEL, UPSCALE_MODEL, modelKey, sha256 } from '../support/fake-runner';
import { MOCK_PNG_BASE64 } from '../support/mock-provider.mjs';
import { expect, test, watchForErrors } from './fixtures';

test('an upscaler offers a scale instead of a shape, and asks for one image', async ({ page, request, playwright, baseURL }, info) => {
  const errors = watchForErrors(page);
  const added = await (await request.post('/api/runners', { data: { name: `Upscale box ${Date.now()}` } })).json();
  const runner = await playwright.request.newContext({ baseURL });
  const signedIn = await runner.post('/token', { form: { grant_type: 'client_credentials', client_id: added.clientId, client_secret: added.clientSecret } });
  const headers = { Authorization: `Bearer ${(await signedIn.json()).access_token}` };
  const opened = await runner.post('/api/runner/v1/sessions', {
    headers,
    data: {
      protocol: 1, installationId: `install-${Date.now()}`, runnerVersion: '0.1.0', slots: 1,
      hardware: { platform: 'darwin-arm64', device: 'Test chip', memoryGb: 64 }, models: [UPSCALE_MODEL, { ...IMAGE_MODEL, id: 'plain-image' }],
    },
  });
  expect(opened.status(), await opened.text()).toBe(200);
  const { sessionId } = await opened.json();

  const providers = await (await request.get('/api/providers')).json();
  const providerId = providers.find((provider: { type: string }) => provider.type === 'RemixRunner').id;
  const id = `upscale-${Date.now()}`;
  expect((await request.post('/api/projects', { data: { id, name: 'Upscale project', type: 'image' } })).status()).toBe(201);
  expect((await request.put(`/api/projects/${id}`, {
    data: { providerId, modelConfigId: modelKey(UPSCALE_MODEL), quality: '2K', workflow: [{ id: 'wf-1', type: 'text', value: 'a paper boat' }] },
  })).ok()).toBe(true);

  await page.goto(`/project/${id}`);
  await page.getByRole('button', { name: /Made-up Upscaler/ }).first().click();
  await page.screenshot({ path: info.outputPath('settings.png') });
  await expect(page.getByText('Scale', { exact: true })).toBeVisible();
  await expect(page.getByText('text steps are ignored', { exact: false })).toBeVisible();
  await expect(page.getByText('Aspect ratio', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('radio', { name: '4x' })).toBeChecked();
  await page.getByRole('radio', { name: '2x' }).click();
  await expect.poll(async () => (await (await request.get(`/api/projects/${id}`)).json()).quality).toBe('2x');

  // One job through the runner, for a picture in the album.
  const image = Buffer.from(MOCK_PNG_BASE64, 'base64');
  const saved = await (await request.post('/api/images', { data: { base64: `data:image/png;base64,${MOCK_PNG_BASE64}`, projectId: id } })).json();
  await request.put(`/api/projects/${id}`, { data: { workflow: [{ id: 'wf-2', type: 'image', value: saved.key }] } });
  expect(await (await request.post(`/api/projects/${id}/jobs/generate`, { data: { count: 1, seed: 1 } })).json()).toMatchObject({ success: true });
  await request.post(`/api/projects/${id}/jobs/start`, { data: { mode: 'allDrafts' } });
  const task = await (await runner.post('/api/runner/v1/tasks/claim', { headers, data: { sessionId } })).json();
  expect(task).toMatchObject({ prompt: '', options: { quality: '2x' } });
  const uploaded = await runner.put(`/api/runner/v1/tasks/${task.id}/outputs/0?attempt=${task.attempt}`, {
    headers: { ...headers, 'X-Content-SHA256': sha256(image) }, data: image,
  });
  expect(uploaded.status(), await uploaded.text()).toBe(204);
  await runner.post(`/api/runner/v1/tasks/${task.id}/complete`, { headers, data: { attempt: task.attempt, seed: 7, width: 64, height: 64, stageSeconds: {} } });
  await runner.dispose();
  await expect.poll(async () => (await (await request.get(`/api/projects/${id}/album`)).json()).items?.length).toBe(1);

  // Remix with the upscaler asks for no prompt.
  await page.goto(`/project/${id}?tab=album`);
  const shot = page.getByRole('article').first();
  await shot.hover();
  await shot.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: 'Remix' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('Scale', { exact: true })).toBeVisible();
  await expect(dialog.getByLabel('Prompt')).toHaveCount(0);
  await expect(dialog.getByText('Comes out at about 128 × 128')).toBeVisible();
  await dialog.getByRole('radio', { name: '4x' }).click();
  await expect(dialog.getByText('Comes out at about 256 × 256')).toBeVisible();
  await dialog.getByRole('radio', { name: '4K' }).click();
  await expect(dialog.getByText('Comes out at about 4096 × 4096')).toBeVisible();
  await page.screenshot({ path: info.outputPath('remix.png') });
  await dialog.getByRole('button', { name: 'Add draft' }).click();
  await expect.poll(async () => (await (await request.get(`/api/projects/${id}/jobs`)).json()).filter((job: { status: string }) => job.status === 'draft').map((job: { quality: string; prompt: string }) => [job.quality, job.prompt])).toEqual([['4K', '']]);
  expect(errors).toEqual([]);
});
