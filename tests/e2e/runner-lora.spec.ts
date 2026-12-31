import { IMAGE_MODEL, modelKey } from '../support/fake-runner';
import { expect, test, watchForErrors } from './fixtures';

const NEON = { key: 'a'.repeat(64), name: 'Neon Style', strength: 0.8, trigger: 'neon glow', partial: false };
const CLAY = { key: 'b'.repeat(64), name: 'Clay', strength: 1, partial: false };
const TAKES_LORAS = { ...IMAGE_MODEL, id: 'styled', name: 'Styled Model', loras: { max: 1, items: [NEON, CLAY] } };
const PLAIN = { ...IMAGE_MODEL, id: 'plain', name: 'Plain Model' };

test('add a LoRA from a runner to the workflow and draft jobs with it', async ({ page, request, playwright, baseURL }, info) => {
  const errors = watchForErrors(page);
  const added = await (await request.post('/api/runners', { data: { name: `LoRA box ${Date.now()}` } })).json();
  const runner = await playwright.request.newContext({ baseURL });
  const signedIn = await runner.post('/token', { form: { grant_type: 'client_credentials', client_id: added.clientId, client_secret: added.clientSecret } });
  const opened = await runner.post('/api/runner/v1/sessions', {
    headers: { Authorization: `Bearer ${(await signedIn.json()).access_token}` },
    data: {
      protocol: 1, installationId: `install-${Date.now()}`, runnerVersion: '0.1.0', slots: 1,
      hardware: { platform: 'darwin-arm64', device: 'Test chip', memoryGb: 64 }, models: [TAKES_LORAS, PLAIN],
    },
  });
  expect(opened.status(), await opened.text()).toBe(200);
  await runner.dispose();

  const providers = await (await request.get('/api/providers')).json();
  const providerId = providers.find((provider: { type: string }) => provider.type === 'RemixRunner').id;
  const id = `lora-${Date.now()}`;
  expect((await request.post('/api/projects', { data: { id, name: 'LoRA project', type: 'image' } })).status()).toBe(201);
  const use = (model: typeof PLAIN) => request.put(`/api/projects/${id}`, { data: { providerId, modelConfigId: modelKey(model) } });
  expect((await request.put(`/api/projects/${id}`, {
    data: { providerId, modelConfigId: modelKey(PLAIN), workflow: [{ id: 'wf-1', type: 'text', value: 'a paper boat' }] },
  })).ok()).toBe(true);

  // The menu has no LoRA for a model that takes none.
  await page.goto(`/project/${id}`);
  const add = page.getByRole('button', { name: 'Add step' }).first();
  await add.click();
  await expect(page.getByRole('menuitem', { name: 'Text' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'LoRA' })).toHaveCount(0);
  await page.keyboard.press('Escape');

  await use(TAKES_LORAS);
  await page.reload();
  await add.click();
  await page.getByRole('menuitem', { name: 'LoRA' }).click();
  await page.getByRole('combobox', { name: 'Choose a LoRA' }).click();
  await page.getByRole('option', { name: /Neon Style/ }).click();
  await expect(page.getByText('neon glow')).toBeVisible();
  await expect(page.getByRole('spinbutton', { name: 'Strength' })).toHaveValue('0.8');
  await page.screenshot({ path: info.outputPath('step.png') });
  await add.click();
  await expect(page.getByRole('menuitem', { name: /LoRA/ })).toBeDisabled();
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: 'Add another strength' }).click();
  await expect(page.getByText('1 of 2 per job')).toBeVisible();
  const saved = async () => (await (await request.get(`/api/projects/${id}/workflow`)).json()).find((item: { type: string }) => item.type === 'lora')?.runnerLora;
  const { key, name } = NEON;
  await expect.poll(saved).toEqual({ options: [{ key, name, strength: 0.8 }, { key, name, strength: 0.55 }] });

  await request.post(`/api/projects/${id}/jobs/generate`, { data: { count: 2, seed: 1 } });
  const jobs = await (await request.get(`/api/projects/${id}/jobs`)).json();
  expect(jobs.map((job: { loras: { strength: number }[] }) => job.loras[0].strength).sort()).toEqual([0.55, 0.8]);

  // Another model does not have it: the step says so.
  await use(PLAIN);
  await page.reload();
  await expect(page.getByText(/No runner has “Neon Style” for Plain Model/).first()).toBeVisible();
  await page.screenshot({ path: info.outputPath('warning.png') });
  expect(errors).toEqual([]);
});
