import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { launch, listen, nativePdfText, run } from './harness.mjs';

process.exitCode = await run([['Remember includes current and saved annotations in its PDF', async () => {
  const files = new Map();
  const {server, port} = await listen((req, res) => {
    if (files.has(req.url)) {
      res.setHeader('content-type', 'application/pdf');
      res.end(files.get(req.url));
    } else {
      res.setHeader('content-type', 'text/html');
      res.end('<!doctype html><title>Remember fixture</title><h1>Original article</h1><p>Source text remains visible.</p><div style="height:600px"></div>');
    }
  });
  let app;
  try {
    app = await launch({withProvider:false, debugPort:9495});
    const url = 'http://127.0.0.1:' + port + '/article';
    await app.invoke('shell_tab', {operation:'open', url});
    const page = await app.pageWith(/\/article$/);
    await page.waitForLoadState('load');
    const tab = (await app.invoke('shell_tab', {operation:'list'})).active_tab;
    const toggle = app.shell.locator('#btn-annotations');
    const ribbon = app.shell.getByRole('toolbar', {name:'Annotation tools'});
    const overlay = await app.pageWith(/overlay\.html/);
    const editor = overlay.getByLabel('Note', {exact:true});
    const attachments = path.join(app.data, 'memory', 'attachments');
    const remember = async () => {
      const before = new Set(fs.existsSync(attachments) ? fs.readdirSync(attachments) : []);
      await app.shell.locator('#btn-remember-page').click();
      await app.shell.waitForFunction(() => !document.querySelector('#toast').hidden, null, {timeout:95000});
      assert.match(await app.shell.locator('#toast').textContent(), /PDF saved/);
      const created = fs.readdirSync(attachments).filter(name => !before.has(name));
      assert.equal(created.length, 1);
      const pdf = fs.readFileSync(path.join(attachments, created[0], 'part-01.pdf'));
      await app.shell.waitForFunction(() => document.querySelector('#toast').hidden);
      return pdf;
    };
    const checkPdf = async (pdf, name, marker) => {
      files.set('/' + name + '.pdf', pdf);
      await app.invoke('shell_tab', {operation:'open', url:'http://127.0.0.1:' + port + '/' + name + '.pdf'});
      await nativePdfText(app.child.pid, 'Original article');
      await nativePdfText(app.child.pid, marker);
      await app.invoke('shell_tab', {operation:'activate', tab_id:tab});
    };
    const original = await remember();
    await toggle.click();
    await ribbon.waitFor({state:'visible'});
    await ribbon.getByRole('combobox', {name:'Paper opacity'}).selectOption('75');
    const empty = await remember();
    const mediaBox = pdf => pdf.toString('latin1').match(/\/MediaBox\s*\[([^\]]+)\]/)?.[1];
    assert.ok(mediaBox(original));
    assert.equal(mediaBox(empty), mediaBox(original), 'an empty paper must not expand the remembered PDF');
    assert.equal(await toggle.getAttribute('aria-pressed'), 'true');

    await ribbon.getByRole('button', {name:'Input', exact:true}).click();
    await app.shell.waitForFunction(() => document.querySelector('[data-paper="text"]').getAttribute('aria-pressed') === 'true');
    await page.mouse.click(100, 230);
    await editor.fill('Comment being edited when remembering');
    const current = await remember();
    await editor.waitFor({state:'detached'});
    await checkPdf(current, 'current', 'Comment being edited when remembering');
    await ribbon.waitFor({state:'visible'});

    const image = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 20;
      canvas.getContext('2d').fillRect(0, 0, 20, 20);
      return canvas.toDataURL();
    });
    await app.invoke('shell_ui', {operation:'shortcut', name:'annotation_tool', args:{tool:'image', image, aspect:1}});
    await toggle.click();
    await ribbon.waitFor({state:'hidden'});
    const hidden = await remember();
    assert.match(hidden.toString('latin1'), /\/Subtype\s*\/Image\b/);
    await checkPdf(hidden, 'hidden', 'Comment being edited when remembering');
    assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
    await toggle.click();
    await ribbon.waitFor({state:'visible'});
    await ribbon.getByRole('button', {name:'Clear', exact:true}).click();
    await ribbon.getByRole('button', {name:'Clear all', exact:true}).click();
    const cdp = await app.ctx.newCDPSession(page);
    try {
      const deadline = Date.now() + 5000;
      let markup;
      do {
        markup = JSON.stringify((await cdp.send('DOM.getDocument', {depth:-1, pierce:true})).root);
        if (!markup.includes('Text annotation') && !markup.includes('Image annotation')) break;
        await new Promise(resolve => setTimeout(resolve, 50));
      } while (Date.now() < deadline);
      assert.doesNotMatch(markup, /Text annotation|Image annotation/);
    } finally { await cdp.detach(); }
    const cleared = await remember();
    assert.equal(mediaBox(cleared), mediaBox(original), 'cleared paper must use the original page layout');
  } finally {
    try { await app?.close(); } finally { server.close(); }
  }
}]]);
