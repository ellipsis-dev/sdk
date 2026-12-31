// The session stream WebSocket client (server -> client, one
// JSON frame per message):
//
//   session:    { type, session }         — the whole session: first frame, then resent on change
//   records:    { type, records }         — OTLP LogsData entries, by ellipsis.feed.seq
//   checkpoint: { type, status, through_seq } — idle or closed, every entry through through_seq sent
//   delta:      { type, message_id, kind, text?, output_tokens? }
//   heartbeat:  { type, ts }
//   error:      { type, message }         — curated copy; close 1011 follows
//
// Delivery classes: records is cursored append-only — the ONE resume cursor
// (`after_seq` = the highest `ellipsis.feed.seq` seen in records frames;
// session and checkpoint frames NEVER advance it). Positions are decimal
// strings on the wire and bigints here, since they can pass 2^53. session is
// a last-writer-wins snapshot; checkpoint is resent whenever it changes;
// delta/heartbeat are fire-and-forget; error is terminal. The server closes
// with 1000 after the `closed` checkpoint. Unknown frame types (and unknown
// events, attributes, and delta kinds) MUST be ignored.
//
// Transport is injected (`openSocket`), so the same reconnect/resume machinery
// serves every door: a browser opens the ticket-authed dashboard socket, a
// terminal or server opens the bearer-authed socket.

import { feedSeq, logRecords } from '../otlp';
import type { Session, StreamFrame } from '../types';

export type { StreamFrame };

// Close codes.
export const WS_CLOSE_NORMAL = 1000;
export const WS_CLOSE_GOING_AWAY = 1001;
export const WS_CLOSE_AUTH_FAILED = 1008;
export const WS_CLOSE_SERVER_ERROR = 1011;
export const WS_CLOSE_OVER_CAPACITY = 1013;

// The display word for a session: its status (queued, preparing, running,
// idle, or closed). Shared by every frame consumer so the stream and a REST
// poll can never disagree about the word.
export function sessionStatusWord(session: Session): string {
  return session.status;
}

// How streamSession() finished. `done` means the session closed and the
// server closed the socket normally after the `closed` checkpoint (`session`
// is the last session frame);
// `error` is the server's terminal error frame; `aborted` means the caller
// cancelled via the AbortSignal.
export type StreamOutcome =
  | { type: 'done'; session: Session }
  | { type: 'error'; message: string }
  | { type: 'aborted' };

// Thrown when streaming isn't usable (the endpoint is missing or reconnects
// are exhausted).
export class StreamUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StreamUnavailableError';
  }
}

// Thrown when the server rejects the credential for this session.
export class StreamAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StreamAuthError';
  }
}

// Minimal socket surface streamSession() depends on, so any WebSocket
// implementation (browser, `ws`, Bun) adapts in a few lines and tests can
// drive the reconnect/resume logic without a real server.
export interface StreamSocket {
  onOpen(cb: () => void): void;
  onMessage(cb: (data: string) => void): void;
  onClose(cb: (code: number) => void): void;
  onError(cb: (err: Error) => void): void;
  close(): void;
}

// The injected transport: open one socket for this session, resuming after
// `afterSeq`. `query` is the prebuilt handshake query string (`after_seq=N`,
// empty on a first connect) — append it to whatever URL the door uses (plus
// door-specific auth: a `?ticket=`, a bearer header). May be async (the
// dashboard door fetches a short-lived ticket per connection).
export type OpenSocket = (args: {
  sessionId: string;
  afterSeq: bigint;
  query: string;
}) => StreamSocket | Promise<StreamSocket>;

// Adapt a standard WebSocket (a browser's, or the global one in Node 22+,
// Bun, and Deno) to the injected socket surface.
export function adaptWebSocket(ws: WebSocket): StreamSocket {
  return {
    onOpen: (cb) => ws.addEventListener('open', cb),
    onMessage: (cb) =>
      ws.addEventListener('message', (event) => cb(String(event.data))),
    onClose: (cb) => ws.addEventListener('close', (event) => cb(event.code)),
    onError: (cb) =>
      ws.addEventListener('error', () => cb(new Error('socket error'))),
    close: () => ws.close(),
  };
}

