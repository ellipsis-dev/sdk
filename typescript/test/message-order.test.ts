import { describe, expect, it } from 'vitest';
import type { LogRecord } from '../src/types';
import {
  groupRecordsToChatTurns,
  splitLedger,
  entryBody,
  isWorkFold,
} from '../src/store';
import { logRecord } from './records';

const at = (s: number) =>
  new Date(Date.UTC(2026, 8, 12, 13, 45, s)).toISOString();
// The session, whose opening prompt becomes message zero.
const session = {
  harness: { type: 'codex' },
  prompt: 'Update the docs',
  created_at: at(0),
};
// A record at second `seq`. `text` is the body's text.
const record = (
  seq: number,
  eventName: string,
  fields: Record<string, unknown>,
  messageId: string | null = null
): LogRecord => {
  const { text, ...rest } = fields;
  return logRecord(eventName, rest, {
    seq,
    uid: `record-${seq}`,
    messageId,
    time: at(seq),
    body: typeof text === 'string' ? text : undefined,
  });
};
// A message's record carries its text in the body; message zero is the
// opening prompt.
const received = (seq: number, id: string, body: string, index: number) =>
  record(seq, 'ellipsis.message.received', { index, text: body }, id);
const started = (seq: number, id: string) =>
  record(seq, 'ellipsis.message.started', {}, id);
const answer = (seq: number, text: string, messageId: string | null) =>
  record(seq, 'ellipsis.agent.message', { text }, messageId);
// One tool call: opened with no input, completed with it.
const tool = (
  seq: number,
  id: string,
  messageId: string,
  status: 'pending' | 'completed',
  args: Record<string, unknown> = {}
) =>
  record(
    seq,
    status === 'pending' ? 'ellipsis.tool.started' : 'ellipsis.tool.completed',
    { call_id: id, name: 'Bash', status, arguments: args, content: [] },
    messageId
  );
// A historical feed that recorded a follow-up before the opening message.
const initial = [
  received(2, 'followup', 'Open a PR', 1),
  started(3, 'opening'),
  received(4, 'opening', session.prompt, 0),
];
const ledger = (records: LogRecord[], opening = session) =>
  splitLedger(groupRecordsToChatTurns(records, opening)).entries;
const replies = (entries: ReturnType<typeof ledger>) =>
  entries.map((entry) => [
    entry.prompt,
    entry.turns.flatMap((turn) =>
      turn.nodes
        .filter((node) => node.kind === 'assistant')
        .map((node) => node.text)
    ),
  ]);
const toolCalls = (entries: ReturnType<typeof ledger>) =>
  entries.map((entry) =>
    entry.turns.flatMap((turn) =>
      turn.nodes.filter((node) => node.kind === 'tool')
    )
  );

