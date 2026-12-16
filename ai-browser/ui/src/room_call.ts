import { signal } from '@preact/signals';
import { RoomCall, initialSnapshot, normalizeRoomId, normalizeRoomToken, type RoomCallSnapshot } from './lib/roomCall';

/** Matches `settings::DEFAULT_ROOM_SERVER`; the shell passes the configured one in the page URL. */
export const DEFAULT_ROOM_SERVER = 'https://talko.eastasia.cloudapp.azure.com';

export const roomHubUrl = (server: string) => `${server.trim().replace(/\/+$/, '')}/hub/room`;

export interface RoomPageArgs {
  server: string;
  room: string | null;
  token: string | null;
  /** The name typed in the toolbar; `null` when none, so the page makes one up. */
  name: string | null;
}

/** `#server=<encoded>&room=<id>&token=<t>[&name=<encoded>]`, as built by the shell (`room::asset_url`). */
export function readRoomHash(hash: string): RoomPageArgs {
  const params = new URLSearchParams(hash.replace(/^#/, ''));
  return {
    server: params.get('server') || DEFAULT_ROOM_SERVER,
    room: normalizeRoomId(params.get('room')),
    token: normalizeRoomToken(params.get('token') ?? ''),
    name: params.get('name')?.trim().slice(0, 40) || null,
  };
}

export const roomCallState = signal<RoomCallSnapshot>(initialSnapshot);

let call: RoomCall | null = null;

/** The one call of this page (a call page shows exactly one room). */
export function roomCall(server = DEFAULT_ROOM_SERVER): RoomCall {
  if (!call) {
    // River's pages are cross-origin to the server: WebSockets without negotiation needs no CORS.
    const current = new RoomCall({ hubUrl: roomHubUrl(server), skipNegotiation: true });
    current.subscribe(() => { roomCallState.value = current.getSnapshot(); });
    call = current;
    roomCallState.value = current.getSnapshot();
  }
  return call;
}

/** Tests only. */
export function resetRoomCall() {
  call = null;
  roomCallState.value = initialSnapshot;
}

/** Tell the shell the call is over, so it puts back what the call replaced. */
export function notifyLeft() {
  (window as unknown as { ipc?: { postMessage(s: string): void } }).ipc?.postMessage(JSON.stringify({ room_call: 'left' }));
}
