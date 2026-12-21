import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { native } from '../src/store';
import { RoomCall, RoomCallError, initialSnapshot, mainTile, type RoomCallSnapshot, type RoomParticipant } from '../src/lib/roomCall';
import { DEFAULT_ROOM_SERVER, readRoomHash, resetRoomCall, roomCallState, roomHubUrl } from '../src/room_call';
import { RoomPage } from '../src/components/RoomCall';

let host: HTMLDivElement;
let posted: unknown[];

beforeEach(() => {
  vi.stubGlobal('RTCPeerConnection', class {});
  posted = [];
  (window as unknown as { ipc: unknown }).ipc = { postMessage: (s: string) => posted.push(JSON.parse(s)) };
  host = document.createElement('div');
  document.body.appendChild(host);
});

afterEach(async () => {
  await act(() => render(null, host));
  host.remove();
  resetRoomCall();
  location.hash = '';
  delete (window as unknown as { ipc?: unknown }).ipc;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const $ = <T extends Element = HTMLElement>(id: string) => host.querySelector<T>(`[data-testid="${id}"]`);
const $$ = (sel: string) => [...host.querySelectorAll<HTMLElement>(sel)];
const click = (el: Element | null) => act(() => (el as HTMLElement).click());

const peer = (id: string, name = id): RoomParticipant => ({
  id, name, isCreator: false, isAgent: false, stream: null as unknown as MediaStream, connectionState: 'connected', route: null, audioEnabled: true, videoEnabled: true,
});

const inCall = (patch: Partial<RoomCallSnapshot> = {}): RoomCallSnapshot => ({
  ...initialSnapshot, status: 'joined', roomId: 'abc123', selfId: 'me', selfName: 'River-test', ...patch,
});

/** Opens the page for `hash` with join mocked; returns the join spy. */
async function openPage(hash: string, join: () => Promise<void> = () => Promise.resolve()) {
  location.hash = hash;
  const spy = vi.spyOn(RoomCall.prototype, 'join').mockImplementation(join);
  await act(() => render(<RoomPage />, host));
  return spy;
}

it('reads the server, room and token the shell put in the page URL', () => {
  expect(readRoomHash('#server=http%3A%2F%2Flocalhost%3A5001&room=AbC123&token=K9')).toEqual({ server: 'http://localhost:5001', room: 'abc123', token: 'k9', name: null });
  expect(readRoomHash('#room=abc12')).toEqual({ server: DEFAULT_ROOM_SERVER, room: 'abc12', token: '', name: null });
  expect(readRoomHash('#room=abc12&name=%E5%B0%8F%20%26%3D').name).toBe('小 &=');
  expect(readRoomHash('#room=ab').room).toBeNull();
  expect(readRoomHash('#room=abc12&token=toolong').token).toBeNull();
  expect(roomHubUrl('https://rooms.example/')).toBe('https://rooms.example/hub/room');
});

it('joins the room from the URL at once', async () => {
  const join = await openPage('#room=abc123&token=k9');
  expect(join).toHaveBeenCalledOnce();
  const options = join.mock.calls[0]![0];
  expect(options).toMatchObject({ roomId: 'abc123', token: 'k9' });
  expect(options.name).toMatch(/^River-[a-z0-9]{4}$/);
  expect(document.title).toBe('📹 abc123');
});

it('a bad call link does not join and Close tells the shell', async () => {
  const join = await openPage('#room=x');
  expect(join).not.toHaveBeenCalled();
  expect($('room-call-error')).not.toBeNull();
  expect($('room-call-rejoin')).toBeNull();
  await click($('room-call-close'));
  expect(posted).toEqual([{ room_call: 'left' }]);
});

it('shows why a join failed and can rejoin', async () => {
  let attempts = 0;
  const join = await openPage('#room=abc123&token=zz', () => (++attempts === 1 ? Promise.reject(new RoomCallError('wrong-token')) : Promise.resolve()));
  await vi.waitFor(() => expect($('room-call-error')?.textContent).toMatch(/token|口令/));
  await click($('room-call-rejoin'));
  expect(join).toHaveBeenCalledTimes(2);
  await vi.waitFor(() => expect($('room-call-error')).toBeNull());
});

it('Leave ends the call and then tells the shell', async () => {
  await openPage('#room=abc123');
  const leave = vi.spyOn(RoomCall.prototype, 'leave').mockResolvedValue();
  await act(() => { roomCallState.value = inCall(); });
  expect($('room-call-waiting')).not.toBeNull();
  await click($('room-call-leave'));
  expect(leave).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(posted).toEqual([{ room_call: 'left' }]));
});

it('the large tile falls back to the first peer, or yourself when alone', () => {
  expect(mainTile([], null)).toBe('self');
  expect(mainTile(['a', 'b'], null)).toBe('a');
  expect(mainTile(['a', 'b'], 'b')).toBe('b');
  expect(mainTile(['a', 'b'], 'gone')).toBe('a');
  expect(mainTile(['a'], 'self')).toBe('self');
});

it('switches between equal, speaker and single layouts; hidden people stay mounted', async () => {
  await openPage('#room=abc123');
  await act(() => { roomCallState.value = inCall({ participants: [peer('a'), peer('b')] }); });
  const roles = () => $$('[data-role]').map((el) => `${el.dataset.peerId ?? 'self'}:${el.dataset.role}`).sort();

  expect(host.querySelector<HTMLElement>('[data-layout]')!.dataset.layout).toBe('grid');
  expect(roles()).toEqual(['a:grid', 'b:grid', 'self:grid']);

  // Clicking a tile in the grid shows that person large.
  await click(host.querySelector('[data-peer-id="b"]'));
  expect(roles()).toEqual(['a:thumb', 'b:main', 'self:thumb']);
  expect($('room-layout-speaker')!.getAttribute('aria-pressed')).toBe('true');

  // A thumbnail swaps in.
  await click($('room-call-tile-self'));
  expect(roles()).toEqual(['a:thumb', 'b:thumb', 'self:main']);

  // Single: the others are hidden but their media elements are still there.
  await click($('room-layout-solo'));
  expect(roles()).toEqual(['a:hidden', 'b:hidden', 'self:main']);
  expect(host.querySelectorAll('video')).toHaveLength(3);

  // Clicking the large one goes to the next person.
  await click(host.querySelector('[data-role="main"]'));
  expect(roles()).toEqual(['a:main', 'b:hidden', 'self:hidden']);

  // A pinned person who leaves falls back to someone still here.
  await act(() => { roomCallState.value = inCall({ participants: [peer('b')] }); });
  expect(roles()).toEqual(['b:main', 'self:hidden']);

  await click($('room-layout-grid'));
  expect(roles()).toEqual(['b:grid', 'self:grid']);
});

it('sends chat with Enter, keeps Shift+Enter as a new line and says when no one is connected', async () => {
  await openPage('#room=abc123');
  const send = vi.spyOn(RoomCall.prototype, 'sendMessage').mockReturnValueOnce(false).mockReturnValue(true);
  await act(() => { roomCallState.value = inCall({ participants: [peer('a', 'Alice')] }); });
  expect($('room-chat')).toBeNull();
  await click($('room-chat-toggle'));
  const input = $<HTMLTextAreaElement>('room-chat-input')!;
  const typeText = (value: string) => act(() => { input.value = value; input.dispatchEvent(new Event('input', { bubbles: true })); });
  const key = (init: KeyboardEventInit) => act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })); });

  await typeText('hi');
  await key({ key: 'Enter' });
  expect(send).toHaveBeenLastCalledWith('hi');
  expect($('room-chat-failed')).not.toBeNull();
  expect(input.value).toBe('hi');

  await key({ key: 'Enter' });
  expect(input.value).toBe('');
  expect($('room-chat-failed')).toBeNull();

  send.mockClear();
  await typeText('line');
  await key({ key: 'Enter', shiftKey: true });
  expect(send).not.toHaveBeenCalled();
});

