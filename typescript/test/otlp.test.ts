// The helpers that read the session log's OTLP JSON (src/otlp.ts): taking
// the record out of an entry, decoding its attributes, and its snake_case
// event view.

import { describe, expect, it } from 'vitest';
import {
  attributes,
  EVENTS,
  eventAttributes,
  events,
  feedSeq,
  logRecords,
  recordUid,
} from '../src';
import type { LogRecord, LogsData } from '../src/types';
import { entry, logRecord } from './records';

const raw = (attributes: LogRecord['attributes'], eventName?: string) =>
  ({
    attributes,
    severityNumber: 9,
    timeUnixNano: '1767225600000000000',
    ...(eventName ? { eventName } : {}),
  }) as LogRecord;

describe('logRecords', () => {
  it('returns the record of an entry', () => {
    const record = logRecord('ellipsis.agent.message', {}, { body: 'hi' });
    expect(logRecords(entry(record))).toEqual([record]);
  });

  it('returns every record across resources and scopes, in order', () => {
    const [a, b, c] = [1, 2, 3].map((seq) =>
      logRecord('ellipsis.agent.message', {}, { seq })
    );
    const data: LogsData = {
      resourceLogs: [
        ...entry(a).resourceLogs,
        {
          resource: { attributes: [] },
          scopeLogs: [
            { scope: { name: 'one' }, logRecords: [b] },
            { scope: { name: 'two' }, logRecords: [c] },
          ],
        },
      ],
    };
    expect(logRecords(data)).toEqual([a, b, c]);
    expect(logRecords({ resourceLogs: [] })).toEqual([]);
  });
});

describe('attributes', () => {
  const record = raw([
    { key: 'text', value: { stringValue: 'hello' } },
    { key: 'flag', value: { boolValue: false } },
    { key: 'small', value: { intValue: '42' } },
    { key: 'negative', value: { intValue: '-7' } },
    { key: 'max_safe', value: { intValue: '9007199254740991' } },
    { key: 'past_safe', value: { intValue: '9007199254740993' } },
    { key: 'int64_min', value: { intValue: '-9223372036854775808' } },
    { key: 'ratio', value: { doubleValue: 0.25 } },
    { key: 'not_a_number', value: { doubleValue: 'NaN' } },
    { key: 'infinite', value: { doubleValue: '-Infinity' } },
    { key: 'bytes', value: { bytesValue: 'aGk=' } },
    { key: 'empty', value: {} },
    {
      key: 'list',
      value: {
        arrayValue: {
          values: [{ intValue: '1' }, { stringValue: 'two' }, {}],
        },
      },
    },
    {
      key: 'map',
      value: {
        kvlistValue: {
          values: [
            { key: 'nested', value: { kvlistValue: { values: [] } } },
            { key: 'count', value: { intValue: '18446744073709551615' } },
          ],
        },
      },
    },
    { key: 'empty_list', value: { arrayValue: {} } },
  ]);

  it('decodes every kind of value by attribute name', () => {
    expect(attributes(record)).toEqual({
      text: 'hello',
      flag: false,
      small: 42,
      negative: -7,
      max_safe: 9007199254740991,
      past_safe: 9007199254740993n,
      int64_min: -9223372036854775808n,
      ratio: 0.25,
      not_a_number: NaN,
      infinite: -Infinity,
      bytes: 'aGk=',
      empty: null,
      list: [1, 'two', null],
      map: { nested: {}, count: 18446744073709551615n },
      empty_list: [],
    });
  });

  it('is a number only when it is a safe integer', () => {
    const decoded = attributes(record);
    expect(typeof decoded.max_safe).toBe('number');
    expect(typeof decoded.past_safe).toBe('bigint');
  });

  it('decodes a record once, and the result cannot change', () => {
    const decoded = attributes(record);
    expect(attributes(record)).toBe(decoded);
    expect(Object.isFrozen(decoded)).toBe(true);
    expect(Object.isFrozen(decoded.list)).toBe(true);
  });

  it('reads the docs example: a failed tool call title', () => {
    const failed = logRecord('ellipsis.tool.failed', {
      call_id: 'call_1',
      title: 'npm test',
    });
    expect(attributes(failed)['ellipsis.tool.title']).toBe('npm test');
  });
});

