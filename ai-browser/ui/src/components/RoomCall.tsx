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
  type RoomAgentErrorCode,
  type RoomCallErrorCode,
  type RoomLayout,
  type RoomRoute,
} from '../lib/roomCall';
import { notifyLeft, readRoomHash, roomCall, roomCallState } from '../room_call';

const zh = /^zh(?:-|$)/i.test(navigator.language);

const STRINGS = {
  title: ['Room', '房间'],
  you: ['You', '我'],
  joining: ['Joining…', '加入中…'],
  waiting: ['Waiting for others to join this room…', '等待其他人加入此房间…'],
  connecting: ['Connecting…', '连接中…'],
  reconnecting: ['Reconnecting…', '重新连接中…'],
  direct: ['Direct', '直连'],
  relay: ['Relay', '转继'],
  directHint: ['Video and sound go straight between you and this person.', '视频和声音在你和对方之间直接传输。'],
  relayHint: ['Video and sound go through the relay server, because a direct connection was not possible.', '无法直连，视频和声音经由中继服务器传输。'],
  mute: ['Mute', '静音'],
  unmute: ['Unmute', '取消静音'],
  cameraOff: ['Camera off', '关闭摄像头'],
  cameraOn: ['Camera on', '打开摄像头'],
  switchCamera: ['Switch camera', '切换摄像头'],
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
  inviteAgent: ['Invite the AI assistant (live translation)', '邀请 AI 助手（同声翻译）'],
  agentJoined: ['The AI assistant is in the call; type /help in the chat', 'AI 助手已在通话中，在聊天中输入 /help 查看用法'],
} as const;

const AGENT_ERRORS: Record<RoomAgentErrorCode, readonly [string, string]> = {
  'agent-unavailable': ['The AI assistant is not set up on this server.', '服务器未配置 AI 助手。'],
  'agent-busy': ['The AI assistant is busy in other calls. Try again later.', 'AI 助手正在其他通话中忙碌，请稍后再试。'],
  'agent-failed': ['The AI assistant could not join the call.', 'AI 助手未能加入通话。'],
  full: ['The room is full; the AI assistant cannot join.', '房间已满，AI 助手无法加入。'],
};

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

