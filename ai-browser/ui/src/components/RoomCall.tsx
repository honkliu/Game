// The call page (`native://room?room=…&token=…`, opened from the toolbar's room box): joins
// the room in the page URL at once. Everyone in the same room (and token) sees, hears and
// can text everyone else. Signaling goes through the configured room server; media and text
// flow peer to peer. Nothing is kept: the text is gone when the call ends.

import { useEffect, useRef, useState } from 'preact/hooks';
import {
  MAX_CHAT_TEXT,
  ROOM_LAYOUTS,
  RoomCall,
  RoomCallError,
  SELF_TILE,
  fitGrid,
  generateRoomId,
  mainTile,
  type RoomCallErrorCode,
  type RoomLayout,
} from '../lib/roomCall';
import { notifyLeft, readRoomHash, roomCall, roomCallState } from '../room_call';

const zh = /^zh(?:-|$)/i.test(navigator.language);

const STRINGS = {
  title: ['Room', '房间'],
  token: ['Token', '口令'],
  you: ['You', '我'],
  creator: ['Creator', '创建人'],
  joining: ['Joining…', '加入中…'],
  waiting: ['Waiting for others to join this room…', '等待其他人加入此房间…'],
  connecting: ['Connecting…', '连接中…'],
  reconnecting: ['Reconnecting…', '重新连接中…'],
  mute: ['Mute', '静音'],
  unmute: ['Unmute', '取消静音'],
  cameraOff: ['Camera off', '关闭摄像头'],
  cameraOn: ['Camera on', '打开摄像头'],
  leave: ['Leave', '离开'],
  close: ['Close', '关闭'],
  rejoin: ['Rejoin', '重新加入'],
  layout: ['Layout', '布局'],
  grid: ['Equal', '平铺'],
  speaker: ['Speaker', '主讲'],
  solo: ['Single', '单人'],
  gridHint: ['Everyone the same size', '所有人同样大小'],
  speakerHint: ['One large, the others small', '一人大画面，其他人小画面'],
  soloHint: ['Only one person; the others are hidden but still heard', '只显示一人，其他人隐藏（仍能听到）'],
  pinHint: ['Click to show this person large', '点击放大此人'],
  nextHint: ['Click to show the next person', '点击切换到下一人'],
  chat: ['Chat', '聊天'],
  chatHint: ['Messages are only for this call and are not saved.', '消息只在本次通话中显示，不会保存。'],
  chatPlaceholder: ['Message everyone…', '发消息给所有人…'],
  send: ['Send', '发送'],
  nobody: ['No one is connected yet.', '还没有人连接。'],
  mediaDenied: ['Camera/microphone permission was denied. You can still see and hear others.', '摄像头/麦克风权限被拒绝，你仍然可以看到和听到其他人。'],
  mediaUnavailable: ['Camera or microphone unavailable (another app may be using it). You can still see and hear others.', '摄像头或麦克风不可用（可能被其他应用占用），你仍然可以看到和听到其他人。'],
  badRoom: ['This call link has no valid room id.', '此通话链接没有有效的房间号。'],
} as const;

const ERRORS: Record<RoomCallErrorCode, readonly [string, string]> = {
  'invalid-room': ['Room id must be 5–6 lowercase letters or digits.', '房间号必须是 5–6 位小写字母或数字。'],
  'invalid-token': ['Token must be at most 4 letters or digits.', '口令最多 4 位字母或数字。'],
  'wrong-token': ['This room exists and the token does not match.', '该房间已存在，口令不正确。'],
  full: ['This room is full.', '房间已满。'],
  busy: ['You are already in a room.', '你已经在一个房间中。'],
  unsupported: ['This browser does not support video calls.', '当前浏览器不支持视频通话。'],
  'connection-failed': ['Could not connect to the room server. Check Settings → Room calls.', '无法连接到房间服务器，请检查 设置 → 房间通话。'],
  'connection-lost': ['The room connection was lost.', '与房间的连接已断开。'],
};

const t = (key: keyof typeof STRINGS) => STRINGS[key][zh ? 1 : 0];
export const roomErrorText = (code: RoomCallErrorCode) => ERRORS[code][zh ? 1 : 0];

