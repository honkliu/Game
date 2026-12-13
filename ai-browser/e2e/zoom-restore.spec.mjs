import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {launch, listen, run} from './harness.mjs';

process.exitCode = await run([1, 1.5].map(zoom => [`restored ${zoom * 100}% tabs align page and annotation`, async () => {
  const {server, port} = await listen((_req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end('<!doctype html><title>Zoom restoration</title><style>body{margin:0}main{width:1600px;height:1200px}</style><main>Article</main>');
  });
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'river-zoom-restore-'));
  const data = path.join(profile, 'native-browser');
  fs.mkdirSync(data, {recursive:true});
  fs.writeFileSync(path.join(data, 'session.json'), JSON.stringify({
    version:1, active_tab_id:1,
    tabs:[{id:1, url:`http://127.0.0.1:${port}/article`, zoom}],
  }));
  let app;
  try {
    app = await launch({withProvider:false, debugPort:9504, profilePath:profile});
    const page = await app.pageWith(/\/article$/);
    await page.waitForLoadState('load');
    const shellDpr = await app.shell.evaluate(() => devicePixelRatio);
    await page.waitForFunction(({dpr, zoom}) => Math.abs(devicePixelRatio / dpr - zoom) < 0.01, {dpr:shellDpr, zoom}, {timeout:5000});
    await app.shell.locator('#btn-annotations').click();
    const ribbon = app.shell.getByRole('toolbar', {name:'Annotation tools'});
    await ribbon.waitFor({state:'visible'});
    await ribbon.getByRole('button', {name:'Input', exact:true}).click();
    await app.shell.waitForFunction(() => document.querySelector('[data-paper="text"]').getAttribute('aria-pressed') === 'true');
    await page.mouse.click(180, 200);
    const overlay = await app.pageWith(/overlay\.html/);
    await overlay.getByLabel('Note', {exact:true}).waitFor({state:'visible'});
    const origin = await page.evaluate(() => ({x:screenX, y:screenY, dpr:devicePixelRatio}));
    const editor = await overlay.evaluate(() => ({x:screenX, y:screenY, dpr:devicePixelRatio}));
    assert.ok(Math.abs((editor.x - origin.x) * editor.dpr - 180 * origin.dpr) < 4);
    const textTop = () => overlay.evaluate(() => {
      const form = document.querySelector('.annotation-inline');
      const input = form.querySelector('textarea');
      const box = input.getBoundingClientRect();
      return screenY + box.top + parseFloat(getComputedStyle(input).paddingTop);
    });
    const caretTop = await textTop();
    const lineHeight = await overlay.getByLabel('Note', {exact:true}).evaluate(input => parseFloat(getComputedStyle(input).lineHeight));
    assert.ok(Math.abs((caretTop + lineHeight / 2 - origin.y) * editor.dpr - 200 * origin.dpr) < 4,
      'the click should align with the center of the input line');
    await overlay.getByLabel('Note', {exact:true}).fill('Zoom restoration note');
    await overlay.waitForFunction(() => !document.querySelector('.annotation-caret'));
    const expandedTop = await textTop();
    assert.ok(Math.abs(expandedTop - caretTop) < 0.75,
      `typing must not shift the text vertically: ${caretTop} -> ${expandedTop}`);
    await overlay.getByLabel('Note', {exact:true}).press('Escape');
    await overlay.getByLabel('Note', {exact:true}).waitFor({state:'detached'});
    const cdp = await app.ctx.newCDPSession(page);
    const {root} = await cdp.send('DOM.getDocument', {depth:-1, pierce:true});
    const walk = function* (node) {
      yield node;
      for (const child of [...(node.children || []), ...(node.shadowRoots || [])]) yield* walk(child);
    };
    const node = [...walk(root)].find(node => node.attributes?.includes('note-text'));
    assert.ok(node, 'saved note text should be visible');
    const bounds = (await cdp.send('DOM.getBoxModel', {nodeId:node.nodeId})).model.border;
    const savedTop = origin.y + bounds[1] * origin.dpr / editor.dpr;
    assert.ok(Math.abs(savedTop - caretTop) < 1.5,
      `saved text must remain at the caret: ${JSON.stringify({caretTop, expandedTop, savedTop, origin, editor, bounds})}`);
    await cdp.detach();
  } finally {
    try { await app?.close(); } finally {
      server.close();
      if (!app) fs.rmSync(profile, {recursive:true, force:true});
    }
  }
}]));