it('shows messages, and counts unread ones while the chat is closed', async () => {
  await openPage('#room=abc123');
  const msg = (id: number, self: boolean, text: string) => ({ id, fromId: self ? 'me' : 'a', name: self ? 'River-test' : 'Alice', text, at: 0, self });
  await act(() => { roomCallState.value = inCall({ participants: [peer('a', 'Alice')], messages: [msg(1, true, 'hello')] }); });
  await click($('room-chat-toggle'));
  expect($$('[data-testid="room-chat-message"]').map((m) => m.dataset.self)).toEqual(['true']);
  expect($$('.room-chat-name').map((n) => n.textContent)).toEqual(['River-test']);

  await click($('room-chat-toggle'));
  expect($('room-chat')).toBeNull();
  await act(() => { roomCallState.value = inCall({ participants: [peer('a', 'Alice')], messages: [msg(1, true, 'hello'), msg(2, false, 'hey'), msg(3, false, 'there')] }); });
  expect($('room-chat-unread')?.textContent).toBe('2');

  await click($('room-chat-toggle'));
  expect($('room-chat-unread')).toBeNull();
  const shown = $$('[data-testid="room-chat-message"]');
  expect(shown.map((m) => m.dataset.self)).toEqual(['true', 'false', 'false']);
  expect(shown[1]!.textContent).toContain('Alice');
  expect(shown[2]!.textContent).toContain('there');

  // Closing again: nothing new, so no badge.
  await click($('room-chat-toggle'));
  expect($('room-chat-unread')).toBeNull();
});