const NAME_KEY = 'roomCallName';
export function displayName(): string {
  try {
    const saved = localStorage.getItem(NAME_KEY);
    if (saved) return saved;
    const name = `River-${generateRoomId(4)}`;
    localStorage.setItem(NAME_KEY, name);
    return name;
  } catch {
    return 'River';
  }
}

function Video({ stream, muted }: { stream: MediaStream | null; muted: boolean }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (el.srcObject !== stream) el.srcObject = stream;
    if (stream) void el.play?.()?.catch(() => undefined);
  }, [stream]);
  return <video ref={ref} autoPlay playsInline muted={muted} />;
}

interface TileModel {
  key: string;
  testId: string;
  peerId?: string;
  name: string;
  stream: MediaStream | null;
  self: boolean;
  isCreator: boolean;
  audio: boolean;
  video: boolean;
  connectionState?: string;
}

function Tile({ tile, role, hint, onClick }: { tile: TileModel; role: 'grid' | 'main' | 'thumb' | 'hidden'; hint: string; onClick: () => void }) {
  const connecting = tile.connectionState !== undefined && tile.connectionState !== 'connected';
  return (
    <div
      class={`room-tile is-${role}`}
      data-testid={tile.testId}
      data-peer-id={tile.peerId}
      data-name={tile.name}
      data-role={role}
      data-connection-state={tile.connectionState}
      data-audio={tile.audio ? 'on' : 'off'}
      data-video={tile.video ? 'on' : 'off'}
      title={hint}
      onClick={onClick}
    >
      <Video stream={tile.stream} muted={tile.self} />
      {!tile.video ? <div class="room-tile-avatar">{tile.name.slice(0, 1).toUpperCase()}</div> : null}
      {connecting ? <div class="room-tile-status">{t('connecting')}</div> : null}
      <div class="room-tile-label">
        {!tile.audio ? <span data-testid="tile-muted" title={t('unmute')}>🔇</span> : null}
        <span class="room-tile-name">{tile.self ? `${tile.name} (${t('you')})` : tile.name}</span>
        {tile.isCreator ? <span class="room-creator">{t('creator')}</span> : null}
      </div>
    </div>
  );
}

const GRID_GAP = 6;

/** The content size of an element, kept up to date. */
function useBoxSize<T extends HTMLElement>(): [{ current: T | null }, { width: number; height: number }] {
  const ref = useRef<T>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const { width, height } = entry.contentRect;
      setSize((s) => (s.width === width && s.height === height ? s : { width, height }));
    });
    observer.observe(el);
    return () => observer.disconnect();
  });
  return [ref, size];
}

function Stage({ layout, setLayout }: { layout: RoomLayout; setLayout: (l: RoomLayout) => void }) {
  const s = roomCallState.value;
  const [pinned, setPinned] = useState<string | null>(null);
  const [boxRef, box] = useBoxSize<HTMLDivElement>();
  const tiles: TileModel[] = [
    {
      key: SELF_TILE,
      testId: 'room-call-tile-self',
      name: s.selfName,
      stream: s.localStream,
      self: true,
      isCreator: s.isCreator,
      audio: s.audioEnabled && !!s.localStream?.getAudioTracks().length,
      video: s.videoEnabled && !!s.localStream?.getVideoTracks().length,
    },
    ...s.participants.map((p) => ({
      key: p.id,
      testId: 'room-call-tile',
      peerId: p.id,
      name: p.name,
      stream: p.stream,
      self: false,
      isCreator: p.isCreator,
      audio: p.audioEnabled,
      video: p.videoEnabled,
      connectionState: p.connectionState,
    })),
  ];
  const main = mainTile(s.participants.map((p) => p.id), pinned);
  const next = () => {
    const keys = tiles.map((x) => x.key);
    setPinned(keys[(keys.indexOf(main) + 1) % keys.length] ?? null);
  };

  if (layout === 'grid') {
    // Tiles keep the camera's shape and are as large as fits, so no face is cut off.
    const fit = fitGrid(tiles.length, box.width, box.height, GRID_GAP);
    const sized = fit.tileWidth > 0;
    return (
      <div
        ref={boxRef}
        class="room-tiles is-grid"
        data-layout="grid"
        data-cols={sized ? fit.cols : undefined}
        style={sized ? { gridTemplateColumns: `repeat(${fit.cols}, ${fit.tileWidth}px)`, gridAutoRows: `${fit.tileHeight}px` } : undefined}
      >
        {tiles.map((tile) => (
          <Tile key={tile.key} tile={tile} role="grid" hint={t('pinHint')} onClick={() => { setPinned(tile.key); setLayout('speaker'); }} />
        ))}
      </div>
    );
  }
  const mainModel = tiles.find((x) => x.key === main) ?? tiles[0]!;
  const others = tiles.filter((x) => x !== mainModel);
  return (
    <div class={`room-tiles is-${layout}`} data-layout={layout}>
      <div class="room-stage">
        <Tile key={mainModel.key} tile={mainModel} role="main" hint={tiles.length > 1 ? t('nextHint') : ''} onClick={next} />
      </div>
      {/* Hidden tiles stay mounted so everyone is still heard in the single layout. */}
      <div class={`room-strip${layout === 'solo' || !others.length ? ' is-hidden' : ''}`}>
        {others.map((tile) => (
          <Tile key={tile.key} tile={tile} role={layout === 'solo' ? 'hidden' : 'thumb'} hint={t('pinHint')} onClick={() => setPinned(tile.key)} />
        ))}
      </div>
    </div>
  );
}

