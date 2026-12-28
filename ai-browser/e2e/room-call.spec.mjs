// Room calls from River's toolbar room box: where KanKan's call page opens and with which link.
// The call itself is covered by KanKan's own client/e2e/roomCall.spec.ts.
//
// Needs the KanKan API and web client (KANKAN_URL, default http://localhost:5173) running:
//   Kankan/server> dotnet run            Kankan/client> npx vite --port 5173 --strictPort
import assert from 'node:assert/strict';
import { launch, run, sleep, startFixtures } from './harness.mjs';

const KANKAN_URL = process.env.KANKAN_URL || 'http://localhost:5173';
const FAKE_MEDIA = ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'];
const DEBUG_PORT = 9497;

// WebView2 takes this variable instead of the arguments River passes in code, so repeat those here.
process.env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = [
  '--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection', ...FAKE_MEDIA, `--remote-debugging-port=${DEBUG_PORT}`,
].join(' ');

async function until(what, fn, timeout = 30000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${what} (last: ${last instanceof Error ? last.message : JSON.stringify(last)})`);
}

async function startRiver() {
  const page = await fetch(`${KANKAN_URL}/square`).catch((e) => e);
  assert.ok(page instanceof Response && page.ok, `KanKan is not reachable at ${KANKAN_URL}`);
  const app = await launch({ withProvider: false, debugPort: DEBUG_PORT });
  const saved = await app.invoke('shell_settings', { operation: 'set', key: 'room_server', value: `  ${KANKAN_URL}/ ` });
  assert.equal(saved.room_server, KANKAN_URL, 'the room server is stored as a clean origin');
  return app;
}

/** Types "room/token" into the toolbar's room box and presses the join icon. */
async function toolbarJoin(app, room, token = '') {
  await app.shell.locator('#room-code').fill(token ? `${room}/${token}` : room);
  await app.shell.locator('#room-join-btn').click();
}

const link = (room, token = '') => `${KANKAN_URL}/square?room=${room}${token ? `&token=${token}` : ''}`;
const tabs = (app) => app.invoke('shell_tab', { operation: 'list' });
const activeTab = async (app) => { const s = await tabs(app); return s.tabs.find((t) => t.tab_id === s.active_tab); };
const callPages = (app) => app.ctx.pages().filter((p) => p.url().startsWith(`${KANKAN_URL}/square`));

/** The one call page, once it is in `room`. */
const joined = (app, room) => until(`the call in ${room}`, async () => {
  const pages = callPages(app);
  assert.equal(pages.length, 1);
  const call = pages[0].locator(`[data-testid="room-call-window"][data-room-id="${room}"][data-status="joined"]`);
  return await call.count() === 1 && pages[0];
});

process.exitCode = await run([
  ['the room box opens the call in the current tab, under the typed name', async () => {
    const fixtures = await startFixtures();
    let app;
    try {
      app = await startRiver();
      const article = `http://127.0.0.1:${fixtures.port}/article`;
      await app.invoke('shell_tab', { operation: 'open', url: article });
      await until('the article', async () => (await activeTab(app))?.url === article);
      const before = await tabs(app);

      // The room box takes "room/token" in lowercase letters and digits (token ≤ 4); a too-short id is refused.
      await app.shell.locator('#room-code').fill('AB-c/Zz9!x7');
      assert.equal(await app.shell.locator('#room-code').inputValue(), 'abc/zz9x');
      await app.shell.locator('#room-join-btn').click();
      await sleep(800);
      assert.equal(callPages(app).length, 0, 'a 3-letter room id does not join');

      // Empty room id: joining makes one up and writes it into the box; the name box names us.
      await app.shell.locator('#room-name').fill('  小明 ');
      await toolbarJoin(app, '', 'Zz9');
      const [room, token] = (await app.shell.locator('#room-code').inputValue()).split('/');
      assert.match(room, /^[a-z0-9]{6}$/);
      assert.equal(token, 'zz9');
      const page = await joined(app, room);
      assert.match(await page.locator('[data-testid="room-call-tile-self"]').getAttribute('data-name'), /^小明/);
      assert.equal((await app.invoke('shell_settings', { operation: 'state_get' })).settings.room_name, '小明', 'the name is kept for next time');

      const tab = await activeTab(app);
      assert.equal(tab.url, link(room, 'zz9'), 'the address can be shared: it has no name');
      assert.equal(tab.tab_id, before.active_tab, 'the call took over the current tab');
      assert.equal((await tabs(app)).tabs.length, before.tabs.length);
    } finally {
      await app?.close();
      fixtures.close();
    }
  }],

  ['from Settings the call opens in a new tab, and joining again reuses it', async () => {
    let app;
    try {
      app = await startRiver();
      await app.invoke('shell_settings', { operation: 'open' });
      await until('Settings', async () => /settings/.test((await activeTab(app))?.url ?? ''));
      const settings = await activeTab(app);
      const before = (await tabs(app)).tabs.length;

      await toolbarJoin(app, 'e2e123');
      await joined(app, 'e2e123');
      const callTab = await activeTab(app);
      assert.notEqual(callTab.tab_id, settings.tab_id);
      assert.equal(callTab.url, link('e2e123'));
      assert.equal((await tabs(app)).tabs.length, before + 1);

      await app.invoke('shell_tab', { operation: 'activate', tab_id: settings.tab_id });
      await toolbarJoin(app, 'e2e456', 'k1');
      await joined(app, 'e2e456');
      const again = await activeTab(app);
      assert.equal(again.tab_id, callTab.tab_id);
      assert.equal(again.url, link('e2e456', 'k1'));
      assert.equal((await tabs(app)).tabs.length, before + 1);
    } finally {
      await app?.close();
    }
  }],

  ['in a canvas the call opens over the focused cell', async () => {
    const fixtures = await startFixtures();
    let app;
    try {
      app = await startRiver();
      const a = `http://127.0.0.1:${fixtures.port}/article`;
      const b = `http://127.0.0.1:${fixtures.port}/other`;
      await app.invoke('shell_canvas', { operation: 'open', cols: 2, rows: 1, urls: [a, b] });
      await app.invoke('shell_canvas', { operation: 'cell_focus', cell: 1 });
      const canvas = () => app.invoke('shell_canvas', { operation: 'state_get' });
      await until('both cells loaded', async () => (await canvas())?.cells?.[1]?.url === b);

      await toolbarJoin(app, 'cell42');
      await joined(app, 'cell42');
      const { cells } = await canvas();
      assert.equal(cells[1].url, link('cell42'));
      assert.equal(cells[0].url, a, 'the other cell is untouched');
    } finally {
      await app?.close();
      fixtures.close();
    }
  }],
]);
