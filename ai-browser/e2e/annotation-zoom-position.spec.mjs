import assert from 'node:assert/strict';
import {launch, listen, run} from './harness.mjs';

process.exitCode = await run([['expanded comment paper aligns the editor at reduced zoom', async () => {
  const {server, port} = await listen((_req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end('<!doctype html><title>Annotation zoom</title><style>body{margin:0}' +
      'main{width:1600px;min-height:2500px}</style><main><h1>Article</h1></main>');
  });
  let app;
  try {
    app = await launch({withProvider:false, debugPort:9499});
    await app.invoke('shell_tab', {operation:'open', url:'http://127.0.0.1:' + port + '/article'});
    const page = await app.pageWith(/\/article$/);
    await page.waitForLoadState('load');
    await app.invoke('shell_page_zoom', {operation:'set', factor:0.826446280991735});
    await app.shell.waitForFunction(() => document.querySelector('#zoom-label').textContent === '83%');
    await app.shell.locator('#btn-annotations').click();
    const ribbon = app.shell.getByRole('toolbar', {name:'Annotation tools'});
    await ribbon.waitFor({state:'visible'});
    const cdp = await app.ctx.newCDPSession(page);
    const nodeBox = async (name, value) => {
      const {root} = await cdp.send('DOM.getDocument', {depth:-1, pierce:true});
      const walk = function* (node) {
        yield node;
        for (const child of [...(node.children || []), ...(node.shadowRoots || [])]) yield* walk(child);
      };
      const node = [...walk(root)].find(node => {
        const attrs = node.attributes || [], i = attrs.indexOf(name);
        return i >= 0 && attrs[i + 1] === value;
      });
      assert.ok(node, 'Expected ' + value);
      return (await cdp.send('DOM.getBoxModel', {nodeId:node.nodeId})).model.border;
    };
    const divider = await nodeBox('aria-label', 'Resize note area');
    const x = (divider[0] + divider[2]) / 2, y = (divider[1] + divider[5]) / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x - 400, y, {steps:10});
    await page.mouse.up();
    await ribbon.getByRole('button', {name:'Draw', exact:true}).click();
    await app.shell.waitForFunction(() => document.querySelector('[data-paper="ink"]').getAttribute('aria-pressed') === 'true');
    assert.equal(await ribbon.getByRole('button', {name:'Input', exact:true}).getAttribute('aria-pressed'), 'false',
      'the text tool must not appear selected while drawing');
    await ribbon.getByRole('button', {name:'Input', exact:true}).click();
    await app.shell.waitForFunction(() => document.querySelector('[data-paper="text"]').getAttribute('aria-pressed') === 'true');
    await page.evaluate(() => scrollTo(0, 400));
    const margin = await nodeBox('class', 'margin');
    const overlay = await app.pageWith(/overlay\.html/);
    const editor = overlay.getByLabel('Note', {exact:true});
    const pageMetrics = await page.evaluate(() => ({x:screenX, y:screenY, dpr:devicePixelRatio, width:innerWidth}));
    for (const clickX of [margin[0] + 30, Math.min(margin[0] + 200, pageMetrics.width - 30)]) {
      await page.mouse.click(clickX, 300);
      await editor.waitFor({state:'visible', timeout:5000});
      const actual = await overlay.evaluate(() => ({x:screenX, y:screenY, dpr:devicePixelRatio}));
      const dx = (actual.x - pageMetrics.x) * actual.dpr - clickX * pageMetrics.dpr;
      const dy = (actual.y - pageMetrics.y) * actual.dpr - 300 * pageMetrics.dpr;
      assert.ok(Math.abs(dx) < 4 && Math.abs(dy) < 4,
        'editor must appear at the click: ' + JSON.stringify({clickX,pageMetrics,actual,dx,dy}));
      await editor.press('Escape');
      await editor.waitFor({state:'detached'});
    }
    const first = margin[0] + 30;
    const last = Math.min(margin[0] + 200, pageMetrics.width - 30);
    await Promise.all([first, last].flatMap(x => [
      cdp.send('Input.dispatchMouseEvent', {type:'mousePressed', x, y:500, button:'left', clickCount:1}),
      cdp.send('Input.dispatchMouseEvent', {type:'mouseReleased', x, y:500, button:'left', clickCount:1}),
    ]));
    await editor.waitFor({state:'visible', timeout:5000});
    const actual = await overlay.evaluate(() => ({x:screenX, dpr:devicePixelRatio}));
    const dx = (actual.x - pageMetrics.x) * actual.dpr - last * pageMetrics.dpr;
    assert.ok(Math.abs(dx) < 4, 'the most recent click should position the caret: ' + JSON.stringify({first,last,actual,dx}));
    await cdp.detach();
  } finally {
    try { await app?.close(); } finally { server.close(); }
  }
}]]);
