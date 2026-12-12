import assert from 'node:assert/strict';
import { launch, listen, nativePdfText, run } from './harness.mjs';
import fs from 'node:fs';
import path from 'node:path';

process.exitCode = await run([['annotation paper uses safe margins without changing content width', async () => {
  const files = new Map();
  const {server, port} = await listen((req, res) => {
    if (files.has(req.url)) {
      res.setHeader('content-type', 'application/pdf');
      res.end(files.get(req.url));
      return;
    }
    if (req.url === '/nested' || req.url === '/viewport') {
      res.setHeader('content-type', 'text/html');
      if (req.url === '/viewport') {
        res.end('<!doctype html><title>Viewport layout</title><style>body{margin:0}' +
          '.center{width:800px;margin:0 auto}.fixed-header{position:fixed;top:0;width:100vw}' +
          '.wide{width:calc(100vw - (100vw - 800px)/2);padding-left:calc((100vw - 800px)/2)}' +
          '.wide .center{margin:0}.body{padding-top:60px}.actions{position:fixed;bottom:0;' +
          'left:calc((100vw - 800px)/2);width:400px}.corner{position:fixed;right:20px;bottom:100px}</style>' +
          '<div class="fixed-header"><div class="center" id="nav"><button>Navigation</button></div></div>' +
          '<div class="body"><div class="wide"><div class="center" id="heading"><h1>Question</h1></div></div>' +
          '<div class="center" id="content"><p>Article body</p><div style="height:1000px"></div>' +
          '<div class="actions" id="actions"><button>Article action</button></div></div></div>' +
          '<div class="corner" id="corner"><button>Page control</button></div>');
        return;
      }
      res.end('<!doctype html><title>Nested layout</title><style>body{margin:0}' +
        'header{position:fixed;top:0;width:100%;height:50px;background:#eee}' +
        '.center{width:800px;margin:0 auto}.body{padding-top:60px}</style>' +
        '<div id="app"><header><div class="center" id="nav"><button>Navigation</button></div></header>' +
        '<div class="body"><section><div class="center" id="heading"><h1>Question</h1></div></section>' +
        '<div><div class="center" id="content"><p>Article body</p><div style="height:1000px"></div>' +
        '<button>Article action</button></div></div></div></div>');
      return;
    }
    const partial = req.url === '/partial';
    const unsafe = req.url === '/unsafe' || req.url === '/legacy';
    res.setHeader('content-type', 'text/html');
    res.end('<!doctype html><title>Margin fixture</title><style>body{margin:0}' +
      'main{width:' + (partial ? 'calc(100% - 200px)' : '800px') + ';margin:0 auto}' +
      '</style>' + (unsafe ? '<header><button style="width:100%">Full-width navigation</button></header>' : '') +
      '<main id="content"><h1>Original centered article</h1><p>Article body</p>' +
      '<button id="action" onclick="this.textContent=\'Clicked\'">Page action</button>' +
      '<div style="height:1000px"></div><p>End of article</p></main>');
  });
  let app;
  try {
    app = await launch({withProvider:false, debugPort:9495});
    const toggle = app.shell.locator('#btn-annotations');
    const ribbon = app.shell.getByRole('toolbar', {name:'Annotation tools'});
    const overlay = await app.pageWith(/overlay\.html/);
    const editor = overlay.getByLabel('Note', {exact:true});
    let page;
    const geometry = () => page.evaluate(() => {
      const r = document.querySelector('#content').getBoundingClientRect();
      return {left:r.left, right:r.right, width:r.width, viewport:document.documentElement.clientWidth, scroll:document.scrollingElement.scrollWidth};
    });
    const paper = async () => {
      const cdp = await app.ctx.newCDPSession(page);
      try {
        const {root} = await cdp.send('DOM.getDocument', {depth:-1, pierce:true});
        const walk = function* (node) {
          yield node;
          for (const child of [...(node.children || []), ...(node.shadowRoots || [])]) yield* walk(child);
        };
        const nodes = [...walk(root)];
        const attr = (node, name) => {
          const attrs = node.attributes || [], i = attrs.indexOf(name);
          return i < 0 ? '' : attrs[i + 1];
        };
        const margin = nodes.find(node => attr(node, 'class') === 'margin');
        if (!margin) return null;
        const note = nodes.find(node => attr(node, 'aria-label') === 'Text annotation');
        const box = async node => (await cdp.send('DOM.getBoxModel', {nodeId:node.nodeId})).model.border;
        const m = await box(margin);
        const d = await app.shell.getByRole('button', {name:'Resize note area'}).boundingBox();
        if (!d) return null;
        const n = note && await box(note);
        return {left:m[0], right:m[2], dividerX:d.x + d.width / 2, dividerY:d.y + d.height / 2,
          noteLeft:n?.[0], noteRight:n?.[2]};
      } finally { await cdp.detach(); }
    };
    const show = async () => {
      await toggle.click();
      await ribbon.waitFor({state:'visible'});
      const deadline = Date.now() + 10000;
      while (!(await paper())) {
        assert.ok(Date.now() < deadline, 'annotation canvas was not attached to the page');
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    };
    const hide = async () => {
      await toggle.click();
      try { await ribbon.waitFor({state:'hidden',timeout:10000}); }
      catch (error) {
        throw new Error('Cannot hide paper: ' + JSON.stringify({
          pressed:await toggle.getAttribute('aria-pressed'),
          toast:await app.shell.locator('#toast').textContent(),
          editor:await editor.count(),
        }), {cause:error});
      }
    };
    const open = async route => {
      await app.invoke('shell_tab', {operation:'open', url:'http://127.0.0.1:' + port + '/' + route});
      page = await app.pageWith(new RegExp('/' + route + '$'));
      await page.waitForLoadState('load');
    };
    const fit = async () => {
      const dpr = await page.evaluate(() => devicePixelRatio);
      await app.shell.locator('#zoom-fit').click();
      try { await page.waitForFunction(baseline => {
        const root = document.documentElement;
        const marker = root.getAttribute('data-river-annotation-fit');
        if (marker === null) return false;
        const zoom = devicePixelRatio / baseline;
        const available = Math.floor(innerWidth - Number(marker));
        return zoom < 0.99 && Math.max(root.scrollWidth, document.body.scrollWidth) <= available;
      }, dpr, {timeout:15000}); } catch (error) {
        throw new Error('Fit failed: ' + JSON.stringify({
          baseline:dpr,
          state:await page.evaluate(() => ({
            dpr:devicePixelRatio, inner:innerWidth, client:document.documentElement.clientWidth,
            scroll:document.documentElement.scrollWidth, body:document.body.scrollWidth,
            marker:document.documentElement.getAttribute('data-river-annotation-fit'),
          })),
          toast:await app.shell.locator('#toast').textContent(),
          zoom:await app.shell.locator('#zoom-label').textContent(),
        }), {cause:error});
      }
      const scale = await page.evaluate(baseline => devicePixelRatio / baseline, dpr);
      assert.ok(scale < 1, 'fitting the extended paper must zoom out');
    };
    const resetZoom = async () => {
      await app.shell.locator('#zoom-label').click();
      await page.waitForFunction(() => !document.documentElement.hasAttribute('data-river-annotation-fit'));
    };
    await open('nested');
    const sections = () => page.evaluate(() => ['nav', 'heading', 'content'].map(id => {
      const r = document.getElementById(id).getBoundingClientRect();
      return {left:r.left, right:r.right, width:r.width};
    }));
    const normalSections = await sections();
    for (let cycle = 0; cycle < 2; cycle++) {
      await show();
      const adjustedSections = await sections(), nestedPaper = await paper();
      for (let i = 0; i < normalSections.length; i++) {
        assert.ok(adjustedSections[i].left < normalSections[i].left - 1, 'each centered section moves left');
        assert.ok(Math.abs(adjustedSections[i].width - normalSections[i].width) < 2, 'section width stays unchanged');
        assert.ok(Math.abs(adjustedSections[i].left - adjustedSections[0].left) < 2, 'sections stay aligned');
      }
      assert.ok(Math.abs(nestedPaper.left - adjustedSections[0].right) < 2, 'comment area starts beside content');
      assert.ok(nestedPaper.right - nestedPaper.left >= 300, 'comment area stays usable');
      await hide();
      assert.deepEqual(await sections(), normalSections, 'exiting restores all original section positions');
    }
    await open('viewport');
    const viewportSections = await sections();
    const fixedControls = () => page.evaluate(() => ['actions', 'corner'].map(id => {
      const r = document.getElementById(id).getBoundingClientRect();
      return {left:r.left, right:r.right, width:r.width};
    }));
    const normalControls = await fixedControls();
    for (let cycle = 0; cycle < 2; cycle++) {
      await show();
      const adjustedSections = await sections(), adjustedControls = await fixedControls(), viewportPaper = await paper();
      for (let i = 0; i < viewportSections.length; i++) {
        assert.ok(adjustedSections[i].left < viewportSections[i].left - 1, 'viewport-sized sections move left');
        assert.ok(Math.abs(adjustedSections[i].width - viewportSections[i].width) < 2, 'viewport content does not reflow');
      }
      for (let i = 0; i < normalControls.length; i++) {
        assert.ok(adjustedControls[i].left < normalControls[i].left - 1, 'fixed controls move with the page');
        assert.ok(adjustedControls[i].right <= viewportPaper.left + 2, 'fixed controls remain outside comments');
      }
      await hide();
      assert.deepEqual(await sections(), viewportSections, 'exiting restores viewport-sized sections');
      assert.deepEqual(await fixedControls(), normalControls, 'exiting restores fixed controls');
    }
    await open('center');
    const original = await geometry();
    await show();
    const adjusted = await geometry(), margin = await paper();
    const expectedLeft = 50;
    assert.ok(Math.abs(adjusted.left - expectedLeft) < 2, JSON.stringify({original,adjusted,margin,expectedLeft}));
    assert.ok(Math.abs(adjusted.width - original.width) < 2, 'the article must not shrink or reflow');
    assert.ok(Math.abs(margin.left - adjusted.right) < 2);
    assert.equal(adjusted.scroll, original.scroll, 'existing margins should avoid horizontal expansion');
    await app.shell.locator('#zoom-fit').click();
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(() => document.documentElement.hasAttribute('data-river-annotation-fit')), false,
      'fitting an already-fitting page must not freeze its responsive layout');
    await ribbon.getByRole('combobox', {name:'Paper opacity'}).selectOption('75');
    await ribbon.getByRole('button', {name:'Input', exact:true}).click();
    await app.shell.waitForFunction(() => document.querySelector('[data-paper="text"]').getAttribute('aria-pressed') === 'true');
    await page.mouse.click(margin.left + 20, 200);
    await editor.fill('Comment in reclaimed margin');
    await editor.press('Escape');
    await editor.waitFor({state:'detached'});
    await hide();
    assert.ok(Math.abs((await geometry()).left - original.left) < 2, 'hiding paper restores the page');
    await show();
    assert.ok(Math.abs((await geometry()).left - adjusted.left) < 2, 'automatic layout survives saved opacity');
    assert.ok(Math.abs((await paper()).left - margin.left) < 2);
    await ribbon.getByRole('button', {name:'Select', exact:true}).click();
    const edge = await paper();
    await app.shell.mouse.move(edge.dividerX, edge.dividerY);
    await app.shell.mouse.down();
    await app.shell.mouse.move(edge.dividerX - 60, edge.dividerY, {steps:8});
    await app.shell.mouse.up();
    await page.waitForTimeout(200);
    const chosen = await paper();
    assert.ok(chosen.left < edge.left - 30, 'the ruler split remains adjustable');
    await hide();
    await show();
    assert.ok(Math.abs((await paper()).left - chosen.left) < 3, 'manual divider position persists');

    const downloads = path.join(app.data, 'pdf-downloads');
    await app.invoke('shell_settings', {operation:'set', key:'download_dir', value:downloads});
    await app.shell.locator('#btn-export-pdf').click();
    await app.shell.waitForFunction(() => !document.querySelector('#toast').hidden, null, {timeout:95000});
    assert.match(await app.shell.locator('#toast').textContent(), /saved to Downloads/);
    files.set('/layout.pdf', fs.readFileSync(path.join(downloads, fs.readdirSync(downloads)[0])));
    await app.invoke('shell_tab', {operation:'open', url:'http://127.0.0.1:' + port + '/layout.pdf'});
    await nativePdfText(app.child.pid, 'Original centered article');
    await nativePdfText(app.child.pid, 'Comment in reclaimed margin');

    await open('partial');
    const partial = await geometry();
    await show();
    const partialAdjusted = await geometry(), partialPaper = await paper();
    assert.ok(Math.abs(partialAdjusted.left - 50) < 2);
    assert.ok(Math.abs(partialAdjusted.width - partial.width) < 2);
    assert.ok(Math.abs(partialPaper.left - partialAdjusted.right) < 2);
    assert.ok(partialAdjusted.scroll > partial.scroll && partialAdjusted.scroll < partial.scroll + 350);
    await fit();
    assert.ok(Math.abs((await geometry()).width - partial.width) < 2, 'fit must not reflow the article');
    const fitState = await page.evaluate(() => ({
      marker:document.documentElement.getAttribute('data-river-annotation-fit'),
      width:document.documentElement.style.width, dpr:devicePixelRatio,
    }));
    await app.shell.waitForFunction(() => document.querySelector('#toast').hidden);
    await app.shell.locator('#btn-remember-page').click();
    await app.shell.waitForFunction(() => !document.querySelector('#toast').hidden, null, {timeout:95000});
    assert.match(await app.shell.locator('#toast').textContent(), /PDF saved/);
    assert.deepEqual(await page.evaluate(() => ({
      marker:document.documentElement.getAttribute('data-river-annotation-fit'),
      width:document.documentElement.style.width, dpr:devicePixelRatio,
    })), fitState, 'Remember must restore the fitted annotation layout');
    await resetZoom();
    await hide();
    assert.ok(Math.abs((await geometry()).left - partial.left) < 2);

    await open('dynamic');
    const dynamicOriginal = await geometry();
    await show();
    assert.ok((await geometry()).left < dynamicOriginal.left);
    await page.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<footer>New page content</footer>'));
    await page.waitForFunction(left => Math.abs(document.querySelector('#content').getBoundingClientRect().left - left) < 2,
      dynamicOriginal.left);
    assert.ok(Math.abs((await paper()).left - dynamicOriginal.viewport) < 2,
      'new content outside the container must fall back rather than be covered');
    await hide();

    await open('legacy');
    await show();
    await ribbon.getByRole('button', {name:'Input', exact:true}).click();
    await app.shell.waitForFunction(() => document.querySelector('[data-paper="text"]').getAttribute('aria-pressed') === 'true');
    await page.evaluate(() => scrollTo(10000, 0));
    await page.waitForFunction(() => scrollX > 100);
    await page.mouse.click(await page.evaluate(() => innerWidth - 160), 200);
    await editor.fill('Existing note beyond the viewport');
    await editor.press('Escape');
    await editor.waitFor({state:'detached'});
    const originalNoteX = (await paper()).noteLeft + await page.evaluate(() => scrollX);
    await hide();
    await page.evaluate(() => { document.querySelector('header').remove(); scrollTo(0, 0); });
    await show();
    await page.evaluate(() => scrollTo(10000, 0));
    const retained = await paper();
    assert.ok(Math.abs(retained.noteLeft + await page.evaluate(() => scrollX) - originalNoteX) < 2,
      'older notes beyond the original viewport must remain reachable in the adaptive layout');
    await hide();

    await open('unsafe');
    const unsafe = await geometry();
    await show();
    const fallback = await geometry(), fallbackPaper = await paper();
    assert.ok(Math.abs(fallback.left - unsafe.left) < 2, 'independent page content prevents shifting');
    assert.ok(Math.abs(fallbackPaper.left - unsafe.viewport) < 2);
    assert.ok(fallback.scroll >= unsafe.scroll + unsafe.viewport * 0.29);
    await ribbon.getByRole('button', {name:'Input', exact:true}).click();
    await app.shell.waitForFunction(() => document.querySelector('[data-paper="text"]').getAttribute('aria-pressed') === 'true');
    await page.mouse.click(100, 220);
    await editor.fill('Comment while fitting');
    await fit();
    await editor.waitFor({state:'detached'});
    const unsafeTab = (await app.invoke('shell_tab', {operation:'list'})).active_tab;
    await app.shell.waitForFunction(() => document.querySelector('#toast').hidden);
    const oldDownloads = new Set(fs.readdirSync(downloads));
    await app.shell.locator('#btn-export-pdf').click();
    await app.shell.waitForFunction(() => !document.querySelector('#toast').hidden, null, {timeout:95000});
    assert.match(await app.shell.locator('#toast').textContent(), /saved to Downloads/);
    const newDownloads = fs.readdirSync(downloads).filter(name => !oldDownloads.has(name));
    assert.equal(newDownloads.length, 1);
    files.set('/fitted-export.pdf', fs.readFileSync(path.join(downloads, newDownloads[0])));
    await app.invoke('shell_tab', {operation:'open', url:'http://127.0.0.1:' + port + '/fitted-export.pdf'});
    await nativePdfText(app.child.pid, 'Original centered article');
    await nativePdfText(app.child.pid, 'Comment while fitting');
    await app.invoke('shell_tab', {operation:'activate', tab_id:unsafeTab});
    await app.shell.waitForFunction(() => document.querySelector('#toast').hidden);
    const attachments = path.join(app.data, 'memory', 'attachments');
    const oldAttachments = new Set(fs.readdirSync(attachments));
    await app.shell.locator('#btn-remember-page').click();
    await app.shell.waitForFunction(() => !document.querySelector('#toast').hidden, null, {timeout:95000});
    assert.match(await app.shell.locator('#toast').textContent(), /PDF saved/);
    const newAttachments = fs.readdirSync(attachments).filter(name => !oldAttachments.has(name));
    assert.equal(newAttachments.length, 1);
    files.set('/fitted-remember.pdf', fs.readFileSync(path.join(attachments, newAttachments[0], 'part-01.pdf')));
    await app.invoke('shell_tab', {operation:'open', url:'http://127.0.0.1:' + port + '/fitted-remember.pdf'});
    await nativePdfText(app.child.pid, 'Original centered article');
    await nativePdfText(app.child.pid, 'Comment while fitting');
    await app.invoke('shell_tab', {operation:'activate', tab_id:unsafeTab});
    await resetZoom();
    await hide();
  } finally {
    try { await app?.close(); } finally { server.close(); }
  }
}]]);
