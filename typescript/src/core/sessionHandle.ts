// The session lifecycle sugar: a handle over one agent session. Hand-written
// by design (the start -> stream -> message -> stop flow is an ergonomics
// judgment, not a projection of the spec). Everything the handle does rides
// the generated core. `stream()` rides `@ellipsis-dev/sdk/stream` over the
// ticket door and the runtime's own WebSocket; a caller with another door
// (a bearer header, the `ws` package) drives that stream client itself.

import type { MessageEnded } from '../generated/events';
import type { LogRecord } from '../generated/frames';
import type { components } from '../generated/openapi';
import { eventAttributes, feedSeq, logRecords } from '../otlp';
import {
  adaptWebSocket,
  streamSession,
  StreamUnavailableError,
  type StreamFrame,
} from '../stream/index';
import { ForbiddenError } from './errors';
import type { Page } from './pagination';

type S = components['schemas'];

export type { MessageEnded };

// The statuses in which every message sent to the session has been answered.
// A request is finished when the session reaches one of these, never when it
// merely goes quiet.
const SETTLED_SESSION_STATUSES: ReadonlySet<string> = new Set([
  'idle',
  'closed',
]);

export function isSessionSettled(status: string): boolean {
  return SETTLED_SESSION_STATUSES.has(status);
}

export const DEFAULT_POLL_INTERVAL_MS = 3_000;

const MESSAGE_ENDED = 'ellipsis.message.ended';

// The slice of the generated sessions namespace the handle needs — structural,
// so the sugar never imports the generated class (which would be circular).
export interface SessionsApi {
  get(sessionId: string): Promise<S['GetSessionResponse']>;
  stop(sessionId: string): Promise<S['SessionResponse']>;
  messages: {
    create(
      sessionId: string,
      options: {
        message: string;
        images?: S['ImageAttachment'][];
        idempotency_key?: string | null;
      }
    ): Promise<S['SessionMessageResponse']>;
  };
  records: {
    list(
      sessionId: string,
      options?: {
        cursor?: string | null;
        limit?: number;
        message_id?: string | null;
        order?: S['ListOrder'];
      }
    ): Promise<Page<S['LogsData'], S['SessionRecordsListResponse']>>;
  };
  sessionStreamTicket(sessionId: string): Promise<S['StreamTicketResponse']>;
}

