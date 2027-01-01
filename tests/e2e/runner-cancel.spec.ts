import { IMAGE_MODEL, modelKey } from '../support/fake-runner';
import { expect, test, watchForErrors } from './fixtures';

test('a job on a runner can be cancelled from the queue and from the Runners tab', async ({ page, request, playwright, baseURL }, info) => {
  const errors = watchForErrors(page);
  const model = { ...IMAGE_MODEL, id: `cancel-${Date.now()}` };
  const added = await (await request.post('/api/runners', { data: { name: 'Cancel box' } })).json();
  const runner = await playwright.request.newContext({ baseURL });
  const signedIn = await runner.post('/token', { form: { grant_type: 'client_credentials', client_id: added.clientId, client_secret: added.clientSecret } });
  const headers = { Authorization: `Bearer ${(await signedIn.json()).access_token}` };
  const opened = await runner.post('/api/runner/v1/sessions', {
    headers,
    data: {
      protocol: 1, installationId: `install-${Date.now()}`, runnerVersion: '0.1.0', slots: 1,
      hardware: { platform: 'darwin-arm64', device: 'Test chip', memoryGb: 64 }, models: [model],
    },
  });
  expect(opened.status(), await opened.text()).toBe(200);
  const { sessionId } = await opened.json();
  const claim = async () => (await runner.post('/api/runner/v1/tasks/claim', { headers, data: { sessionId } })).json();
  const stopped = async (task: { id: string; attempt: number }) =>
    (await (await runner.post(`/api/runner/v1/sessions/${sessionId}/heartbeat`, { headers, data: { tasks: [{ id: task.id, attempt: task.attempt }] } })).json()).cancelled;

  const providers = await (await request.get('/api/providers')).json();
  const providerId = providers.find((provider: { type: string }) => provider.type === 'RemixRunner').id;
  const id = `cancel-${Date.now()}`;
  expect((await request.post('/api/projects', { data: { id, name: 'Cancel project', type: 'image' } })).status()).toBe(201);
  expect((await request.put(`/api/projects/${id}`, { data: { providerId, modelConfigId: modelKey(model), workflow: [{ id: 'wf-1', type: 'text', value: 'a paper boat' }] } })).ok()).toBe(true);
  expect(await (await request.post(`/api/projects/${id}/jobs/generate`, { data: { count: 3, seed: 1 } })).json()).toMatchObject({ success: true });
  await request.post(`/api/projects/${id}/jobs/start`, { data: { mode: 'allDrafts' } });
  const statuses = async () => (await (await request.get(`/api/projects/${id}/jobs`)).json()).map((job: { status: string }) => job.status).sort();

  // The running one, from its row.
  const first = await claim();
  await page.goto(`/project/${id}?tab=queue`);
  await expect(page.getByRole('button', { name: 'Cancel job', exact: true })).toHaveCount(3);
  await page.setViewportSize({ width: 375, height: 812 });
  await page.screenshot({ path: info.outputPath('queue-phone.png') });
  await page.setViewportSize({ width: 1280, height: 720 });
  const running = page.locator('.v2-jobrow').filter({ hasText: 'Cancel box' });
  await running.hover();
  await page.screenshot({ path: info.outputPath('queue.png') });
  await running.getByRole('button', { name: 'Cancel job', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('Cancel this job?')).toBeVisible();
  await page.screenshot({ path: info.outputPath('dialog.png') });
  await dialog.getByRole('button', { name: 'Cancel job', exact: true }).click();
  await expect(page.getByText('1 job cancelled and moved to Drafts')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Cancel job', exact: true })).toHaveCount(2);
  expect(await statuses()).toEqual(['draft', 'pending', 'pending']);
  expect(await stopped(first)).toEqual([{ id: first.id, attempt: first.attempt }]);

  // The next one, from the Runners tab.
  const second = await claim();
  await page.goto('/connected-apps?tab=runners');
  await expect(page.getByRole('button', { name: 'Cancel job', exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath('runners.png') });
  await page.getByRole('button', { name: 'Cancel job', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel job', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Cancel job', exact: true })).toHaveCount(0);
  expect(await statuses()).toEqual(['draft', 'draft', 'pending']);
  expect(await stopped(second)).toEqual([{ id: second.id, attempt: second.attempt }]);

  await runner.dispose();
  expect(errors).toEqual([]);
});
