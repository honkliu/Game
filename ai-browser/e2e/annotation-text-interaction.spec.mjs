import assert from 'node:assert/strict';
import { launch, listen, nativeHitBounds, osDrag, run } from './harness.mjs';

process.exitCode = await run([['text annotations behave like freeform note containers', async () => {
  const {server, port} = await listen((_req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end('<!doctype html><title>Text notes</title><style>body{margin:0}</style>' +
      '<main><h1>Article</h1><div style="height:1400px"></div></main>');
  });
  let app, stage = 'starting River';
  try {
    app = await launch({withProvider:false, debugPort:9495});
    await app.invoke('shell_tab', {operation:'open', url:'http://127.0.0.1:' + port + '/article'});
    const page = await app.pageWith(/\/article$/);
    await page.waitForLoadState('load');
    const overlay = await app.pageWith(/overlay\.html/);
    const editor = overlay.getByLabel('Note', {exact:true});
    const toggle = app.shell.locator('#btn-annotations');
    await toggle.click();
    const ribbon = app.shell.getByRole('toolbar', {name:'Annotation tools'});
    await ribbon.waitFor({state:'visible'});
    await ribbon.getByRole('button', {name:'Input', exact:true}).click();
    await app.shell.waitForFunction(() => document.querySelector('[data-paper="text"]').getAttribute('aria-pressed') === 'true');

    const cursorCdp = await app.ctx.newCDPSession(page);
    try {
      for (const x of [100, 500]) {
        const {backendNodeId} = await cursorCdp.send('DOM.getNodeForLocation', {x, y:200});
        const {object} = await cursorCdp.send('DOM.resolveNode', {backendNodeId});
        const {result} = await cursorCdp.send('Runtime.callFunctionOn', {
          objectId:object.objectId, functionDeclaration:'function(){return getComputedStyle(this).cursor}', returnByValue:true,
        });
        assert.equal(result.value, 'text', 'the input cursor should appear across the paper');
      }
    } finally { await cursorCdp.detach(); }

    const card = async (label, inspect) => {
      const cdp = await app.ctx.newCDPSession(page);
      try {
        const {root} = await cdp.send('DOM.getDocument', {depth:-1, pierce:true});
        const walk = function* (node) {
          yield node;
          for (const child of [...(node.children || []), ...(node.shadowRoots || [])]) yield* walk(child);
        };
        const attr = (node, name) => {
          const attrs = node.attributes || [], i = attrs.indexOf(name);
          return i < 0 ? '' : attrs[i + 1];
        };
        const note = [...walk(root)].find(node => attr(node, 'aria-label') === 'Text annotation' &&
          node.children?.some(child => child.children?.[0]?.nodeValue === label));
        assert.ok(note, 'Expected saved text note: ' + label);
        return await inspect(cdp, note, attr);
      } finally { await cdp.detach(); }
    };
    const bounds = async (cdp, node) => (await cdp.send('DOM.getBoxModel', {nodeId:node.nodeId})).model.border;
    const noteBounds = label => card(label, bounds);
    const control = (label, name) => card(label, async (cdp, note, attr) => {
      const node = note.children.find(child => attr(child, 'aria-label') === name);
      const {object} = await cdp.send('DOM.resolveNode', {nodeId:node.nodeId});
      const {result} = await cdp.send('Runtime.callFunctionOn', {
        objectId:object.objectId,
        functionDeclaration:'function(){const s=getComputedStyle(this);return {display:s.display,cursor:s.cursor}}',
        returnByValue:true,
      });
      return {...result.value, box:await bounds(cdp, node)};
    });
    const center = box => [(box[0] + box[2]) / 2, (box[1] + box[5]) / 2];
    const typeNote = async (x, y, text) => {
      await page.mouse.click(x, y);
      await editor.waitFor({state:'visible'});
      await editor.fill(text);
      await overlay.waitForFunction(() => innerWidth >= 96);
      await editor.press('Escape');
      await editor.waitFor({state:'detached'});
      await card(text, bounds);
    };
    stage = 'creating the other note';
    await typeNote(500, 300, 'Other note');

    stage = 'placing and typing at an empty caret';
    await page.mouse.click(100, 160);
    await editor.waitFor({state:'visible'});
    const empty = await overlay.evaluate(() => ({
      width:innerWidth, height:innerHeight,
      background:getComputedStyle(document.querySelector('.annotation-inline')).backgroundColor,
      active:document.activeElement?.getAttribute('aria-label'),
    }));
    assert.ok(empty.width <= 8 && empty.height <= 24, JSON.stringify(empty));
    assert.equal(empty.background, 'rgba(0, 0, 0, 0)');
    assert.equal(empty.active, 'Note');
    const [pageX, pageY] = await page.evaluate(() => [screenX, screenY]);
    const [shellX, shellY] = await app.shell.evaluate(() => [screenX, screenY]);
    const near = await nativeHitBounds(app.shell, {x:pageX - shellX + 150, y:pageY - shellY + 165}, app.child.pid);
    assert.ok(near.w > 100, 'an empty caret must not cover other nearby page content');
    await page.mouse.click(150, 160);
    await overlay.waitForFunction(x =>
      document.activeElement?.getAttribute('aria-label') === 'Note' && Math.abs(screenX - x) < 3, pageX + 150);
    await overlay.keyboard.type('X');
    await overlay.waitForFunction(() => innerWidth >= 96 && !document.querySelector('.annotation-caret'));
    assert.equal(await editor.inputValue(), 'X');
    const textOrigin = await overlay.evaluate(() => {
      const input = document.querySelector('textarea'), form = document.querySelector('form');
      const a = input.getBoundingClientRect(), style = getComputedStyle(input), f = getComputedStyle(form);
      return [screenX + a.left + parseFloat(style.paddingLeft), screenY + a.top + parseFloat(style.paddingTop) + parseFloat(style.lineHeight) / 2,
        f.backgroundColor];
    });
    assert.ok(Math.abs(textOrigin[0] - pageX - 150) <= 2 && Math.abs(textOrigin[1] - pageY - 160) <= 2,
      'the first character stays at the clicked caret');
    assert.equal(textOrigin[2], 'rgb(246, 248, 250)');
    await page.mouse.move(20, 40);
    assert.equal(await overlay.locator('.annotation-move-handle').evaluate(el => getComputedStyle(el).visibility), 'hidden');
    await overlay.mouse.move(20, 25);
    assert.equal(await overlay.locator('.annotation-move-handle').evaluate(el => getComputedStyle(el).cursor), 'move');
    assert.equal(await overlay.locator('.annotation-width-handle').evaluate(el => getComputedStyle(el).visibility), 'visible');

    stage = 'manipulating another note';
    const otherBefore = await noteBounds('Other note');
    const otherNode = await card('Other note', async (_cdp, note) => note.backendNodeId);
    await page.mouse.move(...center(otherBefore));
    const textCursor = await card('Other note', async (cdp, note) => {
      const {object} = await cdp.send('DOM.resolveNode', {nodeId:note.nodeId});
      const {result} = await cdp.send('Runtime.callFunctionOn', {
        objectId:object.objectId, functionDeclaration:'function(){return getComputedStyle(this).cursor}',
        returnByValue:true,
      });
      return result.value;
    });
    assert.equal(textCursor, 'text');
    let grip = await control('Other note', 'Move annotation');
    let resize = await control('Other note', 'Resize annotation');
    assert.equal(grip.display, 'block');
    assert.equal(grip.cursor, 'move');
    assert.equal(resize.display, 'block');
    assert.equal(resize.cursor, 'ew-resize');
    const [gx, gy] = center(grip.box);
    await page.mouse.move(gx, gy);
    await page.mouse.down();
    await page.mouse.move(gx + 45, gy + 25, {steps:6});
    await page.mouse.up();
    const moved = await noteBounds('Other note');
    assert.ok(Math.abs(moved[0] - otherBefore[0] - 45) < 3 && Math.abs(moved[1] - otherBefore[1] - 25) < 3,
      'another note can be moved while text is active');
    await page.waitForTimeout(500);
    assert.equal(await card('Other note', async (_cdp, note) => note.backendNodeId), otherNode,
      'finishing another editor must not replace the hovered text box');
    await page.mouse.move(...center(moved));
    resize = await control('Other note', 'Resize annotation');
    const [rx, ry] = center(resize.box);
    await page.mouse.move(rx, ry);
    await page.mouse.down();
    await page.mouse.move(rx + 45, ry, {steps:6});
    await page.mouse.up();
    const grown = await noteBounds('Other note');
    assert.ok(Math.abs((grown[2] - grown[0]) - (moved[2] - moved[0]) - 45) < 3,
      'growing another note: ' + JSON.stringify({moved,grown,resize}));
    await page.mouse.move(...center(grown));
    resize = await control('Other note', 'Resize annotation');
    const [sx, sy] = center(resize.box);
    await page.mouse.move(sx, sy);
    await page.mouse.down();
    await page.mouse.move(sx - 45, sy, {steps:6});
    await page.mouse.up();
    const restored = await noteBounds('Other note');
    assert.ok(Math.abs((restored[2] - restored[0]) - (moved[2] - moved[0])) < 3);

    if (await editor.count()) await editor.press('Escape');
    await editor.waitFor({state:'detached'});
    const finished = await noteBounds('X');
    assert.ok(Math.abs(finished[0] + 11 - 150) <= 2 && Math.abs(finished[1] + 8 + 14 * 1.35 / 2 - 160) <= 2,
      'finishing must not move the text away from its original caret');
    await toggle.click();
    await ribbon.waitFor({state:'hidden'});
    await toggle.click();
    await ribbon.waitFor({state:'visible'});
    stage = 'checking persistence and edge placement';
    const persisted = await noteBounds('Other note');
    assert.ok(Math.abs(persisted[0] - restored[0]) < 2 && Math.abs(persisted[1] - restored[1]) < 2);
    await noteBounds('X');
    await ribbon.getByRole('button', {name:'Input', exact:true}).click();
    await app.shell.waitForFunction(() => document.querySelector('[data-paper="text"]').getAttribute('aria-pressed') === 'true');
    const edgeX = await page.evaluate(() => innerWidth - 20);
    await page.mouse.click(edgeX, 440);
    await editor.waitFor({state:'visible'});
    const edgeOrigin = await overlay.evaluate(() => screenX);
    assert.ok(Math.abs(edgeOrigin - pageX - edgeX) < 3, 'the empty caret stays at a click near the right edge');
    await overlay.keyboard.type('Q');
    await overlay.waitForFunction(() => !document.querySelector('.annotation-caret'));
    const edgeText = await overlay.evaluate(() => {
      const input = document.querySelector('textarea'), r = input.getBoundingClientRect();
      return screenX + r.left + parseFloat(getComputedStyle(input).paddingLeft);
    });
    assert.ok(Math.abs(edgeText - pageX - edgeX) < 3, 'typing near the edge keeps the text at the caret');
    await editor.press('Escape');
    await editor.waitFor({state:'detached'});
    const edgeNote = await noteBounds('Q');
    await page.mouse.click(edgeNote[0] + 12, edgeNote[1] + 12);
    await editor.waitFor({state:'visible'});
    assert.ok(await overlay.evaluate(() => innerWidth) < 96, 'a narrow edge note keeps its width when reopened');
    await editor.press('Escape');
    await editor.waitFor({state:'detached'});
    stage = 'editing at a clicked character';
    const point = await card('Other note', async (cdp, note) => {
      const {object} = await cdp.send('DOM.resolveNode', {nodeId:note.nodeId});
      const {result} = await cdp.send('Runtime.callFunctionOn', {
        objectId:object.objectId, returnByValue:true,
        functionDeclaration:'function(){const t=this.querySelector(".note-text").firstChild,r=document.createRange();r.setStart(t,2);r.setEnd(t,3);const b=r.getBoundingClientRect();return [b.left+1,(b.top+b.bottom)/2]}',
      });
      return result.value;
    });
    await page.mouse.click(...point);
    await editor.waitFor({state:'visible'});
    assert.equal(await editor.evaluate(input => input.selectionStart), 2, 'clicking text places the caret at that character');
    await overlay.keyboard.type('X');
    await editor.press('Escape');
    await editor.waitFor({state:'detached'});
    await noteBounds('OtXher note');
    stage = 'editing when shadow caret hit-testing is unavailable';
    const fallbackPoint = await card('OtXher note', async (cdp, note) => {
      const {object} = await cdp.send('DOM.resolveNode', {nodeId:note.nodeId});
      const {result} = await cdp.send('Runtime.callFunctionOn', {
        objectId:object.objectId, returnByValue:true,
        functionDeclaration:'function(){const t=this.querySelector(".note-text").firstChild,r=document.createRange();r.setStart(t,2);r.setEnd(t,3);const b=r.getBoundingClientRect();return [b.left+1,(b.top+b.bottom)/2]}',
      });
      return result.value;
    });
    await page.evaluate(() => {
      window.savedCaretHitTests = [document.caretPositionFromPoint, document.caretRangeFromPoint];
      document.caretPositionFromPoint = () => ({offsetNode:document.body, offset:0});
      document.caretRangeFromPoint = () => null;
    });
    await page.mouse.click(...fallbackPoint);
    await editor.waitFor({state:'visible'});
    assert.equal(await editor.evaluate(input => input.selectionStart), 2);
    await editor.press('Escape');
    await editor.waitFor({state:'detached'});
    await page.evaluate(() => {
      [document.caretPositionFromPoint, document.caretRangeFromPoint] = window.savedCaretHitTests;
      delete window.savedCaretHitTests;
    });
    stage = 'composing text';
    await page.mouse.click(100, 500);
    await editor.waitFor({state:'visible'});
    await editor.dispatchEvent('compositionstart');
    await editor.fill('\u4e2d\u6587');
    await editor.dispatchEvent('compositionend');
    await overlay.waitForFunction(() => innerWidth >= 96 && !document.querySelector('.annotation-caret'));
    await editor.press('Escape');
    await editor.waitFor({state:'detached'});
    await noteBounds('\u4e2d\u6587');
    stage = 'editing a later line';
    await typeNote(500, 500, 'First line\nSecond line');
    const secondLine = await card('First line\nSecond line', async (cdp, note) => {
      const {object} = await cdp.send('DOM.resolveNode', {nodeId:note.nodeId});
      const {result} = await cdp.send('Runtime.callFunctionOn', {
        objectId:object.objectId, returnByValue:true,
        functionDeclaration:'function(){const t=this.querySelector(".note-text").firstChild,r=document.createRange();r.setStart(t,14);r.setEnd(t,15);const b=r.getBoundingClientRect();return [b.left+1,(b.top+b.bottom)/2]}',
      });
      return result.value;
    });
    await page.mouse.click(...secondLine);
    await editor.waitFor({state:'visible'});
    assert.equal(await editor.evaluate(input => input.selectionStart), 14, 'clicking a later line places its caret correctly');
    await overlay.keyboard.type('X');
    await editor.press('Escape');
    await editor.waitFor({state:'detached'});
    await noteBounds('First line\nSecXond line');

    stage = 'manipulating active text';
    await page.mouse.click(100, 650);
    await editor.waitFor({state:'visible'});
    await editor.fill('Active input');
    await overlay.waitForFunction(() => innerWidth >= 96 && !document.querySelector('.annotation-caret'));
    await overlay.mouse.move(20, 25);
    const activeOrigin = await overlay.evaluate(() => [screenX, screenY, devicePixelRatio]);
    const shellOrigin = await app.shell.evaluate(() => [screenX, screenY]);
    const activeProbe = {x:activeOrigin[0] - shellOrigin[0] + 100, y:activeOrigin[1] - shellOrigin[1] + 30};
    const activeBefore = await nativeHitBounds(app.shell, activeProbe, app.child.pid);
    const activeGrip = await overlay.getByRole('button', {name:'Move annotation'}).boundingBox();
    const ax = activeGrip.x + activeGrip.width / 2, ay = activeGrip.y + activeGrip.height / 2;
    await overlay.mouse.move(ax, ay);
    await overlay.mouse.down();
    await overlay.mouse.move(ax + 35, ay + 25);
    await overlay.mouse.up();
    const activeAfter = await nativeHitBounds(app.shell, activeProbe, app.child.pid);
    assert.ok(Math.abs(activeAfter.x - activeBefore.x - 35 * activeOrigin[2]) < 4 &&
      Math.abs(activeAfter.y - activeBefore.y - 25 * activeOrigin[2]) < 4,
      'the native active editor moves with its handle: ' + JSON.stringify({activeBefore,activeAfter,activeOrigin}));
    const activeWidth = await overlay.evaluate(() => innerWidth);
    for (const delta of [45, -45]) {
      await overlay.mouse.move(20, 25);
      const handle = await overlay.getByRole('button', {name:'Resize annotation'}).boundingBox();
      const x = handle.x + handle.width / 2, y = handle.y + handle.height / 2;
      await overlay.mouse.move(x, y);
      await overlay.mouse.down();
      await overlay.mouse.move(x + delta, y);
      await overlay.mouse.up();
      await overlay.waitForFunction(expected => Math.abs(innerWidth - expected) < 3,
        activeWidth + (delta > 0 ? 45 : 0));
    }
    assert.equal(await editor.inputValue(), 'Active input');
    await editor.press('Escape');
    await editor.waitFor({state:'detached'});
    await noteBounds('Active input');

    stage = 'checking zoomed text placement';
    const baselineDpr = await page.evaluate(() => devicePixelRatio);
    await app.invoke('shell_page_zoom', {operation:'set', factor:1.25});
    await page.waitForFunction(base => devicePixelRatio > base * 1.2, baselineDpr);
    await page.mouse.click(200, 400);
    await editor.waitFor({state:'visible'});
    await editor.fill('Zoomed');
    await overlay.waitForFunction(() => !document.querySelector('.annotation-caret'));
    assert.ok(Math.abs(parseFloat(await editor.evaluate(input => getComputedStyle(input).fontSize)) - 17.5) < 0.1);
    await editor.press('Escape');
    await editor.waitFor({state:'detached'});
    const zoomed = await noteBounds('Zoomed');
    assert.ok(Math.abs(zoomed[0] + 11 - 200) < 2 && Math.abs(zoomed[1] + 8 + 14 * 1.35 / 2 - 400) < 2,
      'text stays at the clicked position when the page is zoomed');
    await page.mouse.click(zoomed[0] + 15, zoomed[1] + 12);
    await editor.waitFor({state:'visible'});
    await editor.press('Escape');
    await editor.waitFor({state:'detached'});
    const reopenedZoomed = await noteBounds('Zoomed');
    assert.ok(Math.abs(reopenedZoomed[0] - zoomed[0]) < 2 && Math.abs(reopenedZoomed[1] - zoomed[1]) < 2);
    await app.invoke('shell_page_zoom', {operation:'reset'});
    await page.waitForFunction(base => Math.abs(devicePixelRatio - base) < 0.01, baselineDpr);

    stage = 'checking the real pointer';
    if (process.platform === 'win32' && process.env.RIVER_NATIVE_POINTER === '1') {
      await page.mouse.click(100, 650);
      await editor.waitFor({state:'visible'});
      await editor.fill('Pointer test');
      await overlay.waitForFunction(() => innerWidth >= 96 && !document.querySelector('.annotation-caret'));
      await overlay.mouse.move(20, 25);
      const dpr = await overlay.evaluate(() => devicePixelRatio);
      const origin = await overlay.evaluate(() => [screenX, screenY]);
      const shellOrigin = await app.shell.evaluate(() => [screenX, screenY]);
      const probe = {x:origin[0] - shellOrigin[0] + 100, y:origin[1] - shellOrigin[1] + 30};
      const before = await nativeHitBounds(app.shell, probe, app.child.pid);
      const moveHandle = await overlay.getByRole('button', {name:'Move annotation'}).boundingBox();
      const mx = (origin[0] + moveHandle.x + moveHandle.width / 2) * dpr;
      const my = (origin[1] + moveHandle.y + moveHandle.height / 2) * dpr;
      await osDrag(mx, my, mx + 35 * dpr, my + 25 * dpr, app.child.pid);
      const after = await nativeHitBounds(app.shell, probe, app.child.pid);
      assert.ok(Math.abs(after.x - before.x - 35 * dpr) < 4 &&
        Math.abs(after.y - before.y - 25 * dpr) < 4,
        'the active text box moves with the real pointer: ' + JSON.stringify({origin,shellOrigin,before,after,moveHandle,dpr}));
      const initialWidth = await overlay.evaluate(() => innerWidth);
      for (const delta of [45, -45]) {
        await overlay.mouse.move(20, 25);
        const handle = await overlay.getByRole('button', {name:'Resize annotation'}).boundingBox();
        const x = (shellOrigin[0] + after.x / dpr + handle.x + handle.width / 2) * dpr;
        const y = (shellOrigin[1] + after.y / dpr + handle.y + handle.height / 2) * dpr;
        await osDrag(x, y, x + delta * dpr, y, app.child.pid);
        await overlay.waitForFunction(expected => Math.abs(innerWidth - expected) < 3,
          initialWidth + (delta > 0 ? 45 : 0));
      }
      const other = await noteBounds('OtXher note');
      await page.mouse.move(...center(other));
      const otherGrip = await control('OtXher note', 'Move annotation');
      const [x, y] = center(otherGrip.box);
      await osDrag((pageX + x) * dpr, (pageY + y) * dpr,
        (pageX + x + 35) * dpr, (pageY + y + 20) * dpr, app.child.pid);
      const otherMoved = await noteBounds('OtXher note');
      assert.ok(Math.abs(otherMoved[0] - other[0] - 35) < 3 &&
        Math.abs(otherMoved[1] - other[1] - 20) < 3,
        'another text box moves with the real pointer while editing');
      if (await editor.count()) await editor.press('Escape');
      await editor.waitFor({state:'detached'});
      await noteBounds('Pointer test');
    }
  } catch (error) {
    throw new Error(stage + ': ' + error.message, {cause:error});
  } finally {
    try { await app?.close(); } finally { server.close(); }
  }
}]]);
