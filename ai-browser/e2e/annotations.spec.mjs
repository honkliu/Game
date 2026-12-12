import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { inflateSync } from 'node:zlib';
import { launch, listen, nativeHitBounds, nativePdfText, osDrag, run, startModel } from './harness.mjs';

function pdfStreams(pdf) {
  const raw = pdf.toString('latin1');
  return [...raw.matchAll(/\b\d+ 0 obj\r?\n(<<(?:(?!endobj)[^])*?>>)\s*stream\r?\n/g)].flatMap(match => {
    const length = Number(match[1].match(/\/Length\s+(\d+)\b/)?.[1]);
    if (!length || !match[1].includes('/FlateDecode') || match[1].includes('/Subtype /Image')) return [];
    const start = match.index + match[0].length;
    return [inflateSync(pdf.subarray(start, start + length)).toString('latin1')];
  });
}

process.exitCode = await run([['annotation paper exports both the marked-up page and its notes', async () => {
  const exported = new Map();
  const { server, port } = await listen((req, res) => {
    if (exported.has(req.url)) {
      res.setHeader('content-type', 'application/pdf');
      res.end(exported.get(req.url));
      return;
    }
    res.setHeader('content-type', 'text/html');
    res.setHeader('Content-Security-Policy', "img-src 'none'");
    const long = req.url === '/long';
    res.end(`<!doctype html><title>${long ? 'Long annotation fixture' : 'Annotation fixture'}</title><style>body{margin:0}main{padding:24px}@media print{main{display:none}}</style>
      <main><h1>Original article heading</h1><p id="quote">A sentence worth marking.</p>
        <button id="native-button" onclick="this.textContent='Activated'">Page control</button>
        <iframe title="Embedded content" srcdoc="<button>Embedded control</button>" style="position:absolute;left:300px;top:104px;width:160px;height:40px"></iframe>
        <div style="height:${long ? 21000 : 1500}px"></div><a href="https://example.test/last">Original article ending</a></main>`);
  });
  let app, retainedProfile;
  try {
    app = await launch({ withProvider: false, debugPort: 9495 });
    const dir = path.join(app.data, 'annotated-pdfs');
    const url = `http://127.0.0.1:${port}/article`;
    await app.invoke('shell_settings', { operation: 'set', key: 'download_dir', value: dir });
    await app.invoke('shell_tab', { operation: 'open', url });
    let page = await app.pageWith(/\/article$/);
    await page.waitForLoadState('load');
    let toggle = app.shell.locator('#btn-annotations');
    let ribbon = app.shell.getByRole('toolbar', { name:'Annotation tools' });
    const scrollWidth = () => page.evaluate(() => document.scrollingElement.scrollWidth);
    const baseWidth = await scrollWidth();
    const baseViewport = await page.evaluate(() => innerHeight);
    const address = app.shell.getByRole('combobox', {name:'Address and search bar'});
    const originalAddress = await address.boundingBox();
    const setPaper = async (on) => {
      await toggle.click();
      await app.shell.waitForFunction(on => document.querySelector('#btn-annotations').getAttribute('aria-pressed') === String(on), on);
      await ribbon.waitFor({state:on ? 'visible' : 'hidden'});
    };
    await setPaper(true);
    for (const name of ['Notes', 'Paper edge', 'Note on selection', 'Browse', 'Cover original page']) {
      assert.equal(await ribbon.getByText(name, {exact:true}).count(), 0);
    }
    assert.equal(await ribbon.getByRole('combobox', {name:'Cover original page'}).count(), 0);
    for (const tool of ['edge', 'selection', 'browse', 'cover']) {
      await assert.rejects(app.invoke('shell_ui', {operation:'shortcut', name:'annotation_tool', args:{tool,value:50}}),
        /Unknown annotation tool/);
    }
    await page.waitForFunction(width => document.scrollingElement.scrollWidth > width + 100, baseWidth);
    const ribbonBox = await ribbon.boundingBox();
    for (const name of ['Draw', 'Eraser', 'Input', 'Image', 'Highlight', 'Underline']) {
      const control = ribbon.getByRole('button', {name, exact:true, includeHidden:true});
      assert.equal(await control.locator('svg').count(), 1);
      assert.equal((await control.textContent()).trim(), '');
    }
    const annotationAddress = await address.boundingBox();
    assert.ok(Math.abs((ribbonBox.y + ribbonBox.height / 2) - (annotationAddress.y + annotationAddress.height / 2)) < 2);
    assert.ok(annotationAddress.width < originalAddress.width);
    assert.equal(await page.evaluate(() => innerHeight), baseViewport - 28, 'the ruler has its own row above the page');

    const paperNode = async (page, predicate, inspect, timeout = 0) => {
      const cdp = await app.ctx.newCDPSession(page);
      try {
        const walk = function* (node) {
          yield node;
          for (const child of [...(node.children || []), ...(node.shadowRoots || [])]) yield* walk(child);
        };
        const deadline = Date.now() + timeout;
        let nodes;
        do {
          const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
          nodes = [...walk(root)].filter(predicate);
          if (nodes.length || Date.now() >= deadline) break;
          await new Promise(resolve => setTimeout(resolve, 50));
        } while (true);
        assert.ok(nodes.length, 'Expected annotation control or object');
        return await inspect(cdp, nodes[0], nodes);
      } finally {
        await cdp.detach();
      }
    };
    const attr = (el, name) => {
      const attrs = el.attributes || [];
      for (let i = 0; i < attrs.length; i += 2) if (attrs[i] === name) return attrs[i + 1];
    };
    const box = async (cdp, el) => {
      const { model } = await cdp.send('DOM.getBoxModel', { nodeId: el.nodeId });
      return model.border;
    };
    const center = bounds => [(bounds[0] + bounds[4]) / 2, (bounds[1] + bounds[5]) / 2];
    const marginBox = () => paperNode(page, el => attr(el, 'class') === 'margin', box);
    const dividerBox = async () => {
      const b = await app.shell.getByRole('button', {name:'Resize note area'}).boundingBox();
      return [b.x, b.y, b.x + b.width, b.y, b.x + b.width, b.y + b.height, b.x, b.y + b.height];
    };
    const card = (name, inspect = box, content) => paperNode(page, el => attr(el, 'aria-label') === name &&
      (!content || el.children?.some(child => child.children?.[0]?.nodeValue === content)), inspect);
    const adjust = async (name, label, dx, dy) => {
      const initial = await card(name);
      await page.mouse.move(...center(initial));
      if (name !== 'Text annotation') await page.mouse.click(...center(initial));
      const handle = label ? center(await card(name, (cdp, el) => box(cdp,
        el.children.find(child => attr(child, 'aria-label') === label)))) : center(initial);
      if (name === 'Text annotation') {
        const [x,y,dpr] = await page.evaluate(() => [screenX,screenY,devicePixelRatio]);
        await osDrag((x + handle[0]) * dpr, (y + handle[1]) * dpr,
          (x + handle[0] + dx) * dpr, (y + handle[1] + dy) * dpr, app.child.pid);
      } else {
        await page.mouse.move(...handle);
        await page.mouse.down();
        await page.mouse.move(handle[0] + dx, handle[1] + dy, { steps: 6 });
        await page.mouse.up();
      }
      return [initial, await card(name)];
    };
    const button = async (name) => {
      const control = ribbon.getByRole('button', {name, exact:true});
      const mode = await control.getAttribute('aria-pressed');
      const tool = await control.getAttribute('data-paper');
      await control.click();
      if (mode !== null) {
        await app.shell.waitForFunction(tool =>
          document.querySelector(`[data-paper="${tool}"]`).getAttribute('aria-pressed') === 'true' &&
          (tool !== 'text' || !document.querySelector('[data-paper="ink"][aria-pressed="true"], [data-paper="erase"][aria-pressed="true"]')), tool);
      }
    };
    const overlay = await app.pageWith(/overlay\.html/);
    const editor = overlay.getByLabel('Note', { exact: true });
    assert.equal(await ribbon.locator('#annotation-status').textContent(), '');
    await ribbon.getByRole('button', {name:'Select', exact:true, pressed:true}).waitFor();
    const [edgeX, edgeY] = center(await dividerBox());
    await button('Input');
    await page.mouse.click(edgeX - 130, 30);
    await editor.fill('Temporary divider overlap');
    await button('Select');
    await editor.waitFor({state:'detached'});
    await page.mouse.click(...center(await card('Text annotation', box, 'Temporary divider overlap')));
    const boundaryBeforeOverlap = await marginBox();
    const [availableEdgeX, availableEdgeY] = center(await dividerBox());
    await app.shell.mouse.move(availableEdgeX - 2, availableEdgeY);
    await app.shell.mouse.down();
    await app.shell.mouse.move(availableEdgeX - 122, availableEdgeY, {steps:8});
    assert.ok(Math.abs(center(await dividerBox())[1] - availableEdgeY) < 2,
      'the divider must not jump vertically while dragging');
    await app.shell.mouse.up();
    await page.waitForTimeout(200);
    const boundaryAfterOverlap = await marginBox();
    assert.ok(boundaryBeforeOverlap[0] - boundaryAfterOverlap[0] > 100,
      'the paper divider remains draggable when a selected note overlaps it');
    const [movedEdgeX, movedEdgeY] = center(await dividerBox());
    await app.shell.mouse.move(movedEdgeX, movedEdgeY);
    await app.shell.mouse.down();
    await app.shell.mouse.move(movedEdgeX + 120, movedEdgeY, {steps:8});
    await app.shell.mouse.up();
    await page.waitForTimeout(200);
    assert.ok(Math.abs((await marginBox())[0] - boundaryBeforeOverlap[0]) < 3,
      'the divider moves back when dragged right');
    const overlap = await card('Text annotation', box, 'Temporary divider overlap');
    await page.mouse.click(overlap[0] + 8, overlap[5] - 5);
    await page.keyboard.press('Delete');
    await assert.rejects(() => card('Text annotation', box, 'Temporary divider overlap'), /Expected annotation control or object/);
    await page.mouse.click(100, 165);
    await overlay.waitForTimeout(120);
    assert.equal(await editor.count(), 0, 'arrow mode does not start a note on a blank click');
    assert.equal(await ribbon.getByRole('button', {name:'Draw',exact:true}).isVisible(), true);
    await button('Input');
    for (const target of [page.locator('#native-button'), page.frameLocator('iframe').getByRole('button')]) {
      const {x,y,width,height} = await target.boundingBox();
      await page.mouse.click(x + width / 2, y + height / 2);
      await overlay.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Note');
      await editor.press('Escape');
      await editor.waitFor({state:'detached'});
    }
    assert.equal(await page.locator('#native-button').textContent(), 'Page control');
    await setPaper(false);
    await page.locator('#native-button').click();
    assert.equal(await page.locator('#native-button').textContent(), 'Activated');
    await page.frameLocator('iframe').getByRole('button').click();
    await page.mouse.click(100, 165);
    assert.equal(await editor.count(), 0);
    await setPaper(true);
    await button('Input');
    await page.mouse.click(100, 165);
    await editor.waitFor();
    await overlay.evaluate(() => window.dispatchEvent(new Event('blur')));
    await setPaper(false);
    await editor.waitFor({state:'detached'});
    await setPaper(true);
    await button('Input');
    await page.mouse.click(100, 165);
    await overlay.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Note');
    assert.equal(await overlay.getByRole('button', {name:'Save', exact:true}).count(), 0);
    const cursorAt = await overlay.evaluate(() => [window.screenX, window.screenY]);
    const pageOrigin = await page.evaluate(() => [window.screenX, window.screenY]);
    assert.ok(Math.abs(cursorAt[0] - pageOrigin[0] - 100) < 3 && Math.abs(cursorAt[1] - pageOrigin[1] - 165) < 3,
      'the focused editor opens at the click, not in a separate fixed panel');
    assert.equal(await editor.inputValue(), '');
    assert.equal(await overlay.locator('.annotation-inline').evaluate(el => getComputedStyle(el).backgroundColor),
      'rgba(0, 0, 0, 0)');
    if (process.platform === 'win32') {
      const {x,y,w,h} = await overlay.evaluate(() =>
        ({x:window.screenX, y:window.screenY, w:innerWidth, h:innerHeight}));
      const shellOrigin = await app.shell.evaluate(() =>
        ({x:window.screenX, y:window.screenY, dpr:devicePixelRatio}));
      const hit = await nativeHitBounds(app.shell, {
        x:x - shellOrigin.x + w / 2, y:y - shellOrigin.y + h / 2,
      }, app.child.pid);
      assert.ok(Math.abs(hit.w - w * shellOrigin.dpr) < 4 && Math.abs(hit.h - h * shellOrigin.dpr) < 4,
        'the empty editor must be in front of the page, not just keyboard-focused behind it');
    }
    const emptyHeight = await overlay.evaluate(() => innerHeight);
    await editor.fill('First line\nSecond line\nThird line\nFourth line');
    await overlay.waitForFunction(h => innerHeight > h + 24, emptyHeight);
    await editor.fill('Initial text');
    await overlay.waitForFunction(() => innerHeight <= 56);
    await page.mouse.click(100, 235);
    await overlay.waitForFunction(y =>
      document.activeElement?.getAttribute('aria-label') === 'Note' && document.activeElement.value === '' &&
      Math.abs(window.screenY - y) < 3, pageOrigin[1] + 235);
    await overlay.keyboard.type('Second click, second note');
    await overlay.waitForFunction(() => innerWidth >= 96 && !document.querySelector('.annotation-caret'));
    await overlay.mouse.move(20, 25);
    const initialEditorWidth = await overlay.evaluate(() => innerWidth);
    const resizeHandle = overlay.getByRole('button', {name:'Resize annotation'});
    const handleBounds = await resizeHandle.boundingBox();
    const resizeX = handleBounds.x + handleBounds.width / 2;
    const resizeY = handleBounds.y + handleBounds.height / 2;
    const [editorX,editorY,editorDpr] = await overlay.evaluate(() => [screenX,screenY,devicePixelRatio]);
    await osDrag((editorX + resizeX) * editorDpr, (editorY + resizeY) * editorDpr,
      (editorX + resizeX - 45) * editorDpr, (editorY + resizeY + 10) * editorDpr, app.child.pid);
    await overlay.waitForFunction(w => Math.abs(innerWidth - (w - 45)) <= 2, initialEditorWidth);
    const narrowHandle = await resizeHandle.boundingBox();
    const narrowX = narrowHandle.x + narrowHandle.width / 2;
    const narrowY = narrowHandle.y + narrowHandle.height / 2;
    await osDrag((editorX + narrowX) * editorDpr, (editorY + narrowY) * editorDpr,
      (editorX + narrowX + 45) * editorDpr, (editorY + narrowY) * editorDpr, app.child.pid);
    await overlay.waitForFunction(w => Math.abs(innerWidth - w) <= 2, initialEditorWidth);
    assert.equal(await editor.inputValue(), 'Second click, second note');
    const activeBefore = await overlay.evaluate(() => [screenX, screenY]);
    const moveHandle = overlay.getByRole('button', {name:'Move annotation'});
    const moveBounds = await moveHandle.boundingBox();
    const moveX = moveBounds.x + moveBounds.width / 2;
    const moveY = moveBounds.y + moveBounds.height / 2;
    const shellPosition = await app.shell.evaluate(() => [screenX,screenY]);
    const nativeProbe = { x:activeBefore[0] - shellPosition[0] + 100, y:activeBefore[1] - shellPosition[1] + 35 };
    const nativeBefore = await nativeHitBounds(app.shell, nativeProbe, app.child.pid);
    const dpr = await overlay.evaluate(() => devicePixelRatio);
    await osDrag((activeBefore[0] + moveX) * dpr, (activeBefore[1] + moveY) * dpr,
      (activeBefore[0] + moveX + 35) * dpr, (activeBefore[1] + moveY + 25) * dpr, app.child.pid);
    const nativeAfter = await nativeHitBounds(app.shell, nativeProbe, app.child.pid);
    assert.ok(Math.abs(nativeAfter.x - nativeBefore.x - 35 * dpr) <= 4 &&
      Math.abs(nativeAfter.y - nativeBefore.y - 25 * dpr) <= 4,
      'the active editor must move with the physical mouse: ' + JSON.stringify({nativeBefore,nativeAfter,dpr}));
    assert.equal(await editor.inputValue(), 'Second click, second note');
    await editor.press('Escape');
    await editor.waitFor({state:'detached'});
    let resizedEditor = await card('Text annotation', box, 'Second click, second note');
    assert.ok(Math.abs((resizedEditor[2] - resizedEditor[0]) - initialEditorWidth) <= 2);
    assert.ok(Math.abs(resizedEditor[0] - (activeBefore[0] - pageOrigin[0] + 35)) <= 3 &&
      Math.abs(resizedEditor[1] - (activeBefore[1] - pageOrigin[1] + 25 + 12)) <= 3,
      'the moved editor must commit its on-screen position');
    await page.mouse.move(...center(resizedEditor));
    const finishedGrip = await card('Text annotation', (cdp, el) => box(cdp,
      el.children.find(child => attr(child, 'aria-label') === 'Move annotation')), 'Second click, second note');
    const [finishedX,finishedY] = center(finishedGrip);
    await osDrag((pageOrigin[0] + finishedX) * dpr, (pageOrigin[1] + finishedY) * dpr,
      (pageOrigin[0] + finishedX + 30) * dpr, (pageOrigin[1] + finishedY + 20) * dpr, app.child.pid);
    const finishedMoved = await card('Text annotation', box, 'Second click, second note');
    assert.ok(Math.abs(finishedMoved[0] - resizedEditor[0] - 30) <= 3 &&
      Math.abs(finishedMoved[1] - resizedEditor[1] - 20) <= 3,
      'a finished note must move from its top grip without switching modes');
    for (const dx of [45, -45]) {
      await page.mouse.move(...center(await card('Text annotation', box, 'Second click, second note')));
      const handle = center(await card('Text annotation', (cdp, el) => box(cdp,
        el.children.find(child => attr(child, 'aria-label') === 'Resize annotation')), 'Second click, second note'));
      await osDrag((pageOrigin[0] + handle[0]) * dpr, (pageOrigin[1] + handle[1]) * dpr,
        (pageOrigin[0] + handle[0] + dx) * dpr, (pageOrigin[1] + handle[1]) * dpr, app.child.pid);
      const resized = await card('Text annotation', box, 'Second click, second note');
      assert.ok(Math.abs((resized[2] - resized[0]) - (initialEditorWidth + (dx > 0 ? 45 : 0))) <= 3,
        'finished notes must resize in Input mode');
    }
    await button('Select');
    await setPaper(false);
    await setPaper(true);
    const retainedFinished = await card('Text annotation', box, 'Second click, second note');
    assert.ok(Math.abs(retainedFinished[0] - finishedMoved[0]) <= 2 &&
      Math.abs(retainedFinished[1] - finishedMoved[1]) <= 2, 'moved text must retain its position after reopening');
    await button('Input');
    await page.mouse.click(...center(await card('Text annotation', box, 'Initial text')));
    await editor.dispatchEvent('compositionstart');
    await editor.fill('Note placed over the original');
    await setPaper(false);
    await editor.waitFor({state:'detached'});
    await setPaper(true);
    await button('Select');
    const textNote = 'Note placed over the original';
    const {backgroundColor} = await card('Text annotation', async (cdp, el) => {
      const {object} = await cdp.send('DOM.resolveNode', {nodeId:el.nodeId});
      const {result} = await cdp.send('Runtime.callFunctionOn', {
        objectId:object.objectId, functionDeclaration:'function() { return {backgroundColor:getComputedStyle(this).backgroundColor}; }',
        returnByValue:true,
      });
      return result.value;
    }, textNote);
    assert.equal(backgroundColor, 'rgba(246, 248, 250, 0.9)');
    const textBounds = await card('Text annotation', box, textNote);
    await page.mouse.move(...center(textBounds));
    for (const label of ['Move annotation', 'Resize annotation']) {
      const handle = await card('Text annotation', (cdp, el) => box(cdp,
        el.children.find(child => attr(child, 'aria-label') === label)), textNote);
      assert.ok(handle[1] < textBounds[1], `${label} is at the top of the text container`);
    }
    const [textBefore, textAfter] = await adjust('Text annotation', 'Resize annotation', 48, 24);
    assert.ok(textAfter[2] - textAfter[0] > textBefore[2] - textBefore[0] + 30);
    const h = quad => quad[5] - quad[1];
    assert.equal(h(textAfter), h(textBefore), 'vertical pointer motion must not set the text container height');
    const [, textNarrow] = await adjust('Text annotation', 'Resize annotation', -215, 0);
    assert.ok(h(textNarrow) > h(textAfter), 'the height must grow when a narrower container wraps the text');
    await adjust('Text annotation', 'Resize annotation', 215, 0);
    const [textStart, textMoved] = await adjust('Text annotation', 'Move annotation', 30, 24);
    assert.ok(textMoved[0] > textStart[0] + 20 && textMoved[1] > textStart[1] + 15);
    const physical = async () => {
      const bounds = await card('Text annotation');
      const dpr = await page.evaluate(() => devicePixelRatio);
      return [bounds[0], bounds[1], bounds[2] - bounds[0]].map(n => dpr * n);
    };
    const at100 = await physical();
    const zoom = async factor => {
      const {active_tab:tab_id} = await app.invoke('shell_tab', {operation:'list'});
      await app.invoke('shell_page_zoom', {operation:'set', factor, tab_id});
      await app.shell.waitForFunction(factor => document.querySelector('#zoom-label').textContent === Math.round(factor * 100) + '%', factor);
    };
    for (const factor of [1.5, 0.8, 1]) {
      await zoom(factor);
      const scaled = await physical();
      assert.ok(scaled.every((n, i) => Math.abs(n - at100[i] * factor) < 3),
        'Position and width should scale with page zoom: ' + JSON.stringify({factor, at100, scaled}));
    }

    const imageFile = async (name, w, h, color) => {
      const data = await page.evaluate(({ w, h, color }) => {
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, w, h);
        return canvas.toDataURL().split(',')[1];
      }, { w, h, color });
      const file = path.join(app.data, name);
      fs.writeFileSync(file, Buffer.from(data, 'base64'));
      return file;
    };
    const pickImage = async (target, success, click, file) => {
      const choose = target.waitForEvent('filechooser');
      await click();
      await (await choose).setFiles(file);
      await success();
    };
    await button('Input');
    await button('Draw');
    await pickImage(app.shell, async () => {
      await page.waitForTimeout(300);
      await card('Image annotation');
    }, () => button('Image'), await imageFile('initial.png', 47, 29, '#ff0088'));
    assert.equal(await ribbon.getByRole('button', {name:'Select', exact:true}).getAttribute('aria-pressed'), 'true');
    const [imageInitial, imageResized] = await adjust('Image annotation', 'Resize annotation (top right)', -50, 0);
    assert.ok(imageResized[2] - imageResized[0] < imageInitial[2] - imageInitial[0] - 34);
    assert.ok(h(imageResized) < h(imageInitial), 'resizing an image changes its height proportionally');
    assert.ok(Math.abs(imageInitial[5] - imageResized[5]) < 2, 'the opposite corner stays fixed');
    assert.ok(Math.abs((h(imageInitial) - h(imageResized)) - 50 * 29 / 47) < 3);
    const [, imageStretched] = await adjust('Image annotation', 'Resize annotation (right)', 25, 0);
    assert.ok(Math.abs(h(imageStretched) - h(imageResized)) < 1, 'a side handle only changes that dimension');
    await adjust('Image annotation', 'Resize annotation (right)', -25, 0);
    const [imageBefore, imageAfter] = await adjust('Image annotation', null, -220, 240);
    assert.ok(imageAfter[0] < imageBefore[0] - 200);
    const [imageNarrow, imageWide] = await adjust('Image annotation', 'Resize annotation (top right)', 50, 0);
    assert.ok(imageWide[2] - imageWide[0] > imageNarrow[2] - imageNarrow[0] + 34);
    await button('Input');
    await page.mouse.dblclick(...center(imageWide));
    const caption = overlay.getByLabel('Caption', { exact: true });
    await caption.waitFor();
    await overlay.locator('input[type=file]').setInputFiles(await imageFile('replacement.png', 73, 41, '#16c37b'));
    await overlay.waitForFunction(() => {
      const image = document.querySelector('.annotation-preview');
      return image?.naturalWidth === 73 && !document.querySelector('[type=submit]').disabled;
    });
    await caption.fill('Replaced image caption');
    await setPaper(false);
    await caption.waitFor({state:'detached'});
    await setPaper(true);

    await button('Input');
    await page.mouse.click(100, 520);
    const refreshMarker = 'Saved before selecting the picture';
    await editor.fill(refreshMarker);
    await button('Select');
    await editor.waitFor({state:'detached'});
    await card('Text annotation', box, refreshMarker);
    const imageBeforeRefresh = await card('Image annotation');
    const [dragX, dragY] = center(imageBeforeRefresh);
    await page.mouse.move(dragX, dragY);
    await page.mouse.down();
    try {
      await page.mouse.move(dragX - 18, dragY + 28, {steps:4});
      await page.mouse.move(dragX - 43, dragY + 61, {steps:4});
    } finally { await page.mouse.up(); }

    const imageBeforeCancel = await card('Image annotation');
    assert.ok(Math.abs(imageBeforeCancel[0] - imageBeforeRefresh[0] + 43) < 3 &&
      Math.abs(imageBeforeCancel[1] - imageBeforeRefresh[1] - 61) < 3, 'the drag commits the final picture coordinates');
    for (let i = 0; i < 2; i++) {
      await setPaper(false);
      await setPaper(true);
      assert.deepEqual(await card('Image annotation'), imageBeforeCancel, 'toggling annotation must keep the dropped position');
    }
    await button('Select');
    await page.mouse.click(...center(imageBeforeCancel));
    const imageHandle = center(await card('Image annotation', (cdp, el) => box(cdp,
      el.children.find(child => attr(child, 'aria-label') === 'Resize annotation (top right)'))));
    await page.mouse.move(...imageHandle);
    await page.mouse.down();
    try {
      await page.mouse.move(imageHandle[0] + 35, imageHandle[1], {steps:4});
      await app.invoke('shell_ui', {operation:'shortcut',name:'annotation_toggle'});
      await ribbon.waitFor({state:'hidden'});
    } finally {
      await page.mouse.up();
    }
    await setPaper(true);
    assert.deepEqual(await card('Image annotation'), imageBeforeCancel, 'closing during a drag keeps the last saved size');

    const stroke = async (x, y) => {
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 45, y + 32, { steps: 7 });
      await page.mouse.move(x + 96, y - 10, { steps: 7 });
      await page.mouse.up();
    };
    await button('Draw');
    await stroke(320, 278);
    await button('Select');
    const [inkBefore, inkAfter] = await adjust('Ink stroke', 'Resize annotation (bottom right)', 32, 27);
    assert.ok(inkAfter[2] - inkAfter[0] > inkBefore[2] - inkBefore[0] + 20);
    const [, movedInk] = await adjust('Ink stroke', null, 20, 42);
    assert.ok(movedInk[1] > inkAfter[1] + 30);
    await button('Input');
    await button('Draw');
    await stroke(110, 340);
    await button('Eraser');
    await page.mouse.click(154, 372);
    await button('Input');
    assert.equal(await card('Ink stroke', (_cdp, _el, nodes) => nodes.length), 1);

    await page.evaluate(() => scrollTo(document.scrollingElement.scrollWidth, 0));
    await page.waitForFunction(() => window.scrollX > 0);
    await page.mouse.click(await page.evaluate(() => innerWidth - 30), 200);
    await editor.fill('Note placed directly on the paper edge');
    await setPaper(false);
    assert.equal(await scrollWidth(), baseWidth, 'turning off paper removes its extra width');
    assert.equal(await page.evaluate(() => scrollX), 0);
    await setPaper(true);
    const quote = await page.locator('#quote').evaluate(el => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const {left, right, top, height} = range.getBoundingClientRect();
      return {left, right, y:top + height / 2};
    });
    await page.mouse.move(quote.left, quote.y);
    await page.mouse.down();
    await page.mouse.move(quote.right, quote.y, {steps:6});
    await page.mouse.up();
    assert.equal(await page.evaluate(() => getSelection().toString()), 'A sentence worth marking.');
    const textNoteCount = () => card('Text annotation', (_cdp, _el, nodes) => nodes.length);
    const beforeMarking = await textNoteCount();
    for (const name of ['Highlight', 'Underline']) {
      await button(name);
      await paperNode(page, el => attr(el, 'class') === 'mark ' + name.toLowerCase(), box, 3000);
      assert.equal(await textNoteCount(), beforeMarking, name + ' must not create a text annotation');
    }
    await page.evaluate(() => scrollTo(0, 0));
    const originalBoundary = await marginBox();
    const [handleX,handleY] = center(await dividerBox());
    await app.shell.mouse.move(handleX - 2, handleY);
    await app.shell.mouse.down();
    await app.shell.mouse.move(handleX - 242, handleY, {steps:10});
    await app.shell.mouse.up();
    await page.waitForTimeout(200);
    const covered = await marginBox();
    assert.ok(originalBoundary[0] - covered[0] > 220);
    assert.ok(Math.abs(originalBoundary[2] - covered[2]) < 2);
    const boundaryFraction = covered[0] / originalBoundary[0];
    await ribbon.getByRole('combobox', {name:'Paper opacity'}).selectOption('75');
    await paperNode(page, el => attr(el, 'class') === 'margin', async (cdp, el) => {
      await cdp.send('DOM.enable');
      await cdp.send('CSS.enable');
      const {computedStyle} = await cdp.send('CSS.getComputedStyleForNode', {nodeId:el.nodeId});
      assert.equal(computedStyle.find(property => property.name === 'background-color').value, 'rgba(255, 253, 244, 0.75)');
    });
    const expandedNote = 'Written on the newly covered webpage';
    const nextExpandedNote = 'Next note on the expanded paper';
    const expandedX = Math.ceil(covered[0] + 30);
    assert.ok(expandedX < originalBoundary[0], 'the click is over the original webpage, not its extension');
    await button('Input');
    const focusedAt = (x, y) => overlay.waitForFunction(({x,y}) =>
      document.activeElement?.getAttribute('aria-label') === 'Note' && document.activeElement.value === '' &&
      Math.abs(window.screenX - x) < 3 && Math.abs(window.screenY - y) < 3,
      {x: pageOrigin[0] + x, y: pageOrigin[1] + y});
    await page.mouse.click(expandedX, 520);
    await focusedAt(expandedX, 520);
    await overlay.keyboard.type(expandedNote);
    await page.mouse.click(expandedX, 590);
    await focusedAt(expandedX, 590);
    await overlay.keyboard.type(nextExpandedNote);
    await editor.press('Escape');
    await editor.waitFor({state:'detached'});
    const expandedPlacement = await card('Text annotation', box, expandedNote);
    const nextExpandedPlacement = await card('Text annotation', box, nextExpandedNote);
    await setPaper(false);
    assert.equal(await scrollWidth(), baseWidth);
    retainedProfile = app.profile;
    await app.close({ keepProfile: true });
    app = null;
    app = await launch({ withProvider:false, debugPort:9495, profilePath:retainedProfile });
    toggle = app.shell.locator('#btn-annotations');
    ribbon = app.shell.getByRole('toolbar', {name:'Annotation tools'});
    page = await app.pageWith(/\/article$/, 2500);
    if (!page) {
      await app.invoke('shell_tab', { operation:'open', url });
      page = await app.pageWith(/\/article$/);
    }
    await page.waitForLoadState('load');
    await setPaper(true);
    await page.evaluate(() => scrollTo(0, 0));
    const reopenedBoundary = await marginBox();
    assert.ok(Math.abs(reopenedBoundary[0] / (reopenedBoundary[2] / 1.3) - boundaryFraction) < 0.02,
      'the chosen fraction should survive restart and window geometry changes');
    assert.equal(await ribbon.getByRole('combobox', {name:'Paper opacity'}).inputValue(), '75');
    const samePlacement = (actual, expected, label) => {
      const geometry = ([left, top, right, , , bottom]) => [left, top, right - left, bottom - top];
      assert.ok(geometry(actual).every((coordinate, i) => Math.abs(coordinate - geometry(expected)[i]) < (i === 0 ? 8 : 2)),
        label + ': expected ' + expected.join(',') + ', got ' + actual.join(','));
    };
    samePlacement(await card('Ink stroke'), movedInk, 'Restored ink');
    samePlacement(await card('Text annotation', box, textNote), textMoved, 'Restored text');
    samePlacement(await card('Text annotation', box, 'Second click, second note'), finishedMoved, 'Restored moved text');
    samePlacement(await card('Text annotation', box, expandedNote), expandedPlacement, 'Restored note in covered area');
    samePlacement(await card('Text annotation', box, nextExpandedNote), nextExpandedPlacement, 'Restored second note in covered area');
    await paperNode(page, el => attr(el, 'class') === 'mark highlight', box);
    await paperNode(page, el => attr(el, 'class') === 'mark underline', box);
    assert.equal(await textNoteCount(), beforeMarking + 2, 'restarting must not show comments for saved marks');
    samePlacement(await card('Image annotation'), imageBeforeCancel, 'Restored picture');
    assert.equal(await card('Image annotation', (cdp, el) => attr(el.children.find(child => child.nodeName === 'CANVAS'), 'width')), '73');
    await setPaper(false);

    const exportPdf = async (expected) => {
      await app.shell.waitForFunction(() => document.querySelector('#toast').hidden);
      await app.shell.locator('#btn-export-pdf').click();
      await app.shell.waitForFunction(() => !document.querySelector('#toast').hidden);
      assert.match(await app.shell.locator('#toast').textContent(), expected);
    };
    await exportPdf(/saved to Downloads/);
    const files = fs.readdirSync(dir);
    assert.equal(files.length, 1);
    const pdfBytes = fs.readFileSync(path.join(dir, files[0]));
    exported.set('/review.pdf', pdfBytes);
    assert.match(pdfBytes.toString('latin1'), /https:\/\/example\.test\/last/);
    assert.match(pdfBytes.toString('latin1'), /\/Subtype\s*\/Image\s*\/Width\s+73\s*\/Height\s+41\b/);
    const vector = pdfStreams(pdfBytes).filter(stream => /\bc?m(?:\s|$)/.test(stream) && /\b(?:rg|RG)\b/.test(stream));
    const coverPaint = vector.flatMap(stream => [...stream.matchAll(
      /1 \.9922 \.9569 RG 1 \.9922 \.9569 rg\n\/(G\d+) gs\n([\d.]+) 0 [\d.]+ [\d.]+ re/g
    )])[0];
    assert.ok(coverPaint && Math.abs(Number(coverPaint[2]) - reopenedBoundary[0]) < 3,
      'PDF must paint the chosen cover boundary, not the original right edge');
    const stateId = pdfBytes.toString('latin1').match(new RegExp('/' + coverPaint[1] + ' (\\d+) 0 R'))[1];
    assert.match(pdfBytes.toString('latin1'), new RegExp('\\b' + stateId + ' 0 obj[^]*?/ca\\s+0?\\.75\\b'));
    const ink = vector.map(stream => stream.match(/\.0902 \.1255 \.2 RG \.0902 \.1255 \.2 rg\n([^]*?)(?=\nQ\n|\n[^\n]* RG |(?![^]))/)?.[1]).find(Boolean);
    assert.ok(ink && /\bm\s/.test(ink) && /\bl\s/.test(ink) && /(?:^|\s)(?:S|f\*?)(?:\s|$)/.test(ink),
      'Expected the dark-blue ink path in the PDF, got: ' + ink?.slice(0, 1000));
    assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
    await setPaper(true);
    await app.shell.waitForFunction(() => document.querySelector('#toast').hidden);
    await app.shell.locator('#btn-remember-page').click();
    await app.shell.waitForFunction(() => !document.querySelector('#toast').hidden, null, { timeout:95000 });
    assert.match(await app.shell.locator('#toast').textContent(), /PDF saved/);
    assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
    const attachments = path.join(app.data, 'memory', 'attachments');
    const [attachment] = fs.readdirSync(attachments);
    const sourcePdf = fs.readFileSync(path.join(attachments, attachment, 'part-01.pdf'));
    assert.match(sourcePdf.toString('latin1'), /https:\/\/example\.test\/last/);
    assert.match(sourcePdf.toString('latin1'), /\/Subtype\s*\/Image\s*\/Width\s+73\s*\/Height\s+41\b/);
    assert.ok(pdfStreams(sourcePdf).some(stream => stream.includes('.0902 .1255 .2 RG')));
    await button('Select');
    for (const [name, content] of [['Text annotation', textNote], ['Image annotation', 'Replaced image caption']]) {
      await page.mouse.click(...center(await card(name, box, content)));
      await app.shell.locator('#find-input').focus();
      const deleteBounds = await card(name, (cdp, el) => box(cdp,
        el.children.find(child => attr(child, 'aria-label') === 'Delete annotation')), content);
      const {width, height} = await page.evaluate(() => ({width:innerWidth, height:innerHeight}));
      assert.ok(deleteBounds[0] >= 0 && deleteBounds[1] >= 0 &&
        deleteBounds[4] <= width && deleteBounds[5] <= height, 'delete must stay inside the viewport');
      await page.mouse.click(...center(deleteBounds));
      await assert.rejects(() => card(name, box, content), /Expected annotation control or object/);
    }
    await setPaper(false);
    await setPaper(true);
    await assert.rejects(() => card('Text annotation', box, textNote), /Expected annotation control or object/);
    await assert.rejects(() => card('Image annotation'), /Expected annotation control or object/);
    await setPaper(false);
    const pdf = `http://127.0.0.1:${port}/review.pdf`;
    await app.invoke('shell_tab', { operation: 'open', url: pdf });
    await app.shell.waitForFunction(url => document.querySelector('#omnibox').value === url, pdf);
    await nativePdfText(app.child.pid, 'Original article heading');
    await nativePdfText(app.child.pid, 'Note placed over the original');
    await nativePdfText(app.child.pid, 'Note placed directly on the paper edge');
    await nativePdfText(app.child.pid, 'Replaced image caption');
    await nativePdfText(app.child.pid, expandedNote);
    await nativePdfText(app.child.pid, nextExpandedNote);

    await app.invoke('shell_tab', { operation: 'open', url: `http://127.0.0.1:${port}/long` });
    const long = await app.pageWith(/\/long$/);
    await long.waitForLoadState('load');
    await setPaper(true);
    await button('Input');
    const lastLink = long.locator('main a');
    await lastLink.scrollIntoViewIfNeeded();
    const {y:lastY, height:lastHeight} = await lastLink.boundingBox();
    await long.mouse.click(100, lastY + lastHeight / 2);
    const reopenedEditor = (await app.pageWith(/overlay\.html/)).getByLabel('Note', { exact:true });
    await reopenedEditor.fill('Note at the end of the long article');
    await exportPdf(/2 PDF parts saved to Downloads/);
    await reopenedEditor.waitFor({ state:'detached' });
    const parts = fs.readdirSync(dir).filter(name => name.startsWith('Long annotation')).sort();
    assert.equal(parts.length, 2);
    const lastPart = fs.readFileSync(path.join(dir, parts[1]));
    assert.match(lastPart.toString('latin1'), /https:\/\/example\.test\/last/);
    exported.set('/long-end.pdf', lastPart);
    await app.invoke('shell_tab', { operation: 'open', url: `http://127.0.0.1:${port}/long-end.pdf` });
    await nativePdfText(app.child.pid, 'Note at the end of the long article');
  } finally {
    try {
      if (app) await app.close();
      else if (retainedProfile) fs.rmSync(retainedProfile, { recursive:true, force:true, maxRetries:10, retryDelay:100 });
    } finally { server.close(); }
  }
}], ['annotation mode keeps text selection in River without opening selection actions', async () => {
  const { server, port } = await listen((_req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end('<title>Selection fixture</title><p id="first">Original selection</p><p id="second">Annotation selection</p>');
  });
  const model = await startModel(() => 'No model request needed');
  let app;
  try {
    app = await launch({ modelPort: model.port, debugPort:9495 });
    await app.invoke('shell_tab', { operation:'open', url:`http://127.0.0.1:${port}/select` });
    const page = await app.pageWith(/\/select$/);
    await page.waitForLoadState('load');
    const overlay = await app.pageWith(/overlay\.html/);
    const actions = overlay.getByRole('toolbar', { name:'Selection actions' });
    const select = id => page.evaluate(id => {
      const range = document.createRange();
      range.selectNodeContents(document.getElementById(id));
      getSelection().removeAllRanges();
      getSelection().addRange(range);
    }, id);
    const toggle = app.shell.locator('#btn-annotations');
    await select('first');
    await actions.waitFor({state:'attached'});
    await toggle.click();
    await app.shell.getByRole('toolbar', {name:'Annotation tools'}).waitFor();
    await actions.waitFor({state:'detached'});
    await app.invoke('shell_ui', {operation:'shortcut', name:'ask_ai'});
    const river = await app.pageWith(/sidebar\.html/);
    await select('second');
    await river.getByText('Annotation selection', {exact:true}).waitFor();
    assert.equal(await actions.count(), 0, 'selection must not open the floating AI toolbar in annotation mode');
    await toggle.click();
    await app.shell.getByRole('toolbar', {name:'Annotation tools'}).waitFor({state:'hidden'});
    await select('first');
    await actions.waitFor({state:'attached'});
  } finally {
    try { if (app) await app.close(); }
    finally { model.close(); server.close(); }
  }
}]]);
