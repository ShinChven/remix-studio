import fs from 'fs';
import path from 'path';
import { shapePath, type MaterialShapeName } from '../../src/m3/shapes/materialShapes';
import { themeInitScript } from '../../src/m3/theme/initScript';
import { formatScopes, SCOPE_DESCRIPTIONS, type Scope } from '../auth/scopes';
import { ACCESS_DAYS, DEFAULT_ACCESS_DAYS, type WaitingRunner } from '../runners/authorizations';

/**
 * The OAuth consent pages at GET /authorize and, for runners, GET
 * /authorize/runner, in the v2 app's Material 3 Expressive look. They are plain
 * HTML from the server rather than SPA routes, so they work without the app
 * bundle and keep OAuth out of the client router.
 *
 * Colors: the inline script applies the theme the v2 app cached in this
 * browser (mode and palette, under its storage key), so the page matches the
 * app the user just signed in to. The palette below is only the fallback: the
 * v2 default (seed #4F46E5, tonal spot), as createThemeCss produces it.
 */

/** Must match THEME_STORAGE_KEY in src/v2/theme/prefs.tsx. */
const V2_THEME_STORAGE_KEY = 'v2-m3-theme';

const FALLBACK_LIGHT = `
  --md-sys-color-surface-container-lowest: #ffffff;
  --md-sys-color-surface-container: #f0ecf6;
  --md-sys-color-surface-container-high: #eae6f1;
  --md-sys-color-surface-container-highest: #e4e1ed;
  --md-sys-color-on-surface: #32313b;
  --md-sys-color-on-surface-variant: #5f5e68;
  --md-sys-color-outline: #7b7984;
  --md-sys-color-outline-variant: #b3b0bc;
  --md-sys-color-primary: #5b5a8b;
  --md-sys-color-on-primary: #fbf7ff;
  --md-sys-color-primary-container: #bbb9f1;
  --md-sys-color-on-primary-container: #363564;
  --md-sys-color-secondary-container: #e3e0f9;
  --md-sys-color-on-secondary-container: #515064;
  --md-sys-color-tertiary-container: #fdd2fd;
  --md-sys-color-on-tertiary-container: #654568;
  --md-sys-color-error-container: #f97386;
  --md-sys-color-on-error-container: #6e0523;
  --md-sys-color-shadow: #000000;`;

const FALLBACK_DARK = `
  --md-sys-color-surface-container-lowest: #000000;
  --md-sys-color-surface-container: #191920;
  --md-sys-color-surface-container-high: #1f1f26;
  --md-sys-color-surface-container-highest: #25252e;
  --md-sys-color-on-surface: #e7e4f0;
  --md-sys-color-on-surface-variant: #aca9b5;
  --md-sys-color-outline: #76747f;
  --md-sys-color-outline-variant: #484750;
  --md-sys-color-primary: #c5c2ee;
  --md-sys-color-on-primary: #3d3c61;
  --md-sys-color-primary-container: #504f74;
  --md-sys-color-on-primary-container: #e3e0ff;
  --md-sys-color-secondary-container: #3a394d;
  --md-sys-color-on-secondary-container: #bfbdd5;
  --md-sys-color-tertiary-container: #fdd2fd;
  --md-sys-color-on-tertiary-container: #654568;
  --md-sys-color-error-container: #871c34;
  --md-sys-color-on-error-container: #ff97a3;
  --md-sys-color-shadow: #000000;`;

/**
 * Where the browser can load Roboto Flex, the v2 typeface. Production serves
 * the hashed file Vite built into dist/assets; the dev server serves the
 * package file from node_modules. Null leaves the fallback font stack.
 */
function findRobotoFlexUrl(): string | null {
  try {
    if (process.env.NODE_ENV === 'production') {
      const assets = path.join(process.cwd(), 'dist', 'assets');
      const file = fs.readdirSync(assets).find((name) => /^roboto-flex-latin-wght-normal-[\w-]+\.woff2$/.test(name));
      return file ? `/assets/${file}` : null;
    }
    const devFile = 'node_modules/@fontsource-variable/roboto-flex/files/roboto-flex-latin-wght-normal.woff2';
    return fs.existsSync(path.join(process.cwd(), devFile)) ? `/${devFile}` : null;
  } catch {
    return null;
  }
}

