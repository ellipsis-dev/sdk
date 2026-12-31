// How the store reads one record of the session log: its position, its
// event, the message it belongs to, when it happened, its attributes under
// their snake_case field names, and its body's text. Cached per record,
// since every derivation re-reads the whole log on each change.

import type { LogRecord, LogsData } from '../generated/frames';
import { eventAttributes, feedSeq, logRecords, recordUid } from '../otlp';

export interface RecordView {
  readonly uid: string;
  readonly seq: bigint;
  // The record's `eventName`, or null for environment output, which has
  // none.
  readonly event: string | null;
  readonly messageId: string | null;
  // When it happened, as an ISO 8601 timestamp.
  readonly createdAt: string;
  readonly fields: Readonly<Record<string, unknown>>;
  // The body's text, or '' when it has none.
  readonly body: string;
}

const views = new WeakMap<LogRecord, RecordView>();

function isoTime(timeUnixNano: string | undefined): string {
  try {
    return new Date(
      Number(BigInt(timeUnixNano ?? 0) / 1_000_000n)
    ).toISOString();
  } catch {
    return new Date(0).toISOString();
  }
}

export function recordView(record: LogRecord): RecordView {
  let view = views.get(record);
  if (view === undefined) {
    const fields = eventAttributes(record) as unknown as Readonly<
      Record<string, unknown>
    >;
    view = {
      uid: recordUid(record),
      seq: feedSeq(record),
      event: record.eventName ?? null,
      messageId:
        typeof fields.message_id === 'string' ? fields.message_id : null,
      createdAt: isoTime(record.timeUnixNano),
      fields,
      body: record.body?.stringValue ?? '',
    };
    views.set(record, view);
  }
  return view;
}

// The events the platform writes: the messages, the environment, the
// session, and what the session did on GitHub, with environment output,
// which has no event name. Every other record is the agent's.
const PLATFORM_PREFIXES = [
  'ellipsis.message.',
  'ellipsis.environment.',
  'ellipsis.session.',
  'ellipsis.github.',
];

export function isPlatformEvent(event: string | null | undefined): boolean {
  return (
    event == null ||
    PLATFORM_PREFIXES.some((prefix) => event.startsWith(prefix))
  );
}

// The records that tell an environment's story: its phases, its output, and
// its coming up.
export const ENVIRONMENT_EVENTS: ReadonlySet<string | null> = new Set([
  'ellipsis.environment.phase',
  null,
  'ellipsis.environment.ready',
]);

export function compareSeq(a: bigint, b: bigint): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// The records of some entries, in feed order.
export function orderedRecords(entries: readonly LogsData[]): LogRecord[] {
  return entries
    .flatMap(logRecords)
    .sort((a, b) => compareSeq(recordView(a).seq, recordView(b).seq));
}