// The session a `get` returned, or the error every other route on a session
// you cannot open answers with.
export function openSession(
  session: S['Session'] | S['LockedSession']
): S['Session'] {
  if (!session.locked) return session;
  const owner = session.owner?.type === 'user' ? session.owner.user.name : null;
  throw new ForbiddenError({
    status: 403,
    code: 'locked',
    message: `This session is private. Ask ${owner ?? 'an account admin'} for access.`,
    requestId: null,
  });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// The awaited message's outcome is its newest record, so the first page of
// a newest-first read almost always holds it.
const RECORDS_PAGE_LIMIT = 100;

export class SessionHandle {
  readonly id: string;
  // The latest session snapshot this handle saw.
  session: S['Session'];
  // The message `wait()` waits on: the last one sent through `send()`, else
  // the session's latest message.
  messageId: string | null = null;

  constructor(
    private readonly sessions: SessionsApi,
    session: S['Session']
  ) {
    this.id = session.id;
    this.session = session;
  }

  async refresh(): Promise<S['Session']> {
    this.session = openSession((await this.sessions.get(this.id)).session);
    return this.session;
  }

  // Poll until the session is idle or closed, then return how the awaited
  // message ended: the attributes of its `ellipsis.message.ended` record,
  // under their snake_case field names. Null when the session has no
  // message.
  async wait(
    options: { timeoutMs?: number; pollIntervalMs?: number } = {}
  ): Promise<MessageEnded | null> {
    const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    const deadline =
      options.timeoutMs == null ? null : Date.now() + options.timeoutMs;
    for (;;) {
      const session = await this.refresh();
      if (isSessionSettled(session.status)) break;
      if (deadline != null && Date.now() >= deadline) {
        throw new Error(
          `session ${this.id} not settled after ${options.timeoutMs}ms`
        );
      }
      await sleep(pollIntervalMs);
    }
    // Newest first: the first outcome read is the awaited message's, or the
    // latest message's when none was sent through this handle.
    const page = await this.sessions.records.list(this.id, {
      message_id: this.messageId,
      limit: RECORDS_PAGE_LIMIT,
      order: 'desc',
    });
    for await (const entry of page) {
      for (const record of logRecords(entry)) {
        if (record.eventName !== MESSAGE_ENDED) continue;
        const ended = eventAttributes(record) as MessageEnded;
        if (this.messageId == null || ended.message_id === this.messageId)
          return ended;
      }
    }
    return null;
  }

  // Send a message to the session; `wait()` then waits for it to be
  // answered. `images` ride the message as content blocks the model sees.
  async send(
    message: string,
    options: { images?: S['ImageAttachment'][]; idempotencyKey?: string } = {}
  ): Promise<S['SessionMessageResponse']> {
    const response = await this.sessions.messages.create(this.id, {
      message,
      images: options.images,
      idempotency_key: options.idempotencyKey,
    });
    this.messageId = response.message.id;
    return response;
  }

  async stop(): Promise<S['Session']> {
    this.session = (await this.sessions.stop(this.id)).session;
    return this.session;
  }

  // Yield this session's records as they are written, each once and in
  // `ellipsis.feed.seq` order, until every message sent to it has been
  // answered: the session is idle or closed. A record is the OTLP
  // `LogRecord` inside one entry of the session's log: a message, a step the
  // agent took, how a message ended.
  //
  // It reads the session's WebSocket, reconnecting and resuming on its own,
  // and yields only the records. The stream's other frames (the whole
  // session resent on every change, checkpoints, heartbeats, partial text a
  // record replaces) are not yielded; `streamSession` in
  // `@ellipsis-dev/sdk/stream` hands over every frame. Each connection opens
  // with a fresh stream ticket on the runtime's global WebSocket (browsers,
  // Node 22+, Bun, Deno). Throws StreamUnavailableError with the server's
  // message when the stream fails.
  //
  // It ends at the first `idle` or `closed` checkpoint at or past the last
  // record it yielded: the server sends one once every record through its
  // `through_seq` has been sent.
  async *stream(
    options: {
      afterSeq?: bigint | string | number;
      maxReconnects?: number;
    } = {}
  ): AsyncGenerator<LogRecord, void, void> {
    const abort = new AbortController();
    const queue: StreamFrame[] = [];
    let wake: (() => void) | null = null;
    let finished = false;
    const outcome = streamSession({
      sessionId: this.id,
      openSocket: async ({ query }) => {
        const { ws_url, ticket } = await this.sessions.sessionStreamTicket(
          this.id
        );
        return adaptWebSocket(
          new WebSocket(
            `${ws_url}?ticket=${encodeURIComponent(ticket)}${query ? `&${query}` : ''}`
          )
        );
      },
      onFrame: (frame) => {
        queue.push(frame);
        wake?.();
      },
      afterSeq: options.afterSeq,
      maxReconnects: options.maxReconnects,
      signal: abort.signal,
    }).finally(() => {
      finished = true;
      wake?.();
    });
    // A caller that stops early never awaits the outcome; its failure then
    // has nowhere to go and must not surface as an unhandled rejection.
    outcome.catch(() => {});

    // Every position at or below this one has been yielded, or was skipped
    // by `afterSeq`; a reconnect can resend them.
    let cursor = BigInt(options.afterSeq ?? 0);
    let lastYielded: bigint | null = null;
    let settled = false;
    try {
      while (!settled) {
        const frame = queue.shift();
        if (frame === undefined) {
          if (finished) break;
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          wake = null;
          continue;
        }
        if (frame.type === 'records') {
          const records = frame.records
            .flatMap(logRecords)
            .map((record) => ({ record, position: feedSeq(record) }))
            .sort((a, b) =>
              a.position < b.position ? -1 : a.position > b.position ? 1 : 0
            );
          for (const { record, position } of records) {
            if (position <= cursor) continue;
            cursor = position;
            lastYielded = position;
            yield record;
          }
        } else if (frame.type === 'error') {
          break;
        } else if (frame.type === 'session') {
          this.session = frame.session as S['Session'];
        } else if (frame.type === 'checkpoint') {
          settled =
            isSessionSettled(frame.status) &&
            (lastYielded === null || BigInt(frame.through_seq) >= lastYielded);
        }
      }
    } finally {
      abort.abort();
    }
    // Throws what the stream client threw: StreamUnavailableError,
    // StreamAuthError.
    const result = await outcome;
    if (result.type === 'error')
      throw new StreamUnavailableError(result.message);
  }
}
