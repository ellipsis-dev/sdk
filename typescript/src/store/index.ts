// The session transcript store: feed it every frame the stream client
// delivers (and nothing else) and it maintains the renderable state of one
// session — the session snapshot, the committed record log, the ephemeral
// delta overlay, the resume cursor, and the derived chat-turn grouping.
// Framework-free: `subscribe`/`getSnapshot` are shaped for React's
// useSyncExternalStore, but any renderer can poll the snapshot.
//
// The log holds the OTLP `LogRecord` of each entry the stream or a records
// page delivers, in `ellipsis.feed.seq` order.

import type { LogRecord, LogsData } from '../generated/frames';
import type { Session, StreamFrame } from '../types';
import type { ChatTurn } from './chatTurns';
import { groupRecordsToChatTurns } from './chatTurns';
import { orderedRecords, recordView } from './logRecord';

export * from './chatTurns';
export * from './derive';
export * from './layout';
export * from './ledger';
export * from './activity';
export type { MessageProgress, MessageTiming, WorkPhase } from './progress';
export * from './lifecycle';
export * from './transcript';
export { agentContent } from './agentRecord';
export type { StreamFrame } from '../types';

// Permanent closure: the session can take no more messages.
export function isConversationOver(session: Session): boolean {
  return session.status === 'closed';
}

export interface SessionTranscriptSnapshot {
  // The public session, resent whole on any change.
  session: Session | null;
  // The committed record log, ordered by `ellipsis.feed.seq`, replay + live.
  records: readonly LogRecord[];
  // Every message id the server has recorded on this stream: a record
  // carried it as its `ellipsis.message.id`, the message's own
  // `ellipsis.message.received` record included. An optimistic chip whose id
  // lands here is the server's to render, so the local copy retires.
  acknowledgedMessageIds: ReadonlySet<string>;
  // The in-progress assistant response streamed via `delta` frames — cleared
  // when the committed record lands (it supersedes the partial text).
  liveText: string;
  // Latest readable reasoning-summary prefix. Ephemeral replacement state,
  // retained across tool records and cleared when the agent writes or stops.
  liveSummary: string;
  // Cumulative output-token count for the in-progress response, or null when
  // nothing is streaming.
  liveOutputTokens: number | null;
  // When we last heard anything over the socket (epoch ms), including the
  // keepalive heartbeat — "alive but quiet" vs "we've lost the connection". Null
  // until the first frame.
  lastEventAt: number | null;
  // The session is closed for good (a session frame with status `closed`).
  conversationOver: boolean;
}

// Seed a store from REST results — the fetched session plus the entries of
// its stored records pages, in any order — as synthetic frames through the
// same ingest path the live stream uses, so the first paint is instant and a
// streamSession started from `store.cursor` resumes past the seeded history
// instead of replaying it. Every REST-then-stream client needs exactly this
// dance; it lives here so none of them hand-build frames.
export function seedTranscriptStore(
  store: SessionTranscriptStore,
  seed: {
    session: Session;
    records: readonly LogsData[];
  }
): void {
  store.ingest({ type: 'session', session: seed.session });
  if (seed.records.length)
    store.ingest({ type: 'records', records: [...seed.records] });
}

const EMPTY_SNAPSHOT: SessionTranscriptSnapshot = {
  session: null,
  records: [],
  acknowledgedMessageIds: new Set(),
  liveText: '',
  liveSummary: '',
  liveOutputTokens: null,
  lastEventAt: null,
  conversationOver: false,
};

// The pre-first-frame snapshot; also the stable server-side snapshot for
// React's useSyncExternalStore SSR path.
export function emptySessionTranscriptSnapshot(): SessionTranscriptSnapshot {
  return EMPTY_SNAPSHOT;
}

export class SessionTranscriptStore {
  private snapshot: SessionTranscriptSnapshot = EMPTY_SNAPSHOT;
  private listeners = new Set<() => void>();
  private acknowledged = new Set<string>();
  // The resume cursor: the highest `ellipsis.feed.seq` received via records
  // frames. Only records advance it — never session or checkpoint frames.
  // streamSession tracks its own copy; this one seeds a NEW streamSession
  // call (e.g. a page-level reconnect after unmount) from already-held
  // state.
  private cursorSeq = 0n;
  // Derived-turn cache, keyed on the records array identity.
  private turnsFor: readonly LogRecord[] | null = null;
  private turnsSession: Session | null = null;
  private turnsCache: ChatTurn[] = [];
  private summaryMessageId: string | null = null;

  get cursor(): bigint {
    return this.cursorSeq;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): SessionTranscriptSnapshot => this.snapshot;

