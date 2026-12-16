// Room calls from River's toolbar room box, through a real KanKan signaling server, with a
// KanKan web user on the other end.
//
// Needs the KanKan API (ROOM_SERVER, default http://localhost:5001) and the KanKan web client
// (KANKAN_URL, default http://localhost:5173) running:
//   Kankan/server> dotnet run            Kankan/client> npx vite --port 5173 --strictPort
// Both browsers use Chromium's fake camera/microphone, so real media frames are asserted.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { launch, run, sleep, startFixtures } from './harness.mjs';

const ROOM_SERVER = process.env.ROOM_SERVER || 'http://localhost:5001';
const KANKAN_URL = process.env.KANKAN_URL || 'http://localhost:5173';
const KANKAN_USER = { email: process.env.KANKAN_EMAIL || 'shaol@shaol.com', password: process.env.KANKAN_PASSWORD || '11111111' };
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

const attr = (page, selector, name) => page.locator(selector).first().getAttribute(name);
const status = (page) => attr(page, '[data-testid="room-call-window"]', 'data-status');

/** Every remote tile is connected and decoding real video with a live audio track. */
const remoteMediaFlowing = (page, count) => page.evaluate((n) => {
  const tiles = [...document.querySelectorAll('[data-testid="room-call-tile"]')];
  return tiles.length === n && tiles.every((tile) => {
    const video = tile.querySelector('video');
    const stream = video?.srcObject;
    return tile.getAttribute('data-connection-state') === 'connected' && video.videoWidth > 0 && video.currentTime > 0
      && !video.paused && !!stream?.getAudioTracks().some((track) => track.readyState === 'live');
  });
}, count);

const chatTexts = (page) => page.locator('[data-testid="room-chat-message"]').evaluateAll((els) =>
  els.map((el) => `${el.getAttribute('data-self')}:${el.textContent}`));

async function kankanPage(browser) {
  const context = await browser.newContext({ permissions: ['camera', 'microphone'] });
  const page = await context.newPage();
  await page.goto(`${KANKAN_URL}/login`);
  await page.locator('input[name="email"]').fill(KANKAN_USER.email);
  await page.locator('input[name="password"]').fill(KANKAN_USER.password);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL(/\/chats/);
  await page.locator('.MuiListItemButton-root').first().click();
  await page.getByTestId('room-call-join').waitFor();
  return page;
}

async function kankanJoin(page, room, token) {
  await page.getByTestId('room-call-room').fill(room);
  await page.getByTestId('room-call-token').fill(token);
  await page.getByTestId('room-call-join').click();
}

async function startRiver() {
  const health = await fetch(`${ROOM_SERVER}/health`).catch((e) => e);
  assert.ok(health instanceof Response, `KanKan API is not reachable at ${ROOM_SERVER}: ${health}`);
  const app = await launch({ withProvider: false, debugPort: DEBUG_PORT });
  const saved = await app.invoke('shell_settings', { operation: 'set', key: 'room_server', value: `  ${ROOM_SERVER}/ ` });
  assert.equal(saved.room_server, ROOM_SERVER, 'the room server is stored as a clean origin');
  return app;
}

/** Types "room/token" into the toolbar's room box and presses the join icon. */
async function toolbarJoin(app, room, token = '') {
  await app.shell.locator('#room-code').fill(token ? `${room}/${token}` : room);
  await app.shell.locator('#room-join-btn').click();
}

const tabs = (app) => app.invoke('shell_tab', { operation: 'list' });
const activeTab = async (app) => { const s = await tabs(app); return s.tabs.find((t) => t.tab_id === s.active_tab); };
const roomPages = (app) => app.ctx.pages().filter((p) => /room\.html/.test(p.url()));

async function roomPage(app) {
  const page = await until('the room page', () => roomPages(app)[0]);
  await page.waitForLoadState('domcontentloaded');
  return page;
}

