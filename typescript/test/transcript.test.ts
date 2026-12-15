// The pure shaping layer: record -> transcript items, tool-run collapsing,
// pending-call inference, and cost folding. (The web and CLI renderers both
// draw from these; their platform tests cover colours/layout.)

import { describe, expect, it } from 'vitest';
import {
  claudePayload,
  collapseToolRuns,
  eventToItems,
  foldCosts,
  groupRecordsToChatTurns,
  oneLine,
  pendingToolCalls,
  recordToItems,
  summarizeToolInput,
} from '../src/store';
import type { ClaudeNativeEvent, SdkRecord, SessionRecord } from '../src/types';

const record = (over: Partial<SessionRecord>): SessionRecord =>
  ({
    id: 'rec',
    session_id: 's',
    message_id: null,
    feed_seq: 1,
    source: 'claude_code',
    record_type: 'assistant',
    record_format: 'claude_jsonl@1',
    payload: {},
    tools: null,
    tokens_info: null,
    cost: null,
    duration: null,
    model: null,
    created_at: '2026-01-01T00:00:00+00:00',
    kind:
      over.record_format === 'ellipsis_lifecycle@1'
        ? 'platform'
        : 'claude_code',
    ...over,
  }) as SessionRecord;

const claude = (payload: Record<string, unknown>): SdkRecord =>
  claudePayload(record({ payload: payload as ClaudeNativeEvent }))!;

const assistant = (content: unknown): SdkRecord =>
  claude({
    type: 'assistant',
    message: { type: 'message', role: 'assistant', model: 'opus', content },
  });

const result = (over: Record<string, unknown>): SdkRecord =>
  claude({
    type: 'result',
    subtype: 'success',
    is_error: false,
    num_turns: 1,
    duration_ms: 0,
    duration_api_ms: 0,
    ...over,
  });

const system = (
  subtype: string,
  data: Record<string, unknown> = {}
): SdkRecord => claude({ type: 'system', subtype, ...data });

describe('eventToItems', () => {
  it('shapes an assistant turn with text, thinking, and tool calls in order', () => {
    const event = assistant([
      { type: 'thinking', thinking: 'hmm', signature: 'sig' },
      {
        type: 'tool_use',
        id: 't1',
        name: 'Bash',
        input: { command: 'ls -la' },
      },
      { type: 'text', text: 'Listing files.' },
    ]);
    const items = eventToItems(event, 'k');
    expect(items.map((i) => i.kind)).toEqual(['thinking', 'tool', 'assistant']);
    expect(items[1].detail).toBe('(ls -la)');
    expect(items[1].tool).toEqual({
      name: 'Bash',
      input: { command: 'ls -la' },
    });
  });

  it('renders system init only when the view opts in', () => {
    const init = system('init', { model: 'opus' });
    expect(eventToItems(init, 'k')).toEqual([]);
    const items = eventToItems(init, 'k', { systemInitLine: true });
    expect(items).toHaveLength(1);
    expect(items[0].text).toBe('session started, opus');
    // Non-init system events (liveness ticks) never render either way.
    expect(
      eventToItems(system('output_tokens'), 'k', { systemInitLine: true })
    ).toEqual([]);
  });

  it('caps a turn with the result summary (cost + whole-second duration)', () => {
    const items = eventToItems(
      result({ duration_ms: 201_700, total_cost_usd: 1.5 }),
      'k'
    );
    expect(items[0].kind).toBe('summary');
    expect(items[0].text).toBe('turn complete, 3m 22s, $1.50');
  });
});

describe('recordToItems', () => {
  it('renders lifecycle records as a notice', () => {
    const lifecycle = record({
      source: 'lifecycle',
      record_type: 'environment_ready',
      record_format: 'ellipsis_lifecycle@1',
      payload: { repositories: ['acme/app'], duration_ms: 12300 },
    });
    expect(recordToItems(lifecycle, 'k')).toEqual([
      {
        key: 'k',
        kind: 'notice',
        text: 'Environment ready, acme/app, 12.3s',
        spaceBefore: true,
      },
    ]);
    const ended = record({
      source: 'lifecycle',
      record_type: 'message_ended',
      record_format: 'ellipsis_lifecycle@1',
      payload: {
        message_id: 'm1',
        status: 'failed',
        error: { reason: 'budget_hit', detail: 'Budget exhausted' },
      },
    });
    expect(recordToItems(ended, 'k').map((i) => i.text)).toEqual([
      'Budget exhausted',
    ]);
  });

  it('renders old and unknown lifecycle record types as nothing', () => {
    for (const record_type of ['sandbox_ready', 'session_idle', 'future']) {
      const old = record({
        source: 'lifecycle',
        record_type,
        record_format: 'ellipsis_lifecycle@1',
        payload: { repositories: ['acme/app'] },
      });
      expect(recordToItems(old, 'k')).toEqual([]);
    }
  });
});

