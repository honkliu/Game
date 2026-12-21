/**
 * Room calls: anonymous multi-party WebRTC (full mesh) signaled through KanKan's /hub/room.
 *
 * Everyone who joins the same room id (and token) is connected to everyone else. The newcomer
 * sends an offer to every existing member; existing members only answer, so offers never collide.
 * Each peer connection always carries one audio and one video transceiver, so muting or turning
 * the camera off never needs renegotiation.
 *
 * This file has no framework dependencies and is shared with River (ai-browser); keep the two
 * copies identical.
 */
import * as signalR from '@microsoft/signalr';

export const ROOM_ID_PATTERN = /^[a-z0-9]{5,6}$/;
export const ROOM_TOKEN_PATTERN = /^[a-z0-9]{0,4}$/;
/** Google STUN is unreachable from mainland China, so use the coturn on talko (STUN needs no credentials). */
export const DEFAULT_ICE_SERVERS: RTCIceServer[] = [{ urls: 'stun:talko.eastasia.cloudapp.azure.com:3478' }];

const ROOM_ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

export function generateRoomId(length = 6): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => ROOM_ID_ALPHABET[b % ROOM_ID_ALPHABET.length]).join('');
}

/** Lowercases and trims; returns null when the result is not a valid room id. */
export function normalizeRoomId(value: string | null | undefined): string | null {
  const v = (value ?? '').trim().toLowerCase();
  return ROOM_ID_PATTERN.test(v) ? v : null;
}

/** Lowercases and trims; returns null when the result is not a valid token (empty is valid). */
export function normalizeRoomToken(value: string | null | undefined): string | null {
  const v = (value ?? '').trim().toLowerCase();
  return ROOM_TOKEN_PATTERN.test(v) ? v : null;
}

export type RoomCallErrorCode =
  | 'invalid-room'
  | 'invalid-token'
  | 'wrong-token'
  | 'full'
  | 'busy'
  | 'unsupported'
  | 'connection-failed'
  | 'connection-lost';

/** Why inviting the AI room agent failed. */
export type RoomAgentErrorCode = 'agent-unavailable' | 'agent-busy' | 'agent-failed' | 'full';
const AGENT_ERRORS: ReadonlySet<string> = new Set(['agent-unavailable', 'agent-busy', 'agent-failed', 'full']);

export class RoomCallError extends Error {
  constructor(public readonly code: RoomCallErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'RoomCallError';
  }
}

export type MediaIssue = 'denied' | 'unavailable' | null;

export interface RoomParticipant {
  id: string;
  name: string;
  isCreator: boolean;
  /** KanKan's AI room agent: it listens and posts to the chat, but sends no media. */
  isAgent: boolean;
  stream: MediaStream;
  connectionState: RTCPeerConnectionState | 'new';
  /** How the connected media flows; `null` until known. */
  route: RoomRoute | null;
  audioEnabled: boolean;
  videoEnabled: boolean;
}

/** Media goes straight between the two browsers, or through the TURN relay. */
export type RoomRoute = 'direct' | 'relay';

