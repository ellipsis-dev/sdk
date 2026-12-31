// The connect-style layout: ChatTurns → flat items, placement, tails.

import { describe, expect, it } from 'vitest';
import {
  BRANCH_GLYPH,
  chatTurnsToItems,
  entryBody,
  groupRecordsToChatTurns,
  gutterFor,
  layOutItems,
  splitLedger,
  tailLines,
  USER_BAR,
  type TranscriptItem,
} from '../src/store';
import type { LogRecord } from '../src/types';
import { logRecord, type RecordOptions } from './records';

let seq = 0;
// A record of `eventName` with its snake_case fields. `text` is the body's
// text.
const record = (
  eventName: string,
  fields: Record<string, unknown> = {},
  options: RecordOptions = {}
): LogRecord => {
  const { text, ...rest } = fields;
  seq += 1;
  return logRecord(eventName, rest, {
    seq,
    uid: `rec${seq}`,
    ...options,
    body: typeof text === 'string' ? text : undefined,
  });
};

const lifecycle = (
  eventName: string,
  fields: Record<string, unknown>,
  messageId: string | null = null
) => record(eventName, fields, { messageId });

const item = (over: Partial<TranscriptItem>): TranscriptItem => ({
  key: over.key ?? `i${++seq}`,
  kind: 'assistant',
  text: '',
  ...over,
});

