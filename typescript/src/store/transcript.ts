import type { LogRecord } from '../generated/frames';
import { agentContent } from './agentRecord';
import { lifecycleText } from './lifecycle';
import { isPlatformEvent } from './logRecord';

// A single line of the rendered transcript. `kind` selects the colour/glyph in
// the UI; `gutter` is the leading marker (● tool, ⎿ result, › you, ✻ thinking).
// `spaceBefore` opens a blank line above to separate message-level blocks;
// grouped sub-lines (a tool's result under its call) set it false so they hug.
export type ItemKind =
  | 'assistant'
  | 'thinking'
  | 'tool'
  | 'tool_result'
  | 'summary'
  | 'system'
  | 'user'
  | 'notice'
  | 'error';

export interface TranscriptItem {
  key: string;
  kind: ItemKind;
  text: string;
  // The source message's timestamp, when the record has committed: a tool
  // call's when it was made, its result's when it came back.
  createdAt?: string | null;
  // When the work this line stands for began, for a line whose record lands
  // as the work ends (a thought, a fold of work): it lasted from here to
  // `createdAt`.
  startedAt?: string | null;
  // Secondary, dimmed text shown after `text` on the same logical block (a
  // tool call's argument summary, a result's body).
  detail?: string;
  gutter?: string;
  spaceBefore?: boolean;
  isError?: boolean;
  // The raw tool name and input for a tool line, so a renderer can key richer
  // presentation off them (e.g. the web gutter's technology logo).
  toolId?: string;
  tool?: { name: string; input?: Record<string, unknown>; title?: string };
  // The work this line stands for is still running (a fold whose last call
  // has no result yet, or a trailing thinking burst while the turn works).
  // The text then carries NO trailing ellipsis: the renderer draws the
  // house "…" device — typed out dot by dot — after it.
  loading?: boolean;
  // A thinking row that stands for a whole turn's thoughts ("Thinking" while
  // it runs, "Thought for 41s" after) rather than one thought. Its `text` IS
  // the label; a renderer shows no thought body beside it.
  summary?: boolean;
}

// Collapse whitespace/newlines to one displayable line, truncated to `max`.
export function oneLine(text: string, max: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  return collapsed.length <= max
    ? collapsed
    : `${collapsed.slice(0, max - 3)}...`;
}

// Claude-Code-style one-line summary of a tool call's arguments: the salient
// field for the common tools (a path, a command, a pattern), else compact JSON.
export function summarizeToolInput(name: string, input: unknown): string {
  const args = (input && typeof input === 'object' ? input : {}) as Record<
    string,
    unknown
  >;
  const str = (v: unknown): string | undefined =>
    typeof v === 'string' ? v : undefined;
  const tool = name.toLowerCase();

  const path = str(args.file_path) ?? str(args.path) ?? str(args.notebook_path);
  if (
    ['read', 'write', 'edit', 'multiedit', 'notebookedit'].includes(tool) &&
    path
  ) {
    return oneLine(path, 100);
  }
  if (tool === 'bash' && str(args.command))
    return oneLine(str(args.command)!, 100);
  if ((tool === 'grep' || tool === 'glob') && str(args.pattern)) {
    const where = str(args.path) ?? str(args.glob);
    return oneLine(str(args.pattern)! + (where ? ` in ${where}` : ''), 100);
  }
  if ((tool === 'task' || tool === 'agent') && str(args.description)) {
    return oneLine(str(args.description)!, 100);
  }
  if (tool === 'webfetch' && str(args.url)) return oneLine(str(args.url)!, 100);
  if (tool === 'websearch' && str(args.query))
    return oneLine(str(args.query)!, 100);

  const keys = Object.keys(args);
  if (keys.length === 0) return '';
  return oneLine(JSON.stringify(args), 100);
}

// Human-readable duration from seconds, Claude Code style: "42s" under a
// minute, then "3m 21s". Whole seconds only ("200.7s" reads as noise).
export function formatDuration(seconds: number): string {
  const s = Math.round(seconds);
  return s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`;
}

// Flatten a message's `content` to a block list (a bare string becomes one
// text block), so assistant and user turns share one iteration path.
export function recordToItems(
  record: LogRecord,
  keyBase: string
): TranscriptItem[] {
  const agent = agentContent(record);
  if (agent) {
    if (agent.kind === 'tool') {
      if (agent.done)
        return [
          {
            key: keyBase,
            kind: 'tool_result',
            toolId: agent.id,
            gutter: '⎿',
            text: agent.output || (agent.failed ? 'Failed' : 'Completed'),
            isError: agent.failed,
            spaceBefore: false,
          },
        ];
      return [
        {
          key: keyBase,
          kind: 'tool',
          toolId: agent.id,
          gutter: '●',
          text: agent.name,
          detail: summarizeToolInput(agent.name, agent.input),
          tool: { name: agent.name, input: agent.input ?? undefined },
          spaceBefore: true,
        },
      ];
    }
    if (!agent.text) return [];
    return [
      {
        key: keyBase,
        kind: agent.kind === 'end' ? 'summary' : agent.kind,
        text: agent.text,
        isError: agent.kind === 'error',
        spaceBefore: true,
      },
    ];
  }
  if (isPlatformEvent(record.eventName)) {
    const text = lifecycleText(record);
    return text
      ? [{ key: keyBase, kind: 'notice', text, spaceBefore: true }]
      : [];
  }
  return [];
}

export function isConnectVisibleRecord(record: LogRecord): boolean {
  return (
    !isPlatformEvent(record.eventName) ||
    record.eventName === 'ellipsis.environment.ready'
  );
}

// Whether an item is part of the agent's WORK between two things it said: a
// tool call, its result, or a ✻ thinking block. These fold together.
export function isFoldable(item: TranscriptItem): boolean {
  return (
    item.kind === 'tool' ||
    item.kind === 'tool_result' ||
    item.kind === 'thinking'
  );
}

// Clamp a multi-line body to `maxLines`, appending the truncated count when
// cut — used for tool-result bodies so a huge file read stays compact.
export function clampLines(
  text: string,
  maxLines: number
): { body: string; more: number } {
  const lines = text.split('\n');
  if (lines.length <= maxLines) return { body: text, more: 0 };
  return {
    body: lines.slice(0, maxLines).join('\n'),
    more: lines.length - maxLines,
  };
}

export function statusActivityText(status: string): string | null {
  switch (status) {
    case 'queued':
      return 'Waiting to start';
    default:
      return null;
  }
}
