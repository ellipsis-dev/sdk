// Builders for the session log's OTLP JSON in tests: a record from its event
// name and snake_case fields, encoded the way the server encodes it, and the
// entry that holds it.

import { COMMON_FIELDS, EVENTS } from '../src/generated/events';
import type { AnyValue, LogRecord, LogsData } from '../src/generated/frames';

export function anyValue(value: unknown): AnyValue {
  if (value === null || value === undefined) return {};
  if (typeof value === 'boolean') return { boolValue: value };
  if (typeof value === 'bigint') return { intValue: value.toString() };
  if (typeof value === 'number')
    return Number.isInteger(value)
      ? { intValue: String(value) }
      : { doubleValue: value };
  if (typeof value === 'string') return { stringValue: value };
  if (Array.isArray(value))
    return { arrayValue: { values: value.map(anyValue) } };
  return {
    kvlistValue: {
      values: Object.entries(value as Record<string, unknown>).map(
        ([key, item]) => ({ key, value: anyValue(item) })
      ),
    },
  };
}

// Each field's attribute name, for an event's attributes model.
function attributeNames(eventName: string | null): Map<string, string> {
  const fields = EVENTS.get(eventName)?.fields ?? COMMON_FIELDS;
  return new Map(Object.entries(fields).map(([key, field]) => [field, key]));
}

export interface RecordOptions {
  seq?: number | bigint;
  messageId?: string | null;
  uid?: string;
  body?: string;
  // When it happened, as an ISO 8601 timestamp.
  time?: string;
  sessionId?: string;
}

let nextSeq = 1;

// A record of `eventName` (null for environment output) with `fields` under
// their snake_case names. Positions count up from 1 unless `seq` is given.
export function logRecord(
  eventName: string | null,
  fields: Record<string, unknown> = {},
  options: RecordOptions = {}
): LogRecord {
  const seq = BigInt(options.seq ?? nextSeq++);
  const names = attributeNames(eventName);
  const values: Record<string, unknown> = {
    uid: options.uid ?? `rec_${seq}`,
    feed_seq: seq,
    session_id: options.sessionId ?? 's',
    message_id: options.messageId,
    ...fields,
  };
  const attributes = Object.entries(values)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([field, value]) => {
      const key = names.get(field);
      if (key === undefined)
        throw new Error(`${eventName ?? 'environment output'} has no ${field}`);
      return { key, value: anyValue(value) };
    });
  return {
    attributes,
    ...(options.body === undefined
      ? {}
      : { body: { stringValue: options.body } }),
    ...(eventName === null ? {} : { eventName }),
    severityNumber: EVENTS.get(eventName)?.severityNumber ?? 9,
    timeUnixNano: String(
      BigInt(Date.parse(options.time ?? '2026-01-01T00:00:00Z')) * 1_000_000n
    ),
  };
}

// The entry that holds `record`, as a records page or frame carries it.
export function entry(record: LogRecord): LogsData {
  return {
    resourceLogs: [
      {
        resource: {
          attributes: [
            { key: 'service.name', value: { stringValue: 'ellipsis' } },
          ],
        },
        scopeLogs: [
          { scope: { name: 'ellipsis.agents' }, logRecords: [record] },
        ],
      },
    ],
  };
}