describe('chatTurnsToItems', () => {
  it.each(['claude_code', 'codex', 'antigravity'] as const)(
    'preserves %s messages and times through active and settled chat',
    (source) => {
      const reply = (uid: string, time: string) =>
        record(
          'ellipsis.agent.message',
          { text: 'Hello', harness: source },
          { uid, messageId: 'm1', time }
        );
      const sentAt = '2026-01-01T10:00:00.000Z';
      const firstReplyAt = '2026-01-01T10:00:20.000Z';
      const secondReplyAt = '2026-01-01T10:00:45.000Z';
      const turns = groupRecordsToChatTurns([
        record(
          'ellipsis.message.received',
          { index: 0, text: 'Hi' },
          { messageId: 'm1', time: sentAt }
        ),
        lifecycle('ellipsis.message.started', {}, 'm1'),
        reply('first', firstReplyAt),
        reply('second', secondReplyAt),
      ]);
      const { entries } = splitLedger(turns);
      expect(entries).toHaveLength(1);
      expect(entries[0].createdAt).toBe(sentAt);
      expect(
        chatTurnsToItems(turns).find((item) => item.kind === 'user')?.createdAt
      ).toBe(sentAt);
      const activeBody = entryBody(entries[0], {
        live: true,
        now: Date.parse(secondReplyAt),
        liveText: 'Still working',
      });
      expect(
        activeBody.items
          .filter((item) => item.kind === 'assistant')
          .map((item) => item.text)
      ).toEqual(['Hello', 'Hello', 'Still working']);
      const body = entryBody(entries[0], {
        live: false,
        now: Date.parse(secondReplyAt),
      });
      expect(
        body.items
          .flatMap((item) => body.members.get(item.key) ?? [item])
          .filter((item) => item.kind === 'assistant')
          .map((item) => item.createdAt)
      ).toEqual([firstReplyAt, secondReplyAt]);
    }
  );

  it('pairs a tool call with its result and marks a failed turn', () => {
    const records = [
      lifecycle('ellipsis.message.received', { index: 0, text: 'do it' }, 'm'),
      record('ellipsis.agent.message', { text: 'On it.' }),
      record('ellipsis.tool.started', {
        call_id: 't1',
        title: 'Bash',
        arguments: { command: 'ls' },
        status: 'pending',
      }),
      record('ellipsis.tool.completed', {
        call_id: 't1',
        title: 'Bash',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'a\nb' } }],
      }),
      record('ellipsis.agent.error', { text: 'Failed' }),
    ];
    const items = chatTurnsToItems(groupRecordsToChatTurns(records));
    expect(items.map((i) => i.kind)).toEqual([
      'user',
      'assistant',
      'tool',
      'tool_result',
      'assistant',
      'summary',
    ]);
    expect(items[2].detail).toBe('(ls)');
    expect(items[3].gutter).toBe(BRANCH_GLYPH);
    expect(items[3].key).toBe(`${items[2].key}:r`);
    expect(items[5].isError).toBe(true);
  });

  it('marks only an answer that came after the environment started again', () => {
    const answered = (id: string) => [
      lifecycle('ellipsis.message.received', { index: 0, text: 'go' }, id),
      lifecycle('ellipsis.environment.awake', {}, id),
      record('ellipsis.agent.message', { text: 'Done.' }, { messageId: id }),
      lifecycle(
        'ellipsis.message.ended',
        { message_id: id, status: 'completed' },
        id
      ),
    ];
    const turns = groupRecordsToChatTurns([
      ...answered('m0'),
      ...answered('m1'),
    ]);
    expect(turns.map((turn) => [turn.role, turn.resumed])).toEqual([
      ['user', false],
      ['assistant', false],
      ['user', false],
      ['assistant', true],
    ]);
  });

  it('drops the environment story and logs the session closing', () => {
    const records = [
      lifecycle(
        'ellipsis.environment.phase',
        { phase: 'image', phase_status: 'started' },
        'm0'
      ),
      lifecycle(
        'ellipsis.environment.ready',
        { repositories: [], duration_ms: 4500 },
        'm0'
      ),
      record('ellipsis.agent.message', { text: 'Hi.' }),
      lifecycle(
        'ellipsis.message.ended',
        { message_id: 'm0', status: 'completed' },
        'm0'
      ),
      lifecycle('ellipsis.session.closed', {}),
    ];
    const items = chatTurnsToItems(groupRecordsToChatTurns(records));
    expect(items.map((i) => [i.kind, i.text])).toEqual([
      ['assistant', 'Hi.'],
      ['notice', 'Session closed'],
    ]);
  });

  it('draws your message where you sent it, above the environment prepared for it', () => {
    // The real record order of a send into a cold conversation: the inbox
    // takes the message, the environment comes up, the agent echoes the
    // message.
    const records = [
      lifecycle(
        'ellipsis.message.received',
        { index: 1, text: 'yo' },
        'smsg_1'
      ),
      lifecycle(
        'ellipsis.environment.phase',
        { phase: 'restore', phase_status: 'started' },
        'smsg_1'
      ),
      lifecycle(
        'ellipsis.environment.ready',
        { repositories: [], duration_ms: 2600 },
        'smsg_1'
      ),
      lifecycle('ellipsis.message.started', { message_id: 'smsg_1' }, 'smsg_1'),

      record(
        'ellipsis.agent.message',
        { text: 'Yo!' },
        { messageId: 'smsg_1' }
      ),
    ];
    const items = chatTurnsToItems(groupRecordsToChatTurns(records));
    expect(items.map((i) => [i.kind, i.text])).toEqual([
      ['user', 'yo'],
      ['assistant', 'Yo!'],
    ]);
    // Mid-preparation: the message is up, nothing else is.
    const preparing = chatTurnsToItems(
      groupRecordsToChatTurns(records.slice(0, 2))
    );
    expect(preparing.map((i) => [i.kind, i.text])).toEqual([['user', 'yo']]);
  });

  it('marks a message cancelled when answering it failed, and says why', () => {
    const records = [
      lifecycle(
        'ellipsis.message.received',
        { index: 0, text: 'go' },
        'smsg_1'
      ),
      lifecycle('ellipsis.message.started', { message_id: 'smsg_1' }, 'smsg_1'),
      lifecycle(
        'ellipsis.message.ended',
        {
          message_id: 'smsg_1',
          status: 'failed',
          error: {
            reason: 'missing_repo_access',
            detail: 'The agent cannot reach acme/app.',
          },
        },
        'smsg_1'
      ),
    ];
    const items = chatTurnsToItems(groupRecordsToChatTurns(records));
    expect(items.map((i) => [i.kind, i.text])).toEqual([
      ['user', 'go'],
      ['notice', 'The agent cannot reach acme/app.'],
    ]);
    expect(items[0].isError).toBe(true);
  });

  it('marks a message cancelled before the agent started on it', () => {
    // A message cancelled while still queued (a stop) ends without ever
    // starting; the message is marked all the same.
    const records = [
      lifecycle(
        'ellipsis.message.received',
        { index: 0, text: 'go' },
        'smsg_1'
      ),
      lifecycle(
        'ellipsis.message.ended',
        {
          message_id: 'smsg_1',
          status: 'cancelled',
          error: { reason: 'stopped' },
        },
        'smsg_1'
      ),
    ];
    const items = chatTurnsToItems(groupRecordsToChatTurns(records));
    expect(items.map((i) => [i.kind, i.text])).toEqual([
      ['user', 'go'],
      ['notice', 'Message cancelled'],
    ]);
    expect(items[0].isError).toBe(true);
  });

  it('clears cancellation when an echoed message is requeued after failure', () => {
    const turns = groupRecordsToChatTurns([
      lifecycle(
        'ellipsis.message.received',
        { index: 0, text: 'go' },
        'smsg_1'
      ),
      lifecycle('ellipsis.message.started', { message_id: 'smsg_1' }, 'smsg_1'),

      lifecycle(
        'ellipsis.message.ended',
        { message_id: 'smsg_1', status: 'failed' },
        'smsg_1'
      ),
      lifecycle(
        'ellipsis.message.requeued',
        { message_id: 'smsg_1' },
        'smsg_1'
      ),
    ]);

    const users = chatTurnsToItems(turns).filter((i) => i.kind === 'user');
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({ kind: 'user', text: 'go' });
    expect(users[0].isError).toBeUndefined();
    expect(splitLedger(turns).entries[0].cancelled).toBe(false);
  });

  it.each(['completed', 'failed', 'stopped'])(
    'uses the retry outcome when a requeued message is %s',
    (outcome) => {
      const turns = groupRecordsToChatTurns([
        lifecycle(
          'ellipsis.message.received',
          { index: 0, text: 'go' },
          'smsg_1'
        ),
        lifecycle(
          'ellipsis.message.started',
          { message_id: 'smsg_1' },
          'smsg_1'
        ),

        lifecycle(
          'ellipsis.message.ended',
          { message_id: 'smsg_1', status: 'failed' },
          'smsg_1'
        ),
        lifecycle(
          'ellipsis.message.requeued',
          { message_id: 'smsg_1' },
          'smsg_1'
        ),
        lifecycle(
          'ellipsis.message.started',
          { message_id: 'smsg_1' },
          'smsg_1'
        ),

        lifecycle(
          'ellipsis.message.ended',
          { message_id: 'smsg_1', status: outcome },
          'smsg_1'
        ),
      ]);

      const { entries } = splitLedger(turns);
      expect(entries).toHaveLength(1);
      expect(entries[0].cancelled).toBe(outcome !== 'completed');
    }
  );

  it('clears only the requeued message when several messages failed together', () => {
    const turns = groupRecordsToChatTurns([
      lifecycle(
        'ellipsis.message.received',
        { index: 0, text: 'first' },
        'smsg_1'
      ),
      lifecycle(
        'ellipsis.message.received',
        { index: 1, text: 'second' },
        'smsg_2'
      ),
      lifecycle('ellipsis.message.started', { message_id: 'smsg_1' }, 'smsg_1'),
      lifecycle('ellipsis.message.started', { message_id: 'smsg_2' }, 'smsg_2'),
      lifecycle(
        'ellipsis.message.ended',
        { message_id: 'smsg_1', status: 'failed' },
        'smsg_1'
      ),
      lifecycle(
        'ellipsis.message.ended',
        { message_id: 'smsg_2', status: 'failed' },
        'smsg_2'
      ),
      lifecycle(
        'ellipsis.message.requeued',
        { message_id: 'smsg_2' },
        'smsg_2'
      ),
    ]);

    expect(
      splitLedger(turns).entries.map(({ prompt, cancelled }) => ({
        prompt,
        cancelled,
      }))
    ).toEqual([
      { prompt: 'first', cancelled: true },
      { prompt: 'second', cancelled: false },
    ]);
  });
});

