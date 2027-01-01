import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { expect, test } from './fixtures';

const SHARED = ['Project assets', 'Copy ID for AI', 'Move to group…', 'Duplicate project', 'Export project', 'Archive project', 'Delete project'];

async function createProject(request: APIRequestContext, name: string) {
  const id = `e2e-menu-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  expect((await request.post('/api/projects', { data: { id, name, type: 'image', createdAt: Date.now(), workflow: [], jobs: [], album: [] } })).ok()).toBe(true);
  return id;
}

const statusOf = async (request: APIRequestContext, id: string) => (await (await request.get(`/api/projects/${id}`)).json()).status;
const card = (page: Page, id: string) => page.locator('.v2-media-card').filter({ has: page.locator(`a[href="/project/${id}"]`) });

/** Opens a project menu and returns it. Clicking also pins the one that opens on hover. */
async function openMenu(page: Page, scope: Locator) {
  await scope.getByRole('button', { name: 'Project menu' }).first().click();
  const menu = page.getByRole('menu', { name: 'Project menu' });
  await expect(menu).toBeVisible();
  return menu;
}
const labels = async (menu: Locator) => (await menu.locator('.m3-menu-item__label').allInnerTexts()).map((text) => text.trim());

test('project menus offer the same actions in the same order on Home, Projects and in the project', async ({ page, request }) => {
  const id = await createProject(request, 'E2E Menu');
  for (const path of ['/', '/projects']) {
    await page.goto(path);
    expect(await labels(await openMenu(page, card(page, id)))).toEqual(SHARED);
  }
  await page.goto(`/project/${id}`);
  const inside = await labels(await openMenu(page, page.locator('main')));
  expect(inside.filter((label) => SHARED.includes(label))).toEqual(SHARED);
  expect(inside).toContain('Merge into another project');
});

test('a project can be archived from Home and brought back with Undo', async ({ page, request }) => {
  const id = await createProject(request, 'E2E Archive');
  await page.goto('/');
  await (await openMenu(page, card(page, id))).getByRole('menuitem', { name: 'Archive project' }).click();
  await expect(card(page, id)).toHaveCount(0);
  expect(await statusOf(request, id)).toBe('archived');

  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(card(page, id)).toHaveCount(1);
  expect(await statusOf(request, id)).toBe('active');
});

test('archiving inside a project switches its menu, and Undo switches it back', async ({ page, request }) => {
  const id = await createProject(request, 'E2E Archive Inside');
  await page.goto(`/project/${id}`);
  const main = page.locator('main');
  await (await openMenu(page, main)).getByRole('menuitem', { name: 'Archive project' }).click();
  await expect.poll(() => statusOf(request, id)).toBe('archived');
  await expect((await openMenu(page, main)).getByRole('menuitem', { name: 'Unarchive project' })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect.poll(() => statusOf(request, id)).toBe('active');
  await expect((await openMenu(page, main)).getByRole('menuitem', { name: 'Archive project', exact: false })).toBeVisible();
});

test('a project moved to a group from Home links to that group', async ({ page, request }) => {
  const id = await createProject(request, 'E2E Group');
  const group = `Group ${Date.now()}`;
  await page.goto('/');
  await (await openMenu(page, card(page, id))).getByRole('menuitem', { name: 'Move to group…' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox').last().fill(group);
  await dialog.getByRole('button', { name: 'Create' }).click();
  await card(page, id).getByRole('button', { name: group }).click();
  await expect(page).toHaveURL(/\/projects\?.*group=/);
  await expect(card(page, id)).toBeVisible();
});
