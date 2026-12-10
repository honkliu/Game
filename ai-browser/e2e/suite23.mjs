// Skill packages and durable agent context through the actual River UI and model loop.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launch, listen, run, sleep } from './harness.mjs';

const calls = [];
let largeReads = 0;
let clickCalls = 0;
let modelFailure;
const model = await listen((request, response) => {
  let body = '';
  request.on('data', chunk => body += chunk);
  request.on('end', () => {
    const parsed = JSON.parse(body || '{}');
    calls.push(parsed);
    let output;
    try {
      const current = parsed.messages.slice(parsed.messages.findLastIndex(m => m.role === 'user'));
      const question = current[0]?.content;
      const results = current.filter(m => m.role === 'tool');
      if (question === 'Use the review package') {
        if (!results.length) output = { name: 'fetch_skill', args: { skill_id: 'review' } };
        else if (results.length === 1) {
          assert.match(results[0].content, /skill_resource/);
          output = { name: 'skill_resource', args: { skill_id: 'review', operation: 'read', path: 'references/check list.md' } };
        } else {
          assert.equal(JSON.parse(results.at(-1).content).text, 'PACKAGE-CHECKLIST: verify the source.');
          output = { text: 'Package loaded successfully.' };
        }
      } else if (question === 'Read the large page once') {
        if (!results.length) { largeReads++; output = { name: 'shell_page_read', args: { length: 60000 } }; }
        else {
          assert.equal(JSON.parse(results.at(-1).content).stashed, true);
          output = { text: 'Large document read and cached.' };
        }
      } else if (question === 'Wait for approval') {
        clickCalls++;
        output = { name: 'shell_page_click', args: { selector: '#action' } };
      } else if (question === 'Continue from the cache' || question === 'Continue after restart') {
        assert(parsed.messages.some(m => m.tool_calls?.some(c => c.function.name === 'shell_page_read')));
        if (question === 'Continue from the cache') assert.match(parsed.messages[0].content, /Fresh page context/);
        else {
          const unknown = parsed.messages.find(m => m.role === 'tool' && m.tool_call_id.startsWith('pending-'));
          assert.match(unknown?.content || '', /may or may not have completed/);
        }
        if (!results.length) {
          const stored = parsed.messages.filter(m => m.role === 'tool').map(m => {
            try { return JSON.parse(m.content); } catch { return {}; }
          }).find(value => value.stashed);
          assert(stored?.result_id);
          output = { name: 'read_result', args: { result_id: stored.result_id, offset: 1000, length: 500 } };
        } else {
          assert.match(JSON.parse(results.at(-1).content).text, /PERSISTED-LARGE-RESULT/);
          output = { text: question === 'Continue after restart' ? 'Resumed safely after restart.' : 'Cached result survived the pane reload.' };
        }
      } else if (question === 'Recall package history from another chat') {
        assert.match(parsed.messages[0].content, /# Memory/);
        assert(!parsed.messages.some(message => message.role === 'user' && message.content === 'Use the review package'));
        if (!results.length) output = { name: 'memory_search', args: { query: 'checklist' } };
        else if (results.length === 1) {
          const found = JSON.parse(results[0].content).find(item => item.value.question === 'Use the review package');
          assert(found?.source?.locator);
          output = { name: 'memory_read', args: { locator: found.source.locator } };
        } else {
          const original = JSON.parse(results.at(-1).content);
          assert.equal(original.value.tools.find(tool => tool.name === 'skill_resource').result.text, 'PACKAGE-CHECKLIST: verify the source.');
          output = { text: 'Retrieved the earlier package evidence from MoonShot.' };
        }
      } else throw new Error(`Unexpected model question: ${question}`);
    } catch (error) { modelFailure = error; output = { text: `MODEL ASSERTION FAILED: ${error.message}` }; }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (delta, finish_reason = null) => response.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\n`);
    if (output.name) {
      send({ tool_calls: [{ index: 0, id: `${output.name === 'shell_page_click' ? 'pending' : 'tool'}-${calls.length}`, type: 'function',
        function: { name: output.name, arguments: JSON.stringify(output.args) } }] });
      send({}, 'tool_calls');
    } else { send({ content: output.text }); send({}, 'stop'); }
    response.end('data: [DONE]\n\n');
  });
});
const fixture = await listen((request, response) => {
  response.setHeader('content-type', 'text/html');
  response.end(request.url === '/fresh'
    ? '<!doctype html><title>Fresh page context</title><h1>Fresh page context</h1><button id="action" onclick="window.clicked=true">Action</button>'
    : `<!doctype html><title>Large page</title><article><h1>Large page</h1><p>${'PERSISTED-LARGE-RESULT '.repeat(1600)}</p></article>`);
});
let app;
let side;
let backup;
let conversation;
const waitFor = async (fn, description) => {
  const until = Date.now() + 20000;
  while (Date.now() < until) { if (modelFailure) throw modelFailure; if (await fn()) return; await sleep(50); }
  const snapshot = app ? await app.invoke('shell_ai', { operation: 'session_get' }).catch(() => null) : null;
  throw new Error(`${description}; ${JSON.stringify({ turns: snapshot?.turns.map(t => ({ question: t.question, text: t.text, error: t.error, tools: t.tools })), calls: calls.map(c => c.messages.filter(m => m.tool_calls).flatMap(m => m.tool_calls.map(t => t.function.name))) })}`);
};
const send = async (question, answer) => {
  await side.evaluate(question => window.__agentUi.send(question), question);
  await waitFor(() => side.evaluate(answer => window.__agentUi.messages.some(m => m.role === 'assistant' && m.content === answer), answer), `No answer: ${answer}`);
};
const attachSide = async () => {
  await app.invoke('shell_ui', { operation: 'shortcut', name: 'ask_ai' });
  side = await app.pageWith(/sidebar\.html/);
  await side.waitForFunction(() => !!window.__agentUi);
};
let failed;
try {
  const reservation = await listen((_request, response) => response.end());
  await new Promise(resolve => reservation.server.close(resolve));
  app = await launch({ modelPort: model.port, debugPort: reservation.port, captureOutput: true });
  const packageDir = path.join(app.data, 'skills', 'review');
  fs.mkdirSync(path.join(packageDir, 'references'), { recursive: true });
  fs.writeFileSync(path.join(packageDir, 'SKILL.md'), '---\nname: Review\ndescription: Review documents against a checklist.\nlicense: MIT\n---\nRead references/check list.md.');
  fs.writeFileSync(path.join(packageDir, 'references', 'check list.md'), 'PACKAGE-CHECKLIST: verify the source.');
  failed = await run([
    ['agent reads a skill package resource and skill editing preserves package metadata', async () => {
      await attachSide();
      await send('Use the review package', 'Package loaded successfully.');
      const snapshot = await app.invoke('shell_ai', { operation: 'session_get' });
      conversation = snapshot.conversation_id;
      assert.match(conversation, /^c[0-9a-f]{32}$/);
      const skill = await app.invoke('shell_agent_skill', { operation: 'get', id: 'review' });
      assert.equal(skill.directory, packageDir);
      await app.invoke('shell_agent_skill', { operation: 'save', id: 'review', name: 'Review', description: 'Review a document', mode: 'auto', instructions: 'Read references/check list.md.', triggers: [] });
      assert.match(fs.readFileSync(path.join(packageDir, 'SKILL.md'), 'utf8'), /license: MIT/);
      assert.equal(fs.readFileSync(path.join(packageDir, 'references', 'check list.md'), 'utf8'), 'PACKAGE-CHECKLIST: verify the source.');
    }],
    ['agent continues past its step limit after pane reload with cached results and fresh context', async () => {
      const opened = await app.invoke('shell_tab', { operation: 'open', url: `http://127.0.0.1:${fixture.port}/large` });
      const page = await app.pageWith(/\/large$/);
      await page.locator('article').waitFor();
      await app.invoke('shell_agent', { operation: 'config_set', max_rounds: 1 });
      await side.evaluate(() => window.__agentUi.send('Read the large page once'));
      await waitFor(() => side.evaluate(() => window.__agentUi.messages.some(m => m.role === 'assistant' && m.content?.includes('step limit'))), 'No step-limit continuation prompt');
      const checkpoint = JSON.parse(fs.readFileSync(path.join(app.data, 'agent-sessions', `${conversation}.json`), 'utf8'));
      assert(checkpoint.stash.items.length > 0);
      assert(checkpoint.loaded_skills.includes('review'));
      await app.invoke('shell_agent', { operation: 'config_set', max_rounds: 25 });
      await app.invoke('shell_page_navigate', { tab_id: opened.tab_id, url: `http://127.0.0.1:${fixture.port}/fresh` });
      await page.locator('h1').filter({ hasText: 'Fresh page context' }).waitFor();
      await side.reload();
      await side.waitForFunction(() => !!window.__agentUi && window.__agentUi.messages.some(m => m.content?.includes('step limit')));
      await send('Continue from the cache', 'Cached result survived the pane reload.');
      assert.equal((await app.invoke('shell_ai', { operation: 'session_get' })).conversation_id, conversation);
      assert.equal(largeReads, 1);
    }],
    ['interrupted approval is not replayed after process restart and cached results remain usable', async () => {
      await side.evaluate(() => window.__agentUi.send('Wait for approval'));
      await waitFor(async () => {
        const state = await app.invoke('shell_ai', { operation: 'session_get' });
        return state.turns.at(-1)?.tools.some(tool => tool.state === 'waiting');
      }, 'Agent did not wait for approval');
      backup = fs.mkdtempSync(path.join(os.tmpdir(), 'river-continuation-'));
      const data = path.join(backup, 'native-browser');
      fs.mkdirSync(data);
      for (const name of ['skills', 'conversations', 'agent-sessions', 'memory']) fs.cpSync(path.join(app.data, name), path.join(data, name), { recursive: true });
      const pending = JSON.parse(fs.readFileSync(path.join(data, 'agent-sessions', `${conversation}.json`), 'utf8'));
      assert(pending.messages.at(-1).tool_calls.some(call => call.id.startsWith('pending-')));
      await app.close();
      app = null;
      app = await launch({ modelPort: model.port, debugPort: reservation.port, profilePath: backup, captureOutput: true });
      backup = null;
      await app.invoke('shell_ai', { operation: 'conversation_open', id: conversation });
      side = await app.pageWith(/sidebar\.html/);
      await side.waitForFunction(() => !!window.__agentUi && window.__agentUi.messages.some(m => m.role === 'user' && m.content === 'Wait for approval'));
      await send('Continue after restart', 'Resumed safely after restart.');
      assert.equal(clickCalls, 1);
      assert.equal(largeReads, 1);
      const state = await app.invoke('shell_ai', { operation: 'session_get' });
      assert.equal(state.conversation_id, conversation);
    }],
    ['completed chats and full tool evidence are indexed automatically and recalled in a new chat after restart', async () => {
      const packed = fs.readFileSync(path.join(app.data, 'memory', 'records.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
      const turns = packed.filter(event => event.op === 'put' && event.item.value.kind === 'conversation_turn').map(event => event.item.value);
      const packageTurn = turns.find(turn => turn.question === 'Use the review package');
      assert.equal(packageTurn.answer, 'Package loaded successfully.');
      assert.equal(packageTurn.tools.find(tool => tool.name === 'skill_resource').result.text, 'PACKAGE-CHECKLIST: verify the source.');
      const large = turns.find(turn => turn.question === 'Read the large page once').tools.find(tool => tool.name === 'shell_page_read').result;
      assert.equal(large.stashed, undefined);
      assert(large.text.length > 20000);
      assert.match(large.text, /PERSISTED-LARGE-RESULT/);
      await side.getByRole('button', { name: 'New', exact: true }).click();
      await waitFor(() => side.evaluate(() => window.__agentUi.messages.length === 0), 'New chat retained earlier messages');
      await send('Recall package history from another chat', 'Retrieved the earlier package evidence from MoonShot.');
      assert.notEqual((await app.invoke('shell_ai', { operation: 'session_get' })).conversation_id, conversation);
      assert(!calls.some(call => call.messages.some(message => message.tool_calls?.some(tool => tool.function.name === 'memory_put'))), 'automatic history capture must not rely on model memory_put');
    }],
    ['deleting a conversation also deletes its durable execution context', async () => {
      await app.invoke('shell_conversation', { operation: 'delete', id: conversation });
      assert.equal(fs.existsSync(path.join(app.data, 'agent-sessions', `${conversation}.json`)), false);
      assert.equal(fs.existsSync(path.join(app.data, 'conversations', `${conversation}.json`)), false);
    }],
  ]);
} finally {
  if (app) await app.close();
  if (backup) fs.rmSync(backup, { recursive: true, force: true });
  await Promise.all([model, fixture].map(({ server }) => new Promise(resolve => server.close(resolve))));
}
process.exitCode = failed ? 1 : 0;