describe('layOutItems', () => {
  it('stacks consecutive tool activity and thinking, and nothing else', () => {
    const placed = layOutItems([
      item({ kind: 'user', text: 'hi' }),
      item({ kind: 'tool', text: 'Bash' }),
      item({ kind: 'tool_result', text: 'ok' }),
      item({ kind: 'thinking', text: 'hmm' }),
      item({ kind: 'assistant', text: 'done' }),
      item({ kind: 'notice', text: 'closed' }),
    ]);
    expect(placed.map((p) => [p.item.kind, p.nested, p.attach])).toEqual([
      ['user', false, false],
      ['tool', false, false],
      ['tool_result', false, true],
      ['thinking', false, true],
      ['assistant', false, false],
      ['notice', false, false],
    ]);
  });
});

describe('classification', () => {
  it('classifies items', () => {
    expect(gutterFor(item({ kind: 'user' }))).toBe(USER_BAR);
    expect(gutterFor(item({ kind: 'notice' }))).toBe('✦');
    expect(gutterFor(item({ kind: 'tool_result', gutter: '⎿' }))).toBe('⎿');
  });
});

describe('tailLines', () => {
  it('keeps the newest lines and counts what scrolled past', () => {
    expect(tailLines('a\nb\nc\nd', 2)).toEqual({ body: 'c\nd', hidden: 2 });
    expect(tailLines('a\nb', 6)).toEqual({ body: 'a\nb', hidden: 0 });
  });
});
