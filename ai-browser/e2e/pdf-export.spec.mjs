import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { launch, listen, nativePdfText, run } from './harness.mjs';

process.exitCode = await run([['PDF export and Remember preserve continuous pages and original PDF bytes', async () => {
  let original;
  let originalRequests = 0;
  const { server, port } = await listen((req, res) => {
    if (req.url === '/original.pdf') {
      if (!req.headers.cookie?.includes('pdf_fixture=allowed') || !original) {
        res.writeHead(403).end();
        return;
      }
      originalRequests++;
      res.setHeader('content-type', 'application/pdf');
      res.end(original);
      return;
    }
    const long = req.url === '/long';
    res.setHeader('content-type', 'text/html');
    res.setHeader('set-cookie', 'pdf_fixture=allowed; HttpOnly; Path=/');
    if (req.url === '/forced') {
      res.end('<!doctype html><title>Forced article</title><h1>Start of article</h1>' +
        '<a href="https://example.test/">Reference</a><div style="height:200px"></div>' +
        '<div style="break-before:page"><a href="https://example.test/end">End of article</a></div>');
      return;
    }
    res.end(`<!doctype html><title>${long ? 'Long article' : 'Tall article'}</title>
      <style>@media print { body { display: none; } }</style>
      <h1>Start of article</h1><a href="https://example.test/">Reference</a>
      <div style="height:${long ? 21000 : 1600}px"></div><a href="https://example.test/end">End of article</a>`);
  });
  let app;
  try {
    app = await launch({ withProvider: false, debugPort: 9493 });
    const dir = path.join(app.data, 'pdf-downloads');
    await app.invoke('shell_settings', { operation: 'set', key: 'download_dir', value: dir });
    for (const [route, count] of [['tall', 1], ['forced', process.platform === 'win32' ? 1 : 2], ['long', 2]]) {
      await app.invoke('shell_tab', { operation: 'open', url: `http://127.0.0.1:${port}/${route}` });
      const page = await app.pageWith(new RegExp(`/${route}$`));
      await page.waitForLoadState('load');
      const screenHeight = await page.evaluate(() => Math.max(document.documentElement.scrollHeight, document.body.scrollHeight));
      await app.shell.waitForFunction(url => document.querySelector('#omnibox').value === url, page.url());
      await app.shell.locator('#btn-export-pdf').click();
      await app.shell.waitForFunction(() => {
        const toast = document.querySelector('#toast');
        return !toast.hidden && toast.textContent;
      });
      assert.match(await app.shell.locator('#toast').textContent(), /saved to Downloads/);
      const files = fs.readdirSync(dir).filter(name => name.toLowerCase().startsWith(route)).sort();
      assert.equal(files.length, count, files.join(', '));
      for (const name of files) {
        const pdf = fs.readFileSync(path.join(dir, name)).toString('latin1');
        assert.match(pdf, /^%PDF-/);
        assert.equal((pdf.match(/\/Type\s*\/Page\b/g) || []).length, 1);
        assert.match(pdf, /\/MediaBox\s*\[0\s+0\s+[\d.]+\s+\d{3,}/);
      }
      const first = fs.readFileSync(path.join(dir, files[0])).toString('latin1');
      if (route === 'forced' && process.platform === 'win32') {
        const height = Number(first.match(/\/MediaBox\s*\[0\s+0\s+[\d.]+\s+([\d.]+)/)?.[1]);
        assert.ok(height <= (screenHeight + 4) * 0.75 + 2,
          'forced print breaks must not enlarge the screen capture');
        assert.match(first, /\/Subtype\s*\/Image\b/);
      } else {
        assert.match(first, /https:\/\/example\.test\/\)/, 'screen content, including its link, is preserved');
        const last = fs.readFileSync(path.join(dir, files.at(-1))).toString('latin1');
        assert.match(last, /https:\/\/example\.test\/end/, 'the bottom of the article is not clipped');
      }
      if (route === 'tall') original = Buffer.from(first, 'latin1');
      await app.shell.waitForFunction(() => document.querySelector('#toast').hidden);
    }

    const remember = async (pdfMessage) => {
      await app.shell.locator('#btn-remember-page').click();
      await app.shell.waitForFunction(() => !document.querySelector('#toast').hidden, null, { timeout: 95000 });
      assert.match(await app.shell.locator('#toast').textContent(), pdfMessage);
      await app.shell.waitForFunction(() => document.querySelector('#toast').hidden);
    };
    await remember(/2 PDF parts saved/);
    await remember(/2 PDF parts saved/);
    const url = `http://127.0.0.1:${port}/original.pdf`;
    await app.invoke('shell_tab', { operation: 'open', url });
    await app.shell.waitForFunction(url => document.querySelector('#omnibox').value === url, url);
    await nativePdfText(app.child.pid, 'Start of article');
    await remember(/PDF saved/);
    assert.ok(originalRequests >= 2, 'Remember fetches the original with the browser session cookie');

    const memory = path.join(app.data, 'memory');
    const service = JSON.parse(fs.readFileSync(path.join(memory, 'shennong-service.json'), 'utf8'));
    const request = (route, options = {}, authorized = true) => fetch(new URL(route, service.url), {
      ...options,
      headers: { Connection: 'close', ...(authorized && { Authorization: `Bearer ${service.token}` }), ...options.headers },
      signal: AbortSignal.timeout(10000),
    }).catch(error => { throw new Error(`Shennong request failed for ${route}: ${error.cause || error}`); });
    const search = await request('/v1/search', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'text', query: 'Start of article', limit: 20 }),
    });
    assert.equal(search.status, 200);
    const records = [];
    for (const hit of (await search.json()).results) {
      const doc = await request(`/v1/documents/${hit.document_id}?source=${encodeURIComponent(hit.source)}`);
      records.push({ hit, value: JSON.parse((await doc.json()).content).value });
    }
    assert.equal(records.length, 3, 'two distinct web saves and one searchable PDF');
    const links = records.flatMap(({ value }) => value.pdf.map(link => link.match(/\((\/v1\/[^)]+)\)$/)[1]));
    assert.equal(new Set(links).size, 5);
    const { hit, value } = records.find(({ value }) => value.url === url);
    assert.match(value.text, /Start of article/);
    const originalLink = value.pdf[0].match(/\((\/v1\/[^)]+)\)$/)[1];
    assert.equal((await request(originalLink, {}, false)).status, 401);
    const pdf = await request(originalLink);
    assert.equal(pdf.headers.get('content-type'), 'application/pdf');
    assert.deepEqual(Buffer.from(await pdf.arrayBuffer()), original);
    assert.equal((await request(originalLink.replace('part-01.pdf', 'part-02.pdf'))).status, 404);
    assert.equal((await request('/v1/memory/attachments/not-an-id/part-01.pdf')).status, 404);
    const login = new URL('/', service.url);
    login.searchParams.set('token', service.token);
    await app.invoke('shell_tab', { operation: 'open', url: login.href });
    const history = await app.pageWith(/\/ui\/$/);
    await history.goto(new URL(`/ui/?document=${hit.document_id}&source=${encodeURIComponent(hit.source)}`, service.url).href);
    assert.equal(await history.getByRole('link', { name: 'Open PDF', exact: true }).getAttribute('href'), originalLink);
    assert.equal(fs.readdirSync(dir).length, process.platform === 'win32' ? 4 : 5, 'Remember does not write to Downloads');
  } finally {
    try { await app?.close(); } finally { server.close(); }
  }
}]]);
