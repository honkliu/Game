import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';

const script = await readFile(new URL('../crates/shell/ui/selection-edit.js', import.meta.url), 'utf8');
const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge', headless: true });
const page = await browser.newPage();
const get = () => page.evaluate(() => window.__riverSelection.get());
const replace = (selection, text) => page.evaluate(({ id, text }) => window.__riverSelection.replace(id, text), { id: selection.selection_id, text });
const select = async (selector, start, end) => {
  await page.locator(selector).evaluate((element, [start, end]) => { element.focus(); element.setSelectionRange(start, end); }, [start, end]);
  return get();
};
try {
  await page.setContent('<textarea id="text">Same text. Same text.</textarea><input id="other" value="Other field"><div id="rich" contenteditable="true"><b>Keep bold.</b> Change this.</div><input id="password" type="password" value="private"><input id="otp" autocomplete="one-time-code" value="123456"><article>Read-only text</article>');
  await page.addScriptTag({ content: script });
  const first = await select('#text', 0, 4);
  const second = await select('#text', 11, 15);
  assert.notEqual(first.selection_id, second.selection_id);
  await page.evaluate(() => { window.inputs = 0; document.querySelector('#text').addEventListener('input', () => window.inputs++); });
  assert.equal((await replace(second, 'Better')).confirmed, true);
  assert.equal(await page.locator('#text').inputValue(), 'Same text. Better text.');
  assert.equal(await page.evaluate(() => window.inputs), 1);
  await page.keyboard.press('Control+z');
  assert.equal(await page.locator('#text').inputValue(), 'Same text. Same text.');
  console.log('PASS exact duplicate selection, native input event and undo');

  const stale = await select('#text', 0, 4);
  await page.locator('#text').fill('User edited the document');
  assert.match((await replace(stale, 'Wrong')).error, /changed/);
  assert.equal(await page.locator('#text').inputValue(), 'User edited the document');
  console.log('PASS changed editor is not overwritten');

  const pinned = await select('#text', 0, 4);
  await page.locator('#other').focus();
  assert.equal((await replace(pinned, 'Person')).confirmed, true);
  assert.equal(await page.locator('#text').inputValue(), 'Person edited the document');
  assert.equal(await page.locator('#other').inputValue(), 'Other field');
  console.log('PASS original editor stays pinned after focus changes');

  await page.locator('#rich').evaluate(element => {
    element.focus();
    const range = document.createRange(); range.setStart(element.lastChild, 1); range.setEnd(element.lastChild, 12);
    getSelection().removeAllRanges(); getSelection().addRange(range);
  });
  const rich = await get();
  assert.equal(rich.text, 'Change this');
  assert.equal((await replace(rich, '<safe>')).confirmed, true);
  assert.equal(await page.locator('#rich').textContent(), 'Keep bold. <safe>.');
  assert.equal(await page.locator('#rich b').textContent(), 'Keep bold.');
  assert.equal(await page.locator('#rich safe').count(), 0);
  await page.keyboard.press('Control+z');
  assert.equal(await page.locator('#rich').textContent(), 'Keep bold. Change this.');
  console.log('PASS contenteditable preserves surrounding formatting, literal insertion and undo');

  for (const selector of ['#password', '#otp']) {
    await page.locator(selector).evaluate(element => { element.focus(); element.setSelectionRange(0, element.value.length); });
    assert.equal((await get()).text, null);
  }
  await page.locator('article').evaluate(element => {
    document.activeElement.blur();
    const range = document.createRange(); range.selectNodeContents(element);
    getSelection().removeAllRanges(); getSelection().addRange(range);
  });
  const readonly = await get();
  assert.equal(readonly.editable, false);
  assert.match((await replace(readonly, 'Wrong')).error, /not editable/);
  console.log('PASS private controls and read-only content cannot be edited');

  await select('#other', 0, 5);
  await page.locator('#other').evaluate(element => element.addEventListener('beforeinput', event => event.preventDefault(), { once: true }));
  assert.match((await replace(await get(), 'Wrong')).error, /cancelled/);
  assert.equal(await page.locator('#other').inputValue(), 'Other field');
  const moved = await select('#other', 0, 5);
  await page.locator('#other').evaluate(element => element.addEventListener('beforeinput', () => document.querySelector('#text').focus(), { once: true }));
  assert.match((await replace(moved, 'Wrong')).error, /moved/);
  assert.equal(await page.locator('#text').inputValue(), 'Person edited the document');
  assert.equal(await page.locator('#other').inputValue(), 'Other field');
  console.log('PASS page cancellation and redirected selections do not edit another field');

  await select('#text', 0, 6);
  await page.locator('#text').evaluate(element => { element.focus(); element.setSelectionRange(0, 0); });
  assert.equal((await get()).text, null);
  console.log('PASS explicitly clearing a selection does not reuse an old passage');
} finally { await browser.close(); }
