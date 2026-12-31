// The ledger (store/ledger.ts): entries cut at your messages, and one entry's
// body — what folds, what the fold opens into, and which single row of a
// live turn is loading.

import { describe, expect, it } from 'vitest';
import { logRecord } from './records';
import {
  entryBody,
  harnessName,
  splitLedger,
  isWorkFold,
  type ChatTurn,
  type LedgerEntry,
} from '../src/store';

const at = (s: number) => new Date(1_700_000_000_000 + s * 1000).toISOString();

const turn = (
  over: Partial<ChatTurn> & Pick<ChatTurn, 'role' | 'nodes'>
): ChatTurn => ({
  key: over.nodes[0]?.key ?? 'k',
  startedAt: null,
  completedAt: null,
  durationMs: null,
  resumed: false,
  isError: false,
  ...over,
});
const user = (key: string, text: string) =>
  turn({ role: 'user', nodes: [{ key, kind: 'user', text }] });
const say = (key: string, text: string) =>
  ({ key, kind: 'assistant', text }) as const;
const think = (key: string, text = 'hmm', createdAt?: string) =>
  ({ key, kind: 'thinking', text, createdAt }) as const;
const call = (
  key: string,
  result: string | null = 'ok',
  startedAt: string | null = null,
  completedAt: string | null = null
) =>
  ({
    key,
    kind: 'tool',
    name: 'Bash',
    input: { command: 'ls' },
    summary: 'ls',
    result,
    isError: false,
    startedAt,
    completedAt,
  }) as const;
const entry = (turns: ChatTurn[], key = 'e'): LedgerEntry => ({
  key,
  prompt: 'go',
  cancelled: false,
  turns,
});
const rows = (body: ReturnType<typeof entryBody>) =>
  body.items.map((i) => [i.text, i.loading === true]);

describe('splitLedger', () => {
  it('cuts entries at your messages and keeps what came before as preamble', () => {
    const notice = turn({
      role: 'lifecycle',
      nodes: [
        {
          key: 'n',
          kind: 'lifecycle',
          text: 'x',
          eventName: 'ellipsis.session.closed',
          record: logRecord('ellipsis.session.closed'),
        },
      ],
    });
    const { preamble, entries } = splitLedger([
      notice,
      user('u1', 'hi'),
      turn({ role: 'assistant', nodes: [say('a1', 'hello')] }),
      user('u2', 'more'),
    ]);
    expect(preamble).toEqual([notice]);
    expect(entries.map((e) => [e.prompt, e.turns.length])).toEqual([
      ['hi', 1],
      ['more', 0],
    ]);
  });

  it('marks the entry whose turn died without answering', () => {
    const { entries } = splitLedger([
      turn({
        role: 'user',
        nodes: [{ key: 'u', kind: 'user', text: 'go' }],
        isError: true,
      }),
    ]);
    expect(entries[0].cancelled).toBe(true);
  });
});

