import { expect, it } from 'vitest';
import { recordUid } from '../src/otlp';
import { groupRecordsToChatTurns, recordToItems } from '../src/store';
import type { LogRecord } from '../src/types';
import { logRecord } from './records';

it.each(['claude_code', 'codex', 'antigravity'] as const)(
  'renders the shared %s transcript without mutating the feed',
  (harness) => {
    let seq = 0;
    // An agent record of `eventName`; `text` is the body's text.
    const event = (
      eventName: string,
      fields: Record<string, unknown>,
      messageId = 'first'
    ): LogRecord => {
      const { text, ...rest } = fields;
      seq += 1;
      return logRecord(
        eventName,
        { ...rest, harness },
        {
          seq,
          uid: String(seq),
          messageId,
          time: '2026-10-01T10:00:00Z',
          body: typeof text === 'string' ? text : undefined,
        }
      );
    };
    const events = [
      event('ellipsis.agent.thought', { text: 'Checking' }),
      event('ellipsis.agent.plan', { entries: [{ content: 'Read files' }] }),
      event('ellipsis.tool.started', {
        call_id: 't',
        name: 'Read',
        title: 'Read',
        status: 'in_progress',
        arguments: { path: 'README' },
      }),
      event('ellipsis.child.message', {
        parent_id: 't',
        text: 'A child reply',
      }),
      event('ellipsis.tool.completed', {
        call_id: 't',
        status: 'completed',
        content: [
          { type: 'content', content: { type: 'text', text: 'Guide' } },
        ],
      }),
      event('ellipsis.context.updated', { used: 20 }),
      event('ellipsis.agent.message', { text: 'Done' }),
      event('ellipsis.agent.result', {}),
      event(
        'ellipsis.tool.failed',
        { call_id: 't', title: 'Run', status: 'failed', result: 'failed' },
        'second'
      ),
      event('ellipsis.agent.error', { text: 'Stopped' }, 'second'),
    ];
    const snapshot = structuredClone(events);
    const items = events.flatMap((r) => recordToItems(r, recordUid(r)));
    expect(items.map((i) => i.text)).toEqual(
      expect.arrayContaining([
        'Checking',
        'Read files',
        'A child reply',
        'Guide',
        'Done',
        'Stopped',
      ])
    );
    const [first, second] = groupRecordsToChatTurns(events);
    expect(first.nodes.filter((n) => n.kind === 'tool')).toMatchObject([
      { name: 'Read', result: 'Guide', isError: false },
    ]);
    expect(second.nodes.filter((n) => n.kind === 'tool')).toMatchObject([
      { name: 'Run', isError: true },
    ]);
    expect(second.isError).toBe(true);
    expect(events).toEqual(snapshot);
  }
);