describe('feedSeq and recordUid', () => {
  it('reads a position past 2^53 as an exact bigint', () => {
    const record = logRecord(
      'ellipsis.agent.message',
      {},
      { seq: 2n ** 63n - 1n, uid: 'rec_last' }
    );
    expect(feedSeq(record)).toBe(9223372036854775807n);
    expect(recordUid(record)).toBe('rec_last');
    expect(eventAttributes(record).feed_seq).toBe(9223372036854775807n);
  });

  it('reads a small position as a bigint too', () => {
    expect(feedSeq(logRecord('ellipsis.agent.message', {}, { seq: 3 }))).toBe(
      3n
    );
  });

  it('throws for a record without them', () => {
    const bare = raw([]);
    expect(() => feedSeq(bare)).toThrow('ellipsis.feed.seq');
    expect(() => recordUid(bare)).toThrow('log.record.uid');
  });
});

describe('eventAttributes', () => {
  it('names the attributes of a known event by their snake_case fields', () => {
    const record = logRecord(
      'ellipsis.message.ended',
      {
        status: 'failed',
        duration_ms: 1500,
        error: { reason: 'timeout', detail: 'Ran out of time.' },
        error_type: 'timeout',
      },
      { seq: 12, messageId: 'message_1', uid: 'rec_12', sessionId: 'session_1' }
    );
    const ended = eventAttributes(record) as events.MessageEnded;
    expect(ended).toEqual({
      uid: 'rec_12',
      feed_seq: 12n,
      session_id: 'session_1',
      message_id: 'message_1',
      status: 'failed',
      duration_ms: 1500,
      error: { reason: 'timeout', detail: 'Ran out of time.' },
      error_type: 'timeout',
    });
    expect(eventAttributes(record)).toBe(ended);
  });

  it('reads environment output, which has no event name', () => {
    const record = logRecord(
      null,
      { phase: 'setup', step: 'post_start', iostream: 'stdout', chunk: 3 },
      { messageId: 'message_1', body: 'npm ci\nadded 12 packages' }
    );
    expect(record.eventName).toBeUndefined();
    expect(eventAttributes(record)).toMatchObject({
      phase: 'setup',
      step: 'post_start',
      iostream: 'stdout',
      chunk: 3,
      message_id: 'message_1',
    });
  });

  it('gives an unknown event the attributes every record carries', () => {
    const record = raw(
      [
        { key: 'log.record.uid', value: { stringValue: 'rec_9' } },
        { key: 'ellipsis.feed.seq', value: { intValue: '9007199254740993' } },
        { key: 'gen_ai.conversation.id', value: { stringValue: 's' } },
        { key: 'ellipsis.message.id', value: { stringValue: 'm' } },
        { key: 'ellipsis.future.detail', value: { stringValue: 'new' } },
      ],
      'ellipsis.future.event'
    );
    expect(EVENTS.has('ellipsis.future.event')).toBe(false);
    expect(eventAttributes(record)).toEqual({
      uid: 'rec_9',
      feed_seq: 9007199254740993n,
      session_id: 's',
      message_id: 'm',
    });
    // The attribute stays readable by name.
    expect(attributes(record)['ellipsis.future.detail']).toBe('new');
  });

  it('leaves out an attribute its event does not name', () => {
    const record = raw(
      [
        { key: 'log.record.uid', value: { stringValue: 'rec_1' } },
        { key: 'ellipsis.feed.seq', value: { intValue: '1' } },
        { key: 'gen_ai.conversation.id', value: { stringValue: 's' } },
        { key: 'ellipsis.message.status', value: { stringValue: 'done' } },
        { key: 'constructor', value: { stringValue: 'not a field' } },
      ],
      'ellipsis.agent.message'
    );
    expect(eventAttributes(record)).toEqual({
      uid: 'rec_1',
      feed_seq: 1n,
      session_id: 's',
    });
  });
});

describe('EVENTS', () => {
  it('catalogs each event with its attributes model, severity, and body', () => {
    expect(EVENTS.get('ellipsis.message.ended')).toMatchObject({
      eventName: 'ellipsis.message.ended',
      attributes: 'MessageEnded',
      severityNumber: 9,
      body: null,
    });
    expect(EVENTS.get('ellipsis.tool.failed')?.severityNumber).toBe(13);
    expect(EVENTS.get('ellipsis.agent.error')?.severityNumber).toBe(17);
    expect(EVENTS.get(null)).toMatchObject({
      eventName: null,
      attributes: 'EnvironmentOutput',
      body: "The output's lines.",
    });
    expect(EVENTS.get('ellipsis.message.ended')?.fields).toMatchObject({
      'ellipsis.message.status': 'status',
      'ellipsis.feed.seq': 'feed_seq',
    });
    expect(events.COMMON_FIELDS['log.record.uid']).toBe('uid');
  });
});
