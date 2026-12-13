import assert from 'node:assert/strict';
import {launch, listen, run} from './harness.mjs';

process.exitCode = await run([['ruler tracks the actual canvas at zoom and horizontal scroll', async () => {
  const {server, port} = await listen((_req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end('<!doctype html><title>Ruler fixture</title><style>body{margin:0}main{width:1600px;height:1200px}</style><main>Article</main>');
  });
  let app;
  try {
    app = await launch({withProvider:false, debugPort:9501});
    await app.invoke('shell_tab', {operation:'open', url:`http://127.0.0.1:${port}/ruler`});
    const page = await app.pageWith(/\/ruler$/);
    await page.waitForLoadState('load');
    const baseHeight = await page.evaluate(() => innerHeight);
    await app.shell.locator('#btn-annotations').click();
    const ruler = app.shell.getByRole('group', {name:'Annotation ruler'});
    await ruler.waitFor({state:'visible'});
    const split = ruler.getByRole('button', {name:'Resize note area'});
    const edge = ruler.getByRole('button', {name:'Resize annotation canvas right edge'});
    const cdp = await app.ctx.newCDPSession(page);
    const paper = async () => {
      const {root} = await cdp.send('DOM.getDocument', {depth:-1, pierce:true});
      const walk = function* (n) { yield n; for (const c of [...(n.children || []), ...(n.shadowRoots || [])]) yield* walk(c); };
      const node = [...walk(root)].find(n => n.attributes?.includes('margin'));
      if (!node) return null;
      const box = (await cdp.send('DOM.getBoxModel', {nodeId:node.nodeId})).model.border;
      const sheet = [...walk(root)].find(n => n.attributes?.includes('sheet'));
      const sheetBox = (await cdp.send('DOM.getBoxModel', {nodeId:sheet.nodeId})).model.border;
      const metrics = await page.evaluate(() => ({x:screenX, y:screenY, dpr:devicePixelRatio, scroll:scrollX}));
      return {left:box[0], right:box[2], width:sheetBox[2] - sheetBox[0], ...metrics};
    };
    const wait = async check => {
      const until = Date.now() + 10000;
      while (Date.now() < until) {
        const value = await paper();
        if (value && await check(value)) return value;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      throw new Error('Ruler geometry did not settle: ' + JSON.stringify({paper:await paper(), split:await split.boundingBox(), edge:await edge.boundingBox(), ruler:await ruler.boundingBox(), shell:await app.shell.evaluate(() => ({x:screenX, y:screenY, dpr:devicePixelRatio}))}));
    };
    const aligned = async (control, value) => {
      const box = await control.boundingBox();
      const shell = await app.shell.evaluate(() => ({x:screenX, y:screenY, dpr:devicePixelRatio}));
      const markerX = (shell.x + box.x + box.width / 2) * shell.dpr;
      const pageX = value.x * shell.dpr + (control === split ? value.left : value.right) * value.dpr;
      return Math.abs(markerX - pageX) < 4;
    };
    await page.evaluate(() => scrollTo(10000, 0));
    await wait(async p => p.scroll > 0 && await aligned(edge, p) && await aligned(split, p));
    const rulerBox = await ruler.boundingBox();
    const shellY = await app.shell.evaluate(() => ({y:screenY, dpr:devicePixelRatio}));
    const p0 = await paper();
    assert.ok((shellY.y + rulerBox.y + rulerBox.height) * shellY.dpr <= p0.y * p0.dpr + 2, 'ruler must sit above the page');
    assert.equal(await page.evaluate(() => innerHeight), baseHeight - 28, 'ruler reserves a separate row');
    const drag = async (control, dx) => {
      const b = await control.boundingBox();
      const x = b.x + b.width / 2, y = b.y + b.height / 2;
      await app.shell.mouse.move(x, y); await app.shell.mouse.down();
      await app.shell.mouse.move(x + dx, y, {steps:10}); await app.shell.mouse.up();
    };
    const beforeSplit = await paper();
    await drag(split, -120);
    await wait(async p => p.left < beforeSplit.left - 100 && await aligned(split, p));
    const beforeEdge = await paper();
    const sourceBefore = await page.evaluate(() => ({width:document.querySelector('main').getBoundingClientRect().width,
      bodyWidth:document.body.getBoundingClientRect().width}));
    await drag(edge, -100);
    const shrunk = await wait(async p => p.width < beforeEdge.width - 80 && await aligned(edge, p));
    await page.waitForFunction(width => document.documentElement.scrollWidth <= Math.ceil(Math.max(1600, width)) + 2, shrunk.width);
    assert.ok(shrunk.scroll < beforeEdge.scroll - 80, 'the page scrolls back as the paper shrinks at the rightmost position');
    assert.deepEqual(await page.evaluate(() => ({width:document.querySelector('main').getBoundingClientRect().width,
      bodyWidth:document.body.getBoundingClientRect().width})), sourceBefore, 'resizing must not reflow the webpage');
    await edge.focus();
    await app.shell.keyboard.press('ArrowRight');
    await wait(async p => p.width > shrunk.width + 20);
    await app.shell.keyboard.press('ArrowRight');
    const widened = await wait(async p => p.width > shrunk.width + 40 && await aligned(edge, p));
    await app.shell.locator('#btn-annotations').click();
    await ruler.waitFor({state:'hidden'});
    await page.waitForFunction(height => innerHeight === height, baseHeight);
    await app.shell.locator('#btn-annotations').click();
    await ruler.waitFor({state:'visible'});
    await wait(async p => Math.abs(p.width - widened.width) < 3);
    await app.invoke('shell_page_zoom', {operation:'set', factor:0.8});
    await app.shell.waitForFunction(() => document.querySelector('#zoom-label').textContent === '80%');
    await page.evaluate(() => scrollTo(10000, 0));
    await wait(async p => await aligned(edge, p) && await aligned(split, p));
    const originalTab = (await app.invoke('shell_tab', {operation:'list'})).active_tab;
    await app.invoke('shell_tab', {operation:'open', url:`http://127.0.0.1:${port}/other`});
    await ruler.waitFor({state:'hidden'});
    await app.invoke('shell_tab', {operation:'activate', tab_id:originalTab});
    await ruler.waitFor({state:'visible'});
    await wait(async p => await aligned(edge, p) && await aligned(split, p));
    await cdp.detach();
  } finally { try { await app?.close(); } finally { server.close(); } }
}]]);
