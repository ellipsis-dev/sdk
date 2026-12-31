import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { recordUid } from '../src/otlp';
import { SessionTranscriptStore } from '../src/store';
import type { SessionStreamFrame } from '../src/types';
import {
  classifyCloseCode,
  decideReconnect,
  nextReconnectDelayMs,
  streamQuery,
  streamSession,
  StreamAuthError,
  StreamUnavailableError,
  type OpenSocket,
  type StreamFrame,
  type StreamSocket,
} from '../src/stream';
import { entry, logRecord } from './records';

// A controllable in-memory socket so the reconnect/resume machinery
// can be driven deterministically with fake timers — no real server.
class FakeSocket implements StreamSocket {
  private openCb?: () => void;
  private msgCb?: (data: string) => void;
  private closeCb?: (code: number) => void;
  private errCb?: (err: Error) => void;
  closed = false;

  onOpen(cb: () => void): void {
    this.openCb = cb;
  }
  onMessage(cb: (data: string) => void): void {
    this.msgCb = cb;
  }
  onClose(cb: (code: number) => void): void {
    this.closeCb = cb;
  }
  onError(cb: (err: Error) => void): void {
    this.errCb = cb;
  }
  close(): void {
    this.closed = true;
  }

  emitOpen(): void {
    this.openCb?.();
  }
  emitFrame(frame: StreamFrame): void {
    this.msgCb?.(JSON.stringify(frame));
  }
  emitClose(code: number): void {
    this.closeCb?.(code);
  }
  emitError(err: Error): void {
    this.errCb?.(err);
  }
}

function makeOpenSocket(): {
  openSocket: OpenSocket;
  sockets: { query: string; afterSeq: bigint; sock: FakeSocket }[];
} {
  const sockets: { query: string; afterSeq: bigint; sock: FakeSocket }[] = [];
  const openSocket: OpenSocket = ({ query, afterSeq }) => {
    const sock = new FakeSocket();
    sockets.push({ query, afterSeq, sock });
    return sock;
  };
  return { openSocket, sockets };
}

// ------------------------------ pure helpers --------------------------------

describe('pure helpers', () => {
  it('classifies WebSocket close codes', () => {
    expect(classifyCloseCode(1000)).toBe('normal');
    expect(classifyCloseCode(1008)).toBe('auth');
    expect(classifyCloseCode(4401)).toBe('auth'); // ticket door: bad ticket
    expect(classifyCloseCode(4403)).toBe('auth'); // ticket door: wrong customer
    expect(classifyCloseCode(1011)).toBe('retry');
    expect(classifyCloseCode(1013)).toBe('retry'); // over capacity
    expect(classifyCloseCode(1006)).toBe('retry');
  });

  it('backs off exponentially up to a cap', () => {
    expect(nextReconnectDelayMs(1)).toBe(500);
    expect(nextReconnectDelayMs(2)).toBe(1000);
    expect(nextReconnectDelayMs(3)).toBe(2000);
    expect(nextReconnectDelayMs(99)).toBe(8000);
  });

  it('decides auth failures without retrying', () => {
    const base = { everReceivedFrame: true, attempt: 1, maxReconnects: 5 };
    expect(
      decideReconnect({ ...base, closeKind: 'auth' as const }).action
    ).toBe('fail-auth');
  });

  it('retries persistently once streaming has worked, briefly otherwise', () => {
    expect(
      decideReconnect({
        closeKind: 'retry',
        everReceivedFrame: true,
        attempt: 4,
        maxReconnects: 5,
      }).action
    ).toBe('reconnect');
    expect(
      decideReconnect({
        closeKind: 'retry',
        everReceivedFrame: true,
        attempt: 5,
        maxReconnects: 5,
      }).action
    ).toBe('give-up');
    // Never connected: bail out after a couple of attempts so a missing endpoint fails fast.
    expect(
      decideReconnect({
        everReceivedFrame: false,
        attempt: 1,
        maxReconnects: 5,
      }).action
    ).toBe('reconnect');
    expect(
      decideReconnect({
        everReceivedFrame: false,
        attempt: 2,
        maxReconnects: 5,
      }).action
    ).toBe('give-up');
  });

  it('builds the handshake query with the optional cursor', () => {
    expect(streamQuery(0)).toBe('');
    expect(streamQuery(0n)).toBe('');
    expect(streamQuery(7)).toBe('after_seq=7');
    // A position past 2^53 keeps every digit.
    expect(streamQuery(2n ** 53n + 1n)).toBe('after_seq=9007199254740993');
    expect(streamQuery('9007199254740993')).toBe('after_seq=9007199254740993');
  });
});

