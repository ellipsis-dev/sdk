// The pure shaping layer: record -> transcript items and cost folding. (The
// web and CLI renderers both draw from these; their platform tests cover
// colours/layout.)

import { describe, expect, it } from 'vitest';
import {
  groupRecordsToChatTurns,
  oneLine,
  recordToItems,
  summarizeToolInput,
} from '../src/store';
import type { LogRecord } from '../src/types';
import { logRecord } from './records';

// A record of `eventName` (null for environment output) with its snake_case
// fields. `text` is the body's text, and `lines` the lines of output it
// holds.
let seq = 0;
const record = (
  eventName: string | null,
  fields: Record<string, unknown> = {},
  options: { uid?: string; messageId?: string | null } = {}
): LogRecord => {
  const { text, lines, ...rest } = fields;
  const body = Array.isArray(lines)
    ? lines.join('\n')
    : typeof text === 'string'
      ? text
      : undefined;
  return logRecord(eventName, rest, { ...options, seq: ++seq, body });
};

describe('recordToItems', () => {
  it('renders lifecycle records as a notice', () => {
    const lifecycle = record('ellipsis.environment.ready', {
      repositories: ['acme/app'],
      duration_ms: 12300,
    });
    expect(recordToItems(lifecycle, 'k')).toEqual([
      {
        key: 'k',
        kind: 'notice',
        text: 'Environment ready, acme/app, 12.3s',
        spaceBefore: true,
      },
    ]);
    const ended = record(
      'ellipsis.message.ended',
      {
        status: 'failed',
        error: { reason: 'budget_hit', detail: 'Budget exhausted' },
      },
      { messageId: 'm1' }
    );
    expect(recordToItems(ended, 'k').map((i) => i.text)).toEqual([
      'Budget exhausted',
    ]);
  });

  const repo = (over: Record<string, unknown>) => ({
    full_name: 'acme/api',
    local_commit: null,
    local_uncommitted_files: [],
    remote_branch: null,
    remote_commit: null,
    commits: [],
    commits_total: 0,
    prs: [],
    ...over,
  });

  it('renders what the session did on GitHub as a notice', () => {
    const opened = record('ellipsis.github.pull_request.opened', {
      scm: {
        github: {
          repos: [
            repo({
              prs: [
                {
                  number: 512,
                  url: 'https://github.com/acme/api/pull/512',
                  title: null,
                  gh_pr_id: null,
                  pull_request: null,
                },
              ],
            }),
          ],
        },
      },
    });
    const commit = (sha: string) => ({
      sha,
      subject: 'Add the login page',
      committed_at: '2026-12-01T00:00:00Z',
      pushed: true,
    });
    const pushed = record('ellipsis.github.commit.pushed', {
      scm: {
        github: {
          repos: [
            repo({
              remote_branch: 'ellipsis/login',
              remote_commit: 'bbb',
              commits: [commit('bbb'), commit('aaa')],
              commits_total: 2,
            }),
          ],
        },
      },
    });
    expect(
      [opened, pushed].flatMap((r) => recordToItems(r, 'k').map((i) => i.text))
    ).toEqual([
      'Opened pull request https://github.com/acme/api/pull/512',
      'Pushed ellipsis/login to acme/api',
    ]);
    expect(
      groupRecordsToChatTurns([opened, pushed]).filter(
        (turn) => turn.role === 'lifecycle'
      )
    ).toEqual([]);
  });
});
describe('summaries', () => {
  it('summarizes common tool inputs to their salient field', () => {
    expect(summarizeToolInput('Read', { file_path: '/tmp/x' })).toBe('/tmp/x');
    expect(summarizeToolInput('Grep', { pattern: 'foo', path: 'src' })).toBe(
      'foo in src'
    );
    expect(summarizeToolInput('Unknown', {})).toBe('');
  });

  it('collapses whitespace and truncates one-liners', () => {
    expect(oneLine('a\n  b\tc', 10)).toBe('a b c');
    expect(oneLine('abcdefghij', 5)).toBe('ab...');
  });
});