describe('message ordering and answer ownership', () => {
  it('keeps the opening prompt visible while follow-ups arrive during preparation', () => {
    const entries = ledger([
      received(1, 'opening', session.prompt, 0),
      record(
        2,
        'ellipsis.environment.phase',
        { phase: 'image', phase_status: 'started' },
        'opening'
      ),
      received(3, 'followup', 'Open a PR', 1),
    ]);
    expect(entries.map((entry) => entry.prompt)).toEqual([
      'Update the docs',
      'Open a PR',
    ]);
    expect(entries[0].key).toBe('prompt');
    expect(entries.map((entry) => entry.progress?.phase)).toEqual([
      'preparing',
      'queued',
    ]);
  });

  it('shows the opening prompt from the session alone before any record lands', () => {
    const entries = ledger([]);
    expect(entries.map((entry) => [entry.key, entry.prompt])).toEqual([
      ['prompt', 'Update the docs'],
    ]);
    expect(entries[0].progress?.phase).toBe('preparing');
  });

  it('reconciles the opening message record with a start that preceded it', () => {
    const entries = ledger(initial);
    expect(entries.map((entry) => entry.prompt)).toEqual([
      session.prompt,
      'Open a PR',
    ]);
    expect(entries[0].key).toBe('prompt');
    expect(entries.map((entry) => entry.progress?.phase)).toEqual([
      'starting',
      'queued',
    ]);
  });

  it('repairs the historical opening-message order and gives each answer its own entry', () => {
    const entries = ledger([
      ...initial,
      answer(6, 'Docs updated', 'opening'),
      started(7, 'followup'),
      answer(8, 'PR opened', 'followup'),
    ]);
    expect(replies(entries)).toEqual([
      ['Update the docs', ['Docs updated']],
      ['Open a PR', ['PR opened']],
    ]);
    expect(entries[0].key).toBe('prompt');
    expect(entries[0].createdAt).toBe(session.created_at);
  });

  it('does not attach continued output to a follow-up that is still queued', () => {
    const entries = ledger([
      ...initial,
      answer(6, 'Still doing the first task', 'opening'),
      received(7, 'third', 'Also add tests', 2),
      answer(8, 'First task finished', 'opening'),
    ]);
    expect(replies(entries)).toEqual([
      [
        'Update the docs',
        ['Still doing the first task', 'First task finished'],
      ],
      ['Open a PR', []],
      ['Also add tests', []],
    ]);
  });

  it('gives steered content within one native turn to the message it answers', () => {
    // A follow-up accepted mid-turn: the agent keeps its native turn, but the
    // records after the start carry the new message id.
    const entries = ledger([
      ...initial,
      answer(6, 'Original work', 'opening'),
      started(7, 'followup'),
      answer(8, 'Steered work', 'followup'),
    ]);
    expect(replies(entries)).toEqual([
      ['Update the docs', ['Original work']],
      ['Open a PR', ['Steered work']],
    ]);
  });

  it('keeps a call opened before a steer on the message that opened it', () => {
    // Claude Code can open a call without its input, and a follow-up can be
    // steered in before the call completes under the follow-up's id.
    const entries = ledger([
      received(1, 'opening', session.prompt, 0),
      started(2, 'opening'),
      tool(3, 'toolu_1', 'opening', 'pending'),
      received(4, 'followup', 'Open a PR', 1),
      started(5, 'followup'),
      tool(6, 'toolu_1', 'followup', 'completed', { command: 'ls' }),
      answer(7, 'Steered work', 'followup'),
    ]);
    const calls = toolCalls(entries);
    expect(calls.map((nodes) => nodes.length)).toEqual([1, 0]);
    expect(calls[0][0]).toMatchObject({
      input: { command: 'ls' },
      summary: 'ls',
      completedAt: at(6),
    });
    expect(replies(entries)[1]).toEqual(['Open a PR', ['Steered work']]);
  });

  it('keeps a steered-into message in place until its turn ends', () => {
    // A follow-up steered into a running turn must not fold the message it
    // joins into "Worked for", or draw its edited files, while the agent still
    // works.
    const ended = (seq: number, id: string) =>
      record(seq, 'ellipsis.message.ended', { status: 'completed' }, id);
    const running = [
      received(1, 'opening', session.prompt, 0),
      started(2, 'opening'),
      answer(3, 'Reading the docs', 'opening'),
      tool(4, 'toolu_1', 'opening', 'pending'),
      received(5, 'followup', 'Open a PR', 1),
      started(6, 'followup'),
    ];
    const rows = (records: LogRecord[], index: number, now: number) =>
      entryBody(ledger(records)[index], {
        live: true,
        now: Date.parse(at(now)),
      }).items.map((item) => [item.text, item.loading === true]);
    // The call open at the hand-off folds like any other stretch of work, and
    // the follow-up draws the one loading row.
    expect(rows(running, 0, 7)).toEqual([
      ['Reading the docs', false],
      ['Worked for 3s', false],
    ]);
    expect(rows(running, 1, 7)).toEqual([['Working', true]]);
    const finished = [
      ...running,
      tool(8, 'toolu_1', 'followup', 'completed', { command: 'ls' }),
      answer(9, 'Opened the PR', 'followup'),
      ended(10, 'opening'),
      ended(11, 'followup'),
    ];
    expect(rows(finished, 0, 12)).toEqual([
      ['Reading the docs', false],
      ['Worked for 3s', false],
    ]);
    expect(rows(finished, 1, 12)).toEqual([['Opened the PR', false]]);
  });

  it('keeps an id reused after its message ended on the new message', () => {
    const entries = ledger([
      received(1, 'opening', session.prompt, 0),
      started(2, 'opening'),
      tool(3, 'call_1', 'opening', 'pending'),
      record(4, 'ellipsis.message.ended', { status: 'stopped' }, 'opening'),
      received(5, 'followup', 'Open a PR', 1),
      started(6, 'followup'),
      tool(7, 'call_1', 'followup', 'completed', { command: 'ls' }),
    ]);
    const calls = toolCalls(entries);
    expect(calls.map((nodes) => nodes.length)).toEqual([1, 1]);
    expect(calls[0][0]).toMatchObject({ input: {}, completedAt: null });
    expect(calls[1][0]).toMatchObject({ input: { command: 'ls' } });
  });

  it('keeps Claude replies attached to their started messages with queued follow-ups', () => {
    const claude = (seq: number, text: string, messageId: string) =>
      record(
        seq,
        'ellipsis.agent.message',
        { text, harness: 'claude_code' },
        messageId
      );
    expect(
      replies(
        ledger([
          ...initial,
          claude(6, 'Docs updated', 'opening'),
          started(7, 'followup'),
          claude(8, 'PR opened', 'followup'),
        ])
      )
    ).toEqual([
      ['Update the docs', ['Docs updated']],
      ['Open a PR', ['PR opened']],
    ]);
  });

  it('never deduplicates two messages with identical text', () => {
    const records = [...initial];
    records[0] = received(2, 'followup', session.prompt, 1);
    const entries = ledger([
      ...records,
      answer(6, 'First', 'opening'),
      started(7, 'followup'),
      answer(8, 'Second', 'followup'),
    ]);
    expect(replies(entries)).toEqual([
      [session.prompt, ['First']],
      [session.prompt, ['Second']],
    ]);
  });

  it('does not resurrect the opening prompt in truncated history', () => {
    expect(
      ledger([received(30, 'later', 'Continue', 3)]).map(
        (entry) => entry.prompt
      )
    ).toEqual(['Continue']);
  });

  it('does not give an unstamped native record to a pending message', () => {
    expect(
      replies(
        ledger([
          ...initial,
          received(6, 'later', 'Wait', 2),
          answer(7, 'Extra continuation', null),
        ])
      )[0]
    ).toEqual([session.prompt, ['Extra continuation']]);
  });

  it('keeps a successful work summary neutral when an intermediate command failed', () => {
    const failed = record(
      6,
      'ellipsis.tool.failed',
      {
        title: 'Run',
        call_id: 'cmd',
        status: 'failed',
        arguments: { command: 'rg missing' },
        content: [
          { type: 'content', content: { type: 'text', text: 'No matches' } },
        ],
      },
      'opening'
    );
    const body = entryBody(
      ledger([...initial, failed, answer(7, 'Done', 'opening')])[0],
      { live: false, now: Date.parse(at(8)) }
    );
    expect(body.items.find(isWorkFold)?.isError).not.toBe(true);
    expect([...body.members.values()].flat().some((item) => item.isError)).toBe(
      true
    );
  });
});
