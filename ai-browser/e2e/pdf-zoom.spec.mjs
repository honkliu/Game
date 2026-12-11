import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {launch, listen, run} from './harness.mjs';
import * as pdfjs from '../crates/shell/ui/pdf/pdf.min.mjs';

pdfjs.GlobalWorkerOptions.workerSrc = new URL('../crates/shell/ui/pdf/pdf.worker.min.mjs', import.meta.url).href;

process.exitCode = await run([['Export and Remember use the same PDF size and omit empty annotation paper', async () => {
  if (process.platform !== 'win32') return;
  const {server, port} = await listen((_req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end('<!doctype html><title>Zoom fixture</title><p style="font:24px Arial">PDF zoom marker</p>');
  });
  let app;
  try {
    app = await launch({withProvider:false, debugPort:9497});
    const url = `http://127.0.0.1:${port}/article`;
    await app.invoke('shell_tab', {operation:'open', url});
    const page = await app.pageWith(/\/article$/);
    await page.waitForLoadState('load');
    const originalDpr = await page.evaluate(() => devicePixelRatio);
    const dir = path.join(app.data, 'pdf-downloads');
    await app.invoke('shell_settings', {operation:'set', key:'download_dir', value:dir});
    const capture = async (button, root) => {
      const before = new Set(fs.existsSync(root) ? fs.readdirSync(root) : []);
      await app.shell.locator(button).click();
      await app.shell.waitForFunction(() => !document.querySelector('#toast').hidden, null, {timeout:95000});
      const entry = fs.readdirSync(root).filter(name => !before.has(name));
      assert.equal(entry.length, 1);
      const file = button === '#btn-remember-page' ? path.join(root, entry[0], 'part-01.pdf') : path.join(root, entry[0]);
      const task = pdfjs.getDocument({data:new Uint8Array(fs.readFileSync(file))});
      const pdf = await task.promise;
      let bounds;
      try {
        assert.equal(pdf.numPages, 1);
        const pdfPage = await pdf.getPage(1);
        bounds = pdfPage.view;
        const {items} = await pdfPage.getTextContent();
        const marker = items.find(item => item.str === 'PDF zoom marker');
        assert.ok(marker, 'the PDF must preserve selectable text');
        assert.ok(Math.abs(marker.height - 18) < 0.5, `24 CSS px should print at 18 pt, got ${marker.height}`);
      } finally { await task.destroy(); }
      await app.shell.waitForFunction(() => document.querySelector('#toast').hidden);
      return bounds;
    };
    await app.invoke('shell_page_zoom', {operation:'set', factor:1.2});
    await page.waitForFunction(dpr => Math.abs(devicePixelRatio / dpr - 1.2) < 0.01, originalDpr);
    const attachments = path.join(app.data, 'memory', 'attachments');
    const normal = await capture('#btn-export-pdf', dir);
    assert.deepEqual(await capture('#btn-remember-page', attachments), normal);

    const toggle = app.shell.locator('#btn-annotations');
    await toggle.click();
    const ribbon = app.shell.getByRole('toolbar', {name:'Annotation tools'});
    await ribbon.waitFor({state:'visible'});
    await ribbon.getByRole('combobox', {name:'Paper opacity'}).selectOption('75');
    assert.deepEqual(await capture('#btn-export-pdf', dir), normal, 'export must omit empty annotation paper');
    assert.deepEqual(await capture('#btn-remember-page', attachments), normal, 'Remember must omit empty annotation paper');
    assert.equal(await toggle.getAttribute('aria-pressed'), 'true', 'capturing does not close the annotation paper');
    await toggle.click();
    await ribbon.waitFor({state:'hidden'});
    assert.deepEqual(await capture('#btn-export-pdf', dir), normal, 'saved paper settings alone must not expand the PDF');
    assert.ok(Math.abs((await page.evaluate(() => devicePixelRatio)) / originalDpr - 1.2) < 0.01);
  } finally {
    try { await app?.close(); } finally { server.close(); }
  }
}]]);
