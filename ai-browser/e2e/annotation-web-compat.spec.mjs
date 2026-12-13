import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { chromium, webkit } from 'playwright';

const server = createServer((req, res) => {
  res.setHeader('content-type', 'text/html');
  if (req.url === '/zoomed') {
    res.end('<!doctype html><style>body{zoom:.8;margin:0}main{width:1500px;height:1200px}</style><main>Wide article</main>');
    return;
  }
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
  await page.goto(`http://127.0.0.1:${server.address().port}/zoomed`);
  await inject();
  await page.evaluate(() => {
    __riverPaper('show', location.href, [], 0, true, null, true, [.5, 100, false, null], 1);
    scrollTo(200, 0);
  });
  await page.waitForFunction(() => scrollX > 0);
  const geometry = await page.evaluate(() => {
    const ruler = __riverPaper('poll', location.href, [], 0, true, null, true, null, 1).ruler;
    const rect = paper.querySelector('.margin').getBoundingClientRect();
    return {ruler, left:rect.left, right:rect.right};
  });
  assert.ok(Math.abs(geometry.ruler.split - geometry.ruler.scroll - geometry.left) < 1);
  assert.ok(Math.abs(geometry.ruler.edge - geometry.ruler.scroll - geometry.right) < 1);
  await page.evaluate(() => scrollTo(10000, 0));
  await page.waitForFunction(() => scrollX > 200);
  const edgeMove = await page.evaluate(() => {
    const sheet = paper.querySelector('.sheet');
    const before = {scroll:scrollX, width:parseFloat(sheet.style.width), extent:document.documentElement.scrollWidth,
      source:document.querySelector('main').getBoundingClientRect().width};
    __riverPaperRuler('edge', parseFloat(sheet.style.width) - 100, true, 0);
    return {before, scroll:scrollX, width:parseFloat(sheet.style.width), extent:document.documentElement.scrollWidth,
      source:document.querySelector('main').getBoundingClientRect().width};
  });
  assert.ok(edgeMove.width < edgeMove.before.width - 90);
  assert.ok(edgeMove.extent < edgeMove.before.extent - 90, 'scroll range shrinks with the paper');
  assert.equal(edgeMove.source, edgeMove.before.source, 'the webpage width is unchanged');
  const measured = await page.evaluate(note => {
    __riverPaper('show', location.href, [note], 0, true, null, true, null, 1);
    const sheet = paper.querySelector('.sheet');
    const expected = Math.ceil(Math.max(document.documentElement.clientWidth, document.body.scrollWidth, parseFloat(sheet.style.width)));
    const result = __riverPaper('measure', location.href, [note], 0, true, null, true, null, 1);
    __riverPaper('restore', location.href, [note], 0, true, null, true, null, 1);
    return {expected, width:result.width};
  }, saved[0]);
  assert.equal(measured.width, measured.expected, 'PDF width uses the actual page and paper');
  await page.evaluate(() => __riverPaper('fit', location.href, [], 0, true, null, true, null, 1));
  await page.evaluate(() => __riverPaperUnfit());
  await page.evaluate(() => {
    const dialog = document.createElement('dialog');
    dialog.textContent = 'Dialog';
    document.body.append(dialog);
    dialog.showModal();
  });
  await page.waitForFunction(() => document.querySelector('dialog > [popover]'));
  await page.waitForFunction(() => document.documentElement.scrollWidth >= parseFloat(paper.querySelector('.sheet').style.width));
  await page.evaluate(() => scrollTo(10000, 0));
  await page.waitForFunction(() => scrollX > 200);
  const modalEdge = await page.evaluate(() => {
    const sheet = paper.querySelector('.sheet');
    const before = {width:parseFloat(sheet.style.width), extent:document.documentElement.scrollWidth};
    __riverPaperRuler('edge', parseFloat(sheet.style.width) - 80, true, 0);
    return {before, width:parseFloat(sheet.style.width), extent:document.documentElement.scrollWidth};
  });
  assert.ok(modalEdge.width < modalEdge.before.width - 70);
  assert.ok(modalEdge.extent < modalEdge.before.extent - 70, 'scroll range shrinks over a modal: ' + JSON.stringify(modalEdge));
  await page.evaluate(() => { document.querySelector('dialog').close(); scrollTo(200, 0); });
  await page.waitForFunction(() => !document.querySelector('dialog > [popover]'));
  await page.evaluate(() => __riverPaper('control', location.href, [], 0, true, ['text', {}], true, null, 1));
  await page.mouse.click(250, 300);
  const edit = await page.evaluate(() => __riverPaper('poll', location.href, [], 0, true, null, true, null, 1).edit);
  assert.equal(edit.left, 250);
  assert.ok(Math.abs(edit.top + 14 * 1.35 / 2 - 300) < 0.01);
  console.log('PASS annotation compatibility');
} finally {
  await browser.close();
  server.close();
}
