import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isSessionSettled,
  SessionHandle,
  type MessageEnded,
  type SessionsApi,
} from '../src/core/sessionHandle';
import { Ellipsis } from '../src/core/client';
import { feedSeq } from '../src/otlp';
import type { LogsData, SessionStatus, SessionStreamFrame } from '../src/types';
import { entry, logRecord } from './records';

type Session = SessionHandle['session'];
type RecordsPage = Awaited<ReturnType<SessionsApi['records']['list']>>;

const fixture = JSON.parse(
  readFileSync(
    new URL('./fixtures/golden_stream.json', import.meta.url),
    'utf8'
  )
) as { frames: SessionStreamFrame[] };
const first = fixture.frames[0];
if (first.type !== 'session') throw new Error('missing fixture session');
const base = first.session as unknown as Session;

const session = (status: SessionStatus): Session => ({
  ...base,
  status,
  error: status === 'idle' ? { reason: 'error', detail: null } : null,
});
const ended = (messageId: string, status: string): LogsData =>
  entry(
    logRecord(
      'ellipsis.message.ended',
      { status, duration_ms: 1000 },
      { messageId, uid: `rec_${messageId}` }
    )
  );
// What the generated `sessions.records.list` returns: the first page in
// `items`, and every page, `later` ones included, when iterated.
const page = (items: LogsData[], later: LogsData[] = []): RecordsPage =>
  ({
    items,
    hasMore: later.length > 0,
    nextCursor: later.length > 0 ? 'next' : null,
    async *[Symbol.asyncIterator]() {
      yield* items;
      yield* later;
    },
  }) as unknown as RecordsPage;
const api = (
  get: SessionsApi['get'],
  over: Partial<SessionsApi> = {}
): SessionsApi => ({
  get,
  stop: vi.fn(),
  messages: { create: vi.fn() },
  records: { list: vi.fn().mockResolvedValue(page([])) },
  sessionStreamTicket: vi
    .fn()
    .mockResolvedValue({ ws_url: 'wss://stream.test/s', ticket: 'tick et' }),
  ...over,
});

// The runtime's WebSocket, driven by hand: `stream()` opens one per
// connection, and the test plays the server on it.
class FakeWebSocket {
  static opened: FakeWebSocket[] = [];
  private listeners: Record<string, ((event: unknown) => void)[]> = {};
  closed = false;

  constructor(readonly url: string) {
    FakeWebSocket.opened.push(this);
  }
  addEventListener(type: string, listener: (event: unknown) => void): void {
    (this.listeners[type] ??= []).push(listener);
  }
  close(): void {
    this.closed = true;
  }
  serve(frame: unknown): void {
    for (const listener of this.listeners.message ?? [])
      listener({ data: JSON.stringify(frame) });
  }
  end(code: number): void {
    for (const listener of this.listeners.close ?? []) listener({ code });
  }
}

// The socket `stream()` opened, once its ticket has been fetched.
const socket = async (index = 0): Promise<FakeWebSocket> => {
  await vi.waitFor(() =>
    expect(FakeWebSocket.opened.length).toBeGreaterThan(index)
  );
  return FakeWebSocket.opened[index];
};
const record = (seq: number | bigint): LogsData =>
  entry(logRecord('ellipsis.agent.message', {}, { seq, body: `step ${seq}` }));
const checkpoint = (
  status: 'idle' | 'closed',
  throughSeq: number | bigint
) => ({
  type: 'checkpoint',
  status,
  through_seq: String(throughSeq),
});

afterEach(() => {
  FakeWebSocket.opened = [];
  vi.unstubAllGlobals();
});