let robotoFlexUrl: string | null | undefined;
function robotoFlexFontFace(): string {
  if (robotoFlexUrl === undefined) robotoFlexUrl = findRobotoFlexUrl();
  return robotoFlexUrl
    ? `@font-face { font-family: "Roboto Flex Variable"; font-style: normal; font-display: swap; font-weight: 100 1000; src: url("${robotoFlexUrl}") format("woff2-variations"); }`
    : '';
}

function escHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** First character of the client's name, for its avatar. Array.from keeps emoji and CJK whole. */
function initialOf(name: string): string {
  return (Array.from(name.trim())[0] ?? '?').toUpperCase();
}

const ICON_CHECK = '<path d="M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/>';
const ICON_LINK = '<path d="M3.9 12c0-1.71 1.39-3.1 3.1-3.1h4V7H7c-2.76 0-5 2.24-5 5s2.24 5 5 5h4v-1.9H7c-1.71 0-3.1-1.39-3.1-3.1zM8 13h8v-2H8v2zm9-6h-4v1.9h4c1.71 0 3.1 1.39 3.1 3.1s-1.39 3.1-3.1 3.1h-4V17h4c2.76 0 5-2.24 5-5s-2.24-5-5-5z"/>';
const ICON_ERROR = '<path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-2h2v2zm0-4h-2V7h2v6z"/>';
const ICON_EXPAND = '<path d="M16.59 8.59 12 13.17 7.41 8.59 6 10l6 6 6-6z"/>';

function icon(paths: string): string {
  return `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${paths}</svg>`;
}

function shape(name: MaterialShapeName, className: string): string {
  return `<svg class="${className}" viewBox="0 0 1 1" aria-hidden="true"><path d="${shapePath(name)}"/></svg>`;
}

