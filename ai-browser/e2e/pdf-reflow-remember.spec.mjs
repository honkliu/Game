import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { launch, listen, nativePdfText, run } from './harness.mjs';

process.exitCode = await run([['Remember fits an annotated responsive cell into one PDF', async () => {
  let captured;
  const {server, port} = await listen((req, res) => {
    if (req.url === '/capture.pdf' && captured) {
      res.setHeader('content-type', 'application/pdf');
      res.end(captured);
      return;
    }
    res.setHeader('content-type', 'text/html');
    res.end('<!doctype html><title>Responsive article</title>' +
      '<style>body{margin:0} #growing{height:900px}</style>' +
      '<h1>Responsive article start</h1><div id="growing"></div><p>Responsive article footer</p>' +
      '<script>const style = document.createElement("style");' +
      'style.textContent = "@media (min-width:" + (innerWidth + 20) + "px) { #growing { height: 1900px } }";' +
      'document.head.append(style);</script>');
  });
  let app;
  try {
    app = await launch({withProvider:false, debugPort:9497});
    const url = 'http://127.0.0.1:' + port + '/article';
    await app.invoke('shell_canvas', {operation:'open', cols:2, rows:1, urls:[url]});
    await app.invoke('shell_canvas', {operation:'cell_focus', cell:0});
    const page = await app.pageWith(/\/article$/);
    await page.waitForLoadState('load');
    await app.shell.locator('#btn-annotations').click();
    const ribbon = app.shell.getByRole('toolbar', {name:'Annotation tools'});
    await ribbon.waitFor({state:'visible'});
    await ribbon.getByRole('button', {name:'Input', exact:true}).click();
    await app.shell.waitForFunction(() => document.querySelector('[data-paper="text"]').getAttribute('aria-pressed') === 'true');
    const overlay = await app.pageWith(/overlay\.html/);
    const editor = overlay.getByLabel('Note', {exact:true});
    await page.mouse.click(180, 160);
    await editor.waitFor({state:'visible'});
    await editor.fill('Responsive comment');

    await app.shell.locator('#btn-remember-page').click();
    await app.shell.waitForFunction(() => !document.querySelector('#toast').hidden, null, {timeout:95000});
    assert.match(await app.shell.locator('#toast').textContent(), /PDF saved/);
    const root = path.join(app.data, 'memory', 'attachments');
    const ids = fs.readdirSync(root);
    assert.equal(ids.length, 1);
    const files = fs.readdirSync(path.join(root, ids[0]));
    assert.deepEqual(files, ['part-01.pdf'], 'the responsive footer must not become a separate PDF');
    captured = fs.readFileSync(path.join(root, ids[0], files[0]));
    await app.invoke('shell_tab', {operation:'open', url:'http://127.0.0.1:' + port + '/capture.pdf'});
    await nativePdfText(app.child.pid, 'Responsive article start');
    await nativePdfText(app.child.pid, 'Responsive article footer');
    await nativePdfText(app.child.pid, 'Responsive comment');
  } finally {
    try { await app?.close(); } finally { server.close(); }
  }
}]]);
