import { afterEach, expect, it, vi } from 'vitest';
import { agentOn, native, newChat, sendMessage, syncSession, turns } from '../src/store';
import { newAgentTurn } from '../src/reducers';

afterEach(() => {
  turns.value = [];
  newChat();
  vi.restoreAllMocks();
});

it('saves before executing, reuses the conversation ID, and isolates a new chat', async () => {
  const invoke = vi.spyOn(native, 'invoke').mockResolvedValue({ run_id: 17 });
  newChat();
  invoke.mockClear();
  agentOn.value = true;
  await sendMessage('Read the document');
  const first = invoke.mock.calls.find(([cmd, p]) => cmd === 'shell_agent' && (p as any)?.operation === 'run')![1] as any;
  expect(first.conversation_id).toMatch(/^c[0-9a-f]{32}$/);
  expect(invoke.mock.calls[0]).toMatchObject(['shell_conversation', { operation: 'save', id: first.conversation_id }]);
  turns.value = turns.value.map(t => t.kind === 'agent' ? { ...t, status: 'done', text: 'Read complete' } : t);
  invoke.mockClear();
  await sendMessage('Continue');
  const second = invoke.mock.calls.find(([cmd]) => cmd === 'shell_agent')![1] as any;
  expect(second.conversation_id).toBe(first.conversation_id);
  expect(second.messages).toEqual([
    { role: 'user', content: 'Read the document' }, { role: 'assistant', content: 'Read complete' },
    { role: 'user', content: 'Continue' },
  ]);
  turns.value = [];
  newChat();
  invoke.mockClear();
  await sendMessage('Different task');
  expect((invoke.mock.calls.find(([cmd]) => cmd === 'shell_agent')![1] as any).conversation_id).not.toBe(first.conversation_id);
});

it('restores the host conversation ID after a pane reload', async () => {
  const invoke = vi.spyOn(native, 'invoke').mockResolvedValue({});
  newChat();
  invoke.mockResolvedValueOnce({ sequence: 100, conversation_id: 'saved-conversation', turns: [
    { ...newAgentTurn(1, 'Earlier question'), runId: 7, status: 'done', text: 'Earlier answer' },
  ] });
  await syncSession();
  invoke.mockResolvedValue({ run_id: 8 });
  await sendMessage('Continue after reload');
  expect((invoke.mock.calls.find(([cmd]) => cmd === 'shell_agent')![1] as any).conversation_id).toBe('saved-conversation');
});

it('does not execute tools when the initial conversation cannot be saved', async () => {
  const invoke = vi.spyOn(native, 'invoke').mockRejectedValue(new Error('Disk full'));
  newChat();
  await sendMessage('Do something');
  expect(invoke.mock.calls.some(([cmd]) => cmd === 'shell_agent')).toBe(false);
  expect(turns.value[0]).toMatchObject({ status: 'error', error: expect.stringContaining('Disk full') });
});

it('preserves a locally queued turn during startup sync and matches its eventual host run', async () => {
  const invoke = vi.spyOn(native, 'invoke').mockResolvedValue({});
  newChat();
  turns.value = [newAgentTurn(77, 'Queued before startup finished')];
  invoke.mockResolvedValueOnce({ sequence: 200, turns: [] });
  await syncSession();
  expect(turns.value).toHaveLength(1);
  expect(turns.value[0]).toMatchObject({ id: 77, status: 'running', runId: 0 });
  invoke.mockResolvedValueOnce({ sequence: 201, turns: [
    { ...newAgentTurn(1, 'Queued before startup finished'), runId: 9 },
  ] });
  await syncSession();
  expect(turns.value).toHaveLength(1);
  expect(turns.value[0]).toMatchObject({ id: 77, status: 'running', runId: 9 });
});

it('does not restore an older conversation when its snapshot arrives after New chat', async () => {
  const invoke = vi.spyOn(native, 'invoke').mockResolvedValue({});
  newChat();
  let resolve!: (value: unknown) => void;
  const snapshot = new Promise(value => { resolve = value; });
  invoke.mockReturnValueOnce(snapshot);
  const syncing = syncSession();
  newChat();
  resolve({ sequence: 300, conversation_id: 'old-chat', turns: [
    { ...newAgentTurn(1, 'Old conversation'), status: 'done' },
  ] });
  await syncing;
  expect(turns.value).toEqual([]);
  invoke.mockResolvedValue({ run_id: 1 });
  await sendMessage('A new conversation');
  expect((invoke.mock.calls.find(([cmd]) => cmd === 'shell_agent')![1] as any).conversation_id).not.toBe('old-chat');
});