const STYLES = `
:root {
  color-scheme: light dark;
  ${FALLBACK_LIGHT}
  --font: "Roboto Flex Variable", Roboto, "Noto Sans SC", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", system-ui, sans-serif;
  --shadow-key: color-mix(in srgb, var(--md-sys-color-shadow) 30%, transparent);
  --shadow-ambient: color-mix(in srgb, var(--md-sys-color-shadow) 15%, transparent);
  --spring-fast: 350ms cubic-bezier(0.42, 1.67, 0.21, 0.9);
  --ease-standard: cubic-bezier(0.2, 0, 0, 1);
}
@media (prefers-color-scheme: dark) { :root:not([data-m3-theme="light"]) { color-scheme: dark; ${FALLBACK_DARK} } }
:root[data-m3-theme="dark"] { color-scheme: dark; ${FALLBACK_DARK} }
:root[data-m3-theme="light"] { color-scheme: light; }
:root[data-motion-scheme="standard"] { --spring-fast: 200ms cubic-bezier(0.2, 0, 0, 1); }

* { box-sizing: border-box; margin: 0; padding: 0; }
body {
  position: relative;
  display: flex;
  min-height: 100dvh;
  align-items: center;
  justify-content: center;
  padding: 24px 16px;
  overflow-x: hidden;
  background: var(--md-sys-color-surface-container-lowest);
  color: var(--md-sys-color-on-surface);
  font: 400 0.875rem / 1.25rem var(--font);
  -webkit-font-smoothing: antialiased;
}

.art { position: fixed; inset: 0; overflow: hidden; pointer-events: none; }
.art svg { position: absolute; fill: currentColor; }
.shape-a { top: -12%; inset-inline-start: -10%; width: min(64vw, 520px); color: var(--md-sys-color-primary-container); animation: spin 60s linear infinite; }
.shape-b { bottom: -6%; inset-inline-end: -4%; width: min(36vw, 280px); color: var(--md-sys-color-tertiary-container); animation: spin 48s linear infinite reverse; }
.shape-c { top: 14%; inset-inline-end: 18%; width: min(22vw, 160px); color: var(--md-sys-color-secondary-container); animation: spin 36s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }

.panel {
  position: relative;
  display: flex;
  width: 100%;
  max-width: 440px;
  flex-direction: column;
  gap: 24px;
  padding: 40px 32px;
  border-radius: 48px;
  background: var(--md-sys-color-surface-container);
  box-shadow: 0 1px 3px 0 var(--shadow-key), 0 4px 8px 3px var(--shadow-ambient);
}

.pair { display: flex; align-items: center; justify-content: center; gap: 12px; }
.pair .avatar, .pair img { width: 56px; height: 56px; flex: none; }
.pair .avatar { position: relative; display: grid; place-items: center; color: var(--md-sys-color-on-primary-container); font: 500 1.5rem / 1 var(--font); }
.pair .avatar svg { position: absolute; inset: 0; width: 100%; height: 100%; fill: var(--md-sys-color-primary-container); }
.pair .avatar span { position: relative; }
.pair .link { display: grid; place-items: center; width: 32px; height: 32px; border-radius: 9999px; background: var(--md-sys-color-surface-container-highest); color: var(--md-sys-color-on-surface-variant); }
.pair .link .icon { width: 18px; height: 18px; }

.heading { display: flex; flex-direction: column; gap: 8px; text-align: center; }
h1 { font: 500 1.75rem / 2.25rem var(--font); overflow-wrap: anywhere; }
.supporting { color: var(--md-sys-color-on-surface-variant); overflow-wrap: anywhere; }
.supporting strong { color: var(--md-sys-color-on-surface); font-weight: 500; }

.icon { width: 24px; height: 24px; flex: none; fill: currentColor; }

.error { display: flex; gap: 12px; align-items: flex-start; padding: 12px 16px; border-radius: 16px; background: var(--md-sys-color-error-container); color: var(--md-sys-color-on-error-container); overflow-wrap: anywhere; }

.permissions { display: flex; flex-direction: column; gap: 4px; padding: 8px; border-radius: 28px; background: var(--md-sys-color-surface-container-high); }
.permissions h2 { padding: 12px 12px 4px; color: var(--md-sys-color-on-surface-variant); font: 500 0.875rem / 1.25rem var(--font); }
.permissions ul { list-style: none; display: flex; flex-direction: column; }
.permissions li { display: flex; gap: 16px; align-items: center; min-height: 48px; padding: 8px 12px; font: 400 1rem / 1.5rem var(--font); }
.permissions li .icon { color: var(--md-sys-color-primary); }
.permissions li .text { display: flex; flex-direction: column; min-width: 0; }
.permissions li code { color: var(--md-sys-color-on-surface-variant); font: 400 0.75rem / 1rem "Roboto Mono", ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace; overflow-wrap: anywhere; }

.account { display: flex; align-items: center; gap: 16px; min-width: 0; padding: 12px 16px; border-radius: 28px; background: var(--md-sys-color-surface-container-high); }
.account .avatar { display: grid; place-items: center; width: 40px; height: 40px; flex: none; border-radius: 9999px; background: var(--md-sys-color-secondary-container); color: var(--md-sys-color-on-secondary-container); font: 500 1rem / 1 var(--font); }
.account .text { display: flex; flex-direction: column; min-width: 0; }
.account .label { color: var(--md-sys-color-on-surface-variant); font: 500 0.75rem / 1rem var(--font); }
.account .email { font: 400 1rem / 1.5rem var(--font); overflow-wrap: anywhere; }

form { display: flex; flex-direction: column; gap: inherit; }
.field { display: flex; align-items: center; justify-content: space-between; gap: 16px; min-height: 56px; padding: 8px 8px 8px 20px; border-radius: 28px; background: var(--md-sys-color-surface-container-high); font: 400 1rem / 1.5rem var(--font); }
.field .picker { position: relative; flex: none; color: var(--md-sys-color-on-secondary-container); }
.field .picker .icon { position: absolute; inset-block: 0; inset-inline-end: 12px; width: 20px; height: 20px; margin-block: auto; pointer-events: none; }
.field select { appearance: none; height: 40px; padding-inline: 16px 40px; border: none; border-radius: 20px; background: var(--md-sys-color-secondary-container); color: var(--md-sys-color-on-secondary-container); font: 500 0.875rem / 1.25rem var(--font); cursor: pointer; }
.field select:focus-visible { outline: 3px solid var(--md-sys-color-primary); outline-offset: 2px; }

.actions { display: flex; gap: 12px; }
.actions > * { flex: 1 1 0; min-width: 0; }
@media (max-width: 419.98px) {
  .actions { flex-direction: column-reverse; }
  .actions > * { flex: none; }
}
button, .button {
  position: relative;
  display: inline-flex;
  height: 56px;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding-inline: 24px;
  border: none;
  border-radius: 28px;
  font: 500 1rem / 1.5rem var(--font);
  text-decoration: none;
  cursor: pointer;
  overflow: hidden;
  -webkit-tap-highlight-color: transparent;
  transition: border-radius var(--spring-fast), box-shadow 200ms var(--ease-standard);
}
button::before, .button::before { content: ""; position: absolute; inset: 0; background: currentColor; opacity: 0; transition: opacity 150ms var(--ease-standard); }
button:hover::before, .button:hover::before { opacity: 0.08; }
button:focus-visible, .button:focus-visible { outline: 3px solid var(--md-sys-color-primary); outline-offset: 2px; }
button:active:not([aria-disabled="true"]) { border-radius: 12px; }
button:active:not([aria-disabled="true"])::before { opacity: 0.1; }
.filled { background: var(--md-sys-color-primary); color: var(--md-sys-color-on-primary); font-weight: 700; }
.filled:hover { box-shadow: 0 1px 2px 0 var(--shadow-key), 0 1px 3px 1px var(--shadow-ambient); }
.outlined { background: transparent; color: var(--md-sys-color-on-surface-variant); box-shadow: inset 0 0 0 1px var(--md-sys-color-outline-variant); }
button .label, .button .label { position: relative; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

/* Loading: the pressed button shows the indicator; both stop taking input. */
button[aria-disabled="true"] { cursor: default; }
button[aria-disabled="true"]::before { opacity: 0; }
button[aria-disabled="true"]:not([data-loading]) { opacity: 0.38; }
.loader { position: relative; display: none; width: 24px; height: 24px; flex: none; fill: currentColor; }
button[data-loading] .loader { display: block; animation: loader 1.4s linear infinite; }
@keyframes loader {
  0% { transform: rotate(0deg) scale(1); }
  50% { transform: rotate(180deg) scale(0.82); }
  100% { transform: rotate(360deg) scale(1); }
}

.footnote { color: var(--md-sys-color-on-surface-variant); font: 400 0.75rem / 1rem var(--font); text-align: center; }

@media (max-width: 599.98px) {
  .panel { gap: 20px; padding: 32px 20px; border-radius: 28px; }
  h1 { font-size: 1.5rem; line-height: 2rem; }
}
@media (prefers-reduced-motion: reduce) {
  .art svg, button[data-loading] .loader { animation: none; }
  button, .button { transition: none; }
}
`;