describe('SessionHandle', () => {
  it('refuses a session you cannot open with who to ask', async () => {
    const locked = {
      id: 'session_private',
      locked: true,
      owner: {
        type: 'user',
        user: { id: 'user_1', name: 'hbrooks', avatar_url: null },
      },
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ session: locked }))
    );
    const client = new Ellipsis({ apiKey: 'sk_test' });
    await expect(client.sessions.handle('session_private')).rejects.toThrow(
      '403 locked: This session is private. Ask hbrooks for access.'
    );
  });

  it('polls the session until it settles, then returns how the message ended', async () => {
    const get = vi
      .fn()
      .mockResolvedValueOnce({ session: session('queued') })
      .mockResolvedValueOnce({ session: session('running') })
      .mockResolvedValueOnce({ session: session('idle') });
    const records = vi
      .fn()
      .mockResolvedValue(page([ended('message_0', 'failed')]));
    const handle = new SessionHandle(
      api(get, { records: { list: records } }),
      session('queued')
    );
    expect(handle.messageId).toBeNull();
    const result = await handle.wait({ pollIntervalMs: 0 });
    expect(result?.status).toBe('failed');
    expect(result?.message_id).toBe('message_0');
    expect(get).toHaveBeenCalledTimes(3);
    expect(records).toHaveBeenCalledWith('session_GOLDEN', {
      message_id: null,
      limit: 100,
      order: 'desc',
    });
    expect(handle.session.status).toBe('idle');
  });

  it('returns null when the session has no message', async () => {
    const get = vi.fn().mockResolvedValue({ session: session('idle') });
    const handle = new SessionHandle(api(get), session('idle'));
    expect(await handle.wait({ pollIntervalMs: 0 })).toBeNull();
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('switches the awaited message to the one it sent', async () => {
    const create = vi.fn().mockResolvedValue({
      message: {
        id: 'message_1',
        session_id: 'session_GOLDEN',
        index: 1,
        body: 'more',
        images: [],
        author: null,
        created_at: '2026-01-01T00:00:00+00:00',
      },
    });
    const get = vi.fn().mockResolvedValue({ session: session('idle') });
    const records = vi
      .fn()
      .mockResolvedValue(page([ended('message_1', 'completed')]));
    const handle = new SessionHandle(
      api(get, { messages: { create }, records: { list: records } }),
      session('idle')
    );
    const response = await handle.send('more');
    expect(response.message.id).toBe('message_1');
    expect(handle.messageId).toBe('message_1');
    expect(create).toHaveBeenCalledWith('session_GOLDEN', {
      message: 'more',
      images: undefined,
      idempotency_key: undefined,
    });
    const result: MessageEnded | null = await handle.wait({
      pollIntervalMs: 0,
    });
    expect(result?.status).toBe('completed');
    expect(records).toHaveBeenCalledWith('session_GOLDEN', {
      message_id: 'message_1',
      limit: 100,
      order: 'desc',
    });
  });

  it('returns the awaited message outcome, not a later one', async () => {
    const get = vi.fn().mockResolvedValue({ session: session('idle') });
    // Newest first, as the handle asks for them.
    const records = vi
      .fn()
      .mockResolvedValue(
        page([ended('message_2', 'failed'), ended('message_1', 'completed')])
      );
    const handle = new SessionHandle(
      api(get, { records: { list: records } }),
      session('running')
    );
    expect(await handle.wait({ pollIntervalMs: 0 })).toMatchObject({
      message_id: 'message_2',
      status: 'failed',
    });
    handle.messageId = 'message_1';
    expect(await handle.wait({ pollIntervalMs: 0 })).toMatchObject({
      message_id: 'message_1',
      status: 'completed',
    });
  });

  it('reads past the first page of records for how the message ended', async () => {
    const get = vi.fn().mockResolvedValue({ session: session('idle') });
    const records = vi
      .fn()
      .mockResolvedValue(page([record(1)], [ended('message_1', 'completed')]));
    const handle = new SessionHandle(
      api(get, { records: { list: records } }),
      session('running')
    );
    expect(await handle.wait({ pollIntervalMs: 0 })).toMatchObject({
      message_id: 'message_1',
      status: 'completed',
    });
  });

  it('settles at once when the session is closed', async () => {
    const get = vi.fn().mockResolvedValue({ session: session('closed') });
    const records = vi
      .fn()
      .mockResolvedValue(page([ended('message_0', 'cancelled')]));
    const handle = new SessionHandle(
      api(get, { records: { list: records } }),
      session('queued')
    );
    expect((await handle.wait({ pollIntervalMs: 0 }))?.status).toBe(
      'cancelled'
    );
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('times out naming the session', async () => {
    const get = vi.fn().mockResolvedValue({ session: session('running') });
    const handle = new SessionHandle(api(get), session('running'));
    await expect(
      handle.wait({ timeoutMs: 0, pollIntervalMs: 0 })
    ).rejects.toThrow('session session_GOLDEN');
  });
});

describe('SessionHandle.stream', () => {
  it('yields each record once, in order, until an idle checkpoint past the last one', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const get = vi.fn();
    const records = vi.fn();
    const handle = new SessionHandle(
      api(get, { records: { list: records } }),
      session('queued')
    );

    const received: bigint[] = [];
    const reading = (async () => {
      for await (const item of handle.stream()) received.push(feedSeq(item));
    })();
    const ws = await socket();
    expect(ws.url).toBe('wss://stream.test/s?ticket=tick%20et');
    // Everything but records is the stream's own business: the session
    // resent whole, heartbeats, partial text.
    ws.serve({ type: 'session', session: session('running') });
    ws.serve({ type: 'heartbeat', ts: '2026-01-01T00:00:00Z' });
    ws.serve({ type: 'delta', message_id: 'm', kind: 'text', text: 'par' });
    ws.serve({ type: 'records', records: [record(1), record(2)] });
    ws.serve({ type: 'records', records: [record(2)] });
    // A checkpoint behind the last record yielded does not end the loop.
    ws.serve(checkpoint('idle', 1));
    ws.serve({ type: 'records', records: [record(3)] });
    ws.serve({ type: 'session', session: session('idle') });
    ws.serve(checkpoint('idle', 3));
    ws.serve({ type: 'records', records: [record(9)] });
    await reading;

    expect(received).toEqual([1n, 2n, 3n]);
    expect(ws.closed).toBe(true);
    expect(handle.session.status).toBe('idle');
    // Nothing is read over REST.
    expect(get).not.toHaveBeenCalled();
    expect(records).not.toHaveBeenCalled();
  });

  it('starts after a position past 2^53 and yields exact positions', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const handle = new SessionHandle(api(vi.fn()), session('running'));
    const start = 2n ** 53n;

    const received: bigint[] = [];
    const reading = (async () => {
      for await (const item of handle.stream({ afterSeq: start }))
        received.push(feedSeq(item));
    })();
    const ws = await socket();
    expect(ws.url).toBe(
      'wss://stream.test/s?ticket=tick%20et&after_seq=9007199254740992'
    );
    ws.serve({
      type: 'records',
      records: [record(start), record(start + 1n), record(start + 2n)],
    });
    ws.serve(checkpoint('closed', start + 2n));
    await reading;

    expect(received).toEqual([start + 1n, start + 2n]);
  });

  it('resumes after a dropped socket with a fresh ticket and repeats no record', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const get = vi.fn().mockResolvedValue({ session: session('closed') });
    const ticket = vi
      .fn()
      .mockResolvedValue({ ws_url: 'wss://stream.test/s', ticket: 't' });
    const handle = new SessionHandle(
      api(get, { sessionStreamTicket: ticket }),
      session('queued')
    );

    const received: bigint[] = [];
    const reading = (async () => {
      for await (const item of handle.stream()) received.push(feedSeq(item));
    })();
    const first = await socket(0);
    first.serve({ type: 'session', session: session('running') });
    first.serve({ type: 'records', records: [record(7)] });
    first.end(1011);
    const second = await socket(1);
    expect(second.url).toBe('wss://stream.test/s?ticket=t&after_seq=7');
    // The server resends what it cannot know was delivered.
    second.serve({ type: 'session', session: session('running') });
    second.serve({ type: 'records', records: [record(7), record(8)] });
    second.serve({ type: 'session', session: session('closed') });
    second.serve(checkpoint('closed', 8));
    await reading;

    expect(received).toEqual([7n, 8n]);
    expect(ticket).toHaveBeenCalledTimes(2);
  });

  it("throws the server's message when the stream fails", async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const get = vi.fn();
    const records = vi.fn();
    const handle = new SessionHandle(
      api(get, { records: { list: records } }),
      session('running')
    );

    const received: bigint[] = [];
    const reading = (async () => {
      for await (const item of handle.stream()) received.push(feedSeq(item));
    })();
    const ws = await socket();
    ws.serve({ type: 'records', records: [record(1)] });
    ws.serve({ type: 'error', message: 'stream failed' });

    await expect(reading).rejects.toThrow('stream failed');
    expect(received).toEqual([1n]);
    expect(get).not.toHaveBeenCalled();
    expect(records).not.toHaveBeenCalled();
  });

  it('closes the socket when the caller stops reading', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const handle = new SessionHandle(api(vi.fn()), session('running'));

    const reading = (async () => {
      for await (const item of handle.stream()) {
        expect(feedSeq(item)).toBe(1n);
        break;
      }
    })();
    const ws = await socket();
    ws.serve({ type: 'records', records: [record(1), record(2)] });
    await reading;

    expect(ws.closed).toBe(true);
  });

  it('fails as the stream client does when the socket is refused', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const handle = new SessionHandle(api(vi.fn()), session('running'));

    const reading = (async () => {
      for await (const item of handle.stream()) void item;
    })();
    (await socket()).end(1008);

    await expect(reading).rejects.toThrow(
      'not authorized to stream this session'
    );
  });
});

describe('isSessionSettled', () => {
  it('is true for idle and closed only', () => {
    for (const status of ['idle', 'closed'])
      expect(isSessionSettled(status)).toBe(true);
    for (const status of ['queued', 'preparing', 'running', 'none'])
      expect(isSessionSettled(status)).toBe(false);
  });
});