// Material icons (Apache 2.0), the same ones KanKan's /square call window uses.
const ICONS = {
  grid: 'M3 3v8h8V3H3zm6 6H5V5h4v4zm-6 4v8h8v-8H3zm6 6H5v-4h4v4zm4-16v8h8V3h-8zm6 6h-4V5h4v4zm-6 4v8h8v-8h-8zm6 6h-4v-4h4v4z',
  speaker: 'M16 20H2V4h14v16zm2-12h4V4h-4v4zm0 12h4v-4h-4v4zm0-6h4v-4h-4v4z',
  solo: 'M18 4H6c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm0 14H6V6h12v12z',
  mic: 'M12 14c1.66 0 2.99-1.34 2.99-3L15 5c0-1.66-1.34-3-3-3S9 3.34 9 5v6c0 1.66 1.34 3 3 3zm5.3-3c0 3-2.54 5.1-5.3 5.1S6.7 14 6.7 11H5c0 3.41 2.72 6.23 6 6.72V21h2v-3.28c3.28-.48 6-3.3 6-6.72h-1.7z',
  micOff: 'M19 11h-1.7c0 .74-.16 1.43-.43 2.05l1.23 1.23c.56-.98.9-2.09.9-3.28zm-4.02.17c0-.06.02-.11.02-.17V5c0-1.66-1.34-3-3-3S9 3.34 9 5v.18l5.98 5.99zM4.27 3 3 4.27l6.01 6.01V11c0 1.66 1.33 3 2.99 3 .22 0 .44-.03.65-.08l1.66 1.66c-.71.33-1.5.52-2.31.52-2.76 0-5.3-2.1-5.3-5.1H5c0 3.41 2.72 6.23 6 6.72V21h2v-3.28c.91-.13 1.77-.45 2.54-.9L19.73 21 21 19.73 4.27 3z',
  videocam: 'M17 10.5V7c0-.55-.45-1-1-1H4c-.55 0-1 .45-1 1v10c0 .55.45 1 1 1h12c.55 0 1-.45 1-1v-3.5l4 4v-11l-4 4z',
  cameraSwitch: 'M16 7h-1l-1-1h-4L9 7H8c-1.1 0-2 .9-2 2v6c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V9c0-1.1-.9-2-2-2zm-4 7c-1.1 0-2-.9-2-2s.9-2 2-2 2 .9 2 2-.9 2-2 2zM8.57.51l4.48 4.48V2.04c4.72.47 8.48 4.23 8.94 8.95h2C23.36 4 17.25-.29 8.57.51zm2.38 20.45c-4.72-.47-8.48-4.23-8.94-8.95H0c.64 6.99 6.75 11.28 15.43 10.48l-4.48-4.48v2.95z',
  videocamOff: 'M21 6.5l-4 4V7c0-.55-.45-1-1-1H9.82L21 17.18V6.5zM3.27 2 2 3.27 4.73 6H4c-.55 0-1 .45-1 1v10c0 .55.45 1 1 1h12c.21 0 .39-.08.54-.18L19.73 21 21 19.73 3.27 2z',
  chat: 'M20 2H4c-1.1 0-1.99.9-1.99 2L2 22l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zM6 9h12v2H6V9zm8 5H6v-2h8v2zm4-6H6V6h12v2z',
  callEnd: 'M12 9c-1.6 0-3.15.25-4.6.72v3.1c0 .39-.23.74-.56.9-.98.49-1.87 1.12-2.66 1.85-.18.18-.43.28-.7.28-.28 0-.53-.11-.71-.29L.29 13.08c-.18-.17-.29-.42-.29-.7 0-.28.11-.53.29-.71C3.34 8.78 7.46 7 12 7s8.66 1.78 11.71 4.67c.18.18.29.43.29.71 0 .28-.11.53-.29.71l-2.48 2.48c-.18.18-.43.29-.71.29-.27 0-.52-.11-.7-.28-.79-.74-1.69-1.36-2.67-1.85-.33-.16-.56-.5-.56-.9v-3.1C15.15 9.25 13.6 9 12 9z',
  send: 'M2.01 21 23 12 2.01 3 2 10l15 2-15 2z',
  agent: 'm19 9 1.25-2.75L23 5l-2.75-1.25L19 1l-1.25 2.75L15 5l2.75 1.25L19 9zm-7.5.5L9 4 6.5 9.5 1 12l5.5 2.5L9 20l2.5-5.5L17 12l-5.5-2.5zM19 15l-1.25 2.75L15 19l2.75 1.25L19 23l1.25-2.75L23 19l-2.75-1.25L19 15z',
} as const;

function Icon({ name, size = 24 }: { name: keyof typeof ICONS; size?: number }) {
  return (
    <svg class="room-icon" viewBox="0 0 24 24" width={size} height={size} aria-hidden="true">
      <path d={ICONS[name]} fill="currentColor" />
    </svg>
  );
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
  /** KanKan's AI room agent: it only listens and writes in the chat. */
  agent?: boolean;
  audio: boolean;
  video: boolean;
  connectionState?: string;
  route?: RoomRoute | null;
}