/**
 * Marks the pressed button as loading and stops a second submit. Buttons are
 * marked aria-disabled, not disabled: a disabled submit button would drop its
 * name/value (action=approve|deny) from the form data. Coming back to the page
 * from the back-forward cache clears the state.
 */
const SUBMIT_SCRIPT = `(function(){
  var form = document.getElementById('consent');
  if (!form) return;
  var busy = false;
  var buttons = form.querySelectorAll('button');
  function reset() {
    busy = false;
    form.removeAttribute('aria-busy');
    buttons.forEach(function (b) { b.removeAttribute('aria-disabled'); b.removeAttribute('data-loading'); b.removeAttribute('aria-busy'); });
  }
  form.addEventListener('submit', function (event) {
    if (busy) { event.preventDefault(); return; }
    busy = true;
    form.setAttribute('aria-busy', 'true');
    buttons.forEach(function (b) { b.setAttribute('aria-disabled', 'true'); });
    var pressed = event.submitter;
    if (pressed) { pressed.setAttribute('data-loading', ''); pressed.setAttribute('aria-busy', 'true'); }
  });
  window.addEventListener('pageshow', function (event) { if (event.persisted) reset(); });
})();`;

export interface AuthorizePageOptions {
  clientName: string;
  /** What the client asked for; each is listed with what it allows. */
  scopes: Scope[];
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  loggedInEmail: string | null;
  error?: string;
}

