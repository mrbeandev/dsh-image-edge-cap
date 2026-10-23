#!/usr/bin/env node
/**
 * Browser smoke test of this plugin's page (Plugins → dsh-image-edge-cap)
 * against a running DSH Web. Use a disposable DSH_HOME (see LOCAL-SETUP.md).
 * Drives a headless Chrome over the DevTools protocol with Node built-ins only.
 *
 *   DSH_E2E_URL='http://127.0.0.1:18765/?token=…' node scripts/e2e-gui.mjs
 *
 * Optional:
 * - CHROME=/path/to/chrome, DSH_E2E_SHOTS=/dir for screenshots;
 * - DSH_E2E_PROVIDER=<route> DSH_E2E_MODEL=<model id> to set, save and reload
 *   limits on that provider (All models max edge 2000, the model's max images 32);
 * - DSH_E2E_EXPECT='<route>=<summary text>' to only verify a provider summary
 *   saved earlier (for example after a server restart);
 * - DSH_E2E_ABSENT=1 to check the page is gone (after uninstall).
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const url = process.env.DSH_E2E_URL;
if (!url) {
  console.error('Set DSH_E2E_URL to the dsh web URL printed at startup (including ?token=…).');
  process.exit(2);
}
const PACKAGE = 'dsh-image-edge-cap';
const chromePath = process.env.CHROME ?? 'google-chrome';
const shots = process.env.DSH_E2E_SHOTS;
const provider = process.env.DSH_E2E_PROVIDER;
const model = process.env.DSH_E2E_MODEL;
const expect = process.env.DSH_E2E_EXPECT;
const absent = process.env.DSH_E2E_ABSENT === '1';
const profileDir = mkdtempSync(join(tmpdir(), 'iec-chrome-'));
const port = 9300 + Math.floor(Math.random() * 500);
const chrome = spawn(chromePath, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  `--user-data-dir=${profileDir}`, `--remote-debugging-port=${port}`, '--window-size=1400,1000', 'about:blank',
], { stdio: 'ignore' });

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`${ok ? '✔' : '✖'} ${name}${detail ? ` — ${detail}` : ''}`); };

async function target() {
  for (let i = 0; i < 50; i += 1) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const page = list.find(t => t.type === 'page');
      if (page) return page.webSocketDebuggerUrl;
    } catch { /* not up yet */ }
    await sleep(200);
  }
  throw new Error('Chrome did not start');
}

const ws = new WebSocket(await target());
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
let nextId = 0;
const pending = new Map();
const consoleErrors = [];
ws.onmessage = event => {
  const msg = JSON.parse(event.data);
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); return; }
  if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
    consoleErrors.push(msg.params.args.map(a => a.value ?? a.description ?? '').join(' '));
  }
  if (msg.method === 'Runtime.exceptionThrown') consoleErrors.push(msg.params.exceptionDetails?.exception?.description ?? msg.params.exceptionDetails?.text);
};
const send = (method, params = {}) => new Promise(resolve => { const id = ++nextId; pending.set(id, resolve); ws.send(JSON.stringify({ id, method, params })); });
const evaluate = async expression => {
  const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (res.result?.exceptionDetails) throw new Error(res.result.exceptionDetails.exception?.description ?? 'evaluate failed');
  return res.result?.result?.value;
};
const waitFor = async (expression, timeout = 15000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await evaluate(expression).catch(() => false)) return true;
    await sleep(250);
  }
  return false;
};
const shot = async name => {
  if (!shots) return;
  // Keep DSH's one-time welcome dialog out of the screenshot.
  if (await clickText('Continue')) await sleep(600);
  const res = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(shots, `${name}.png`), Buffer.from(res.result.data, 'base64'));
};
/** Click the first visible element whose own text is exactly `label`. */
const clickText = label => evaluate(`(() => {
  const want = ${JSON.stringify(label)};
  const all = [...document.querySelectorAll('button, a, [role="tab"], [role="menuitem"], [role="option"], li, div, span')];
  const el = all.find(e => e.textContent.trim() === want && e.offsetParent !== null);
  if (!el) return false;
  (el.closest('button, a, [role="tab"], [role="menuitem"], [role="option"]') ?? el).click();
  return true;
})()`);
const PAGE = `document.querySelector('[data-${PACKAGE}]')`;
const SECTION = route => `${PAGE}?.querySelector('[data-provider=' + JSON.stringify(${JSON.stringify(route)}) + ']')`;
/** Set a React-controlled input's value and fire its change. */
const typeInto = (selectorExpr, value) => evaluate(`(() => {
  const input = ${selectorExpr};
  if (!input) return false;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)});
  input.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
})()`);

/** Open Plugins → this package's page. */
async function openPage() {
  // A fresh profile shows a one-time welcome dialog, sometimes a moment after load.
  if (await waitFor(`[...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'Continue' && b.offsetParent !== null)`, 4000)) {
    await clickText('Continue');
    await sleep(800);
  }
  const panel = await clickText('Plugins');
  await sleep(1500);
  // Installed list → our package card.
  const opened = await evaluate(`(() => {
    const cands = [...document.querySelectorAll('button, a, [role="button"]')].filter(e => e.offsetParent !== null && e.textContent.includes(${JSON.stringify(PACKAGE)}));
    const el = cands.sort((a, b) => a.textContent.length - b.textContent.length)[0];
    if (!el) return false; el.click(); return true;
  })()`);
  return { panel, opened };
}

