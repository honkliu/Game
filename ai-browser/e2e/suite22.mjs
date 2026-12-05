// Precise selection tools, manual file persistence, and an actual River agent tool round trip.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { launch, listen, run, sleep } from './harness.mjs';

const calls = [];
let modelScript = () => ({ text: 'Ready.' });
const model = await listen((request, response) => {
  let body = '';
  request.on('data', chunk => body += chunk);
  request.on('end', () => {
    const parsed = JSON.parse(body || '{}');
    calls.push(parsed);
    const result = modelScript(parsed);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (delta, finish_reason = null) => response.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\n`);
    if (result.tool) {
      send({ tool_calls: [{ index: 0, id: `selection-${calls.length}`, type: 'function',
        function: { name: 'shell_page_selection', arguments: JSON.stringify(result.tool) } }] });
      send({}, 'tool_calls');
    } else { send({ content: result.text }); send({}, 'stop'); }
    response.end('data: [DONE]\n\n');
  });
});
const fixture = await listen((_request, response) => {
  response.setHeader('content-type', 'text/html');
  response.end('<!doctype html><meta charset="utf-8"><form onsubmit="window.submitted=true;return false"><textarea id="editor">Same sentence. Same sentence.</textarea><button>Submit</button></form><div id="rich" contenteditable="true"><b>Keep.</b> Revise.</div>');
});
const reservation = await listen((_request, response) => response.end());
await new Promise(resolve => reservation.server.close(resolve));
let app;
let failed;
const waitFor = async (fn, description) => {
  const until = Date.now() + 20000;
  while (Date.now() < until) { if (await fn()) return; await sleep(50); }
  throw new Error(description);
};
try {
  app = await launch({ modelPort: model.port, debugPort: reservation.port, captureOutput: true });
  const file = path.join(app.profile, 'editable.txt');
  const original = '\ufeffSame sentence.\r\nSame sentence.\r\nKeep this.\r\n';
  fs.writeFileSync(file, original);
  let opened, page;
  const select = async (selector, start, end) => {
    await page.locator(selector).evaluate((element, [start, end]) => { element.focus(); element.setSelectionRange(start, end); }, [start, end]);
    return app.invoke('shell_page_selection', { operation: 'get', tab_id: opened.tab_id });
  };
  const replace = (selection, replacement) => app.invoke('shell_page_selection', {
    operation: 'replace', tab_id: opened.tab_id, selection_id: selection.selection_id, replacement,
  });
  failed = await run([
    ['local tool edits only the chosen duplicate; Save preserves BOM/CRLF and native undo', async () => {
      opened = await app.invoke('shell_files', { operation: 'open', path: file, destination: 'tab' });
      page = await app.pageWith(/pages\/files\.html/);
      await page.waitForFunction(() => document.querySelector('#text-preview')?.readOnly === false);
      const selected = await select('#text-preview', 15, 28);
      assert.equal(selected.text, 'Same sentence');
      await waitFor(async () => (await app.invoke('shell_agent', { operation: 'context_get' })).page.selection === 'Same sentence', 'Local editor selection did not reach River context');
      assert.equal(selected.requires_save, true);
      assert.equal((await replace(selected, 'Better sentence')).confirmed, true);
      assert.equal(fs.readFileSync(file, 'utf8'), original);
      assert.equal(await page.locator('#text-preview').inputValue(), 'Same sentence.\nBetter sentence.\nKeep this.\n');
      await page.locator('#save-text').click();
      await page.waitForFunction(() => document.querySelector('#edit-status').textContent === 'Saved');
      assert.equal(fs.readFileSync(file, 'utf8'), original.replace(/\r\nSame sentence/, '\r\nBetter sentence'));
      await page.locator('#undo-text').click();
      assert.equal(await page.locator('#text-preview').inputValue(), original.slice(1).replaceAll('\r\n', '\n'));
      await page.locator('#text-preview').press('Control+s');
      await page.waitForFunction(() => document.querySelector('#edit-status').textContent === 'Saved');
      assert.equal(fs.readFileSync(file, 'utf8'), original);
    }],
    ['stale selections and external file changes are rejected without losing editor changes', async () => {
      const selection = await select('#text-preview', 0, 4);
      await page.locator('#text-preview').fill('User changed it');
      await assert.rejects(replace(selection, 'Wrong'), /changed/);
      const current = await select('#text-preview', 0, 4);
      assert.equal((await replace(current, 'Person')).confirmed, true);
      fs.writeFileSync(file, 'External file content');
      await page.locator('#save-text').click();
      await page.locator('#error-message').filter({ hasText: 'changed on disk' }).waitFor();
      assert.equal(fs.readFileSync(file, 'utf8'), 'External file content');
      assert.equal(await page.locator('#text-preview').inputValue(), 'Person changed it');
      page.once('dialog', dialog => dialog.accept());
      await page.reload();
      await page.waitForFunction(() => document.querySelector('#text-preview').value === 'External file content');
    }],
    ['web field replacement emits input, supports undo and never submits', async () => {
      const url = `http://127.0.0.1:${fixture.port}/`;
      opened = await app.invoke('shell_tab', { operation: 'open', url });
      page = await app.pageWith(new RegExp(`:${fixture.port}/`));
      await page.locator('#editor').waitFor();
      const selection = await select('#editor', 15, 28);
      assert.equal(selection.text, 'Same sentence');
      await page.evaluate(() => { window.inputCount = 0; document.querySelector('#editor').addEventListener('input', () => window.inputCount++); });
      assert.equal((await replace(selection, 'Better sentence')).confirmed, true);
      assert.equal(await page.locator('#editor').inputValue(), 'Same sentence. Better sentence.');
      assert.equal(await page.evaluate(() => window.inputCount), 1);
      assert.equal(await page.evaluate(() => window.submitted), undefined);
      await page.locator('#editor').press('Control+z');
      assert.equal(await page.locator('#editor').inputValue(), 'Same sentence. Same sentence.');
    }],
    ['River Agent obtains and applies an exact selection through shared tools', async () => {
      const revision = 'This revised passage develops the original idea with greater clarity and useful detail. It explains the purpose of the work, highlights practical steps, and encourages steady improvement. By reviewing progress, asking thoughtful questions, and acting on feedback, readers can turn a simple starting point into a stronger result that remains focused, understandable, and genuinely useful over time';
      await select('#editor', 15, 28);
      await app.invoke('shell_agent', { operation: 'config_set', auto_approve: true });
      modelScript = parsed => {
        assert(parsed.messages.some(message => message.role === 'system' && message.content.includes('# Editing selected text')));
        assert(parsed.tools.some(tool => tool.function?.name === 'shell_page_selection'));
        const tools = parsed.messages.filter(message => message.role === 'tool');
        if (!tools.length) return { tool: { operation: 'get', tab_id: opened.tab_id } };
        if (tools.length === 1) {
          const selection = JSON.parse(tools[0].content);
          assert.equal(selection.text, 'Same sentence');
          return { tool: { operation: 'replace', tab_id: selection.tab_id, selection_id: selection.selection_id, replacement: revision } };
        }
        const result = JSON.parse(tools.at(-1).content);
        assert.equal(result.confirmed, true);
        return { text: 'Revised the selected passage without submitting.' };
      };
      await app.invoke('shell_ui', { operation: 'shortcut', name: 'ask_ai' });
      const side = await app.pageWith(/sidebar\.html/);
      await side.waitForFunction(() => !!window.__agentUi);
      await side.evaluate(() => window.__agentUi.send('rewite and make it 50+ words'));
      await waitFor(() => page.locator('#editor').inputValue().then(value => value === `Same sentence. ${revision}.`), 'River did not apply the replacement');
      await waitFor(() => side.evaluate(() => window.__agentUi.messages.some(message => message.role === 'assistant' && message.content?.includes('Revised the selected passage'))), 'River did not finish its answer');
      assert.equal(await page.evaluate(() => window.submitted), undefined);
      assert(calls.some(call => call.messages.some(message => message.role === 'system' && message.content.includes('shell_page_selection'))));
    }],
    ['rendered Markdown is read-only while its Source supports replacement and manual save', async () => {
      const source = path.join(app.profile, 'editable.md');
      fs.writeFileSync(source, '# Same sentence.\n');
      const previous = new Set(app.ctx.pages());
      opened = await app.invoke('shell_files', { operation: 'open', path: source, destination: 'tab' });
      await waitFor(() => app.ctx.pages().some(page => !previous.has(page) && /pages\/files\.html/.test(page.url())), 'Markdown did not open');
      page = app.ctx.pages().find(page => !previous.has(page) && /pages\/files\.html/.test(page.url()));
      await page.locator('#markdown-preview h1').evaluate(element => {
        const range = document.createRange(); range.selectNodeContents(element);
        getSelection().removeAllRanges(); getSelection().addRange(range);
      });
      const rendered = await app.invoke('shell_page_selection', { operation: 'get', tab_id: opened.tab_id });
      assert.equal(rendered.editable, false);
      await assert.rejects(replace(rendered, 'Wrong'), /not editable/);
      await page.locator('#markdown-source').click();
      const sourceSelection = await select('#text-preview', 2, 15);
      assert.equal((await replace(sourceSelection, 'Revised source')).confirmed, true);
      assert.equal(fs.readFileSync(source, 'utf8'), '# Same sentence.\n');
      await page.locator('#save-text').click();
      await page.waitForFunction(() => document.querySelector('#edit-status').textContent === 'Saved');
      assert.equal(fs.readFileSync(source, 'utf8'), '# Revised source.\n');
    }],
  ]);
} finally {
  if (app) await app.close();
  await Promise.all([model, fixture].map(({ server }) => new Promise(resolve => server.close(resolve))));
}
process.exitCode = failed ? 1 : 0;