function Chat({ call }: { call: RoomCall }) {
  const s = roomCallState.value;
  const [text, setText] = useState('');
  const [failed, setFailed] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = list.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [s.messages.length]);
  const send = () => {
    if (!text.trim()) return;
    if (call.sendMessage(text)) {
      setText('');
      setFailed(false);
    } else {
      setFailed(true);
    }
  };
  return (
    <aside class="room-chat" data-testid="room-chat" aria-label={t('chat')}>
      <div class="room-chat-list" ref={list} data-testid="room-chat-list">
        {s.messages.length === 0 ? <div class="room-muted">{t('chatHint')}</div> : null}
        {s.messages.map((m) => (
          <div key={m.id} class={`room-chat-msg${m.self ? ' is-self' : ''}`} data-testid="room-chat-message" data-self={String(m.self)}>
            <div class="room-chat-meta">
              <span class="room-chat-name">{m.self ? t('you') : m.name}</span>
              <span class="room-muted">{new Date(m.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
            </div>
            <div class="room-chat-text">{m.text}</div>
          </div>
        ))}
      </div>
      {failed ? <div class="room-note" data-testid="room-chat-failed">{t('nobody')}</div> : null}
      <form class="room-chat-form" onSubmit={(e) => { e.preventDefault(); send(); }}>
        <textarea
          data-testid="room-chat-input"
          aria-label={t('chatPlaceholder')}
          placeholder={t('chatPlaceholder')}
          value={text}
          rows={2}
          maxLength={MAX_CHAT_TEXT}
          onInput={(e) => { setText(e.currentTarget.value); setFailed(false); }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
          }}
        />
        <button type="submit" class="chip-btn is-accent" data-testid="room-chat-send" disabled={!text.trim() || s.status !== 'joined'}>{t('send')}</button>
      </form>
    </aside>
  );
}