describe('entryBody', () => {
  const completedEntry = (nodes: ChatTurn['nodes']) =>
    entry([
      turn({ role: 'assistant', nodes, startedAt: at(0), completedAt: at(43) }),
    ]);
  const settled = { live: false, now: Date.parse(at(43)) };
  const live = { live: true, now: Date.parse(at(10)) };
  const keys = (body: ReturnType<typeof entryBody>, key: string) =>
    body.members.get(key)?.map((i) => i.key);
  const headerKeys = (body: ReturnType<typeof entryBody>) =>
    keys(body, body.items.at(-1)!.key) ?? [];

  it('keeps every message and folds each stretch of work between them', () => {
    const body = entryBody(
      completedEntry([
        { ...say('a', 'Looking'), createdAt: at(1) },
        think('t1', 'hmm', at(3)),
        call('c1', 'ok', at(4), at(6)),
        { ...say('b', 'Checking'), createdAt: at(10) },
        think('t2', 'hmm', at(12)),
        call('c2', 'ok', at(13), at(20)),
        { ...say('final', 'Done'), createdAt: at(40) },
      ]),
      settled
    );
    expect(rows(body)).toEqual([
      ['Looking', false],
      ['Worked for 9s', false],
      ['Checking', false],
      ['Worked for 30s', false],
      ['Done', false],
    ]);
    expect(body.items.filter(isWorkFold).map((i) => i.key)).toEqual([
      'work:t1',
      'work:t2',
    ]);
    expect(keys(body, 'work:t1')).toEqual(['t1', 'c1', 'c1:r']);
    expect(keys(body, 'work:t2')).toEqual(['t2', 'c2', 'c2:r']);
    // A thought began where the work before it left off.
    expect(body.members.get('work:t1')?.[0].startedAt).toBe(at(1));
    expect(body.members.get('work:t2')?.[0].startedAt).toBe(at(10));
  });

  it('reads a stretch of thoughts alone as thinking time', () => {
    const body = entryBody(
      completedEntry([
        think('t', 'hmm', at(5)),
        { ...say('final', 'Hi!'), createdAt: at(8) },
      ]),
      settled
    );
    expect(rows(body)).toEqual([
      ['Thought for 8s', false],
      ['Hi!', false],
    ]);
    expect(keys(body, 'work:t')).toEqual(['t']);
  });

  it('does not add an empty work section to a direct reply', () => {
    const body = entryBody(completedEntry([say('final', 'Hi!')]), settled);
    expect(rows(body)).toEqual([['Hi!', false]]);
    expect(body.members.size).toBe(0);
  });

  it('keeps consecutive messages as they are', () => {
    const body = entryBody(
      completedEntry([
        { ...say('a', 'Looking'), createdAt: at(1) },
        { ...say('b', 'Checking'), createdAt: at(2) },
        { ...say('f1', 'Result'), createdAt: at(40) },
        { ...say('f2', 'Details'), createdAt: at(40) },
      ]),
      settled
    );
    expect(body.items.map((i) => i.text)).toEqual([
      'Looking',
      'Checking',
      'Result',
      'Details',
    ]);
    expect(body.members.size).toBe(0);
  });

  it('starts with one loading work header before any record arrives', () => {
    const body = entryBody(entry([]), live);
    expect(rows(body)).toEqual([['Working', true]]);
    expect(body.members.size).toBe(0);
  });

  it('uses the current summary heading for the live work row and retires it on completion', () => {
    const e = entry([]);
    const body = entryBody(e, {
      ...live,
      liveSummary: '**Inspecting the mock server**\n\nMore details',
    });
    expect(rows(body)).toEqual([['Inspecting the mock server', true]]);
    expect(body.items[0].key).toBe(entryBody(e, live).items[0].key);
    expect(
      entryBody(completedEntry([think('t')]), {
        ...settled,
        liveSummary: 'Stale subtitle',
      }).items[0].text
    ).toBe('Thought for 43s');
    expect(entryBody(e, { ...live, liveSummary: '**' }).items[0].text).toBe(
      'Working'
    );
    expect(
      entryBody(e, { ...live, liveSummary: '# ' + 'x'.repeat(200) }).items[0]
        .text
    ).toHaveLength(120);
  });

  it.each([
    ['queued', 'Queued'],
    ['preparing', 'Preparing environment'],
    ['starting', 'Starting agent'],
    ['working', 'Inspecting the mock server'],
  ] as const)(
    'uses live subtitles only in the working phase (%s)',
    (phase, label) => {
      const e = {
        ...entry([]),
        progress: { phase, timing: { startedAt: null, completedAt: null } },
      };
      const body = entryBody(e, {
        ...live,
        liveSummary: '**Inspecting the mock server**',
      });
      expect(rows(body)).toEqual([[label, true]]);
    }
  );

  it('names the harness that is starting', () => {
    const e = {
      ...entry([]),
      progress: {
        phase: 'starting' as const,
        timing: { startedAt: null, completedAt: null },
      },
    };
    expect(rows(entryBody(e, { ...live, harness: 'Codex' }))).toEqual([
      ['Starting Codex', true],
    ]);
  });

  it.each([null, 'ok'])(
    'keeps only the work header loading with tool result %s',
    (result) => {
      const body = entryBody(
        entry([
          turn({
            role: 'assistant',
            nodes: [say('a', 'Looking'), call('c', result)],
          }),
        ]),
        live
      );
      expect(rows(body)).toEqual([
        ['Looking', false],
        ['Ran ls', true],
      ]);
      expect(headerKeys(body)).toEqual(result ? ['c', 'c:r'] : ['c']);
      expect([...body.members.values()].flat().some((i) => i.loading)).toBe(
        false
      );
    }
  );

  it('folds the work before partial text and leaves the header empty', () => {
    const e = entry([
      turn({
        role: 'assistant',
        nodes: [
          call('c', 'ok', at(1), at(2)),
          { ...say('a', 'Checking'), createdAt: at(4) },
          call('d', 'ok', at(5), at(6)),
        ],
        startedAt: at(0),
      }),
    ]);
    const body = entryBody(e, { ...live, liveText: 'More details' });
    expect(rows(body)).toEqual([
      ['Worked for 4s', false],
      ['Checking', false],
      ['Worked for 6s', false],
      ['More details', false],
      ['Working', true],
    ]);
    expect(body.members.has('work:e')).toBe(false);
    expect(rows(entryBody(e, live)).slice(-2)).toEqual([
      ['Checking', false],
      ['Ran ls', true],
    ]);
    expect(headerKeys(entryBody(e, live))).toEqual(['d', 'd:r']);
  });

  // Two shell commands that run before the agent's first text belong under the
  // one "Working" header, never in a row of their own.
  it('opens the live work header into the work before any text', () => {
    const body = entryBody(
      entry([
        turn({ role: 'assistant', nodes: [call('c1'), call('c2', null)] }),
      ]),
      live
    );
    expect(rows(body)).toEqual([['Ran ls', true]]);
    expect(headerKeys(body)).toEqual(['c1', 'c1:r', 'c2']);
  });

  it('puts the live work header under the text and folds what came after into it', () => {
    const body = entryBody(
      entry([
        turn({
          role: 'assistant',
          nodes: [
            say('a', 'Understood'),
            call('c1'),
            think('t1', 'Next I check the API'),
            call('c2'),
            think('t2', 'Now the settings file'),
          ],
        }),
      ]),
      live
    );
    expect(rows(body)).toEqual([
      ['Understood', false],
      ['Now the settings file', true],
    ]);
    expect(headerKeys(body)).toEqual(['c1', 'c1:r', 't1', 'c2', 'c2:r', 't2']);
  });

  it('folds thoughts and tools alike between two messages while live', () => {
    const body = entryBody(
      entry([
        turn({
          role: 'assistant',
          nodes: [
            think('t1'),
            call('c1'),
            say('a', 'Noted'),
            call('c2'),
            call('c3'),
            say('b', 'Checking'),
            think('t2'),
            say('c', 'Still checking'),
            call('c4', null),
          ],
        }),
      ]),
      live
    );
    expect(rows(body)).toEqual([
      ['Worked for 0s', false],
      ['Noted', false],
      ['Worked for 0s', false],
      ['Checking', false],
      ['Thought for 0s', false],
      ['Still checking', false],
      ['Ran ls', true],
    ]);
    expect(keys(body, 'work:t1')).toEqual(['t1', 'c1', 'c1:r']);
    expect(keys(body, 'work:c2')).toEqual(['c2', 'c2:r', 'c3', 'c3:r']);
    expect(keys(body, 'work:t2')).toEqual(['t2']);
    expect(headerKeys(body)).toEqual(['c4']);
  });

  it('draws the same rows live and settled, but for the header', () => {
    const nodes: ChatTurn['nodes'] = [
      { ...say('a', 'Looking'), createdAt: at(1) },
      call('c1', 'ok', at(1), at(2)),
      { ...say('b', 'Checking'), createdAt: at(2) },
      think('t', 'hmm', at(20)),
      call('c2', 'ok', at(21), at(30)),
      { ...say('f', 'Done'), createdAt: at(40) },
    ];
    const running = entryBody(
      entry([turn({ role: 'assistant', nodes, startedAt: at(0) })]),
      live
    );
    const completed = entryBody(completedEntry(nodes), settled);
    expect(running.items.map((i) => i.text)).toEqual([
      'Looking',
      'Worked for 1s',
      'Checking',
      'Worked for 38s',
      'Done',
      'Working',
    ]);
    expect(completed.items).toEqual(running.items.slice(0, -1));
  });

  // A turn of many short calls with seconds of model time between them would
  // otherwise read "Working" throughout.
  it('names the latest step on the live header until the next one says more', () => {
    const step = (key: string, name: string, input: Record<string, unknown>) =>
      ({ ...call(key, null), name, input }) as const;
    const header = (nodes: ChatTurn['nodes'], liveSummary = '') =>
      entryBody(entry([turn({ role: 'assistant', nodes })]), {
        ...live,
        liveSummary,
      }).items.at(-1)!.text;
    const post = step('g', 'run_command', {
      CommandLine: 'ellipsis swarm post --round 4',
      toolSummary: 'Post Round 4 position',
    });
    expect(header([post])).toBe('Post Round 4 position');
    // A Claude call is recorded before its input arrives.
    expect(header([post, step('b', 'Bash', {})])).toBe('Post Round 4 position');
    expect(header([post, step('b', 'Bash', { command: 'pnpm\n  test' })])).toBe(
      'Ran pnpm test'
    );
    expect(
      header([step('r', 'Read', { file_path: '/sandbox/web/app.py' })])
    ).toBe('Read app.py');
    // The thought it is having now wins, and stays once it lands.
    expect(header([post], '**Weighing the votes**')).toBe('Weighing the votes');
    expect(
      header([
        post,
        think('t', '**Reading the board**\n\nFirst.\n\n**Weighing the votes**'),
      ])
    ).toBe('Weighing the votes');
    expect(header([post, think('t', 'First.\n\nNow I count.\nThen')])).toBe(
      'Now I count.'
    );
    // A new message closes the stretch, so the row starts over.
    expect(header([post, say('a', 'Posted')])).toBe('Working');
  });

  it("keeps the header's key on the last stretch of work once the entry settles", () => {
    const nodes = [say('a', 'Looking'), think('t'), call('c')];
    const empty = entryBody(entry([]), live);
    const running = entryBody(
      entry([turn({ role: 'assistant', nodes })]),
      live
    );
    const completed = entryBody(completedEntry(nodes), settled);
    expect(
      [empty, running, completed].map((body) => body.items.at(-1)?.key)
    ).toEqual(['work:e', 'work:e', 'work:e']);
    expect(rows(completed).at(-1)).toEqual(['Worked for 43s', false]);
    expect(headerKeys(completed)).toEqual(['t', 'c', 'c:r']);
    expect(entryBody(completedEntry(nodes), settled)).toEqual(completed);
  });

  it("keeps a failed turn's messages and its error visible", () => {
    const e = completedEntry([
      say('a', 'Looking'),
      { ...call('c'), isError: true },
      say('b', 'Retrying'),
    ]);
    e.turns[0].isError = true;
    expect(rows(entryBody(e, settled))).toEqual([
      ['Looking', false],
      ['Worked for 0s', false],
      ['Retrying', false],
      ['turn ended with an error', false],
    ]);
  });

  it('folds cancelled work even without a native completion record', () => {
    const e = completedEntry([call('c', null), say('a', 'Checking')]);
    e.cancelled = true;
    expect(rows(entryBody(e, settled))).toEqual([
      ['Worked for 0s', false],
      ['Checking', false],
    ]);
  });

  it('keeps lifecycle notices outside the work section', () => {
    const e = completedEntry([think('t'), say('a', 'Done')]);
    e.turns.push(
      turn({
        role: 'lifecycle',
        nodes: [
          {
            key: 'n',
            kind: 'lifecycle',
            text: 'Conversation closed',
            eventName: 'ellipsis.session.closed',
            record: logRecord('ellipsis.session.closed'),
          },
        ],
      })
    );
    const body = entryBody(e, settled);
    expect(body.items.at(-1)?.kind).toBe('notice');
    expect(keys(body, 'work:t')).toEqual(['t']);
  });

  it('keeps each completed turn with its own work', () => {
    const e = entry([
      ...completedEntry([
        think('t1', 'hmm', at(3)),
        { ...say('a1', 'First result'), createdAt: at(5) },
      ]).turns,
      ...completedEntry([
        think('t2', 'hmm', at(20)),
        { ...say('a2', 'Second result'), createdAt: at(26) },
      ]).turns,
    ]);
    expect(rows(entryBody(e, settled))).toEqual([
      ['Thought for 5s', false],
      ['First result', false],
      ['Thought for 21s', false],
      ['Second result', false],
    ]);
  });

  it('keeps separate work sections for separate user messages', () => {
    const { entries } = splitLedger([
      user('u1', 'First'),
      ...completedEntry([think('t1'), say('a1', 'One')]).turns,
      user('u2', 'Second'),
      ...completedEntry([think('t2'), say('a2', 'Two')]).turns,
    ]);
    expect(
      entries.map((e) => [...entryBody(e, settled).members.keys()])
    ).toEqual([['work:t1'], ['work:t2']]);
  });
});

describe('harnessName', () => {
  it.each([
    [{ harness: { type: 'claude_code' } }, 'Claude Code'],
    [{ harness: { type: 'codex' } }, 'Codex'],
    [{ harness: { type: 'antigravity' } }, 'Antigravity'],
  ])('names the harness a session runs (%o)', (session, name) => {
    expect(harnessName(session)).toBe(name);
  });
});
