// The connect-style transcript LAYOUT: how the shared ChatTurn grouping
// becomes the flat item list an `ellipsis session get --watch` screen shows, and how
// each item is placed on it (nested under the message that produced it, or
// standing on its own). Pure — no ANSI, no DOM — so the CLI's Ink renderer and
// the dashboard's chat draw the same shape from one implementation and can
// only disagree in colour and typography.

import type { ChatTurn } from './chatTurns';
import { sessionLogText } from './derive';
import { ENVIRONMENT_EVENTS } from './logRecord';
import { isFoldable, type TranscriptItem } from './transcript';

// ---------------------------------------------------------------- glyphs
//
// The gutter marks a connect transcript uses. They are part of the shape, not
// the skin: a renderer may swap the character for an icon, but which line
// wears which mark is decided here.

// The mark on a live line — a tool call running, tokens streaming, an
// environment coming up. It pulses (the app's one "something is happening right now"
// signal); a settled line takes ✓, ● or ✦ instead.
export const LIVE_GLYPH = '⏺';

// Your own messages wear a BAR down their left edge rather than a mark on
// their first row — the same shape the composer you typed them into has, so a
// message looks like what it was typed in.
export const USER_BAR = '┃';

// The mark on a line nested under the message that produced it: a tool call
// the agent made while writing that message, and the result that came back.
export const BRANCH_GLYPH = '⎿';

// The sender icon: ┃ marks a message you sent, ● the assistant's prose (the
// tool-call ● is coloured differently by every renderer, so the two never read
// the same), ✦ system/notice lines — the infrastructure speaking. Everything
// else keeps the shaper's glyph (⎿ results, ✻ thinking) or none.
export function gutterFor(item: TranscriptItem): string {
  if (item.kind === 'user') return USER_BAR;
  if (item.kind === 'assistant') return '●';
  if (item.kind === 'system' || item.kind === 'notice') return '✦';
  return item.gutter ?? '';
}

// ---------------------------------------------------------------- items

// ChatTurns as flat transcript items, in turn order — the connect screen's
// item list, derived from the SAME grouped turns a chat-style renderer uses:
// tool calls paired with their results, turns closed by their result records,
// a failed turn carrying isError.
//
// Lifecycle turns are reworded through sessionLogText (the SHORT list of
// milestones worth a chat line — a turn that ended without answering, the
// conversation closing).
//
// Your own message is drawn where you sent it (its ellipsis.message.received
// record),
// so it sits ABOVE the environment prepared for it, which is what happened.
//
// A turn's closing result record is not itself rendered (its duration and
// cost are bookkeeping; a footer carries the spend), but a failed turn is
// content: turn.isError becomes a "turn ended with an error" line at the
// turn's end.
export function chatTurnsToItems(turns: readonly ChatTurn[]): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  for (const turn of turns) {
    if (turn.role === 'lifecycle') {
      for (const node of turn.nodes) {
        if (node.kind !== 'lifecycle') continue;
        // The environment family: the chat narrates these under the message
        // each preparation was for (deriveEnvironmentStates), so it skips
        // their turns entirely. Logging them here would bury the
        // conversation in preparation noise.
        if (ENVIRONMENT_EVENTS.has(node.eventName)) continue;
        const text = sessionLogText(node.record);
        if (!text) continue;
        items.push({ key: node.key, kind: 'notice', text, spaceBefore: true });
      }
      continue;
    }
    if (turn.role === 'user') {
      for (const node of turn.nodes) {
        if (node.kind === 'user') {
          // isError on a user turn: the turn that took the message died
          // without answering it — the message reads as cancelled.
          items.push({
            key: node.key,
            kind: 'user',
            text: node.text,
            createdAt: turn.startedAt,
            spaceBefore: true,
            ...(turn.isError ? { isError: true } : {}),
          });
        }
      }
      continue;
    }
    for (const node of turn.nodes) {
      if (node.kind === 'assistant') {
        items.push({
          key: node.key,
          kind: 'assistant',
          text: node.text,
          createdAt: node.createdAt,
          spaceBefore: true,
        });
      } else if (node.kind === 'thinking') {
        items.push({
          key: node.key,
          kind: 'thinking',
          gutter: '✻',
          text: node.text,
          createdAt: node.createdAt,
          spaceBefore: true,
        });
      } else if (node.kind === 'tool') {
        // An orphaned result (its call was never seen — replay can start
        // mid-burst) renders as the ⎿ result alone, not under a made-up call.
        const orphan =
          node.name === 'tool' &&
          node.input === null &&
          node.startedAt === null;
        if (!orphan) {
          items.push({
            key: node.key,
            kind: 'tool',
            toolId: node.key,
            gutter: '●',
            text: node.name,
            detail: node.summary ? `(${node.summary})` : undefined,
            createdAt: node.startedAt,
            spaceBefore: true,
            tool: {
              name: node.name,
              input: node.input ?? undefined,
              ...(node.title ? { title: node.title } : {}),
            },
          });
        }
        // The result rides directly under its call — the pairing is the
        // point of the ChatTurn shape. A call still running has none.
        if (node.result !== null) {
          items.push({
            key: `${node.key}:r`,
            kind: 'tool_result',
            toolId: node.key,
            gutter: BRANCH_GLYPH,
            text: node.result || '(no output)',
            createdAt: node.completedAt,
            spaceBefore: false,
            isError: node.isError || undefined,
          });
        }
      }
    }
    if (turn.isError) {
      items.push({
        key: `${turn.key}:err`,
        kind: 'summary',
        text: 'turn ended with an error',
        spaceBefore: true,
        isError: true,
      });
    }
  }
  return items;
}

// ---------------------------------------------------------------- placement

// Consecutive tool activity and reasoning share a compact stack. Messages and
// lifecycle notices separate stacks; top-level rows keep their own gutter.
export type PlacedItem = {
  item: TranscriptItem;
  // One level in, under the message that produced it. Always false at the
  // top level.
  nested: boolean;
  // No blank row above.
  attach: boolean;
};

export function layOutItems(items: readonly TranscriptItem[]): PlacedItem[] {
  return items.map((item, index) => ({
    item,
    nested: false,
    attach: index > 0 && isFoldable(item) && isFoldable(items[index - 1]),
  }));
}

// ---------------------------------------------------------------- tails

// The LAST `maxLines` lines of a body, and how many were cut above them —
// the tail idiom for command output: what a command just printed is the
// newest lines, and "… +N earlier lines" says what scrolled past. (clampLines
// is the head form, for bodies read top-down.)
export function tailLines(
  text: string,
  maxLines: number
): { body: string; hidden: number } {
  const lines = text.split('\n');
  if (lines.length <= maxLines) return { body: text, hidden: 0 };
  return {
    body: lines.slice(lines.length - maxLines).join('\n'),
    hidden: lines.length - maxLines,
  };
}