function Tile({ tile, role, hint, onClick }: { tile: TileModel; role: 'grid' | 'main' | 'thumb' | 'hidden'; hint: string; onClick: () => void }) {
  const connecting = tile.connectionState !== undefined && tile.connectionState !== 'connected';
  const route = !connecting && tile.route ? tile.route : null;
  return (
    <div
      class={`room-tile is-${role}${tile.agent ? ' is-agent' : ''}`}
      data-testid={tile.testId}
      data-peer-id={tile.peerId}
      data-name={tile.name}
      data-agent={tile.agent ? 'true' : undefined}
      data-role={role}
      data-connection-state={tile.connectionState}
      data-route={route ?? undefined}
      data-audio={tile.audio ? 'on' : 'off'}
      data-video={tile.video ? 'on' : 'off'}
      title={hint}
      onClick={onClick}
    >
      <Video stream={tile.stream} muted={tile.self} />
      {tile.agent ? (
        <div class="room-tile-avatar is-agent">
          <span class="room-agent-badge" data-testid="room-call-agent-avatar"><Icon name="agent" size={role === 'thumb' ? 24 : 52} /></span>
        </div>
      ) : !tile.video ? (
        <div class="room-tile-avatar">{tile.name.slice(0, 1).toUpperCase()}</div>
      ) : null}
      <div class="room-tile-label">
        {!tile.audio && !tile.agent ? <span class="room-tile-muted" data-testid="tile-muted"><Icon name="micOff" size={16} /></span> : null}
        <span class="room-tile-name">{tile.self ? `${tile.name} (${t('you')})` : tile.name}</span>
        {connecting ? <span class="room-tile-connecting">{t('connecting')}</span> : null}
        {route ? (
          <span class={`room-route is-${route}`} data-testid="room-call-route" title={t(route === 'relay' ? 'relayHint' : 'directHint')}>
            {t(route)}
          </span>
        ) : null}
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
      agent: p.isAgent,
      audio: p.audioEnabled,
      video: p.videoEnabled,
      connectionState: p.connectionState,
      route: p.route,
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
  }, [s.messages.length, s.messages[s.messages.length - 1]?.text]);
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
          <div
            key={m.id}
            class={`room-chat-msg${m.self ? ' is-self' : ''}${m.partial ? ' is-partial' : ''}`}
            data-testid="room-chat-message"
            data-self={String(m.self)}
            data-partial={m.partial ? 'true' : undefined}
          >
            <div class="room-chat-meta">
              <span class="room-chat-name">{m.name}</span>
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
        <button type="submit" class="room-icon-btn is-primary" data-testid="room-chat-send" title={t('send')} aria-label={t('send')} disabled={!text.trim() || s.status !== 'joined'}>
          <Icon name="send" size={20} />
        </button>
      </form>
    </aside>
  );
}

