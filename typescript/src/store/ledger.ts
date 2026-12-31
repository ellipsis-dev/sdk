// One ledger entry per user message. Every entry shows the agent's messages
// in order with each stretch of work between them folded into one row; a
// live entry ends on its work header.
// Pure presentation data shared by web and CLI, with no renderer dependencies.

import { toolSummary } from './activity';
import type { ChatTurn } from './chatTurns';
import { humanDuration } from './derive';
import { chatTurnsToItems } from './layout';
import { isFoldable, type TranscriptItem } from './transcript';
import type { MessageProgress } from './progress';

// One ledger entry: the message you sent and the agent turns that answered
// it, up to your next message. `turns` is empty for a message the agent has
// not taken yet.
export interface LedgerEntry {
  key: string;
  prompt: string;
  createdAt?: string | null;
  // The turn that took the message died without answering it.
  cancelled: boolean;
  turns: ChatTurn[];
  progress?: MessageProgress;
}

// Chat turns as ledger entries: every user turn opens one and the agent turns
// after it fill it; turns before the first message (lifecycle notices, an
// agent that spoke unprompted) come back as the preamble.
export function splitLedger(turns: readonly ChatTurn[]): {
  preamble: ChatTurn[];
  entries: LedgerEntry[];
} {
  const preamble: ChatTurn[] = [];
  const entries: LedgerEntry[] = [];
  const entryByTurn = new Map<ChatTurn, LedgerEntry>();
  const entryByMessage = new Map<string, LedgerEntry>();
  for (const turn of turns) {
    if (turn.role === 'user') {
      const node = turn.nodes.find((n) => n.kind === 'user');
      const entry: LedgerEntry = {
        key: turn.key,
        prompt: node?.text ?? '',
        createdAt: turn.startedAt,
        cancelled: turn.isError,
        turns: [],
        ...(turn.progress ? { progress: turn.progress } : {}),
      };
      entries.push(entry);
      entryByTurn.set(turn, entry);
      if (turn.messageId) entryByMessage.set(turn.messageId, entry);
    }
  }
  let last: LedgerEntry | undefined;
  for (const turn of turns) {
    if (turn.role === 'user') {
      last = entryByTurn.get(turn);
      continue;
    }
    // Arrival order cannot tell us who an answer belongs to: another message
    // may already be queued while the current response is still streaming.
    const owner = turn.messageId ? entryByMessage.get(turn.messageId) : last;
    if (owner) owner.turns.push(turn);
    else preamble.push(turn);
  }
  return { preamble, entries };
}

export type EntryBody = {
  // The rows to lay out (layOutItems) and draw, in order.
  items: TranscriptItem[];
  // What each work fold opens into, by key: the tool calls, their results and
  // the thoughts of one stretch of work. A live header has no members until
  // the agent works after its latest message.
  members: Map<string, TranscriptItem[]>;
};

// A work fold: one stretch of the agent's work, or the live header.
export function isWorkFold(item: TranscriptItem): boolean {
  return item.key.startsWith('work:');
}

const epoch = (time: string | null | undefined): number | null =>
  time ? Date.parse(time) : null;
const iso = (ms: number | null): string | null =>
  ms == null ? null : new Date(ms).toISOString();

// The row a stretch of work folds into: "Worked for 14s", or "Thought for 7s"
// when the agent only thought. It runs from the row before it to the row
// after it, so the stretches and the messages between them add up to the
// whole answer.
function workFold(
  key: string,
  run: readonly TranscriptItem[],
  start: number | null,
  end: number | null
): TranscriptItem {
  const verb = run.every((item) => item.kind === 'thinking')
    ? 'Thought'
    : 'Worked';
  const seconds =
    start != null && end != null ? Math.max(0, end - start) / 1000 : 0;
  return {
    key,
    kind: 'summary',
    text: `${verb} for ${humanDuration(seconds)}`,
    startedAt: iso(start),
    createdAt: iso(end),
    spaceBefore: true,
  };
}

// The live row's text: one short line.
function statusLine(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > 120 ? `${line.slice(0, 119).trimEnd()}…` : line;
}