  // The chat-turn grouping of the current record log (memoized per
  // records_append batch) — what a chat-style transcript renders.
  chatTurns = (): ChatTurn[] => {
    const records = this.snapshot.records;
    if (
      this.turnsFor !== records ||
      this.turnsSession !== this.snapshot.session
    ) {
      this.turnsCache = groupRecordsToChatTurns(records, this.snapshot.session);
      this.turnsFor = records;
      this.turnsSession = this.snapshot.session;
    }
    return this.turnsCache;
  };

  // Older history, read apart from the stream (the entries of a
  // newest-first records page): the records before the ones held go in ahead
  // of them, in feed order. The resume cursor stays with the newest record,
  // and nothing live changes.
  prepend = (older: readonly LogsData[]): void => {
    const prev = this.snapshot;
    const first = prev.records.length ? recordView(prev.records[0]).seq : null;
    const fresh: LogRecord[] = [];
    let last: bigint | null = null;
    for (const record of orderedRecords(older)) {
      const { seq } = recordView(record);
      if ((first !== null && seq >= first) || (last !== null && seq <= last))
        continue;
      last = seq;
      fresh.push(record);
    }
    if (last === null) return;
    if (prev.records.length === 0 && last > this.cursorSeq) {
      this.cursorSeq = last;
    }
    let acknowledgedNew = false;
    for (const record of fresh) {
      const { messageId } = recordView(record);
      if (messageId != null) {
        this.acknowledged.add(messageId);
        acknowledgedNew = true;
      }
    }
    this.snapshot = {
      ...prev,
      records: [...fresh, ...prev.records],
      ...(acknowledgedNew
        ? { acknowledgedMessageIds: new Set(this.acknowledged) }
        : {}),
    };
    for (const listener of this.listeners) listener();
  };

  // Drop the partial text and reasoning preview. For a client that resumes a
  // stream it closed: the deltas sent while it was away are gone, so the
  // partial text it holds would run into text from later in the response.
  clearLive = (): void => {
    const prev = this.snapshot;
    if (
      prev.liveText === '' &&
      prev.liveSummary === '' &&
      prev.liveOutputTokens === null
    )
      return;
    this.snapshot = {
      ...prev,
      liveText: '',
      liveSummary: '',
      liveOutputTokens: null,
    };
    for (const listener of this.listeners) listener();
  };

  // Ingest one frame from the stream client. Unknown frame types stamp
  // liveness and change nothing else.
  ingest = (rawFrame: StreamFrame): void => {
    const prev = this.snapshot;
    const next: SessionTranscriptSnapshot = {
      ...prev,
      lastEventAt: Date.now(),
    };

    const frame = rawFrame;
    switch (frame.type) {
      case 'records': {
        // The cursor advances on every record in the frame — including ones a
        // renderer shows as nothing. Guard against overlap anyway (a
        // server replaying from an older cursor after our state advanced).
        const fresh: LogRecord[] = [];
        let cursor = this.cursorSeq;
        for (const record of orderedRecords(frame.records)) {
          const { seq } = recordView(record);
          if (seq <= cursor) continue;
          cursor = seq;
          fresh.push(record);
        }
        if (fresh.length === 0) break;
        this.cursorSeq = cursor;
        next.records = [...prev.records, ...fresh];
        let acknowledgedNew = false;
        for (const record of fresh) {
          const { event, messageId } = recordView(record);
          if (messageId != null) {
            this.acknowledged.add(messageId);
            acknowledgedNew = true;
          }
          // The reasoning preview belongs to one message: another message
          // starting, or its own message ending, retires it.
          if (
            (event === 'ellipsis.message.started' &&
              messageId !== this.summaryMessageId) ||
            (event === 'ellipsis.message.ended' &&
              messageId === this.summaryMessageId)
          )
            next.liveSummary = '';
        }
        if (acknowledgedNew) {
          next.acknowledgedMessageIds = new Set(this.acknowledged);
        }
        // The committed record(s) supersede the partial text we've been
        // showing, so drop the live overlay.
        next.liveText = '';
        next.liveOutputTokens = null;
        break;
      }
      case 'session': {
        next.session = frame.session;
        next.conversationOver = isConversationOver(frame.session);
        // Nothing running means no reasoning to preview.
        if (frame.session.status !== 'running') next.liveSummary = '';
        break;
      }
      case 'delta': {
        if (frame.kind === 'thinking') {
          if (next.conversationOver) break;
          this.summaryMessageId = frame.message_id;
          if (frame.text != null) next.liveSummary = frame.text;
          break;
        }
        // Unknown kinds are ignored.
        if (frame.kind !== 'text') break;
        if (frame.text != null) {
          next.liveText = prev.liveText + frame.text;
          next.liveSummary = '';
        }
        if (frame.output_tokens != null)
          next.liveOutputTokens = frame.output_tokens;
        break;
      }
      case 'error': {
        next.liveSummary = '';
        break;
      }
      default:
        // checkpoint, heartbeat, and unknown future frames: liveness only.
        break;
    }

    this.snapshot = next;
    for (const listener of this.listeners) listener();
  };
}