function CallView({ call, leave }: { call: RoomCall; leave: () => void }) {
  const s = roomCallState.value;
  const [layout, setLayout] = useState<RoomLayout>('grid');
  const [chatOpen, setChatOpen] = useState(false);
  const [seen, setSeen] = useState(0);
  const unread = chatOpen ? 0 : s.messages.filter((m) => !m.self && m.id > seen).length;
  useEffect(() => {
    const last = s.messages[s.messages.length - 1];
    if (chatOpen && last) setSeen(last.id);
  }, [chatOpen, s.messages.length]);
  const issue = s.mediaIssue === 'denied' ? t('mediaDenied') : s.mediaIssue === 'unavailable' ? t('mediaUnavailable') : null;
  const hasAudio = !!s.localStream?.getAudioTracks().length;
  const hasVideo = !!s.localStream?.getVideoTracks().length;
  const agentPresent = s.participants.some((p) => p.isAgent);
  const [inviting, setInviting] = useState(false);
  const [agentError, setAgentError] = useState<RoomAgentErrorCode | null>(null);
  const inviteAgent = async () => {
    setInviting(true);
    setAgentError(null);
    try {
      const error = await call.inviteAgent();
      // The agent's replies and translations arrive in the chat.
      if (error) setAgentError(error);
      else setChatOpen(true);
    } finally {
      setInviting(false);
    }
  };
  return (
    <div class="room-call" data-testid="room-call-window" data-room-id={s.roomId ?? ''} data-status={s.status} data-creator={String(s.isCreator)}>
      <header class="room-call-head">
        <strong class="room-call-title" data-testid="room-call-title">{t('title')} {s.roomId}</strong>
        <span class="bar-fill" />
        <div class="room-layouts" role="group" aria-label={t('layout')}>
          {ROOM_LAYOUTS.map((l) => (
            <button
              key={l}
              type="button"
              class={`room-layout-btn${layout === l ? ' is-on' : ''}`}
              data-testid={`room-layout-${l}`}
              aria-pressed={layout === l}
              aria-label={t(l)}
              title={`${t(l)} — ${t(`${l}Hint` as keyof typeof STRINGS)}`}
              onClick={() => setLayout(l)}
            >
              <Icon name={l} size={20} />
            </button>
          ))}
        </div>
      </header>
      {s.status !== 'joined' ? <div class="room-info">{s.status === 'joining' ? t('connecting') : t('reconnecting')}</div> : null}
      {issue ? <div class="room-note" data-testid="room-call-media-issue">{issue}</div> : null}
      {agentError ? <div class="room-note" role="alert" data-testid="room-call-agent-error">{AGENT_ERRORS[agentError][zh ? 1 : 0]}</div> : null}
      <div class={`room-body${chatOpen ? ' has-chat' : ''}`}>
        <div class="room-main">
          <Stage layout={layout} setLayout={setLayout} />
          {s.participants.length ? null : <div class="room-muted room-waiting" data-testid="room-call-waiting">{t('waiting')}</div>}
        </div>
        {chatOpen ? <Chat call={call} /> : null}
      </div>
      <footer class="room-controls is-call">
        <button
          type="button"
          class={`room-icon-btn${s.audioEnabled ? '' : ' is-off'}`}
          data-testid="room-call-toggle-audio"
          disabled={!hasAudio}
          aria-pressed={!s.audioEnabled}
          title={s.audioEnabled ? t('mute') : t('unmute')}
          aria-label={s.audioEnabled ? t('mute') : t('unmute')}
          onClick={() => call.setAudioEnabled(!s.audioEnabled)}
        >
          <Icon name={s.audioEnabled ? 'mic' : 'micOff'} />
        </button>
        <button
          type="button"
          class={`room-icon-btn${s.videoEnabled ? '' : ' is-off'}`}
          data-testid="room-call-toggle-video"
          disabled={!hasVideo}
          aria-pressed={!s.videoEnabled}
          title={s.videoEnabled ? t('cameraOff') : t('cameraOn')}
          aria-label={s.videoEnabled ? t('cameraOff') : t('cameraOn')}
          onClick={() => call.setVideoEnabled(!s.videoEnabled)}
        >
          <Icon name={s.videoEnabled ? 'videocam' : 'videocamOff'} />
        </button>
        {hasVideo && s.cameraCount > 1 ? (
          <button
            type="button"
            class="room-icon-btn"
            data-testid="room-call-switch-camera"
            title={t('switchCamera')}
            aria-label={t('switchCamera')}
            onClick={() => void call.switchCamera()}
          >
            <Icon name="cameraSwitch" />
          </button>
        ) : null}
        <button
          type="button"
          class={`room-icon-btn${agentPresent ? ' is-primary' : ''}`}
          data-testid="room-call-invite-agent"
          disabled={inviting || agentPresent || s.status !== 'joined'}
          title={agentPresent ? t('agentJoined') : t('inviteAgent')}
          aria-label={t('inviteAgent')}
          onClick={() => void inviteAgent()}
        >
          <Icon name="agent" />
        </button>
        <button
          type="button"
          class={`room-icon-btn${chatOpen ? ' is-primary' : ''}`}
          data-testid="room-chat-toggle"
          aria-pressed={chatOpen}
          title={t('chat')}
          aria-label={t('chat')}
          onClick={() => setChatOpen(!chatOpen)}
        >
          <Icon name="chat" />
          {unread ? <span class="room-badge" data-testid="room-chat-unread">{unread}</span> : null}
        </button>
        <button type="button" class="room-icon-btn is-leave" data-testid="room-call-leave" title={t('leave')} aria-label={t('leave')} onClick={leave}>
          <Icon name="callEnd" />
        </button>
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
      await call.join({ roomId: args.room, token: args.token ?? '', name: args.name ?? displayName() });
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