try {
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.navigate', { url });
  check('DSH Web loads', await waitFor(`document.readyState === 'complete' && document.body.innerText.length > 50`, 30000));
  await sleep(1500);

  const nav = await openPage();
  check('Plugins panel opens', nav.panel);
  if (absent) {
    const page = await waitFor(`!!${PAGE}`, 5000);
    check('plugin page is gone after uninstall', !page && !nav.opened, nav.opened ? 'package still listed' : '');
  } else {
    check(`${PACKAGE} is listed under Plugins`, nav.opened);
    const page = await waitFor(`!!${PAGE}`, 15000);
    check('plugin page renders its limits section', page);
    await sleep(1500);
    await shot('01-page');

    const state = await evaluate(`(() => {
      const page = ${PAGE};
      if (!page) return null;
      const sections = [...page.querySelectorAll('[data-provider]')].map(li => ({
        route: li.getAttribute('data-provider'),
        text: li.querySelector('button')?.innerText ?? '',
        open: li.querySelector('button')?.getAttribute('aria-expanded') === 'true',
      }));
      return { text: page.innerText, sections };
    })()`);
    check('page lists providers', Boolean(state?.sections?.length), state ? state.sections.map(s => s.route).join(', ') : 'no page');
    check('settings are writable (host plugin running)', Boolean(state) && !/not running|read-only/.test(state.text));
    check('no undefined/NaN/empty labels', Boolean(state) && !/undefined|NaN|\[object/.test(state.text));

    if (expect) {
      const [route, summary] = expect.split('=');
      const kept = await waitFor(`(${SECTION(route)}?.innerText ?? '').includes(${JSON.stringify(summary)})`, 15000);
      check(`provider ${route} shows "${summary}"`, kept, kept ? '' : await evaluate(`${SECTION(route)}?.innerText ?? '(missing)'`));
    }

    if (provider) {
      const isOpen = await evaluate(`${SECTION(provider)}?.querySelector('button')?.getAttribute('aria-expanded') === 'true'`);
      if (!isOpen) await evaluate(`${SECTION(provider)}?.querySelector('button')?.click()`);
      const table = await waitFor(`!!${SECTION(provider)}?.querySelector('table')`, 10000);
      const rows = await evaluate(`[...(${SECTION(provider)}?.querySelectorAll('tbody tr') ?? [])].map(tr => tr.getAttribute('data-model'))`);
      check(`${provider}: per-model table lists All models + catalog models`, table && rows?.[0] === '*' && rows.length > 1, (rows ?? []).join(', '));
      await shot('02-provider-open');
      const row = id => `${SECTION(provider)}?.querySelector('tr[data-model=' + JSON.stringify(${JSON.stringify(id)}) + ']')`;
      await typeInto(`${row('*')}?.querySelectorAll('input')[0]`, '2000');
      if (model) await typeInto(`${row(model)}?.querySelectorAll('input')[1]`, '32');
      await sleep(300);
      const saved = await evaluate(`(() => { const b = [...(${SECTION(provider)}?.querySelectorAll('button') ?? [])].find(b => b.textContent === 'Save'); if (!b || b.disabled) return false; b.click(); return true; })()`);
      check('Save is enabled after editing and clicked', saved);
      const want = model ? 'all models ≤ 2000 px · 1 model set individually' : 'all models ≤ 2000 px';
      const ok = await waitFor(`(${SECTION(provider)}?.innerText ?? '').includes(${JSON.stringify(want)})`, 15000);
      check('saved limits show in the provider summary', ok, ok ? '' : await evaluate(`${SECTION(provider)}?.innerText ?? ''`));
      const alert = await evaluate(`${PAGE}?.querySelector('[role=alert]')?.textContent ?? ''`);
      check('no save error shown', alert === '', alert);
      await shot('03-saved');

      await send('Page.reload');
      await waitFor(`document.readyState === 'complete'`, 30000);
      await sleep(1500);
      await openPage();
      await waitFor(`!!${PAGE}`, 15000);
      const persisted = await waitFor(`(${SECTION(provider)}?.innerText ?? '').includes(${JSON.stringify(want)})`, 15000);
      check('limits persist after reload', persisted);
      if (model) {
        await evaluate(`(() => { const b = ${SECTION(provider)}?.querySelector('button'); if (b?.getAttribute('aria-expanded') !== 'true') b?.click(); })()`);
        await sleep(500);
        const cell = await evaluate(`${row(model)}?.querySelectorAll('input')[1]?.value`);
        check(`${model} max images reads back 32`, cell === '32', String(cell));
      }
      await shot('04-after-reload');
    }
  }

  const related = consoleErrors.filter(line => /image-edge-cap|edge-cap/i.test(String(line)));
  check('no console errors from this plugin', related.length === 0, related.slice(0, 3).join(' | '));
  if (consoleErrors.length) console.log(`(other console errors: ${consoleErrors.length})`);
} finally {
  ws.close();
  chrome.kill();
  await sleep(300);
  rmSync(profileDir, { recursive: true, force: true });
}

const failed = results.filter(r => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
