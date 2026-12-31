import { describe, expect, it } from 'vitest';
import type { LogRecord } from '../src/types';
import {
  entryBody,
  groupRecordsToChatTurns,
  isWorkFold,
  splitLedger,
  type LedgerEntry,
} from '../src/store';
import { logRecord } from './records';

const epoch = Date.parse('2026-09-11T18:56:58.250Z');
const at = (seconds: number) => new Date(epoch + seconds * 1000).toISOString();
// A record `seconds` after the epoch, positioned by its time. `text` is the
// body's text.
const record = (
  seconds: number,
  eventName: string,
  fields: Record<string, unknown>,
  messageId: string | null = null
): LogRecord => {
  const { text, ...rest } = fields;
  return logRecord(eventName, rest, {
    seq: Math.round(seconds * 1000),
    uid: `r:${seconds}`,
    messageId,
    time: at(seconds),
    body: typeof text === 'string' ? text : undefined,
  });
};
// The agent at work on a message.
const native = (
  seconds: number,
  eventName: string,
  fields: Record<string, unknown> = {},
  messageId = 'message'
) => record(seconds, eventName, fields, messageId);
// A message's record carries its text in the body.
const received = (seconds: number, id = 'message', index = 0) =>
  record(
    seconds,
    'ellipsis.message.received',
    { index, text: 'propose options' },
    id
  );
// Environment records carry the message they prepare for.
const environment = (
  seconds: number,
  eventName: string,
  fields: Record<string, unknown>,
  messageId = 'message'
) => record(seconds, eventName, fields, messageId);
const started = (seconds: number, id = 'message') =>
  record(seconds, 'ellipsis.message.started', {}, id);
const ended = (
  seconds: number,
  id = 'message',
  status = 'completed',
  detail: string | null = null
) =>
  record(
    seconds,
    'ellipsis.message.ended',
    { status, error: detail ? { reason: 'error', detail } : null },
    id
  );
const entries = (records: LogRecord[]) =>
  splitLedger(groupRecordsToChatTurns(records)).entries;
const body = (records: LogRecord[], now: number, live = true) =>
  entryBody(entries(records).at(-1)!, { live, now: epoch + now * 1000 });
// How long a message has run by its timing, at `now`: null before it starts.
const ran = (entry: LedgerEntry, now: number) => {
  const { startedAt, completedAt } = entry.progress!.timing;
  if (startedAt == null) return null;
  const end =
    completedAt == null ? epoch + now * 1000 : Date.parse(completedAt);
  return (end - Date.parse(startedAt)) / 1000;
};
const latest = (records: LogRecord[], now: number) =>
  ran(entries(records).at(-1)!, now);

// Relative timings from a production cold start: the environment is ready 4s
// after the message lands and the agent starts on it right after; native
// start follows by 2.1s, and the first displayable item arrives almost 10s
// after that.
const cold = [
  received(0),
  environment(1.481, 'ellipsis.environment.phase', {
    phase: 'restore',
    phase_status: 'started',
  }),
  environment(5.501, 'ellipsis.environment.ready', {
    repositories: [],
    duration_ms: 4020,
  }),
  started(5.526),
  environment(7.289, 'ellipsis.environment.ready', { duration_ms: 5526 }),
  native(7.65, 'ellipsis.context.updated'),
  native(15.391, 'ellipsis.agent.thought', { text: 'Considering options' }),
  native(31.346, 'ellipsis.agent.message', { text: 'Here are the options.' }),
  native(31.44, 'ellipsis.agent.result'),
  ended(31.475),
];