/** The route of a peer connection's selected candidate pair; `null` while none is selected. */
export async function connectionRoute(pc: RTCPeerConnection): Promise<RoomRoute | null> {
  if (typeof pc.getStats !== 'function') return null;
  const stats = await pc.getStats();
  let pair: { localCandidateId?: string; remoteCandidateId?: string } | undefined;
  stats.forEach((s) => {
    if (s.type === 'transport' && s.selectedCandidatePairId) pair = stats.get(s.selectedCandidatePairId);
  });
  // Browsers without the transport stat mark the pair in use as nominated and succeeded.
  if (!pair) {
    stats.forEach((s) => {
      if (!pair && s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') pair = s;
    });
  }
  const local = pair?.localCandidateId ? stats.get(pair.localCandidateId) : undefined;
  const remote = pair?.remoteCandidateId ? stats.get(pair.remoteCandidateId) : undefined;
  if (!local || !remote) return null;
  return local.candidateType === 'relay' || remote.candidateType === 'relay' ? 'relay' : 'direct';
}

export interface RoomCallSnapshot {
  status: 'idle' | 'joining' | 'joined' | 'reconnecting';
  roomId: string | null;
  token: string;
  selfId: string | null;
  selfName: string;
  isCreator: boolean;
  localStream: MediaStream | null;
  audioEnabled: boolean;
  videoEnabled: boolean;
  /** How many cameras this device has; switching is offered when there is more than one. */
  cameraCount: number;
  /** Which way the camera in use faces, when the device says ('user' is the front camera). */
  facingMode: 'user' | 'environment' | null;
  /** Set when the camera/microphone could not be opened; the call continues receive-only. */
  mediaIssue: MediaIssue;
  participants: RoomParticipant[];
  /** Text sent during this call, oldest first. Never stored; gone when the call ends. */
  messages: RoomChatMessage[];
  /** Why the last call ended unexpectedly. */
  endedReason: RoomCallErrorCode | null;
}

export interface RoomChatMessage {
  id: number;
  fromId: string | null;
  name: string;
  text: string;
  at: number;
  self: boolean;
  /** A live message: later messages from the same sender with this key rewrite it in place. */
  key?: string;
  /** Still being written (e.g. a translation while the person is speaking). */
  partial?: boolean;
}

export const MAX_CHAT_TEXT = 2000;
const MAX_CHAT_MESSAGES = 200;
const LEAVE_TIMEOUT_MS = 1000;

/** How a call shows its participants: all equal, one large with the rest small, or one only. */
export type RoomLayout = 'grid' | 'speaker' | 'solo';
export const ROOM_LAYOUTS: readonly RoomLayout[] = ['grid', 'speaker', 'solo'];
/** Tile key of the local participant in layout decisions. */
export const SELF_TILE = 'self';

/** The tile shown large: the pinned one while it is still there, else the first other participant, else yourself. */
export function mainTile(peerIds: readonly string[], pinned: string | null): string {
  if (pinned && (pinned === SELF_TILE || peerIds.includes(pinned))) return pinned;
  return peerIds[0] ?? SELF_TILE;
}

/** Shape of a tile in the equal layout (a camera picture is shown whole inside it). */
export const TILE_ASPECT = 4 / 3;

export interface GridFit {
  cols: number;
  rows: number;
  tileWidth: number;
  tileHeight: number;
}

/** The column count that shows `count` equal tiles as large as possible in a `width`×`height` box. */
export function fitGrid(count: number, width: number, height: number, gap = 8, aspect = TILE_ASPECT): GridFit {
  const n = Math.max(1, Math.floor(count));
  let best: GridFit = { cols: 1, rows: n, tileWidth: 0, tileHeight: 0 };
  for (let cols = 1; cols <= n; cols++) {
    const rows = Math.ceil(n / cols);
    const tileWidth = Math.floor(Math.min((width - gap * (cols - 1)) / cols, ((height - gap * (rows - 1)) / rows) * aspect));
    if (tileWidth > best.tileWidth) best = { cols, rows, tileWidth, tileHeight: Math.floor(tileWidth / aspect) };
  }
  return best;
}

export interface RoomCallOptions {
  /** Absolute or same-origin URL of the hub, e.g. "/hub/room" or "https://host/hub/room". */
  hubUrl: string;
  iceServers?: RTCIceServer[];
  /** Connect with WebSockets only and skip the negotiate request (no CORS needed). */
  skipNegotiation?: boolean;
}

export interface JoinRoomOptions {
  roomId: string;
  token?: string;
  name: string;
  audio?: boolean;
  video?: boolean;
}

interface JoinResult {
  ok: boolean;
  error: string | null;
  roomId: string;
  selfId: string | null;
  isCreator: boolean;
  peers: Array<{ id: string; name: string; isCreator: boolean; isAgent?: boolean }>;
  /** TURN relays with this member's time-limited credentials. Absent on servers without TURN. */
  iceServers?: RTCIceServer[] | null;
}

type SignalPayload =
  | { type: 'offer' | 'answer'; sdp: string }
  | { type: 'ice'; candidate: RTCIceCandidateInit }
  | { type: 'media'; audio: boolean; video: boolean };

interface PeerEntry {
  info: RoomParticipant;
  pc: RTCPeerConnection | null;
  chat: RTCDataChannel | null;
  initiator: boolean;
  pendingCandidates: RTCIceCandidateInit[];
  queue: Promise<void>;
}

const JOIN_ERRORS: ReadonlySet<string> = new Set(['invalid-room', 'invalid-token', 'wrong-token', 'full']);

export const initialSnapshot: RoomCallSnapshot = {
  status: 'idle',
  roomId: null,
  token: '',
  selfId: null,
  selfName: '',
  isCreator: false,
  localStream: null,
  audioEnabled: true,
  videoEnabled: true,
  cameraCount: 0,
  facingMode: null,
  mediaIssue: null,
  participants: [],
  messages: [],
  endedReason: null,
};

export class RoomCall {
  private readonly hubUrl: string;
  private readonly iceServers: RTCIceServer[];
  private serverIceServers: RTCIceServer[] = [];
  private readonly skipNegotiation: boolean;
  private readonly listeners = new Set<() => void>();
  private readonly peers = new Map<string, PeerEntry>();
  private hub: signalR.HubConnection | null = null;
  private snapshot: RoomCallSnapshot = initialSnapshot;
  private joinArgs: { roomId: string; token: string; name: string } | null = null;
  /** Bumped on every join/leave so stale async work can tell it has been superseded. */
  private generation = 0;
  private messageSeq = 0;
  private switchingCamera = false;
  private readonly onDeviceChange = () => void this.countCameras();

  constructor(options: RoomCallOptions) {
    this.hubUrl = options.hubUrl;
    this.iceServers = options.iceServers ?? DEFAULT_ICE_SERVERS;
    this.skipNegotiation = options.skipNegotiation ?? false;
  }

  static isSupported(): boolean {
    return typeof RTCPeerConnection !== 'undefined';
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): RoomCallSnapshot => this.snapshot;

  async join(options: JoinRoomOptions): Promise<void> {
    if (!RoomCall.isSupported()) throw new RoomCallError('unsupported', 'WebRTC is not available');
    if (this.snapshot.status !== 'idle') throw new RoomCallError('busy', 'Already in a room');

    const roomId = normalizeRoomId(options.roomId);
    if (!roomId) throw new RoomCallError('invalid-room');
    const token = normalizeRoomToken(options.token);
    if (token === null) throw new RoomCallError('invalid-token');

    const generation = ++this.generation;
    this.joinArgs = { roomId, token, name: options.name };
    this.update({ ...initialSnapshot, status: 'joining', roomId, token, selfName: options.name });

    try {
      const { stream, issue } = await openLocalMedia(options.audio ?? true, options.video ?? true);
      if (generation !== this.generation) {
        stopStream(stream);
        return;
      }
      this.update({
        localStream: stream,
        mediaIssue: issue,
        audioEnabled: !!stream?.getAudioTracks().length,
        videoEnabled: !!stream?.getVideoTracks().length,
        facingMode: facingOf(stream?.getVideoTracks()[0]),
      });
      navigator.mediaDevices?.addEventListener?.('devicechange', this.onDeviceChange);
      await this.countCameras();

      await this.connectHub();
      if (generation !== this.generation) return;
      await this.joinRoom();
    } catch (error) {
      if (generation === this.generation) await this.teardown(null);
      throw error instanceof RoomCallError ? error : new RoomCallError('connection-failed', String(error));
    }
  }

  async leave(): Promise<void> {
    if (this.snapshot.status === 'idle') return;
    // Closing the connection is enough: the server removes us and tells the others.
    await this.teardown(null);
  }

  /**
   * Asks the server to bring its AI room agent into this room. Resolves once the agent has joined
   * (it then connects to us like any newcomer); returns an error code if it could not come.
   */
  async inviteAgent(): Promise<RoomAgentErrorCode | null> {
    const hub = this.hub;
    if (!hub || this.snapshot.status !== 'joined') return 'agent-failed';
    try {
      const error = await hub.invoke<string | null>('InviteAgent');
      if (!error) return null;
      return (AGENT_ERRORS.has(error) ? error : 'agent-failed') as RoomAgentErrorCode;
    } catch {
      return 'agent-failed';
    }
  }

  setAudioEnabled(enabled: boolean): void {
    this.setTrackEnabled('audio', enabled);
  }

  setVideoEnabled(enabled: boolean): void {
    this.setTrackEnabled('video', enabled);
  }

  /**
   * Move to the next camera: front ↔ back on a phone, else the next camera in the list.
   * The new picture replaces the old one on every connection; no renegotiation is needed.
   * Returns false when there is no other camera or it could not be opened.
   */
  async switchCamera(): Promise<boolean> {
    const stream = this.snapshot.localStream;
    const old = stream?.getVideoTracks()[0];
    if (!stream || !old || this.switchingCamera || this.snapshot.cameraCount < 2) return false;
    this.switchingCamera = true;
    const generation = this.generation;
    const oldId = old.getSettings().deviceId;
    const facing = facingOf(old);
    try {
      const cameras = await listCameras();
      const next = cameras[(cameras.findIndex((c) => c.deviceId === oldId) + 1) % cameras.length];
      const attempts: MediaTrackConstraints[] = [];
      if (facing) attempts.push({ facingMode: { exact: facing === 'user' ? 'environment' : 'user' } });
      if (next?.deviceId && next.deviceId !== oldId) attempts.push({ deviceId: { exact: next.deviceId } });
      // Many phones cannot open two cameras at once, so let go of the current one first.
      old.stop();
      let track: MediaStreamTrack | null = null;
      for (const video of attempts) {
        track = await navigator.mediaDevices
          .getUserMedia({ audio: false, video })
          .then((s) => s.getVideoTracks()[0] ?? null)
          .catch(() => null);
        if (track && track.getSettings().deviceId !== oldId) break;
        track?.stop();
        track = null;
      }
      const switched = !!track;
      if (!track) {
        // Fall back to the camera we had.
        track = await navigator.mediaDevices
          .getUserMedia({ audio: false, video: oldId ? { deviceId: { exact: oldId } } : true })
          .then((s) => s.getVideoTracks()[0] ?? null)
          .catch(() => null);
      }
      if (generation !== this.generation || this.snapshot.localStream !== stream) {
        track?.stop();
        return false;
      }
      if (track) track.enabled = this.snapshot.videoEnabled;
      const tracks = [...stream.getAudioTracks(), ...(track ? [track] : [])];
      this.update({ localStream: new MediaStream(tracks), facingMode: facingOf(track ?? undefined), ...(track ? {} : { videoEnabled: false }) });
      for (const entry of this.peers.values()) if (entry.pc) this.attachLocalTracks(entry.pc);
      if (!track) for (const id of this.peers.keys()) void this.sendMediaState(id);
      return switched;
    } finally {
      this.switchingCamera = false;
    }
  }

  private async countCameras() {
    const generation = this.generation;
    const cameraCount = (await listCameras()).length;
    if (generation === this.generation && this.snapshot.status !== 'idle') this.update({ cameraCount });
  }

  /**
   * Send a text message to everyone in the call, straight over each peer connection.
   * Returns false when there was nothing to send or nobody to send it to yet.
   */
  sendMessage(text: string): boolean {
    const body = text.trim().slice(0, MAX_CHAT_TEXT);
    if (!body || this.snapshot.status !== 'joined') return false;
    const wire = JSON.stringify({ type: 'chat', text: body });
    let sent = false;
    for (const entry of this.peers.values()) {
      if (entry.chat?.readyState !== 'open') continue;
      try {
        entry.chat.send(wire);
        sent = true;
      } catch (error) {
        console.warn('[roomCall] chat send failed', entry.info.id, error);
      }
    }
    if (sent) this.addMessage(this.snapshot.selfId, this.snapshot.selfName, body, true);
    return sent;
  }

  private addMessage(fromId: string | null, name: string, text: string, self: boolean, live?: { key: string; partial: boolean }) {
    if (live) {
      const messages = this.snapshot.messages;
      const index = messages.findIndex((m) => m.key === live.key && m.fromId === fromId);
      const current = messages[index];
      if (current) {
        const updated = { ...current, text, partial: live.partial };
        this.update({ messages: [...messages.slice(0, index), updated, ...messages.slice(index + 1)] });
        return;
      }
    }
    const message: RoomChatMessage = { id: ++this.messageSeq, fromId, name, text, at: Date.now(), self, ...(live && { key: live.key, partial: live.partial }) };
    this.update({ messages: [...this.snapshot.messages, message].slice(-MAX_CHAT_MESSAGES) });
  }

  private setTrackEnabled(kind: 'audio' | 'video', enabled: boolean) {
    const tracks = kind === 'audio' ? this.snapshot.localStream?.getAudioTracks() : this.snapshot.localStream?.getVideoTracks();
    if (!tracks?.length) return;
    tracks.forEach((t) => (t.enabled = enabled));
    this.update(kind === 'audio' ? { audioEnabled: enabled } : { videoEnabled: enabled });
    for (const id of this.peers.keys()) void this.sendMediaState(id);
  }

  private async connectHub(): Promise<void> {
    const builder = new signalR.HubConnectionBuilder()
      .withUrl(
        this.hubUrl,
        this.skipNegotiation ? { skipNegotiation: true, transport: signalR.HttpTransportType.WebSockets } : {},
      )
      .withAutomaticReconnect([0, 1000, 2000, 5000, 10000])
      .configureLogging(signalR.LogLevel.Warning);
    const hub = builder.build();

    hub.on('PeerJoined', (peer: { id: string; name: string; isCreator: boolean; isAgent?: boolean }) => {
      if (hub !== this.hub) return;
      this.ensurePeer(peer.id, peer.name, peer.isCreator, !!peer.isAgent, false);
    });
    hub.on('PeerLeft', (peerId: string) => {
      if (hub !== this.hub) return;
      this.removePeer(peerId);
    });
    hub.on('Signal', (fromId: string, payload: SignalPayload) => {
      if (hub !== this.hub) return;
      this.enqueue(fromId, () => this.handleSignal(fromId, payload));
    });
    hub.onreconnecting(() => {
      if (hub !== this.hub) return;
      // The server dropped our membership with the old connection; peers have closed their side.
      this.closeAllPeers();
      this.update({ status: 'reconnecting', selfId: null });
    });
    hub.onreconnected(() => {
      if (hub !== this.hub) return;
      void this.joinRoom().catch((error) => {
        if (hub !== this.hub) return;
        void this.teardown(error instanceof RoomCallError ? error.code : 'connection-lost');
      });
    });
    hub.onclose(() => {
      if (hub !== this.hub) return;
      void this.teardown('connection-lost');
    });

    this.hub = hub;
    await hub.start();
  }

  private async joinRoom(): Promise<void> {
    const hub = this.hub;
    const args = this.joinArgs;
    if (!hub || !args) return;

    const result = await hub.invoke<JoinResult>('Join', args.roomId, args.token, args.name);
    if (hub !== this.hub) return;
    if (!result.ok) {
      const code = (result.error && JOIN_ERRORS.has(result.error) ? result.error : 'connection-failed') as RoomCallErrorCode;
      throw new RoomCallError(code);
    }

    this.serverIceServers = result.iceServers ?? [];
    this.update({ status: 'joined', roomId: result.roomId, selfId: result.selfId, isCreator: result.isCreator });
    for (const peer of result.peers) {
      this.ensurePeer(peer.id, peer.name, peer.isCreator, !!peer.isAgent, true);
      this.enqueue(peer.id, () => this.sendOffer(peer.id, false));
    }
  }

  private ensurePeer(id: string, name: string, isCreator: boolean, isAgent: boolean, initiator: boolean): PeerEntry {
    let entry = this.peers.get(id);
    if (!entry) {
      entry = {
        info: {
          id,
          name,
          isCreator,
          isAgent,
          stream: new MediaStream(),
          connectionState: 'new',
          route: null,
          audioEnabled: true,
          videoEnabled: true,
        },
        pc: null,
        chat: null,
        initiator,
        pendingCandidates: [],
        queue: Promise.resolve(),
      };
      this.peers.set(id, entry);
      this.emitParticipants();
    }
    return entry;
  }

  /** Signal handling for one peer is async and must run in arrival order. */
  private enqueue(peerId: string, task: () => Promise<void>) {
    const entry = this.peers.get(peerId);
    if (!entry) return;
    const generation = this.generation;
    entry.queue = entry.queue
      .then(() => (generation === this.generation && this.peers.get(peerId) === entry ? task() : undefined))
      .catch((error) => console.warn('[roomCall] signaling step failed', peerId, error));
  }

  private createPeerConnection(entry: PeerEntry): RTCPeerConnection {
    const pc = new RTCPeerConnection({ iceServers: [...this.iceServers, ...this.serverIceServers] });
    const peerId = entry.info.id;

    pc.onicecandidate = (event) => {
      if (event.candidate) void this.relay(peerId, { type: 'ice', candidate: event.candidate.toJSON() });
    };
    pc.ontrack = (event) => {
      const stream = entry.info.stream;
      stream.getTracks().filter((t) => t.kind === event.track.kind).forEach((t) => stream.removeTrack(t));
      stream.addTrack(event.track);
      // A fresh stream object lets renderers notice the change.
      entry.info = { ...entry.info, stream: new MediaStream(stream.getTracks()) };
      this.emitParticipants();
    };
    pc.onconnectionstatechange = () => {
      if (this.peers.get(peerId) !== entry || entry.pc !== pc) return;
      entry.info = { ...entry.info, connectionState: pc.connectionState, route: null };
      this.emitParticipants();
      if (pc.connectionState === 'connected') {
        void connectionRoute(pc)
          .then((route) => {
            if (!route || this.peers.get(peerId) !== entry || entry.pc !== pc || pc.connectionState !== 'connected') return;
            entry.info = { ...entry.info, route };
            this.emitParticipants();
          })
          .catch(() => undefined);
      }
      if (pc.connectionState === 'failed' && entry.initiator) {
        this.enqueue(peerId, () => this.sendOffer(peerId, true));
      }
    };

    entry.pc = pc;
    // Both sides create the same pre-agreed channel, so it needs no extra signaling.
    const chat = pc.createDataChannel('chat', { negotiated: true, id: 0 });
    chat.onmessage = (event) => {
      if (this.peers.get(peerId) !== entry || entry.chat !== chat || typeof event.data !== 'string') return;
      if (event.data.length > MAX_CHAT_TEXT * 8) return;
      let data: unknown;
      try {
        data = JSON.parse(event.data);
      } catch {
        return;
      }
      const message = data as { type?: unknown; text?: unknown; key?: unknown; partial?: unknown };
      if (message?.type !== 'chat' || typeof message.text !== 'string') return;
      const text = message.text.trim().slice(0, MAX_CHAT_TEXT);
      const live = typeof message.key === 'string' && message.key.length <= 200 ? { key: message.key, partial: message.partial === true } : undefined;
      if (text) this.addMessage(peerId, entry.info.name, text, false, live);
    };
    entry.chat = chat;
    return pc;
  }

  private attachLocalTracks(pc: RTCPeerConnection) {
    const stream = this.snapshot.localStream;
    for (const kind of ['audio', 'video'] as const) {
      const track = (kind === 'audio' ? stream?.getAudioTracks() : stream?.getVideoTracks())?.[0] ?? null;
      let transceiver = pc
        .getTransceivers()
        .find((t) => (t.receiver.track?.kind ?? t.sender.track?.kind) === kind && t.direction !== 'stopped');
      if (!transceiver) transceiver = pc.addTransceiver(kind, { direction: 'sendrecv' });
      transceiver.direction = 'sendrecv';
      if (transceiver.sender.track !== track) void transceiver.sender.replaceTrack(track);
    }
  }

  private async sendOffer(peerId: string, iceRestart: boolean) {
    const entry = this.peers.get(peerId);
    if (!entry) return;
    const pc = entry.pc ?? this.createPeerConnection(entry);
    this.attachLocalTracks(pc);
    const offer = await pc.createOffer(iceRestart ? { iceRestart: true } : undefined);
    await pc.setLocalDescription(offer);
    await this.relay(peerId, { type: 'offer', sdp: pc.localDescription?.sdp ?? offer.sdp ?? '' });
    await this.sendMediaState(peerId);
  }

  private async handleSignal(fromId: string, payload: SignalPayload) {
    const entry = this.peers.get(fromId);
    if (!entry || !payload || typeof payload !== 'object') return;

    switch (payload.type) {
      case 'offer': {
        const pc = entry.pc ?? this.createPeerConnection(entry);
        await pc.setRemoteDescription({ type: 'offer', sdp: payload.sdp });
        this.attachLocalTracks(pc);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        await this.relay(fromId, { type: 'answer', sdp: pc.localDescription?.sdp ?? answer.sdp ?? '' });
        await this.flushCandidates(entry);
        await this.sendMediaState(fromId);
        break;
      }
      case 'answer': {
        if (!entry.pc || entry.pc.signalingState !== 'have-local-offer') return;
        await entry.pc.setRemoteDescription({ type: 'answer', sdp: payload.sdp });
        await this.flushCandidates(entry);
        break;
      }
      case 'ice': {
        if (entry.pc?.remoteDescription) {
          await entry.pc.addIceCandidate(payload.candidate).catch(() => undefined);
        } else {
          entry.pendingCandidates.push(payload.candidate);
        }
        break;
      }
      case 'media': {
        entry.info = { ...entry.info, audioEnabled: !!payload.audio, videoEnabled: !!payload.video };
        this.emitParticipants();
        break;
      }
    }
  }

  private async flushCandidates(entry: PeerEntry) {
    const pc = entry.pc;
    if (!pc) return;
    const pending = entry.pendingCandidates.splice(0);
    for (const candidate of pending) await pc.addIceCandidate(candidate).catch(() => undefined);
  }

  private sendMediaState(peerId: string) {
    const stream = this.snapshot.localStream;
    return this.relay(peerId, {
      type: 'media',
      audio: !!stream?.getAudioTracks().length && this.snapshot.audioEnabled,
      video: !!stream?.getVideoTracks().length && this.snapshot.videoEnabled,
    });
  }

  private async relay(peerId: string, payload: SignalPayload) {
    const hub = this.hub;
    if (!hub || hub.state !== signalR.HubConnectionState.Connected) return;
    try {
      await hub.invoke('Relay', peerId, payload);
    } catch (error) {
      console.warn('[roomCall] relay failed', error);
    }
  }

  private removePeer(peerId: string) {
    const entry = this.peers.get(peerId);
    if (!entry) return;
    this.peers.delete(peerId);
    entry.chat?.close();
    entry.pc?.close();
    entry.info.stream.getTracks().forEach((t) => t.stop());
    this.emitParticipants();
  }

  private closeAllPeers() {
    for (const id of Array.from(this.peers.keys())) this.removePeer(id);
  }

  private async teardown(reason: RoomCallErrorCode | null): Promise<void> {
    this.generation++;
    const hub = this.hub;
    this.hub = null;
    this.joinArgs = null;
    this.closeAllPeers();
    stopStream(this.snapshot.localStream);
    navigator.mediaDevices?.removeEventListener?.('devicechange', this.onDeviceChange);
    this.update({ ...initialSnapshot, endedReason: reason });
    if (!hub) return;
    // Say goodbye explicitly so the others drop us at once, whatever happens to the socket.
    if (hub.state === signalR.HubConnectionState.Connected) {
      await Promise.race([hub.invoke('Leave').catch(() => undefined), new Promise((r) => setTimeout(r, LEAVE_TIMEOUT_MS))]);
    }
    await hub.stop().catch(() => undefined);
  }

  private emitParticipants() {
    this.update({ participants: Array.from(this.peers.values(), (p) => p.info) });
  }

  private update(patch: Partial<RoomCallSnapshot>) {
    this.snapshot = { ...this.snapshot, ...patch };
    this.listeners.forEach((listener) => listener());
  }
}

async function openLocalMedia(audio: boolean, video: boolean): Promise<{ stream: MediaStream | null; issue: MediaIssue }> {
  if (!navigator.mediaDevices?.getUserMedia || (!audio && !video)) {
    return { stream: null, issue: audio || video ? 'unavailable' : null };
  }
  const attempts: MediaStreamConstraints[] = [];
  if (audio && video) attempts.push({ audio: true, video: true });
  if (audio) attempts.push({ audio: true, video: false });
  if (video) attempts.push({ audio: false, video: true });

  let issue: MediaIssue = 'unavailable';
  for (const constraints of attempts) {
    try {
      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      const missing = (audio && !stream.getAudioTracks().length) || (video && !stream.getVideoTracks().length);
      return { stream, issue: missing ? 'unavailable' : null };
    } catch (error) {
      const name = (error as DOMException)?.name;
      if (name === 'NotAllowedError' || name === 'SecurityError') {
        // A denied permission will not be granted by asking again with fewer devices.
        return { stream: null, issue: 'denied' };
      }
      issue = 'unavailable';
    }
  }
  return { stream: null, issue };
}

function stopStream(stream: MediaStream | null | undefined) {
  stream?.getTracks().forEach((t) => t.stop());
}

async function listCameras(): Promise<MediaDeviceInfo[]> {
  try {
    return (await navigator.mediaDevices?.enumerateDevices?.() ?? []).filter((d) => d.kind === 'videoinput');
  } catch {
    return [];
  }
}

function facingOf(track: MediaStreamTrack | undefined): 'user' | 'environment' | null {
  const facing = track?.getSettings?.().facingMode;
  return facing === 'user' || facing === 'environment' ? facing : null;
}
