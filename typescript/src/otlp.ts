// Reading the session log. Every entry of a session's log (an item of a
// records page, a line of a download, an entry of a stream `records` frame)
// is an OTLP JSON `LogsData` holding one `LogRecord`. These helpers take the
// records out of an entry and decode a record's attributes, whose values OTLP
// JSON wraps by type (`{"stringValue": "…"}`, `{"intValue": "12"}`).
// Hand-written because OTLP JSON writes a 64-bit integer as a decimal string,
// which a generated type can only pass through.

import {
  COMMON_FIELDS,
  EVENTS,
  type SessionLogEvents,
} from './generated/events';
import type { LogRecord, LogsData } from './generated/frames';

/** An attribute value decoded from its OTLP JSON `AnyValue`. */
export type AttributeValue =
  | string
  | number
  | bigint
  | boolean
  | null
  | readonly AttributeValue[]
  | { readonly [key: string]: AttributeValue };

// The OTLP JSON `AnyValue`, as loosely as it can arrive: an encoder may write
// an `intValue` as a number, and an empty value is `{}`.
interface WireValue {
  stringValue?: string | null;
  boolValue?: boolean | null;
  intValue?: string | number | null;
  doubleValue?: number | string | null;
  bytesValue?: string | null;
  arrayValue?: { values?: readonly WireValue[] | null } | null;
  kvlistValue?: {
    values?: readonly { key: string; value?: WireValue | null }[] | null;
  } | null;
}

const FEED_SEQ = 'ellipsis.feed.seq';
const RECORD_UID = 'log.record.uid';

/** The records of one entry of a session's log, which holds one. */
export function logRecords(entry: LogsData): LogRecord[] {
  return (entry.resourceLogs ?? []).flatMap((resource) =>
    (resource.scopeLogs ?? []).flatMap((scope) => scope.logRecords ?? [])
  );
}

// A safe integer as a number, a larger one as a bigint.
function anyInt(raw: string | number): number | bigint {
  const value = Number(raw);
  if (Number.isSafeInteger(value)) return value;
  try {
    return BigInt(raw);
  } catch {
    return value;
  }
}

function decode(
  value: WireValue | null | undefined,
  int: (raw: string | number) => number | bigint
): AttributeValue {
  if (value == null) return null;
  if (value.stringValue != null) return value.stringValue;
  if (value.boolValue != null) return value.boolValue;
  if (value.intValue != null) return int(value.intValue);
  if (value.doubleValue != null) return Number(value.doubleValue);
  if (value.arrayValue != null)
    return Object.freeze(
      (value.arrayValue.values ?? []).map((item) => decode(item, int))
    );
  if (value.kvlistValue != null)
    return Object.freeze(
      Object.fromEntries(
        (value.kvlistValue.values ?? []).map((item) => [
          item.key,
          decode(item.value, int),
        ])
      )
    );
  if (value.bytesValue != null) return value.bytesValue;
  return null;
}

const decoded = new WeakMap<
  LogRecord,
  Readonly<Record<string, AttributeValue>>
>();

/**
 * A record's attributes, keyed by attribute name. An `intValue` is a
 * `number` when it is a safe integer, else a `bigint`. A `doubleValue` is a
 * `number`, a `bytesValue` its base64 string, an `arrayValue` an array, a
 * `kvlistValue` an object, and an empty value `null`.
 */
export function attributes(
  record: LogRecord
): Readonly<Record<string, AttributeValue>> {
  let result = decoded.get(record);
  if (result === undefined) {
    result = Object.freeze(
      Object.fromEntries(
        (record.attributes ?? []).map((item) => [
          item.key,
          decode(item.value, anyInt),
        ])
      )
    );
    decoded.set(record, result);
  }
  return result;
}

function attribute(record: LogRecord, key: string): WireValue | undefined {
  return (record.attributes ?? []).find((item) => item.key === key)?.value;
}

function seq(value: WireValue | null | undefined): bigint | null {
  const raw = value?.intValue ?? value?.stringValue;
  return raw == null ? null : BigInt(raw);
}

/** The record's position in the session's log (`ellipsis.feed.seq`). */
export function feedSeq(record: LogRecord): bigint {
  const position = seq(attribute(record, FEED_SEQ));
  if (position === null)
    throw new Error(`The record has no ${FEED_SEQ} attribute.`);
  return position;
}

/** The record's stable ID (`log.record.uid`), shared by repeated writes. */
export function recordUid(record: LogRecord): string {
  const uid = attribute(record, RECORD_UID)?.stringValue;
  if (uid == null)
    throw new Error(`The record has no ${RECORD_UID} attribute.`);
  return uid;
}

const views = new WeakMap<LogRecord, SessionLogEvents>();

/**
 * A record's attributes under the snake_case field names of its event in
 * `EVENTS`, such as `status` and `cost` for `ellipsis.message.ended`.
 * `feed_seq` is a `bigint` and every other integer a `number`. A record of an
 * event the SDK does not know has the attributes every record carries, and
 * an attribute its event does not name is left out.
 */
export function eventAttributes(record: LogRecord): SessionLogEvents {
  let view = views.get(record);
  if (view === undefined) {
    const fields =
      EVENTS.get(record.eventName ?? null)?.fields ?? COMMON_FIELDS;
    const result: Record<string, unknown> = {};
    for (const item of record.attributes ?? []) {
      if (!Object.prototype.hasOwnProperty.call(fields, item.key)) continue;
      const field = fields[item.key];
      result[field] =
        field === 'feed_seq' ? seq(item.value) : decode(item.value, Number);
    }
    view = Object.freeze(result) as unknown as SessionLogEvents;
    views.set(record, view);
  }
  return view;
}