describe('message progress from lifecycle and native records', () => {
  it('keeps one work header through preparation, startup and work, and folds it on completion', () => {
    const phases = [
      [2, 'Preparing environment'],
      [3, 'Starting agent'],
      [5, 'Starting agent'],
      [6, 'Working'],
      [7, 'Considering options'],
    ] as const;
    for (const [length, label] of phases) {
      const result = body(cold.slice(0, length), 20);
      expect(result.items.map((item) => item.text)).toEqual([label]);
      expect(result.items[0]).toMatchObject({
        key: 'work:msg:message',
        loading: true,
      });
      // The thought is work, so the live header holds it.
      expect(
        result.members.get('work:msg:message')?.map((item) => item.text)
      ).toEqual(length === 7 ? ['Considering options'] : undefined);
      expect(
        [...result.members.values()].flat().some((item) => item.loading)
      ).toBe(false);
    }
    expect(latest(cold.slice(0, 2), 2)).toBeNull();
    expect(latest(cold.slice(0, 5), 8)).toBeCloseTo(2.474);
    // The clock advances even though nothing can render yet.
    expect(latest(cold.slice(0, 6), 11.75)).toBeCloseTo(6.224);
    expect(latest(cold.slice(0, 7), 20)).toBeCloseTo(14.474);
    const settled = body(cold, 100, false);
    expect(settled.items.map((item) => item.text)).toEqual([
      'Thought for 26s',
      'Here are the options.',
    ]);
    expect(latest(cold, 100)).toBeCloseTo(25.949);
    expect(isWorkFold(settled.items[0])).toBe(true);
    expect(body(cold, 200, false)).toEqual(settled);
    // A late session status frame cannot revive a completed turn.
    expect(body(cold, 200).items.some((item) => item.loading)).toBe(false);
  });

  it('starts a warm follow-up immediately and times only its own turn', () => {
    const records = [
      ...cold,
      received(40, 'followup', 1),
      started(41, 'followup'),
      native(41.2, 'ellipsis.context.updated', {}, 'followup'),
    ];
    const [first, second] = entries(records);
    expect(first.progress?.phase).toBeNull();
    expect(second.progress?.phase).toBe('working');
    expect(ran(first, 45)).toBeCloseTo(25.949);
    expect(ran(second, 45)).toBe(4);
    expect(body(records, 45).items.map((item) => item.text)).toEqual([
      'Working',
    ]);
  });

  it('advances without an ellipsis.environment.ready record', () => {
    const records = cold.filter(
      (r) => r.eventName !== 'ellipsis.environment.ready'
    );
    expect(body(records.slice(0, 3), 6).items[0].text).toBe('Starting agent');
    expect(body(records.slice(0, 5), 10).items[0].text).toBe(
      'Considering options'
    );
  });

  it('stops a failed message clock before any native content arrives', () => {
    const records = [
      ...cold.slice(0, 4),
      ended(9, 'message', 'failed', 'The agent exited unexpectedly.'),
    ];
    const result = body(records, 100);
    expect(result.items.some((item) => item.loading)).toBe(false);
    expect(latest(records, 100)).toBeCloseTo(3.474);
    expect(result.items.at(-1)?.text).toBe('The agent exited unexpectedly.');
    expect(entries(records)[0].cancelled).toBe(true);
  });

  it('keeps a cancellation before the agent started visible and stops the clock', () => {
    const records = [
      ...cold.slice(0, 2),
      ended(3, 'message', 'cancelled', 'Budget exhausted'),
    ];
    const result = body(records, 10);
    expect(result.items.some((item) => item.loading)).toBe(false);
    expect(result.items.at(-1)?.text).toBe('Budget exhausted');
    expect(latest(records, 10)).toBeNull();
    expect(entries(records)[0].cancelled).toBe(true);
  });

  it('leaves one message at work when follow-ups are steered into a turn', () => {
    // Two follow-ups join the running turn of the opening message, which ends
    // all three only when the turn ends.
    const records = [
      ...cold.slice(0, 7),
      received(40, 'second', 1),
      started(40.2, 'second'),
      native(41, 'ellipsis.agent.thought', { text: 'Rethinking' }, 'second'),
      received(60, 'third', 2),
      started(60.2, 'third'),
      native(61, 'ellipsis.agent.thought', { text: 'Reading' }, 'third'),
    ];
    const [first, second, third] = entries(records);
    expect([first, second, third].map((e) => e.progress?.phase)).toEqual([
      null,
      null,
      'working',
    ]);
    expect(ran(first, 90)).toBeCloseTo(34.674);
    expect(ran(second, 90)).toBeCloseTo(20);
    expect(ran(third, 90)).toBeCloseTo(29.8);
    // Only the latest message keeps a loading row.
    const loading = [first, second, third].map((entry) =>
      entryBody(entry, { live: true, now: epoch + 90000 }).items.some(
        (item) => item.loading
      )
    );
    expect(loading).toEqual([false, false, true]);
    // The messages it took over settle at the hand-off, their work folded.
    expect([first, second].map((e) => e.progress?.handedOff)).toEqual([
      true,
      true,
    ]);
    expect(
      [first, second].map((entry) =>
        entryBody(entry, { live: true, now: epoch + 90000 }).items.map(
          (item) => item.text
        )
      )
    ).toEqual([['Thought for 35s'], ['Thought for 20s']]);
  });

  it('keeps the hand-off time when the steered turn ends', () => {
    const records = [
      ...cold.slice(0, 7),
      received(40, 'second', 1),
      started(40.2, 'second'),
      native(41, 'ellipsis.agent.thought', { text: 'Rethinking' }, 'second'),
      ended(70),
      ended(70.01, 'second'),
    ];
    const [first, second] = entries(records);
    expect([first.progress?.phase, second.progress?.phase]).toEqual([
      null,
      null,
    ]);
    expect(ran(first, 90)).toBeCloseTo(34.674);
    expect(ran(second, 90)).toBeCloseTo(29.81);
    // Once the turn ends, the message that was handed off settles too, even
    // under a late status frame that still says the session works.
    expect(first.progress?.handedOff).toBe(false);
    expect(
      entryBody(first, { live: true, now: epoch + 90000 }).items.map(
        (item) => item.text
      )
    ).toEqual(['Thought for 35s']);
  });

  it('keeps a queued message separate from the one being answered', () => {
    const records = [...cold.slice(0, 6), received(10, 'followup', 1)];
    const [first, second] = entries(records);
    expect(first.progress?.phase).toBe('working');
    expect(second.progress?.phase).toBe('queued');
    expect(latest(records, 11)).toBeNull();
  });

  it('binds a start that lands before its message is recorded', () => {
    const records = [started(0), received(0.1)];
    expect(body(records, 4).items[0].text).toBe('Starting agent');
    expect(latest(records, 4)).toBe(4);
  });

  it('uses agent activity for readiness and platform events for time', () => {
    const init = native(6, 'ellipsis.context.updated');
    const records = [...cold.slice(0, 4), init];
    expect(body(records, 10).items[0].text).toBe('Working');
    expect(latest(records, 10)).toBeCloseTo(4.474);
    records.push(ended(11));
    expect(latest(records, 100)).toBeCloseTo(5.474);
  });

  it('resumes a requeued message and times the retry from its own start', () => {
    const records = [
      ...cold.slice(0, 4),
      ended(9, 'message', 'failed'),
      record(9.1, 'ellipsis.message.requeued', {}, 'message'),
      environment(10, 'ellipsis.environment.phase', {
        phase: 'restore',
        phase_status: 'started',
      }),
    ];
    // The failed attempt's notice stays above the retry's one live row,
    // which keeps its place from preparation into work.
    const rows = (now: number) =>
      body(records, now).items.map((item) => [
        item.text,
        item.loading === true,
      ]);
    expect(rows(10)).toEqual([
      ['Message failed', false],
      ['Preparing environment', true],
    ]);
    expect(latest(records, 10)).toBeNull();
    records.push(started(11), native(12, 'ellipsis.context.updated', {}));
    expect(rows(15)).toEqual([
      ['Message failed', false],
      ['Working', true],
    ]);
    expect(latest(records, 15)).toBeCloseTo(4);
    expect(entries(records)[0].cancelled).toBe(false);
  });
});
