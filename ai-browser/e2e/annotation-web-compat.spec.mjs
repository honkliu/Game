import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { chromium, webkit } from 'playwright';

const server = createServer((_req, res) => {
  res.setHeader('content-type', 'text/html');
  res.end(`<!doctype html><body>
    <p id="duplicate">same phrase and same phrase</p><div id="component"></div>
    <script>component.attachShadow({mode:'open'}).innerHTML='<p id="inner">Shadow component text</p>'</script>
    <div id="scrollbox" style="width:450px;height:80px;overflow:auto;border:1px solid">
      <p id="scrolltext">Scrollable words for testing</p><div style="height:700px"></div></div>
    <iframe id="frame" srcdoc="<p id=inside>Frame content to highlight</p><div style='height:700px'></div>"></iframe>
    <div style="height:700px"></div></body>`);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const browser = await (process.env.ANNOTATION_WEBKIT ? webkit : chromium).launch();
const page = await browser.newPage({viewport:{width:800,height:600}});
const scripts = ['annotation-image.js', 'annotations.js'].map(name =>
  readFileSync(new URL('../crates/shell/ui/' + name, import.meta.url), 'utf8'));
async function inject() {
  await page.evaluate(() => {
    const original = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function(options) { return window.paper = original.call(this, options); };
  });
  for (const script of scripts) await page.evaluate(script);
}
try {
  await page.goto(`http://127.0.0.1:${server.address().port}/one`);
  await page.waitForFunction(() => frame.contentDocument?.querySelector('#inside'));
  await inject();
  const saved = await page.evaluate(() => {
    __riverPaper('show', location.href, [], 0, true, null, true, [.5, 100, false, null], 1);
    for (const text of [duplicate.firstChild, component.shadowRoot.querySelector('#inner').firstChild]) {
      const range = document.createRange(); range.setStart(text, 0); range.setEnd(text, 11);
      getSelection().removeAllRanges(); getSelection().addRange(range);
      __riverPaper('control', location.href, [], 0, true, ['highlight', {}], true, null, 1);
    }
    const doc = frame.contentDocument, range = doc.createRange();
    range.setStart(doc.querySelector('#inside').firstChild, 0); range.setEnd(doc.querySelector('#inside').firstChild, 5);
    frame.contentWindow.focus(); frame.contentWindow.getSelection().removeAllRanges(); frame.contentWindow.getSelection().addRange(range);
    return __riverPaper('control', location.href, [], 0, true, ['highlight', {}], true, null, 1).changes;
  });
  assert.equal(saved.length, 3);
  await page.reload();
  await page.waitForFunction(() => frame.contentDocument?.querySelector('#inside'));
  await inject();
  const restored = await page.evaluate(notes => {
    __riverPaper('show', location.href, notes, 0, true, null, true, [.5, 100, false, null], 1);
    return paper.querySelectorAll('.mark').length;
  }, saved);
  assert.equal(restored, 3, 'repeated, shadow and embedded-frame highlights restore');
  await page.evaluate(() => { frame.contentDocument.scrollingElement.scrollTop = 100; });
  await page.waitForFunction(() => paper.querySelectorAll('.mark').length === 2);
  await page.evaluate(() => { frame.contentDocument.scrollingElement.scrollTop = 0; });
  await page.waitForFunction(() => paper.querySelectorAll('.mark').length === 3);
  await page.evaluate(() => {
    const range = document.createRange(); range.setStart(scrolltext.firstChild, 0); range.setEnd(scrolltext.firstChild, 10);
    getSelection().removeAllRanges(); getSelection().addRange(range);
    __riverPaper('control', location.href, [], 0, true, ['highlight', {}], true, null, 1);
  });
  const beforeScroll = await page.evaluate(() => paper.querySelectorAll('.mark').length);
  await page.evaluate(() => { scrollbox.scrollTop = 70; });
  await page.waitForFunction(n => paper.querySelectorAll('.mark').length === n - 1, beforeScroll);
  await page.evaluate(() => {
    __riverPaper('control', location.href, [], 0, true, ['ink', {}], true, null, 1);
    const dialog = document.createElement('dialog');
    dialog.innerHTML = '<div style="width:500px;height:400px">dialog</div>';
    document.body.append(dialog); dialog.showModal();
  });
  await page.waitForFunction(() => document.querySelector('dialog > [popover]'));
  const draw = async () => {
    await page.mouse.move(350, 250); await page.mouse.down();
    await page.mouse.move(400, 270, {steps:5}); await page.mouse.up();
    return page.evaluate(() => __riverPaper('poll', location.href, [], 0, true, null, true, null, 1).changes.length);
  };
  const first = await draw();
  assert.ok(first > 1, 'ink works over a modal dialog');
  await page.evaluate(() => document.querySelector('dialog').close());
  await page.waitForFunction(() => !document.querySelector('dialog > [popover]'));
  assert.equal(await draw(), first + 1, 'ink still works after closing the dialog');
  console.log('PASS annotation compatibility');
} finally {
  await browser.close();
  server.close();
}