describe('groupRecordsToChatTurns environment grouping', () => {
  const lifecycle = (
    id: string,
    eventName: string | null,
    fields: Record<string, unknown> = {},
    messageId: string | null = null
  ) => record(eventName, fields, { uid: id, messageId });

  it("folds one turn's environment records into one card, across another lifecycle line", () => {
    // The card opens with the first phase; a line for another turn's outcome
    // may land between it and its later records (restore, hook output).
    // Those must fold back into the SAME card — requiring the immediately
    // previous turn to be the card was the orphan-card bug.
    const turns = groupRecordsToChatTurns([
      lifecycle(
        'r1',
        'ellipsis.environment.phase',
        { phase: 'image', phase_status: 'started' },
        'm1'
      ),
      lifecycle(
        'r2',
        'ellipsis.environment.ready',
        { repositories: ['o/r'] },
        'm1'
      ),
      lifecycle(
        'r3',
        'ellipsis.message.ended',
        { message_id: 'm0', status: 'failed' },
        'm0'
      ),
      lifecycle(
        'r4',
        'ellipsis.environment.phase',
        { phase: 'restore', phase_status: 'completed', duration_ms: 2100 },
        'm1'
      ),
      lifecycle(
        'r5',
        null,
        {
          phase: 'hooks',
          step: 'post_start',
          iostream: 'stdout',
          chunk: 0,
          lines: ['hook line'],
        },
        'm1'
      ),
      lifecycle(
        'r6',
        null,
        {
          phase: 'hooks',
          step: 'post_start',
          iostream: 'stdout',
          chunk: 1,
          lines: ['second line'],
        },
        'm1'
      ),
    ]);
    // One environment card (phase+ready+restore+hook output) + the divider.
    expect(turns).toHaveLength(2);
    const [card, divider] = turns;
    expect(card.messageId).toBe('m1');
    expect(
      card.nodes.map((n) => (n.kind === 'lifecycle' ? n.eventName : n.kind))
    ).toEqual([
      'ellipsis.environment.phase',
      'ellipsis.environment.ready',
      'ellipsis.environment.phase',
      null,
    ]);
    // Consecutive output chunks of one step collapse into one node that
    // keeps the whole log.
    expect(card.nodes[3]).toMatchObject({
      step: 'post_start',
      text: 'post_start, second line',
      lines: ['hook line', 'second line'],
    });
    expect(divider.nodes[0]).toMatchObject({
      kind: 'lifecycle',
      eventName: 'ellipsis.message.ended',
      text: 'Message failed',
    });
  });

  it("a later turn's environment begins a fresh card, never folds back", () => {
    const turns = groupRecordsToChatTurns([
      lifecycle(
        'r1',
        'ellipsis.environment.phase',
        { phase: 'image', phase_status: 'started' },
        'm1'
      ),
      lifecycle(
        'r2',
        'ellipsis.environment.ready',
        { repositories: ['o/r'] },
        'm1'
      ),
      lifecycle(
        'r3',
        'ellipsis.environment.phase',
        { phase: 'restore', phase_status: 'started' },
        'm2'
      ),
    ]);
    expect(turns).toHaveLength(2);
    expect(turns[0].messageId).toBe('m1');
    expect(turns[1].messageId).toBe('m2');
    expect(turns[1].nodes[0]).toMatchObject({
      eventName: 'ellipsis.environment.phase',
    });
  });
});

describe('managed ACP sessions', () => {
  const event = (eventName: string, fields: Record<string, unknown>) =>
    record(
      eventName,
      { ...fields, harness: 'antigravity' },
      { messageId: 'm' }
    );
  // A tool call's update, whose status names its event.
  const tool = (fields: Record<string, unknown>) =>
    event(
      fields.status === 'failed'
        ? 'ellipsis.tool.failed'
        : fields.status === 'completed'
          ? 'ellipsis.tool.completed'
          : 'ellipsis.tool.started',
      fields
    );
  it('renders tool updates once and closes the turn', () => {
    const calls = [
      tool({ call_id: 'tool-1', title: 'Run', status: 'pending' }),
      tool({
        call_id: 'tool-1',
        title: 'Run',
        status: 'completed',
        arguments: { command: 'pwd' },
        content: [
          { type: 'content', content: { type: 'text', text: '/sandbox' } },
        ],
      }),
    ];
    const answer = event('ellipsis.agent.message', { text: 'Done' });
    expect(recordToItems(answer, 'key')).toMatchObject([
      { kind: 'assistant', text: 'Done' },
    ]);
    expect(recordToItems(calls[1], 'key')).toMatchObject([
      { kind: 'tool_result', text: '/sandbox' },
    ]);
    const [turn] = groupRecordsToChatTurns([
      ...calls,
      answer,
      event('ellipsis.agent.result', {}),
    ]);
    expect(turn.nodes).toMatchObject([
      {
        kind: 'tool',
        name: 'Run',
        input: { command: 'pwd' },
        result: '/sandbox',
      },
      { kind: 'assistant', text: 'Done' },
    ]);
    expect(turn.completedAt).toBe('2026-01-01T00:00:00.000Z');
  });
  it('matches out-of-order tool completions by id and displays raw output', () => {
    const events = [
      tool({ call_id: 'a', name: 'First', status: 'pending' }),
      tool({ call_id: 'b', name: 'Second', status: 'pending' }),
      tool({ call_id: 'b', status: 'completed', result: 'OK' }),
    ].flatMap((record, index) => recordToItems(record, String(index)));
    expect(events[2]).toMatchObject({
      kind: 'tool_result',
      toolId: 'b',
      text: 'OK',
    });
  });
  it('keeps ACP file changes even without provider-specific tool input', () => {
    const [turn] = groupRecordsToChatTurns([
      tool({
        call_id: 'a',
        status: 'completed',
        title: 'Patch',
        content: [
          { type: 'diff', path: 'new.txt', oldText: null, newText: 'hello' },
          { type: 'diff', path: 'old.txt', oldText: 'old', newText: 'new' },
        ],
      }),
    ]);
    expect(turn.nodes).toMatchObject([
      {
        kind: 'tool',
        changes: [
          { path: 'new.txt', before: '', after: 'hello' },
          { path: 'old.txt', before: 'old', after: 'new' },
        ],
      },
    ]);
  });
  it('marks failed turns and omits duplicate JSON output', () => {
    const [first, second] = groupRecordsToChatTurns([
      event('ellipsis.agent.message', { text: '{"ok":true}' }),
      event('ellipsis.agent.result', { structured_output: { ok: true } }),
      event('ellipsis.agent.error', { text: 'No output' }),
    ]);
    expect(first.nodes).toHaveLength(1);
    expect(second.isError).toBe(true);
  });
});