// The handshake query: after_seq is omitted at 0 (full replay).
export function streamQuery(afterSeq: bigint | string | number): string {
  const position = BigInt(afterSeq);
  return position > 0n ? `after_seq=${position}` : '';
}

// Server heartbeat cadence is 20s; if we hear nothing for ~2x that the socket
// is presumed dead and we reconnect (the protocol's own liveness rule).
const HEARTBEAT_TIMEOUT_MS = 45_000;
const DEFAULT_MAX_RECONNECTS = 5;

// ----------------------------- pure helpers --------------------------------

export type CloseKind = 'normal' | 'auth' | 'retry';

export function classifyCloseCode(code: number): CloseKind {
  switch (code) {
    case WS_CLOSE_NORMAL:
      return 'normal';
    case WS_CLOSE_AUTH_FAILED:
    case 4401: // dashboard ticket door: bad/expired ticket
    case 4403: // dashboard ticket door: not this customer's session
      return 'auth';
    default:
      // 1011 server error, 1013 over capacity, 1006 abnormal, etc.
      return 'retry';
  }
}

// Exponential backoff, capped. Deterministic (no jitter) so it's easy to test.
export function nextReconnectDelayMs(attempt: number): number {
  const base = 500;
  const max = 8_000;
  return Math.min(max, base * 2 ** Math.max(0, attempt - 1));
}

export interface ReconnectDecision {
  action: 'reconnect' | 'give-up' | 'fail-auth';
  delayMs?: number;
}

// Decide what to do after a connection ends without a terminal frame. Pure, so
// the reconnect/resume policy is unit-tested directly. `attempt`
// counts CONSECUTIVE failed connections — the caller resets it once a
// connection delivers a frame, so a long-lived stream that hiccups every few
// hours never exhausts its budget.
export function decideReconnect(params: {
  closeKind?: CloseKind;
  everReceivedFrame: boolean;
  attempt: number;
  maxReconnects: number;
}): ReconnectDecision {
  const { closeKind, everReceivedFrame, attempt, maxReconnects } = params;
  if (closeKind === 'auth') return { action: 'fail-auth' };
  // Retryable: a transport error, an abnormal close, or a normal close that
  // arrived before the session closed. Be persistent once we've seen the server
  // actually stream (it clearly supports it); bail out fast otherwise so a
  // backend without the endpoint fails promptly.
  const cap = everReceivedFrame ? maxReconnects : Math.min(2, maxReconnects);
  if (attempt >= cap) return { action: 'give-up' };
  return { action: 'reconnect', delayMs: nextReconnectDelayMs(attempt) };
}

// ------------------------------ connection ---------------------------------

type ConnResult =
  | { kind: 'frameError'; message: string }
  | { kind: 'closed'; code: number }
  | { kind: 'error'; err: Error }
  | { kind: 'aborted' };

// One WebSocket connection. Resolves when the stream reaches a terminal frame,
// the socket closes/errors, the heartbeat lapses, or the signal aborts.
function connectOnce(
  sock: StreamSocket,
  emit: (frame: StreamFrame) => void,
  signal?: AbortSignal
): Promise<ConnResult> {
  return new Promise((resolve) => {
    let settled = false;
    let heartbeat: ReturnType<typeof setTimeout> | undefined;

    const finish = (result: ConnResult) => {
      if (settled) return;
      settled = true;
      if (heartbeat) clearTimeout(heartbeat);
      if (signal) signal.removeEventListener('abort', onAbort);
      sock.close();
      resolve(result);
    };
    const onAbort = () => finish({ kind: 'aborted' });
    const bumpHeartbeat = () => {
      if (heartbeat) clearTimeout(heartbeat);
      heartbeat = setTimeout(
        () => finish({ kind: 'error', err: new Error('heartbeat timeout') }),
        HEARTBEAT_TIMEOUT_MS
      );
    };

    if (signal) {
      if (signal.aborted) {
        finish({ kind: 'aborted' });
        return;
      }
      signal.addEventListener('abort', onAbort);
    }

    sock.onOpen(() => {
      if (!settled) bumpHeartbeat();
    });
    sock.onMessage((data) => {
      if (settled) return;
      bumpHeartbeat();
      let frame: StreamFrame;
      try {
        frame = JSON.parse(data) as StreamFrame;
      } catch {
        return; // ignore non-JSON keepalives / garbage
      }
      if (
        !frame ||
        ![
          'session',
          'records',
          'checkpoint',
          'delta',
          'heartbeat',
          'error',
        ].includes(frame.type)
      )
        return;
      emit(frame);
      if (frame.type === 'error') {
        finish({
          kind: 'frameError',
          message: (frame as { message?: string }).message ?? 'stream error',
        });
      }
    });
    sock.onClose((code) => finish({ kind: 'closed', code }));
    sock.onError((err) => finish({ kind: 'error', err }));
  });
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener('abort', finish);
  });
}