process.exitCode = await run([
  ['the toolbar starts a call in the current tab; River and KanKan web share media and text', async () => {
    const fixtures = await startFixtures();
    let app;
    let web;
    try {
      app = await startRiver();
      const article = `http://127.0.0.1:${fixtures.port}/article`;
      await app.invoke('shell_tab', { operation: 'open', url: article });
      await until('the article', async () => (await activeTab(app))?.url === article);
      const before = (await tabs(app)).tabs.length;

      // The room box takes "room/token" in lowercase letters and digits (token ≤ 4); a too-short id is refused.
      await app.shell.locator('#room-code').fill('AB-c/Zz9!x7');
      assert.equal(await app.shell.locator('#room-code').inputValue(), 'abc/zz9x');
      await app.shell.locator('#room-join-btn').click();
      await sleep(800);
      assert.equal(roomPages(app).length, 0, 'a 3-letter room id does not join');

      // Empty room id: joining makes one up and writes it into the box; the name box names us.
      await app.shell.locator('#room-name').fill('  小明 ');
      await toolbarJoin(app, '', 'Zz9');
      const [room, roomToken] = (await app.shell.locator('#room-code').inputValue()).split('/');
      assert.match(room, /^[a-z0-9]{6}$/);
      assert.equal(roomToken, 'zz9');
      const river = await roomPage(app);
      await until('River joined', async () => await status(river) === 'joined');
      assert.equal(await attr(river, '[data-testid="room-call-window"]', 'data-room-id'), room);
      assert.equal(await attr(river, '[data-testid="room-call-window"]', 'data-creator'), 'true');
      const tab = await activeTab(app);
      assert.equal(tab.url, `native://room?room=${room}&token=zz9`, 'the call took over the current tab');
      assert.equal((await tabs(app)).tabs.length, before, 'no new tab');
      await river.locator('[data-testid="room-call-waiting"]').waitFor();
      await until('River local camera', () => river.evaluate(() =>
        document.querySelector('[data-testid="room-call-tile-self"] video')?.videoWidth > 0));

      web = await chromium.launch({ channel: 'msedge', args: FAKE_MEDIA });
      const kankan = await kankanPage(web);
      await kankanJoin(kankan, room, 'nope');
      await kankan.getByTestId('room-call-error').waitFor();
      await kankanJoin(kankan, room, 'zz9');
      await until('KanKan joined', async () => await status(kankan) === 'joined');

      await until('media River → KanKan', () => remoteMediaFlowing(kankan, 1));
      await until('media KanKan → River', () => remoteMediaFlowing(river, 1));
      assert.equal(await attr(kankan, '[data-testid="room-call-tile"]', 'data-name'), '小明');
      assert.equal((await app.invoke('shell_settings', { operation: 'state_get' })).settings.room_name, '小明', 'the name is kept for next time');
      // Two browsers on one machine connect directly; neither token nor creator is shown.
      await until('River shows the route', async () => await attr(river, '[data-testid="room-call-tile"]', 'data-route') === 'direct');
      assert.doesNotMatch(await river.locator('[data-testid="room-call-window"]').innerText(), /zz9|Creator|创建人/);

      // Mute travels both ways.
      await river.locator('[data-testid="room-call-toggle-audio"]').click();
      await until('River mute seen by KanKan', async () => await attr(kankan, '[data-testid="room-call-tile"]', 'data-audio') === 'off');
      await river.locator('[data-testid="room-call-toggle-audio"]').click();
      await kankan.getByTestId('room-call-toggle-video').click();
      await until('KanKan camera-off seen by River', async () => await attr(river, '[data-testid="room-call-tile"]', 'data-video') === 'off');
      await kankan.getByTestId('room-call-toggle-video').click();

      // Text during the call, both ways (both chats start closed, as on /square).
      await river.locator('[data-testid="room-chat-toggle"]').click();
      await river.locator('[data-testid="room-chat-input"]').fill('hello from River');
      await river.locator('[data-testid="room-chat-input"]').press('Enter');
      await kankan.getByTestId('room-chat-unread').waitFor();
      await kankan.getByTestId('room-chat-toggle').click();
      await until('KanKan got the text', async () => (await chatTexts(kankan)).some((m) => m.startsWith('false:') && m.includes('hello from River')));
      await kankan.getByTestId('room-chat-input').fill('你好 River');
      await kankan.getByTestId('room-chat-input').press('Enter');
      await until('River got the text', async () => {
        const msgs = await chatTexts(river);
        return msgs.length === 2 && msgs[0].startsWith('true:') && msgs[1].startsWith('false:') && msgs[1].includes('你好 River');
      });
      assert.match((await chatTexts(river))[0], /^true:小明/, 'own messages show our name, not "You"');

      // Layouts: one large; single (KanKan hidden but still playing).
      await river.locator('[data-testid="room-layout-speaker"]').click();
      assert.equal(await attr(river, '[data-testid="room-call-tile"]', 'data-role'), 'main');
      assert.equal(await attr(river, '[data-testid="room-call-tile-self"]', 'data-role'), 'thumb');
      await river.locator('[data-testid="room-call-tile-self"]').click();
      await river.locator('[data-testid="room-layout-solo"]').click();
      assert.equal(await attr(river, '[data-testid="room-call-tile-self"]', 'data-role'), 'main');
      assert.equal(await attr(river, '[data-testid="room-call-tile"]', 'data-role'), 'hidden');
      assert.deepEqual(await river.locator('[data-testid="room-call-tile"]').evaluate((el) => {
        const r = el.getBoundingClientRect();
        return { tiny: r.width <= 1 && r.height <= 1, opacity: getComputedStyle(el).opacity, strip: el.parentElement.getBoundingClientRect().height };
      }), { tiny: true, opacity: '0', strip: 0 }, 'the other person is not shown');
      const shown = await river.locator('[data-testid="room-call-tile-self"]').boundingBox();
      assert.ok(shown.width > 200 && shown.height > 150, 'the one shown fills the stage');
      await until('hidden peer still playing', () => remoteMediaFlowing(river, 1));
      await river.locator('[data-testid="room-layout-grid"]').click();
      assert.equal(await river.locator('[data-role="grid"]').count(), 2);

      // KanKan leaves; River leaves and its tab goes back to the article.
      await kankan.getByTestId('room-call-leave').click();
      await until('KanKan tile removed', async () => await river.locator('[data-testid="room-call-tile"]').count() === 0);
      await river.locator('[data-testid="room-call-leave"]').click();
      await until('the tab is the article again', async () => (await activeTab(app))?.url === article);
      assert.equal((await activeTab(app)).tab_id, tab.tab_id);
      await until('the call page is gone', () => roomPages(app).length === 0);

      // The text is gone: a new call starts with an empty chat.
      await toolbarJoin(app, room, 'zz9');
      const again = await roomPage(app);
      await until('River rejoined', async () => await status(again) === 'joined');
      assert.equal(await again.locator('[data-testid="room-chat-message"]').count(), 0);
      await again.locator('[data-testid="room-call-leave"]').click();
      await until('the tab is the article again', async () => (await activeTab(app))?.url === article);
    } finally {
      await web?.close().catch(() => undefined);
      await app?.close();
      fixtures.close();
    }
  }],

  ['from Settings the call opens in a new tab; joining again reuses it; Leave closes it', async () => {
    let app;
    try {
      app = await startRiver();
      await app.invoke('shell_settings', { operation: 'open' });
      await until('Settings', async () => /settings/.test((await activeTab(app))?.url ?? ''));
      const settings = await activeTab(app);
      const before = (await tabs(app)).tabs.length;

      // Without a name the call page makes one up.
      await app.shell.locator('#room-name').fill('');
      await toolbarJoin(app, 'e2e123');
      await until('a new room tab', async () => (await activeTab(app))?.url === 'native://room?room=e2e123');
      const roomTab = await activeTab(app);
      assert.notEqual(roomTab.tab_id, settings.tab_id);
      assert.equal((await tabs(app)).tabs.length, before + 1);
      const first = await roomPage(app);
      await until('joined', async () => await status(first) === 'joined');

      // Back on Settings, another room: the existing room tab switches over instead of a third tab.
      await app.invoke('shell_tab', { operation: 'activate', tab_id: settings.tab_id });
      await toolbarJoin(app, 'e2e456', 'k1');
      await until('the room tab moved to the new room', async () => {
        const a = await activeTab(app);
        return a?.tab_id === roomTab.tab_id && a.url === 'native://room?room=e2e456&token=k1';
      });
      assert.equal((await tabs(app)).tabs.length, before + 1);
      const second = await until('the new call page', async () => {
        const p = roomPages(app)[0];
        return p && await attr(p, '[data-testid="room-call-window"]', 'data-room-id') === 'e2e456' && p;
      });
      await until('joined', async () => await status(second) === 'joined');

      await second.locator('[data-testid="room-call-leave"]').click();
      await until('the room tab closed', async () => !(await tabs(app)).tabs.some((t) => t.tab_id === roomTab.tab_id));
      assert.equal((await tabs(app)).tabs.length, before);
    } finally {
      await app?.close();
    }
  }],

  ['in a canvas the call covers the focused cell and Leave brings the page back', async () => {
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
      await until('cell 1 holds the call', async () => (await canvas())?.cells?.[1]?.url === 'native://room?room=cell42');
      assert.equal((await canvas()).cells[0].url, a, 'the other cell is untouched');
      const page = await roomPage(app);
      await until('joined', async () => await status(page) === 'joined');
      await until('local camera in the cell', () => page.evaluate(() =>
        document.querySelector('[data-testid="room-call-tile-self"] video')?.videoWidth > 0));

      await page.locator('[data-testid="room-call-leave"]').click();
      await until('cell 1 shows its page again', async () => (await canvas())?.cells?.[1]?.url === b);
      assert.equal((await canvas()).cells[0].url, a);
      await until('the call page is gone', () => roomPages(app).length === 0);
    } finally {
      await app?.close();
      fixtures.close();
    }
  }],
]);
