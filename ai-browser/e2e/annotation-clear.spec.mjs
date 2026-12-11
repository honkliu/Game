import assert from 'node:assert/strict';
import { launch, listen, run } from './harness.mjs';

process.exitCode = await run([['clear removes only the current page annotations', async () => {
  const {server, port} = await listen((_req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end('<title>Clear fixture</title><p id="quote">A sentence to highlight.</p><div style="height:1500px"></div>');
  });
  let app, profile;
  try {
    app = await launch({withProvider:false, debugPort:9495});
    const url = 'http://127.0.0.1:' + port + '/first';
    const otherUrl = 'http://127.0.0.1:' + port + '/second';
    await app.invoke('shell_tab', {operation:'open', url});
    let page = await app.pageWith(/\/first$/);
    await page.waitForLoadState('load');
    let toggle = app.shell.locator('#btn-annotations');
    let ribbon = app.shell.getByRole('toolbar', {name:'Annotation tools'});
    const overlay = await app.pageWith(/overlay\.html/);
    const editor = overlay.getByLabel('Note', {exact:true});
    const show = async () => {
      await toggle.click();
      await ribbon.waitFor({state:'visible'});
    };
    const tool = async name => {
      const button = ribbon.getByRole('button', {name, exact:true});
      const pressed = await button.getAttribute('aria-pressed');
      await button.click();
      if (pressed !== null) {
        await app.shell.waitForFunction(name =>
          document.querySelector('[aria-label="Annotation tools"] [aria-label="' + name + '"]').getAttribute('aria-pressed') === 'true', name);
      }
    };
    const counts = async () => {
      const cdp = await app.ctx.newCDPSession(page);
      try {
        const {root} = await cdp.send('DOM.getDocument', {depth:-1, pierce:true});
        const walk = function* (node) {
          yield node;
          for (const child of [...(node.children || []), ...(node.shadowRoots || [])]) yield* walk(child);
        };
        const result = {text:0, image:0, ink:0, highlight:0, underline:0};
        for (const node of walk(root)) {
          const attrs = node.attributes || [];
          const attr = name => { const i = attrs.indexOf(name); return i < 0 ? '' : attrs[i + 1]; };
          const label = attr('aria-label');
          if (label === 'Text annotation') result.text++;
          if (label === 'Image annotation') result.image++;
          if (label === 'Ink stroke') result.ink++;
          if (attr('class') === 'mark highlight') result.highlight++;
          if (attr('class') === 'mark underline') result.underline++;
        }
        return result;
      } finally { await cdp.detach(); }
    };
    const waitCounts = async expected => {
      const deadline = Date.now() + 5000;
      let actual;
      do {
        actual = await counts();
        if (Object.entries(expected).every(([key, value]) => actual[key] === value)) return;
        await new Promise(resolve => setTimeout(resolve, 50));
      } while (Date.now() < deadline);
      assert.deepEqual(actual, {...actual, ...expected});
    };
    await show();
    await ribbon.getByRole('combobox', {name:'Paper opacity'}).selectOption('75');
    await tool('Input');
    await page.mouse.click(100, 200);
    await editor.fill('First page note');
    await editor.press('Escape');
    await editor.waitFor({state:'detached'});
    await tool('Draw');
    await page.mouse.move(300, 250);
    await page.mouse.down();
    await page.mouse.move(360, 285, {steps:6});
    await page.mouse.up();
    await tool('Input');
    const quote = await page.locator('#quote').evaluate(el => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const {left,right,top,height} = range.getBoundingClientRect();
      return {left,right,y:top + height / 2};
    });
    await page.mouse.move(quote.left, quote.y);
    await page.mouse.down();
    await page.mouse.move(quote.right, quote.y, {steps:8});
    await page.mouse.up();
    await tool('Highlight');
    await tool('Underline');
    const image = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 20;
      canvas.getContext('2d').fillRect(0, 0, 20, 20);
      return canvas.toDataURL();
    });
    await app.invoke('shell_ui', {operation:'shortcut', name:'annotation_tool', args:{tool:'image', image, aspect:1}});
    await waitCounts({text:1,image:1,ink:1,highlight:1,underline:1});

    const firstTab = (await app.invoke('shell_tab', {operation:'list'})).active_tab;
    await app.invoke('shell_tab', {operation:'open', url:otherUrl});
    const secondTab = (await app.invoke('shell_tab', {operation:'list'})).active_tab;
    page = await app.pageWith(/\/second$/);
    await page.waitForLoadState('load');
    await show();
    await tool('Input');
    await page.mouse.click(100, 200);
    await editor.fill('Other page note');
    await editor.press('Escape');
    await editor.waitFor({state:'detached'});
    await waitCounts({text:1});
    await app.invoke('shell_tab', {operation:'activate', tab_id:firstTab});
    page = await app.pageWith(/\/first$/);
    await ribbon.waitFor({state:'visible'});
    const clear = ribbon.getByRole('button', {name:'Clear', exact:true});
    await clear.click();
    await ribbon.getByRole('button', {name:'Cancel', exact:true}).click();
    await waitCounts({text:1,image:1,ink:1,highlight:1,underline:1});
    await clear.click();
    await app.invoke('shell_tab', {operation:'activate', tab_id:secondTab});
    await ribbon.waitFor({state:'visible'});
    assert.equal(await ribbon.getByRole('button', {name:'Clear all', exact:true}).isVisible(), false);
    await app.invoke('shell_tab', {operation:'activate', tab_id:firstTab});
    page = await app.pageWith(/\/first$/);
    await ribbon.waitFor({state:'visible'});
    await tool('Input');
    await page.mouse.click(100, 400);
    await editor.fill('Currently editing');
    await clear.click();
    await ribbon.getByRole('button', {name:'Clear all', exact:true}).click();
    await editor.waitFor({state:'detached'});
    await waitCounts({text:0,image:0,ink:0,highlight:0,underline:0});
    assert.equal(await ribbon.getByRole('combobox', {name:'Paper opacity'}).inputValue(), '75');
    await toggle.click();
    await ribbon.waitFor({state:'hidden'});
    await show();
    await waitCounts({text:0,image:0,ink:0,highlight:0,underline:0});
    await app.invoke('shell_tab', {operation:'activate', tab_id:secondTab});
    page = await app.pageWith(/\/second$/);
    await ribbon.waitFor({state:'visible'});
    await waitCounts({text:1});

    profile = app.profile;
    await app.close({keepProfile:true});
    app = null;
    app = await launch({withProvider:false, debugPort:9495, profilePath:profile});
    toggle = app.shell.locator('#btn-annotations');
    ribbon = app.shell.getByRole('toolbar', {name:'Annotation tools'});
    const tabs = (await app.invoke('shell_tab', {operation:'list'})).tabs;
    const reopen = async target => {
      const tab = tabs.find(item => item.url === target);
      if (tab) await app.invoke('shell_tab', {operation:'activate', tab_id:tab.id});
      else await app.invoke('shell_tab', {operation:'open', url:target});
      page = await app.pageWith(target.endsWith('/first') ? /\/first$/ : /\/second$/);
      await page.waitForLoadState('load');
      if (await toggle.getAttribute('aria-pressed') !== 'true') await show();
      else await ribbon.waitFor({state:'visible'});
    };
    await reopen(url);
    await waitCounts({text:0,image:0,ink:0,highlight:0,underline:0});
    await reopen(otherUrl);
    await waitCounts({text:1});
  } finally {
    try { if (app) await app.close(); }
    finally { server.close(); }
  }
}]]);
