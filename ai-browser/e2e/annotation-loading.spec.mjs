import assert from 'node:assert/strict';
import {launch, listen, run} from './harness.mjs';

process.exitCode = await run([['comments can open while a page resource is still loading', async () => {
  let resource;
  const {server, port} = await listen((req, res) => {
    if (req.url === '/slow') {
      resource = res;
      return;
    }
    res.setHeader('content-type', 'text/html');
    res.end('<!doctype html><title>Slow resource</title><main>Page content</main><img src="/slow">');
  });
  let app;
  try {
    app = await launch({withProvider:false, debugPort:9499});
    await app.invoke('shell_tab', {operation:'open', url:'http://127.0.0.1:' + port + '/article'});
    const page = await app.pageWith(/\/article$/);
    await page.waitForLoadState('domcontentloaded');
    await page.getByText('Page content').waitFor();
    assert.ok(resource, 'the page resource should still be loading');
    await app.shell.locator('#btn-annotations').click();
    const ribbon = app.shell.getByRole('toolbar', {name:'Annotation tools'});
    await ribbon.waitFor({state:'visible', timeout:5000});
    await ribbon.getByRole('button', {name:'Input', exact:true}).click();
    await app.shell.waitForFunction(() => document.querySelector('[data-paper="text"]').getAttribute('aria-pressed') === 'true');
    await page.mouse.click(100, 160);
    const overlay = await app.pageWith(/overlay\.html/);
    await overlay.getByLabel('Note', {exact:true}).waitFor({state:'visible', timeout:5000});
  } finally {
    resource?.end();
    try { await app?.close(); } finally { server.close(); }
  }
}]]);