describe('tool activity', () => {
  const tool = (key: string, name = 'Bash') => ({
    key,
    kind: 'tool' as const,
    text: name,
  });
  const toolResult = (key: string) => ({
    key,
    kind: 'tool_result' as const,
    text: 'ok',
  });

  it('infers in-flight calls FIFO and resets on non-tool items', () => {
    expect(
      pendingToolCalls([tool('a'), toolResult('a'), tool('b')]).map(
        (i) => i.key
      )
    ).toEqual(['b']);
    expect(
      pendingToolCalls([
        tool('a'),
        { key: 'p', kind: 'assistant', text: 'prose' },
      ])
    ).toEqual([]);
  });

  it('collapses tool bursts into one summary line', () => {
    const items = collapseToolRuns([
      tool('a'),
      toolResult('a'),
      tool('b'),
      toolResult('b'),
      { key: 'p', kind: 'assistant', text: 'done' },
    ]);
    expect(items.map((i) => i.kind)).toEqual(['notice', 'assistant']);
    expect(items[0].text).toBe('Ran 2 shell commands');
  });
});

describe('cost folding (display-only)', () => {
  it('sums per-turn result costs and reports the newest turn', () => {
    // A result's cost_usd is the TURN's own, so total is the sum.
    const events: SdkRecord[] = [
      result({ total_cost_usd: 0.4 }),
      assistant([]),
      result({ total_cost_usd: 0.6 }),
    ];
    expect(foldCosts(events)).toEqual({ total: 1.0, lastStep: 0.6 });
    expect(foldCosts([])).toEqual({ total: null, lastStep: null });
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
    recordType: string,
    payload: Record<string, unknown> = {},
    messageId: string | null = null
  ) =>
    record({
      id,
      source: 'lifecycle',
      record_type: recordType,
      record_format: 'ellipsis_lifecycle@1',
      payload,
      message_id: messageId,
    });

  it("folds one turn's environment records into one card, across another lifecycle line", () => {
    // The card opens with the first phase; a line for another turn's outcome
    // may land between it and its later records (restore, hook output).
    // Those must fold back into the SAME card — requiring the immediately
    // previous turn to be the card was the orphan-card bug.
    const turns = groupRecordsToChatTurns([
      lifecycle(
        'r1',
        'environment_phase',
        { phase: 'image', status: 'started' },
        'm1'
      ),
      lifecycle('r2', 'environment_ready', { repositories: ['o/r'] }, 'm1'),
      lifecycle(
        'r3',
        'message_ended',
        { message_id: 'm0', status: 'failed' },
        'm0'
      ),
      lifecycle(
        'r4',
        'environment_phase',
        { phase: 'restore', status: 'completed', duration_ms: 2100 },
        'm1'
      ),
      lifecycle(
        'r5',
        'environment_output',
        {
          phase: 'hooks',
          step: 'post_start',
          stream: 'stdout',
          chunk: 0,
          lines: ['hook line'],
        },
        'm1'
      ),
      lifecycle(
        'r6',
        'environment_output',
        {
          phase: 'hooks',
          step: 'post_start',
          stream: 'stdout',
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
      card.nodes.map((n) => (n.kind === 'lifecycle' ? n.recordType : n.kind))
    ).toEqual([
      'environment_phase',
      'environment_ready',
      'environment_phase',
      'environment_output',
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
      recordType: 'message_ended',
      text: 'Message failed',
    });
  });

  it("a later turn's environment begins a fresh card, never folds back", () => {
    const turns = groupRecordsToChatTurns([
      lifecycle(
        'r1',
        'environment_phase',
        { phase: 'image', status: 'started' },
        'm1'
      ),
      lifecycle('r2', 'environment_ready', { repositories: ['o/r'] }, 'm1'),
      lifecycle(
        'r3',
        'environment_phase',
        { phase: 'restore', status: 'started' },
        'm2'
      ),
    ]);
    expect(turns).toHaveLength(2);
    expect(turns[0].messageId).toBe('m1');
    expect(turns[1].messageId).toBe('m2');
    expect(turns[1].nodes[0]).toMatchObject({
      recordType: 'environment_phase',
    });
  });
});