// A thought as one short plain-text line: the heading of its latest section,
// including while that heading streams, or the first line of its last
// paragraph when it has no headings.
export function reasoningSummaryTitle(summary: string): string {
  const heading = summary
    .split(/\r?\n/)
    .filter((line) => /^(?:\*\*|#{1,6} )[^*\s]/.test(line))
    .at(-1);
  const line =
    heading ??
    summary
      .trim()
      .split(/\r?\n\s*\r?\n/)
      .at(-1)!
      .split(/\r?\n/, 1)[0];
  return statusLine(
    line
      .replace(/^#{1,6}\s+/, '')
      .replace(/^[*_`]+|[*_`]+$/g, '')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
  );
}

// The latest step of a live stretch of work that says what it is: a call, or
// a thought by its heading. It stays through the wait for the next step.
function latestStep(run: readonly TranscriptItem[]): string {
  for (let i = run.length - 1; i >= 0; i--) {
    const item = run[i];
    const line =
      item.kind === 'tool'
        ? statusLine(toolSummary(item))
        : item.kind === 'thinking'
          ? reasoningSummaryTitle(item.text)
          : '';
    if (line) return line;
  }
  return '';
}

// The harness a session runs, by its product name; null when the session
// names none.
export function harnessName(session: {
  harness?: { type: string };
}): string | null {
  switch (session.harness?.type) {
    case 'claude_code':
      return 'Claude Code';
    case 'codex':
      return 'Codex';
    case 'antigravity':
      return 'Antigravity';
    default:
      return null;
  }
}

// An entry reads as the agent's messages in order, each stretch of work
// between two of them (tool calls, their results and the thoughts among
// them) folded into one row that opens into it (workFold). A live entry ends
// on its header, the sole loading row, which holds the work since the latest
// message and says what the agent is doing ("Starting Claude Code…", then the
// thought it is having, else its latest step, else "Working…"). Once the
// entry settles, that last stretch folds like the others under the header's
// key, so its row stays put. A message handed off to a steered follow-up has
// no header: it settles at the hand-off. `harness` (harnessName) names what
// the header says is starting.
export function entryBody(
  entry: LedgerEntry,
  {
    live,
    now,
    liveText = '',
    liveSummary = '',
    harness = null,
  }: {
    live: boolean;
    now: number;
    liveText?: string;
    liveSummary?: string;
    harness?: string | null;
  }
): EntryBody {
  live =
    live && (entry.progress === undefined || entry.progress.phase !== null);
  const visible = chatTurnsToItems(entry.turns).map(
    ({ loading: _, ...item }) => item
  );
  const liveKey = `live:${entry.key}`;
  if (live && liveText !== '') {
    visible.push({
      key: liveKey,
      kind: 'assistant',
      text: liveText,
      spaceBefore: true,
    });
  }
  const timing = entry.progress?.timing;
  const agent = entry.turns.filter((turn) => turn.role === 'assistant');
  const key = `work:${entry.key}`;
  const items: TranscriptItem[] = [];
  const members = new Map<string, TranscriptItem[]>();
  // The latest moment the entry is known to have reached, and where the
  // stretch of work being gathered began.
  let cursor = epoch(timing?.startedAt) ?? epoch(agent[0]?.startedAt);
  let start = cursor;
  let run: TranscriptItem[] = [];
  const reach = (ms: number | null): void => {
    if (ms != null && (cursor == null || ms > cursor)) cursor = ms;
  };
  const fold = (foldKey: string, end: number | null): void => {
    if (run.length === 0) return;
    const row = workFold(
      foldKey,
      run,
      start ?? epoch(run[0].createdAt),
      end ?? cursor
    );
    members.set(row.key, run);
    items.push(row);
    run = [];
  };
  for (const item of visible) {
    if (isFoldable(item)) {
      if (run.length === 0) start = cursor;
      // A thought lands as it ends, so it began where the work before it
      // left off.
      run.push(
        item.kind === 'thinking' ? { ...item, startedAt: iso(cursor) } : item
      );
      reach(epoch(item.createdAt));
      continue;
    }
    const landed = item.key === liveKey ? now : epoch(item.createdAt);
    reach(landed);
    fold(`work:${run[0]?.key}`, landed);
    items.push(item);
  }
  if (!live) {
    fold(
      key,
      epoch(timing?.completedAt) ?? epoch(agent.at(-1)?.completedAt) ?? null
    );
    return { items, members };
  }
  const phase = entry.progress?.phase;
  if (run.length > 0) members.set(key, run);
  items.push({
    key,
    kind: 'summary',
    text:
      phase === 'preparing'
        ? 'Preparing environment'
        : phase === 'starting'
          ? `Starting ${harness ?? 'agent'}`
          : phase === 'queued'
            ? 'Queued'
            : reasoningSummaryTitle(liveSummary) ||
              latestStep(run) ||
              'Working',
    spaceBefore: true,
    loading: true,
  });
  return { items, members };
}