function CallView({ call, leave }: { call: RoomCall; leave: () => void }) {
  const s = roomCallState.value;
  const [layout, setLayout] = useState<RoomLayout>('grid');
  const [chatOpen, setChatOpen] = useState(true);
  const [seen, setSeen] = useState(0);
  const unread = chatOpen ? 0 : s.messages.filter((m) => !m.self && m.id > seen).length;
  useEffect(() => {
    const last = s.messages[s.messages.length - 1];
    if (chatOpen && last) setSeen(last.id);
  }, [chatOpen, s.messages.length]);
  const issue = s.mediaIssue === 'denied' ? t('mediaDenied') : s.mediaIssue === 'unavailable' ? t('mediaUnavailable') : null;
  const hasAudio = !!s.localStream?.getAudioTracks().length;
  const hasVideo = !!s.localStream?.getVideoTracks().length;
  return (
    <div class="room-call" data-testid="room-call-window" data-room-id={s.roomId ?? ''} data-status={s.status} data-creator={String(s.isCreator)}>
      <header class="room-call-head">
        <strong data-testid="room-call-title">📹 {t('title')} {s.roomId}</strong>
        {s.token ? <span class="room-muted">{t('token')} {s.token}</span> : null}
        {s.status === 'reconnecting' ? <span class="room-muted">{t('reconnecting')}</span> : null}
        <span class="bar-fill" />
        <div class="room-layouts" role="group" aria-label={t('layout')}>
          {ROOM_LAYOUTS.map((l) => (
            <button
              key={l}
              type="button"
              class={`chip-btn${layout === l ? ' is-accent' : ''}`}
              data-testid={`room-layout-${l}`}
              aria-pressed={layout === l}
              title={t(`${l}Hint` as keyof typeof STRINGS)}
              onClick={() => setLayout(l)}
            >
              {t(l)}
            </button>
          ))}
        </div>
      </header>
      {issue ? <div class="room-note" data-testid="room-call-media-issue">{issue}</div> : null}
      <div class={`room-body${chatOpen ? ' has-chat' : ''}`}>
        <div class="room-main">
          <Stage layout={layout} setLayout={setLayout} />
          {s.participants.length ? null : <div class="room-muted room-waiting" data-testid="room-call-waiting">{t('waiting')}</div>}
        </div>
        {chatOpen ? <Chat call={call} /> : null}
      </div>
      <footer class="room-controls">
        <button type="button" class="chip-btn" data-testid="room-call-toggle-audio" disabled={!hasAudio} aria-pressed={!s.audioEnabled} onClick={() => call.setAudioEnabled(!s.audioEnabled)}>
          {s.audioEnabled ? `🎤 ${t('mute')}` : `🔇 ${t('unmute')}`}
        </button>
        <button type="button" class="chip-btn" data-testid="room-call-toggle-video" disabled={!hasVideo} aria-pressed={!s.videoEnabled} onClick={() => call.setVideoEnabled(!s.videoEnabled)}>
          {s.videoEnabled ? `📷 ${t('cameraOff')}` : `🚫 ${t('cameraOn')}`}
        </button>
        <button type="button" class={`chip-btn${chatOpen ? ' is-accent' : ''}`} data-testid="room-chat-toggle" aria-pressed={chatOpen} onClick={() => setChatOpen(!chatOpen)}>
          💬 {t('chat')}{unread ? <span class="room-badge" data-testid="room-chat-unread">{unread}</span> : null}
        </button>
        <span class="bar-fill" />
        <button type="button" class="chip-btn is-danger" data-testid="room-call-leave" onClick={leave}>{t('leave')}</button>
      </footer>
    </div>
  );
}

/** The whole call page. */
export function RoomPage() {
  const [args] = useState(() => readRoomHash(location.hash));
  const [error, setError] = useState<RoomCallErrorCode | null>(null);
  const call = roomCall(args.server);
  const s = roomCallState.value;

  const join = async () => {
    if (!args.room) return;
    setError(null);
    try {
      await call.join({ roomId: args.room, token: args.token ?? '', name: displayName() });
    } catch (e) {
      setError(e instanceof RoomCallError ? e.code : 'connection-failed');
    }
  };
  const leave = () => {
    void call.leave().finally(notifyLeft);
  };

  useEffect(() => {
    document.title = args.room ? `📹 ${args.room}` : '📹';
    if (!RoomCall.isSupported()) setError('unsupported');
    else if (args.room && args.token !== null) void join();
    const end = () => { void call.leave(); };
    window.addEventListener('pagehide', end);
    return () => window.removeEventListener('pagehide', end);
  }, []);

  if (s.status !== 'idle') return <CallView call={call} leave={leave} />;
  const problem = !args.room || args.token === null ? t('badRoom') : error || s.endedReason ? roomErrorText((error ?? s.endedReason)!) : null;
  return (
    <div class="room-call room-ended" data-testid="room-call-page" data-room-id={args.room ?? ''}>
      <strong>📹 {t('title')} {args.room ?? ''}</strong>
      {problem ? <div class="room-error" role="alert" data-testid="room-call-error">{problem}</div> : <div class="room-muted">{t('joining')}</div>}
      <div class="room-controls">
        {problem && args.room && args.token !== null && error !== 'unsupported' ? (
          <button type="button" class="chip-btn is-accent" data-testid="room-call-rejoin" onClick={() => void join()}>{t('rejoin')}</button>
        ) : null}
        <button type="button" class="chip-btn" data-testid="room-call-close" onClick={notifyLeft}>{t('close')}</button>
      </div>
    </div>
  );
}
