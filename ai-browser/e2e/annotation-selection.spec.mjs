import assert from 'node:assert/strict';
import { launch, listen, run } from './harness.mjs';

process.exitCode = await run([['comment text selections reach River context', async () => {
  const {server, port} = await listen((_req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end('<!doctype html><title>Selections</title><h1>Page selection</h1>');
  });
  let app;
  try {
    app = await launch({withProvider:false, debugPort:9496});
    await app.invoke('shell_tab', {operation:'open', url:'http://127.0.0.1:' + port + '/article'});
    const page = await app.pageWith(/\/article$/);
    await page.waitForLoadState('load');
    const overlay = await app.pageWith(/overlay\.html/);
    const context = expected => app.shell.waitForFunction(async value =>
      (await window.__shell.invoke('shell_agent', {operation:'context_get'})).page.selection === value, expected);
    const noteBounds = async text => {
      const cdp = await app.ctx.newCDPSession(page);
      try {
        let note;
        for (let attempt = 0; attempt < 50 && !note; attempt++) {
          const {root} = await cdp.send('DOM.getDocument', {depth:-1, pierce:true});
          const walk = function* (node) {
            yield node;
            for (const child of [...(node.children || []), ...(node.shadowRoots || [])]) yield* walk(child);
          };
          note = [...walk(root)].find(node => node.attributes?.includes('Text annotation') &&
            node.children?.some(child => child.children?.[0]?.nodeValue === text));
          if (!note) await page.waitForTimeout(100);
        }
        assert.ok(note, 'opening River saves and redraws the comment');
        return (await cdp.send('DOM.getBoxModel', {nodeId:note.nodeId})).model.border;
      } finally { await cdp.detach(); }
    };

    await page.locator('h1').evaluate(element => {
      const range = document.createRange();
      range.selectNodeContents(element);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
    });
    await context('Page selection');

    await app.shell.locator('#btn-annotations').click();
    const ribbon = app.shell.getByRole('toolbar', {name:'Annotation tools'});
    await ribbon.waitFor({state:'visible'});
    await ribbon.getByRole('button', {name:'Input', exact:true}).click();
    await app.shell.waitForFunction(() => document.querySelector('[data-paper="text"]').getAttribute('aria-pressed') === 'true');
    await page.mouse.click(180, 160);
    const editor = overlay.getByLabel('Note', {exact:true});
    await editor.waitFor({state:'visible'});
    await context(null);
    await editor.fill('Alpha\nβeta comment');
    await overlay.waitForFunction(() => !document.querySelector('.annotation-caret'));
    await editor.evaluate(input => input.setSelectionRange(6, 10));
    await context('βeta');
    const selection = await app.invoke('shell_page_selection', {operation:'get'});
    assert.equal(selection.text, 'βeta');
    assert.equal(selection.source, 'annotation');
    assert.equal(selection.editable, false);
    await assert.rejects(app.invoke('shell_page_selection', {
      operation:'replace', selection_id:'obsolete-page-selection', replacement:'wrong',
    }));

    await editor.press('ArrowRight');
    await context(null);
    await editor.evaluate(input => input.setSelectionRange(0, input.value.length));
    await context('Alpha\nβeta comment');

    await app.invoke('shell_ui', {operation:'shortcut', name:'ask_ai'});
    await editor.waitFor({state:'detached'});
    const river = await app.pageWith(/sidebar\.html/);
    await river.waitForFunction(() =>
      document.querySelector('#sel-card .sel-quote')?.textContent === 'Alpha\nβeta comment');
    await river.locator('textarea.ask-input').first().focus();
    await context('Alpha\nβeta comment');
    assert.equal((await app.invoke('shell_agent', {operation:'context_get'})).page.selection, 'Alpha\nβeta comment');

    let bounds = await noteBounds('Alpha\nβeta comment');
    await page.mouse.click(bounds[0] + 15, bounds[1] + 12);
    await editor.waitFor({state:'visible'});
    assert.equal(await editor.inputValue(), 'Alpha\nβeta comment');
    await editor.evaluate(input => input.setSelectionRange(6, 10));
    await context('βeta');
    await river.waitForFunction(() => document.querySelector('#sel-card .sel-quote')?.textContent === 'βeta');
    await editor.press('Escape');
    await editor.waitFor({state:'detached'});

    await app.invoke('shell_ui', {operation:'shortcut', name:'ask_ai'});
    bounds = await noteBounds('Alpha\nβeta comment');
    await page.mouse.click(bounds[0] + 15, bounds[1] + 12);
    await editor.waitFor({state:'visible'});
    assert.equal(await editor.inputValue(), 'Alpha\nβeta comment');
    await editor.press('Escape');
    await editor.waitFor({state:'detached'});
    await page.locator('h1').evaluate(element => {
      const range = document.createRange();
      range.selectNodeContents(element);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
    });
    await context('Page selection');
    assert.equal((await app.invoke('shell_page_selection', {operation:'get'})).text, 'Page selection');

    await app.invoke('shell_page_navigate', {url:'http://127.0.0.1:' + port + '/other'});
    await context(null);
  } finally {
    try { await app?.close(); } finally { server.close(); }
  }
}]]);