/** The frame every authorize page shares: the background, the two avatars and the heading. */
function renderPage(page: { title: string; name: string; heading: string; supporting: string; content: string }): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="color-scheme" content="light dark">
  <title>${escHtml(page.title)} — Remix Studio</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.svg">
  <style>${robotoFlexFontFace()}${STYLES}</style>
  <script>${themeInitScript(V2_THEME_STORAGE_KEY)}</script>
</head>
<body>
  <div class="art" aria-hidden="true">
    ${shape('cookie-9', 'shape-a')}
    ${shape('clover-8', 'shape-b')}
    ${shape('sunny', 'shape-c')}
  </div>

  <main class="panel">
    <div class="pair" aria-hidden="true">
      <div class="avatar">${shape('cookie-9', '')}<span>${escHtml(initialOf(page.name))}</span></div>
      <div class="link">${icon(ICON_LINK)}</div>
      <img src="/favicon.svg" alt="" width="56" height="56">
    </div>

    <div class="heading">
      <h1>${escHtml(page.heading)}</h1>
      <p class="supporting">${page.supporting}</p>
    </div>

    ${page.content}
  </main>
</body>
</html>`;
}

function renderError(message: string | undefined): string {
  return message ? `<div class="error" role="alert">${icon(ICON_ERROR)}<span>${escHtml(message)}</span></div>` : '';
}

/** What is being allowed, one line each. `code` is the scope behind a line. */
function renderPermissions(title: string, permissions: { text: string; code?: string }[]): string {
  return `<section class="permissions" aria-labelledby="permissions-title">
      <h2 id="permissions-title">${escHtml(title)}</h2>
      <ul>
        ${permissions.map(({ text, code }) => `<li>${icon(ICON_CHECK)}<span class="text"><span>${escHtml(text)}</span>${code ? `<code>${escHtml(code)}</code>` : ''}</span></li>`).join('\n        ')}
      </ul>
    </section>`;
}

function renderAccount(loggedInEmail: string | null): string {
  const email = loggedInEmail || 'Unknown';
  return `<div class="account">
      <div class="avatar" aria-hidden="true">${escHtml(initialOf(email))}</div>
      <div class="text">
        <span class="label">Signed in as</span>
        <span class="email">${escHtml(email)}</span>
      </div>
    </div>`;
}

/** The form with both answers. The fields travel with it as hidden inputs; `choices` are what the user can set. */
function renderConsentForm(action: string, approveLabel: string, fields: Record<string, string>, choices = ''): string {
  const loader = `<svg class="loader" viewBox="0 0 1 1" aria-hidden="true"><path d="${shapePath('soft-burst')}"/></svg>`;
  return `<form id="consent" method="POST" action="${escHtml(action)}">
      ${Object.entries(fields).map(([name, value]) => `<input type="hidden" name="${escHtml(name)}" value="${escHtml(value)}">`).join('\n      ')}
      ${choices}
      <div class="actions">
        <button type="submit" name="action" value="deny" class="outlined">${loader}<span class="label">Cancel</span></button>
        <button type="submit" name="action" value="approve" class="filled">${loader}<span class="label">${escHtml(approveLabel)}</span></button>
      </div>
    </form>
    <script>${SUBMIT_SCRIPT}</script>`;
}

export function renderAuthorizePage(opts: AuthorizePageOptions): string {
  return renderPage({
    title: 'Connection request',
    name: opts.clientName,
    heading: 'Connection request',
    supporting: `<strong>${escHtml(opts.clientName)}</strong> would like to connect to your Remix Studio account.`,
    content: `${renderError(opts.error)}

    ${renderPermissions('This application will be able to', opts.scopes.map((scope) => ({ text: SCOPE_DESCRIPTIONS[scope], code: scope })))}

    ${renderAccount(opts.loggedInEmail)}

    ${renderConsentForm('/authorize', 'Authorize app', {
      client_id: opts.clientId,
      redirect_uri: opts.redirectUri,
      state: opts.state,
      code_challenge: opts.codeChallenge,
      code_challenge_method: opts.codeChallengeMethod,
      scope: formatScopes(opts.scopes),
    })}

    <p class="footnote">Only authorize applications you trust. You can revoke access at any time on the Connected apps page.</p>`,
  });
}

function renderAccessChoice(): string {
  const options = ACCESS_DAYS.map((days) => `<option value="${days}"${days === DEFAULT_ACCESS_DAYS ? ' selected' : ''}>${days === 365 ? '1 year' : `${days} days`}</option>`);
  return `<label class="field"><span>Access ends after</span><span class="picker"><select name="access_days">${options.join('')}<option value="never">Never</option></select>${icon(ICON_EXPAND)}</span></label>`;
}

/** The page behind the link a Remix Runner shows in its terminal. */
export function renderRunnerAuthorizePage({ runner, requestId, loggedInEmail }: { runner: WaitingRunner; requestId: string; loggedInEmail: string | null }): string {
  const name = runner.existing?.name ?? runner.name;
  const machine = `${runner.hardware.device}, ${runner.hardware.memoryGb} GB`;
  return renderPage({
    title: 'Authorize runner',
    name,
    heading: 'Authorize runner',
    supporting: runner.existing
      ? `<strong>${escHtml(name)}</strong> (${escHtml(machine)}) would like to sign in to your account again. Its earlier sign-in stops working.`
      : `<strong>${escHtml(name)}</strong> (${escHtml(machine)}) would like to make images and videos for your Remix Studio account.`,
    content: `${renderError(runner.problem)}

    ${renderPermissions('This runner will be able to', [
      { text: 'Take jobs from your projects, with their prompts and reference files' },
      { text: 'Save the images and videos it makes to your albums' },
    ])}

    ${renderAccount(loggedInEmail)}

    ${renderConsentForm('/authorize/runner', 'Authorize', { request: requestId }, renderAccessChoice())}

    <p class="footnote">Only authorize a runner you started yourself just now. It cannot open anything else in your account, and you can remove it at any time on the Connected apps page.</p>`,
  });
}

const RUNNER_ANSWERS = {
  approved: { heading: 'Runner authorized', text: (name: string) => `<strong>${name}</strong> can now make images and videos for you. Go back to its terminal. You can close this page.` },
  denied: { heading: 'Request declined', text: (name: string) => `<strong>${name}</strong> was not connected. You can close this page.` },
  expired: { heading: 'This link no longer works', text: () => 'It has expired or was already used. The runner shows a new one in its terminal while it waits. Otherwise run <strong>remix-runner register</strong> again.' },
};

/** What the user sees after answering, or when there is nothing left to answer. */
export function renderRunnerAnswerPage(answer: keyof typeof RUNNER_ANSWERS, runnerName = 'Runner'): string {
  const { heading, text } = RUNNER_ANSWERS[answer];
  return renderPage({
    title: heading,
    name: runnerName,
    heading,
    supporting: text(escHtml(runnerName)),
    content: '<div class="actions"><a class="button outlined" href="/connected-apps?tab=runners"><span class="label">Open Runners</span></a></div>',
  });
}