// ------------------------------ public API ---------------------------------

export interface StreamSessionOptions {
  sessionId: string;
  openSocket: OpenSocket;
  onFrame: (frame: StreamFrame) => void;
  // Start after this position, a saved `ellipsis.feed.seq`. A string is the
  // decimal string a page or checkpoint gives.
  afterSeq?: bigint | string | number;
  signal?: AbortSignal;
  maxReconnects?: number;
}

// Stream an agent session to completion, reconnecting with backoff and
// resuming after the last record's `ellipsis.feed.seq` so a dropped socket
// loses no records (ONLY records advance the cursor — the session frame is
// re-sent fresh on reconnect). Calls `onFrame` for every frame received,
// checkpoints included. Resolves `done` once the session is closed and the
// socket closes normally, with the last session frame. Throws
// StreamUnavailableError / StreamAuthError.
export async function streamSession(
  opts: StreamSessionOptions
): Promise<StreamOutcome> {
  const maxReconnects = opts.maxReconnects ?? DEFAULT_MAX_RECONNECTS;

  let afterSeq = BigInt(opts.afterSeq ?? 0);
  let everReceivedFrame = false;
  let attempt = 0;
  let lastSession = null as Session | null;
  let closedCheckpoint = false;

  const emit = (frame: StreamFrame) => {
    everReceivedFrame = true;
    // A delivered frame proves this connection works — reset the consecutive-
    // failure counter so a later drop gets a fresh reconnect budget.
    attempt = 0;
    if (frame.type === 'records') {
      for (const entry of frame.records) {
        for (const record of logRecords(entry)) {
          const position = feedSeq(record);
          if (position > afterSeq) afterSeq = position;
        }
      }
    } else if (frame.type === 'session') {
      lastSession = frame.session;
    } else if (frame.type === 'checkpoint') {
      closedCheckpoint = frame.status === 'closed';
    }
    opts.onFrame(frame);
  };

  for (;;) {
    if (opts.signal?.aborted) return { type: 'aborted' };
    let res: ConnResult;
    try {
      const sock = await opts.openSocket({
        sessionId: opts.sessionId,
        afterSeq,
        query: streamQuery(afterSeq),
      });
      res = await connectOnce(sock, emit, opts.signal);
    } catch (err) {
      // The transport couldn't even open a socket (ticket fetch failed, DNS,
      // …) — same retry policy as a dropped connection.
      res = {
        kind: 'error',
        err: err instanceof Error ? err : new Error(String(err)),
      };
    }

    if (
      res.kind === 'closed' &&
      res.code === WS_CLOSE_NORMAL &&
      lastSession !== null &&
      (closedCheckpoint || lastSession.status === 'closed')
    ) {
      return { type: 'done', session: lastSession };
    }
    if (res.kind === 'frameError')
      return { type: 'error', message: res.message };
    if (res.kind === 'aborted' || opts.signal?.aborted)
      return { type: 'aborted' };

    attempt++;
    const decision = decideReconnect({
      closeKind:
        res.kind === 'closed' ? classifyCloseCode(res.code) : undefined,
      everReceivedFrame,
      attempt,
      maxReconnects,
    });
    if (decision.action === 'fail-auth') {
      throw new StreamAuthError('not authorized to stream this session');
    }
    if (decision.action === 'give-up') {
      const why =
        res.kind === 'error'
          ? res.err.message
          : `stream closed (code ${res.code})`;
      throw new StreamUnavailableError(why);
    }
    await sleep(decision.delayMs ?? 0, opts.signal);
  }
}