it('shows whether each person is connected directly or through the relay', async () => {
  await openPage('#room=abc123&token=k9');
  await act(() => { roomCallState.value = inCall({ token: 'k9', isCreator: true, participants: [{ ...peer('a'), route: 'direct' }, { ...peer('b'), route: 'relay' }, { ...peer('c'), connectionState: 'connecting', route: null }] }); });
  const route = (id: string) => host.querySelector(`[data-peer-id="${id}"]`)!.querySelector('[data-testid="room-call-route"]')?.textContent ?? null;
  expect(route('a')).toMatch(/^(Direct|直连)$/);
  expect(route('b')).toMatch(/^(Relay|转继)$/);
  expect(route('c')).toBeNull();
  // Neither the token nor who created the room is shown.
  expect(host.textContent).not.toMatch(/k9|Creator|创建人/);
});

it('invites the AI agent: says why it could not come, then opens the chat when it does', async () => {
  await openPage('#room=abc123');
  const invite = vi.spyOn(RoomCall.prototype, 'inviteAgent').mockResolvedValueOnce('agent-busy').mockResolvedValue(null);
  await act(() => { roomCallState.value = inCall({ participants: [peer('a', 'Alice')] }); });

  await click($('room-call-invite-agent'));
  await vi.waitFor(() => expect($('room-call-agent-error')?.textContent).toMatch(/busy|忙碌/));
  expect($('room-chat')).toBeNull();

  await click($('room-call-invite-agent'));
  await vi.waitFor(() => expect($('room-chat')).not.toBeNull());
  expect($('room-call-agent-error')).toBeNull();
  expect(invite).toHaveBeenCalledTimes(2);

  // Once it is here: its own tile (no camera, no mute mark), no second invite, and its live line is marked.
  const agent = { ...peer('ai', 'AI 助手'), isAgent: true, audioEnabled: false, videoEnabled: false };
  const live = { id: 1, fromId: 'ai', name: 'AI 助手', text: 'Alice：Hello', at: 0, self: false, key: 'seg-1', partial: true };
  await act(() => { roomCallState.value = inCall({ participants: [peer('a', 'Alice'), agent], messages: [live] }); });
  const tile = host.querySelector<HTMLElement>('[data-peer-id="ai"]')!;
  expect(tile.dataset.agent).toBe('true');
  expect(tile.querySelector('[data-testid="room-call-agent-avatar"]')).not.toBeNull();
  expect(tile.querySelector('[data-testid="tile-muted"]')).toBeNull();
  expect($<HTMLButtonElement>('room-call-invite-agent')!.disabled).toBe(true);
  expect($('room-chat-message')!.dataset.partial).toBe('true');
});

it('offers to switch camera only when there is more than one', async () => {
  await openPage('#room=abc123');
  const localStream = { getVideoTracks: () => [{}], getAudioTracks: () => [{}], getTracks: () => [] } as unknown as MediaStream;
  const switchCamera = vi.spyOn(RoomCall.prototype, 'switchCamera').mockResolvedValue(true);
  await act(() => { roomCallState.value = inCall({ localStream, cameraCount: 1 }); });
  expect($('room-call-switch-camera')).toBeNull();
  await act(() => { roomCallState.value = inCall({ localStream, cameraCount: 2 }); });
  await click($('room-call-switch-camera'));
  expect(switchCamera).toHaveBeenCalledOnce();
});

it('saves the room server from Browser preferences', async () => {
  const { BrowserPreferences } = await import('../src/components/BrowserPreferences');
  const settings = { search_template: '', room_server: 'https://talko.example', download_dir: '' } as never;
  const invoke = vi.spyOn(native, 'invoke').mockResolvedValue({ room_server: 'http://localhost:5001' });
  await act(() => render(<BrowserPreferences settings={settings} />, host));
  const input = host.querySelector<HTMLInputElement>('#room_server')!;
  expect(input.value).toBe('https://talko.example');
  await act(() => { input.value = 'http://localhost:5001/'; input.dispatchEvent(new Event('change', { bubbles: true })); });
  expect(invoke).toHaveBeenCalledWith('shell_settings', { operation: 'set', key: 'room_server', value: 'http://localhost:5001/' });
});
