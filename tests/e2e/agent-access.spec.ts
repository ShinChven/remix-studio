import { expect, test } from './fixtures';

test('hide a library, a campaign, a project and its album from AI agents', async ({ page }) => {
  const stamp = Date.now();

  await page.goto('/library/new');
  await page.getByRole('textbox', { name: 'Library Name' }).fill(`Private library ${stamp}`);
  await page.getByRole('switch', { name: 'Hide from AI agents' }).check();
  await page.getByRole('button', { name: 'Create Library' }).click();
  await expect(page).toHaveURL(/\/library\/(?!new)[^/]+$/);
  await page.goto(`${page.url()}/edit`);
  await expect(page.getByRole('switch', { name: 'Hide from AI agents' })).toBeChecked();

  await page.goto('/campaigns/new');
  await page.getByRole('textbox', { name: 'Name' }).fill(`Private campaign ${stamp}`);
  await page.getByRole('switch', { name: 'Hide from AI agents' }).check();
  await page.getByRole('button', { name: 'Create campaign' }).click();
  await expect(page).toHaveURL(/\/campaigns\/(?!new)[^/]+$/);
  await page.goto(page.url().replace('/campaigns/', '/campaigns/edit/'));
  await expect(page.getByRole('switch', { name: 'Hide from AI agents' })).toBeChecked();

  const projectId = `private-project-${stamp}`;
  const created = await page.request.post('/api/projects', { data: { id: projectId, name: 'Private project', type: 'image', workflow: [], jobs: [], album: [] } });
  expect(created.ok()).toBe(true);
  await page.goto(`/project/${projectId}`);
  const albumSwitch = page.getByRole('switch', { name: 'Hide album from AI agents' });
  const projectSwitch = page.getByRole('switch', { name: 'Hide project from AI agents' });
  await expect(page.getByText('Private project').first()).toBeVisible();
  await page.keyboard.press('i');
  await expect(albumSwitch).not.toBeChecked();
  await albumSwitch.check();
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(albumSwitch).toBeHidden();
  const saved = async () => (await page.request.get(`/api/projects/${projectId}`)).json();
  expect(await saved()).toMatchObject({ agentBlocked: false, albumAgentBlocked: true });

  // Hiding the project hides the album with it, whatever the album's own switch says.
  await page.keyboard.press('i');
  await expect(albumSwitch).toBeChecked();
  await albumSwitch.uncheck();
  await projectSwitch.check();
  await expect(albumSwitch).toBeChecked();
  await expect(albumSwitch).toBeDisabled();
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(projectSwitch).toBeHidden();
  expect(await saved()).toMatchObject({ agentBlocked: true, albumAgentBlocked: false });
});
