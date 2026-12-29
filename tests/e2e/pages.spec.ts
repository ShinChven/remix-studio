// Every main page loads without errors, never scrolls sideways on a desktop or
import { expect, test, watchForErrors } from './fixtures';
// a phone, and has no serious accessibility problems.
import AxeBuilder from '@axe-core/playwright';

const PAGES = [
  { path: '/', heading: 'What do you have in mind?' },
  { path: '/projects', heading: 'Projects' },
  { path: '/libraries', heading: 'Libraries' },
  { path: '/campaigns', heading: 'Campaigns' },
  { path: '/assistant', heading: 'What do you have in mind?' },
  { path: '/providers', heading: 'Providers' },
  { path: '/connected-apps', heading: 'Connected apps' },
  { path: '/connected-apps?tab=runners', heading: 'Connected apps' },
  { path: '/connected-apps?tab=tools', heading: 'Connected apps' },
  { path: '/connected-apps?tab=apps', heading: 'Connected apps' },
  { path: '/connected-apps?tab=tokens', heading: 'Connected apps' },
  { path: '/assistant/settings?tab=tools', heading: null },
  { path: '/exports', heading: 'Exports' },
  { path: '/trash', heading: 'Recycle Bin' },
  { path: '/account', heading: null },
  { path: '/admin/users', heading: null },
];

const WIDTHS = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 375, height: 812 },
];

for (const { name, width, height } of WIDTHS) {
  test.describe(`${name} width`, () => {
    test.use({ viewport: { width, height } });

    for (const { path, heading } of PAGES) {
      test(`${path} loads without errors or sideways scrolling`, async ({ page }) => {
        const errors = watchForErrors(page);
        await page.goto(path);
        if (heading) await expect(page.getByRole('heading', { name: heading }).first()).toBeVisible();
        else await expect(page.locator('main')).toBeVisible();
        await page.waitForLoadState('networkidle');
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        expect(overflow, 'page scrolls sideways').toBeLessThanOrEqual(0);
        expect(errors).toEqual([]);
      });
    }
  });
}

/**
 * Accessibility problems the app already has, as rule id -> element count.
 * The test fails on any new rule, or more elements than listed. Lower or
 * remove an entry once the problem is fixed.
 *   - The sidebar's version label and commit link (11px #7b7984 on #fcf8fe, 4.07:1).
 *   - Account: the tinted stat tiles' labels and hints (3.3–4.1:1), and a tab
 *     whose aria-controls names a panel that is not rendered.
 *   - Users and Providers: list rows (.v2-erow) that are links containing
 *     buttons, inside a <ul> without <li>.
 */
const SIDEBAR = { 'color-contrast': 2 };
const KNOWN_A11Y: Record<string, Record<string, number>> = {
  '/account': { 'color-contrast': 10, 'aria-valid-attr-value': 1 },
  '/admin/users': { ...SIDEBAR, list: 1, 'nested-interactive': 1 },
  '/providers': { ...SIDEBAR, list: 1, 'nested-interactive': 1 },
};

test.describe('accessibility', () => {
  for (const { path } of PAGES) {
    test(`${path} has no new serious or critical axe violations`, async ({ page }) => {
      await page.goto(path);
      await page.waitForLoadState('networkidle');
      const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
      const known = KNOWN_A11Y[path] ?? SIDEBAR;
      const regressions = results.violations
        .filter((v) => v.impact === 'serious' || v.impact === 'critical')
        .filter((v) => v.nodes.length > (known[v.id] ?? 0))
        .map((v) => `${v.id} (${v.impact}): ${v.nodes.length} element(s), ${known[v.id] ?? 0} known — ${v.help}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
      expect(regressions).toEqual([]);
    });
  }
});
