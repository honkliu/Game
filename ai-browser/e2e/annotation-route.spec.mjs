import assert from 'node:assert/strict';
import { launch, listen, run } from './harness.mjs';

process.exitCode = await run([['comments follow same-document routes without mixing notes', async () => {
  const {server, port} = await listen((_req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end('<!doctype html><title>Routes</title><main>Route fixture<div style="height:1200px"></div></main>');
  });
  let app;
  try {
    app = await launch({withProvider:false, debugPort:9493});
    const url = `http://127.0.0.1:${port}/one`;
    await app.invoke('shell_tab', {operation:'open', url});
    const page = await app.pageWith(/\/one$/);
    const overlay = await app.pageWith(/overlay\.html/);
    const editor = overlay.getByLabel('Note', {exact:true});
    await app.shell.locator('#btn-annotations').click();
    const ribbon = app.shell.getByRole('toolbar', {name:'Annotation tools'});
    await ribbon.waitFor({state:'visible'});
    await ribbon.getByRole('button', {name:'Input', exact:true}).click();
    await ribbon.getByRole('button', {name:'Input', exact:true, pressed:true}).waitFor();
    await page.mouse.click(100, 160);
    await editor.waitFor({state:'visible'});
    await editor.fill('Note on first route');
    await page.evaluate(() => history.pushState({}, '', '/two'));
    await editor.waitFor({state:'detached'});
    await app.shell.waitForFunction(() => document.querySelector('#btn-annotations')?.getAttribute('aria-pressed') === 'true');
    const waitUrl = async suffix => {
      for (let n = 0; n < 100; n++) {
        const state = await app.invoke('shell_tab', {operation:'list'});
        if (state.tabs.find(tab => tab.tab_id === state.active_tab)?.url.endsWith(suffix)) return;
        await page.waitForTimeout(50);
      }
      throw new Error('route did not update: ' + suffix);
    };
    await waitUrl('/two');
    await ribbon.getByRole('button', {name:'Input', exact:true}).click();
    await ribbon.getByRole('button', {name:'Input', exact:true, pressed:true}).waitFor();
    await page.mouse.click(130, 200);
    await editor.waitFor({state:'visible'});
    await editor.fill('Note on second route');
    await editor.press('Escape');
    await editor.waitFor({state:'detached'});
    await page.evaluate(() => history.back());
    await waitUrl('/one');
    const cdp = await app.ctx.newCDPSession(page);
    try {
      const {root} = await cdp.send('DOM.getDocument', {depth:-1, pierce:true});
      const walk = function* (node) {
        yield node;
        for (const child of [...(node.children || []), ...(node.shadowRoots || [])]) yield* walk(child);
      };
      const content = [...walk(root)].map(node => node.nodeValue || '').join(' ');
      assert.match(content, /Note on first route/);
      assert.doesNotMatch(content, /Note on second route/);
    } finally { await cdp.detach(); }
    await page.evaluate(() => {
      history.pushState({}, '', '/middle');
      history.pushState({}, '', '/last#hash');
    });
    await waitUrl('/last#hash');
    await page.evaluate(() => history.go(-2));
    await waitUrl('/one');
  } finally {
    try { await app?.close(); } finally { server.close(); }
  }
}]]);