// ---------------------------- streamSession ---------------------------------

// Minimal frame builders. The session frame carries the lean
// wire session; only the fields streamSession and the store read are
// populated: the status and the error.
function sessionFrame(
  status: string,
  reason: string | null = null
): StreamFrame {
  return {
    type: 'session',
    session: {
      id: 's',
      status,
      error: reason ? { reason, detail: null } : null,
    },
  } as unknown as StreamFrame;
}

function recordsFrame(...feedSeqs: (number | bigint)[]): StreamFrame {
  return {
    type: 'records',
    records: feedSeqs.map((seq) =>
      entry(logRecord('ellipsis.agent.message', {}, { seq, body: 'text' }))
    ),
  };
}

function checkpointFrame(
  status: 'idle' | 'closed',
  throughSeq: number
): StreamFrame {
  return { type: 'checkpoint', status, through_seq: String(throughSeq) };
}

describe('streamSession', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('delivers live reasoning previews to the store without changing assistant text', async () => {
    const { openSocket, sockets } = makeOpenSocket();
    const store = new SessionTranscriptStore();
    const p = streamSession({
      sessionId: 's',
      openSocket,
      onFrame: store.ingest,
    });
    await vi.advanceTimersByTimeAsync(0);
    const sock = sockets[0].sock;
    sock.emitOpen();
    for (const text of [
      '**Inspecting',
      '**Inspecting the mock server**',
      '',
      'Checking tests',
    ]) {
      sock.emitFrame({
        type: 'delta',
        kind: 'thinking',
        text,
        output_tokens: null,
        message_id: 'message_1',
      });
      expect(store.getSnapshot().liveSummary).toBe(text);
      expect(store.getSnapshot().liveText).toBe('');
    }
    sock.emitFrame(sessionFrame('closed'));
    sock.emitClose(1000);
    await p;
    expect(store.getSnapshot().liveSummary).toBe('');
  });

  it('reconnects backend golden frames into a deduplicated ordered transcript', async () => {
    const fixture = JSON.parse(
      readFileSync(
        new URL('./fixtures/golden_stream.json', import.meta.url),
        'utf8'
      )
    ) as { frames: SessionStreamFrame[]; close_code: number };
    const frames = fixture.frames;
    const split = frames.findIndex((frame) => frame.type === 'delta') + 1;
    expect(split).toBeGreaterThan(0);
    const store = new SessionTranscriptStore();
    const uninterrupted = new SessionTranscriptStore();
    frames.forEach((frame) => uninterrupted.ingest(frame));
    const { openSocket, sockets } = makeOpenSocket();
    const p = streamSession({
      sessionId: 'session_GOLDEN',
      openSocket,
      onFrame: (frame) => store.ingest(frame),
    });
    await vi.advanceTimersByTimeAsync(0);
    frames.slice(0, split).forEach((frame) => sockets[0].sock.emitFrame(frame));
    expect(store.getSnapshot().liveText).not.toBe('');
    const cursor = store.cursor;
    sockets[0].sock.emitClose(1011);
    await vi.advanceTimersByTimeAsync(500);
    expect(sockets[1].afterSeq).toBe(cursor);
    // The session frame is re-sent whole on every connect.
    const session = frames[0];
    if (session.type !== 'session') throw new Error('missing fixture session');
    sockets[1].sock.emitFrame(session);
    // A repeated older batch may be out of order; neither cursor regresses.
    const duplicate = frames.find((frame) => frame.type === 'records');
    if (!duplicate || duplicate.type !== 'records')
      throw new Error('missing fixture records');
    sockets[1].sock.emitFrame({
      ...duplicate,
      records: [...duplicate.records].reverse(),
    });
    expect(store.cursor).toBe(cursor);
    sockets[1].sock.emitClose(1006);
    await vi.advanceTimersByTimeAsync(500);
    expect(sockets[2].afterSeq).toBe(cursor);
    expect(sockets[2].query).toBe(`after_seq=${cursor}`);
    frames.slice(split).forEach((frame) => sockets[2].sock.emitFrame(frame));
    sockets[2].sock.emitClose(fixture.close_code);
    await expect(p).resolves.toMatchObject({
      type: 'done',
      session: { id: 'session_GOLDEN', status: 'closed', error: null },
    });
    const actual = store.getSnapshot();
    const expected = uninterrupted.getSnapshot();
    expect(actual.records).toEqual(expected.records);
    expect(actual.acknowledgedMessageIds).toEqual(
      expected.acknowledgedMessageIds
    );
    expect(actual.liveText).toBe('');
    expect(actual.conversationOver).toBe(true);
    expect(new Set(actual.records.map(recordUid)).size).toBe(
      actual.records.length
    );
  });

  it('emits every frame and resolves done with the closed session', async () => {
    const { openSocket, sockets } = makeOpenSocket();
    const frames: StreamFrame[] = [];
    const p = streamSession({
      sessionId: 's',
      openSocket,
      onFrame: (f) => frames.push(f),
    });
    await vi.advanceTimersByTimeAsync(0); // let the async openSocket resolve
    sockets[0].sock.emitOpen();
    sockets[0].sock.emitFrame(sessionFrame('running'));
    sockets[0].sock.emitFrame(recordsFrame(1));
    // The final session frame carries the end state; a normal close follows.
    const closing = sessionFrame('closed', 'error');
    sockets[0].sock.emitFrame(closing);
    sockets[0].sock.emitClose(1000);

    const outcome = await p;
    expect(outcome).toEqual({
      type: 'done',
      session: (closing as { session: unknown }).session,
    });
    expect(frames.map((f) => f.type)).toEqual([
      'session',
      'records',
      'session',
    ]);
    expect(sockets[0].sock.closed).toBe(true);
  });

  it('hands over checkpoints and resolves done after the closed one', async () => {
    const { openSocket, sockets } = makeOpenSocket();
    const frames: StreamFrame[] = [];
    const p = streamSession({
      sessionId: 's',
      openSocket,
      onFrame: (f) => frames.push(f),
    });
    await vi.advanceTimersByTimeAsync(0);
    sockets[0].sock.emitFrame(sessionFrame('idle'));
    sockets[0].sock.emitFrame(recordsFrame(1, 2));
    sockets[0].sock.emitFrame(checkpointFrame('idle', 2));
    sockets[0].sock.emitFrame(recordsFrame(3));
    sockets[0].sock.emitFrame(checkpointFrame('closed', 3));
    sockets[0].sock.emitClose(1000);
    await expect(p).resolves.toMatchObject({ type: 'done' });
    expect(frames.map((f) => f.type)).toEqual([
      'session',
      'records',
      'checkpoint',
      'records',
      'checkpoint',
    ]);
    expect(frames[2]).toEqual(checkpointFrame('idle', 2));
  });

  it('treats a normal close after an idle checkpoint as a drop', async () => {
    const { openSocket, sockets } = makeOpenSocket();
    const p = streamSession({ sessionId: 's', openSocket, onFrame: () => {} });
    await vi.advanceTimersByTimeAsync(0);
    sockets[0].sock.emitFrame(sessionFrame('idle'));
    sockets[0].sock.emitFrame(recordsFrame(4));
    sockets[0].sock.emitFrame(checkpointFrame('idle', 4));
    sockets[0].sock.emitClose(1000);
    await vi.advanceTimersByTimeAsync(500);
    expect(sockets).toHaveLength(2);
    expect(sockets[1].query).toBe('after_seq=4');
    sockets[1].sock.emitFrame(sessionFrame('closed'));
    sockets[1].sock.emitFrame(checkpointFrame('closed', 4));
    sockets[1].sock.emitClose(1000);
    await expect(p).resolves.toMatchObject({ type: 'done' });
  });

  it('resumes after a position past 2^53 without rounding it', async () => {
    const { openSocket, sockets } = makeOpenSocket();
    const p = streamSession({
      sessionId: 's',
      openSocket,
      onFrame: () => {},
      afterSeq: '9007199254740993',
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets[0].afterSeq).toBe(9007199254740993n);
    expect(sockets[0].query).toBe('after_seq=9007199254740993');
    sockets[0].sock.emitFrame(recordsFrame(9007199254740995n));
    sockets[0].sock.emitClose(1006);
    await vi.advanceTimersByTimeAsync(500);
    expect(sockets[1].afterSeq).toBe(9007199254740995n);
    expect(sockets[1].query).toBe('after_seq=9007199254740995');
    sockets[1].sock.emitFrame(sessionFrame('closed'));
    sockets[1].sock.emitClose(1000);
    await expect(p).resolves.toMatchObject({ type: 'done' });
  });

  it('treats a normal close before the session closed as a drop', async () => {
    const { openSocket, sockets } = makeOpenSocket();
    const p = streamSession({ sessionId: 's', openSocket, onFrame: () => {} });
    await vi.advanceTimersByTimeAsync(0);
    sockets[0].sock.emitFrame(sessionFrame('idle'));
    sockets[0].sock.emitClose(1000);
    await vi.advanceTimersByTimeAsync(500);
    expect(sockets).toHaveLength(2);
    sockets[1].sock.emitFrame(sessionFrame('closed'));
    sockets[1].sock.emitClose(1000);
    await expect(p).resolves.toMatchObject({
      type: 'done',
      session: { status: 'closed' },
    });
  });

  it('reconnects after a drop and resumes from the last record feed_seq', async () => {
    const { openSocket, sockets } = makeOpenSocket();
    const p = streamSession({ sessionId: 's', openSocket, onFrame: () => {} });
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets[0].query).toBe('');
    sockets[0].sock.emitOpen();
    sockets[0].sock.emitFrame(recordsFrame(1, 2));
    // Only records advance the cursor — a session frame never does.
    sockets[0].sock.emitFrame(sessionFrame('running'));
    sockets[0].sock.emitClose(1011); // server error: retryable drop
    sockets[0].sock.emitFrame(recordsFrame(3));

    await vi.advanceTimersByTimeAsync(500); // backoff for attempt 1
    expect(sockets).toHaveLength(2);
    expect(sockets[1].afterSeq).toBe(2n);
    expect(sockets[1].query).toBe('after_seq=2');

    sockets[1].sock.emitFrame(sessionFrame('closed'));
    sockets[1].sock.emitClose(1000);
    const outcome = await p;
    expect(outcome).toMatchObject({
      type: 'done',
      session: { status: 'closed', error: null },
    });
  });

  it('resets the failure budget once a connection delivers a frame', async () => {
    const { openSocket, sockets } = makeOpenSocket();
    const p = streamSession({
      sessionId: 's',
      openSocket,
      onFrame: () => {},
      maxReconnects: 2,
    });
    // Two drops, each after a delivered frame: attempt resets each time, so
    // the stream survives past maxReconnects consecutive-failure budget.
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(1000);
      sockets[i].sock.emitFrame(recordsFrame(i + 1));
      sockets[i].sock.emitClose(1006);
    }
    await vi.advanceTimersByTimeAsync(1000);
    expect(sockets).toHaveLength(4);
    sockets[3].sock.emitFrame(sessionFrame('closed'));
    sockets[3].sock.emitClose(1000);
    await expect(p).resolves.toMatchObject({ type: 'done' });
  });

  it('surfaces a server error frame as an error outcome', async () => {
    const { openSocket, sockets } = makeOpenSocket();
    const p = streamSession({ sessionId: 's', openSocket, onFrame: () => {} });
    await vi.advanceTimersByTimeAsync(0);
    sockets[0].sock.emitFrame({ type: 'error', message: 'boom' });
    expect(await p).toEqual({ type: 'error', message: 'boom' });
  });

  it('gives up when the socket never connects after a couple of tries', async () => {
    const { openSocket, sockets } = makeOpenSocket();
    const p = streamSession({ sessionId: 's', openSocket, onFrame: () => {} });
    const rejection = expect(p).rejects.toBeInstanceOf(StreamUnavailableError);
    await vi.advanceTimersByTimeAsync(0);
    sockets[0].sock.emitError(new Error('ECONNREFUSED'));
    await vi.advanceTimersByTimeAsync(500);
    expect(sockets).toHaveLength(2);
    sockets[1].sock.emitError(new Error('ECONNREFUSED'));
    await rejection;
  });

  it('treats a failed openSocket (e.g. ticket fetch) as a retryable error', async () => {
    let calls = 0;
    const { openSocket, sockets } = makeOpenSocket();
    const flaky: OpenSocket = (args) => {
      calls++;
      if (calls === 1) throw new Error('ticket fetch failed');
      return openSocket(args);
    };
    const p = streamSession({
      sessionId: 's',
      openSocket: flaky,
      onFrame: () => {},
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(sockets).toHaveLength(1);
    sockets[0].sock.emitFrame(sessionFrame('closed'));
    sockets[0].sock.emitClose(1000);
    await expect(p).resolves.toMatchObject({ type: 'done' });
  });

  it('fails hard (StreamAuthError) on an auth-rejected close', async () => {
    const { openSocket, sockets } = makeOpenSocket();
    const p = streamSession({ sessionId: 's', openSocket, onFrame: () => {} });
    await vi.advanceTimersByTimeAsync(0);
    sockets[0].sock.emitClose(1008);
    await expect(p).rejects.toBeInstanceOf(StreamAuthError);
  });

  it('ignores a late open after aborting a connecting socket', async () => {
    const { openSocket, sockets } = makeOpenSocket();
    const controller = new AbortController();
    const p = streamSession({
      sessionId: 's',
      openSocket,
      onFrame: () => {},
      signal: controller.signal,
    });
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    sockets[0].sock.emitOpen();
    await expect(p).resolves.toEqual({ type: 'aborted' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ignores buffered frames after abort without restarting the heartbeat', async () => {
    const { openSocket, sockets } = makeOpenSocket();
    const controller = new AbortController();
    const onFrame = vi.fn(() => controller.abort());
    const p = streamSession({
      sessionId: 's',
      openSocket,
      onFrame,
      signal: controller.signal,
    });
    await vi.advanceTimersByTimeAsync(0);
    sockets[0].sock.emitOpen();
    sockets[0].sock.emitFrame(sessionFrame('running'));
    sockets[0].sock.emitFrame(recordsFrame(1));
    await expect(p).resolves.toEqual({ type: 'aborted' });
    expect(sockets[0].sock.closed).toBe(true);
    expect(onFrame).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['before', 'during'])(
    'cancels a retry when aborted %s backoff',
    async (when) => {
      const { openSocket, sockets } = makeOpenSocket();
      const controller = new AbortController();
      const p = streamSession({
        sessionId: 's',
        openSocket,
        onFrame: () => {},
        signal: controller.signal,
      });
      await vi.advanceTimersByTimeAsync(0);
      sockets[0].sock.emitClose(1006);
      if (when === 'during') {
        await vi.advanceTimersByTimeAsync(0);
        expect(vi.getTimerCount()).toBe(1);
      }
      controller.abort();
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
      await expect(p).resolves.toEqual({ type: 'aborted' });
      expect(sockets).toHaveLength(1);
    }
  );
});
