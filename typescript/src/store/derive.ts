// Session-level derivations over the committed record log — the questions a
// live transcript UI asks beyond "what was said": is a turn in flight and
// which silence is it, which sends were consumed but not yet echoed, what is
// the environment story so far, which milestones deserve a line in the chat.
// Pure record-in/value-out, shared by the CLI's Ink view and the dashboard's
// chat (they grew separate copies before this module existed).
//
// Wording is plain sentences with comma separators (`a, b`), the same in
// every renderer.

import type { LogRecord } from '../generated/frames';
import {
  cacheTierLabel,
  environmentOutputLines,
  environmentPhaseLabel,
  messageEndedText,
} from './lifecycle';
import { ENVIRONMENT_EVENTS, isPlatformEvent, recordView } from './logRecord';
import { statusActivityText } from './transcript';

// The message a record belongs to (`ellipsis.message.id`); environment
// records carry the message they prepare for.
function messageOf(record: LogRecord): string | null {
  return recordView(record).messageId;
}

// A duration in seconds as compact human-readable components. Precision
// scales down with size: under 1s reads as milliseconds ("428ms"), under 5s
// keeps one decimal ("1.2s", trimming a trailing .0), and everything longer
// reads as whole h/m/s components with zero parts dropped ("10s", "1m 2s",
// "2m", "1h 3m 30s").
export function humanDuration(seconds: number): string {
  const clamped = Math.max(0, seconds);
  if (clamped === 0) return '0s';
  if (clamped < 1) return `${Math.round(clamped * 1000)}ms`;
  if (clamped < 5) {
    const s = clamped.toFixed(1);
    return s.endsWith('.0') ? `${Math.round(clamped)}s` : `${s}s`;
  }
  const total = Math.round(clamped);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const bits: string[] = [];
  if (h > 0) bits.push(`${h}h`);
  if (m > 0) bits.push(`${m}m`);
  if (s > 0 || bits.length === 0) bits.push(`${s}s`);
  return bits.join(' ');
}

// The session milestones worth a line in the chat log, and how each reads.
// Deliberately a SHORT list of state changes a reader would otherwise be left
// guessing about:
//   - a turn ended without answering (failed, stopped, or cancelled), with
//     the platform's explanation
//   - the conversation closed
// Everything else the platform writes is environment detail and belongs to
// the environment's story (deriveEnvironmentStates), not the conversation —
// logging it would bury the chat in preparation noise.
export function sessionLogText(record: LogRecord): string | null {
  const { event, fields } = recordView(record);
  switch (event) {
    case 'ellipsis.message.ended':
      return messageEndedText(fields);
    case 'ellipsis.session.closed':
      return 'Session closed';
    default:
      return null;
  }
}

// Whether a message is IN FLIGHT (an ellipsis.message.started record without
// its ellipsis.message.ended), and which silence it is: 'boot' when the harness has
// emitted NOTHING since its environment came up — the agent process is still
// starting, the dead air after a send lands a fresh environment's first
// message — vs 'turn', a running message's lull between records. null when
// nothing is in flight, which INCLUDES a session sitting idle waiting for its
// next message (no agent process — nothing to narrate). Drives the fallback
// live line so a send never looks like the app hung.
export function awaitingAgentPhase(
  records: readonly LogRecord[]
): 'boot' | 'turn' | null {
  let inFlight = false;
  let sawAgent = false;
  for (const r of records) {
    const { event } = recordView(r);
    if (!isPlatformEvent(event)) {
      sawAgent = true;
      continue;
    }
    if (event === 'ellipsis.message.started') inFlight = true;
    else if (event === 'ellipsis.message.ended') inFlight = false;
    // A fresh environment: the harness must boot again before it speaks.
    else if (ENVIRONMENT_EVENTS.has(event)) sawAgent = false;
  }
  if (!inFlight) return null;
  return sawAgent ? 'turn' : 'boot';
}

// Messages the agent has STARTED on but not yet echoed into the transcript:
// each ellipsis.message.received record's body from its
// ellipsis.message.started on, minus the ids an agent record has carried as
// its message id. The agent's echo record can lag by a whole environment
// start — without this bridge a send flashes and vanishes for the gap.
//
// `cancelled` means the message ENDED without being answered (failed,
// stopped, or cancelled): it is consumed, the answer never comes. An
// ellipsis.message.requeued instead puts the message back in the inbox, so
// it is queued again, not cancelled.
export function deliveredUnechoedSends(
  records: readonly LogRecord[]
): { id: string; body: string; cancelled: boolean }[] {
  const received = new Map<string, string>();
  const started = new Set<string>();
  const unanswered = new Set<string>();
  const echoed = new Set<string>();
  for (const r of records) {
    const { event, messageId: id, fields, body } = recordView(r);
    if (!isPlatformEvent(event)) {
      if (id != null) echoed.add(id);
      continue;
    }
    if (!id) continue;
    if (event === 'ellipsis.message.received') {
      if (!received.has(id)) received.set(id, body);
    } else if (event === 'ellipsis.message.started') {
      started.add(id);
    } else if (event === 'ellipsis.message.requeued') {
      started.delete(id);
    } else if (event === 'ellipsis.message.ended') {
      if (fields.status !== 'completed') unanswered.add(id);
    }
  }
  const out: { id: string; body: string; cancelled: boolean }[] = [];
  for (const [id, body] of received) {
    if (!started.has(id) || echoed.has(id)) continue;
    out.push({ id, body, cancelled: unanswered.has(id) });
  }
  return out;
}

// One line of the environment log: a milestone (a phase opening or closing,
// the environment coming up) or a line of output from whatever the
// environment was running. They all live in ONE flat list in feed order,
// because that is how they happened and how you read them.
//
// `step` is an open milestone; `done`/`failed` a closed one; `output` a line
// the environment printed. Exactly ONE line is ever `loading` — the innermost
// open milestone, the thing happening right now, the one a renderer marks
// live. An open milestone whose sub-step is still running is a heading over
// the work below it and carries no mark.
export type EnvironmentLogKind = 'step' | 'output' | 'done' | 'failed';

export type EnvironmentLogLine = {
  key: string;
  kind: EnvironmentLogKind;
  text: string;
  loading?: boolean;
};

// The environment story as a FLAT LOG. Every milestone and every line of
// build/setup output goes into one ordered list; a renderer shows the tail of
// it (lastLines) while the environment comes up, under the live work header of
// the message it is prepared for, and the settled summary
// (environmentSummary) after.
export type EnvironmentState = {
  // Whether the preparation is over: the environment came up
  // (ellipsis.environment.ready), the turn it prepared for started or ended
  // without that record, or the conversation closed.
  done: boolean;
  // How long the environment took to come up, from
  // ellipsis.environment.ready. null
  // until then, or when the record carried no duration — the settled summary
  // then drops the duration rather than inventing one.
  readySeconds: number | null;
  // Whether a step failed and the environment did not come up after it (no
  // ellipsis.environment.ready followed). The settled summary then says it
  // failed.
  failed: boolean;
  // Everything that happened during this preparation, oldest first.
  log: EnvironmentLogLine[];
};

// The live headline's text while an environment comes up.
const PREPARING_ENVIRONMENT = 'Preparing environment';

function msLabel(ms: unknown): string | null {
  if (typeof ms !== 'number' || !isFinite(ms) || ms < 0) return null;
  return humanDuration(ms / 1000);
}

// The image phase's preparation sub-steps as sentences: the dockerfile build,
// the container start (minutes for a multi-GB image), and the post-create
// smoke test. The step vocabulary is open by contract, so unknown steps pass
// through verbatim.
function imageStepLabel(step: string): string {
  switch (step) {
    case 'build':
      return 'Building image';
    case 'container':
      return 'Starting container';
    case 'smoke':
      return 'Smoke check';
    default:
      return step;
  }
}

// An environment output step identifier — its step, else its phase — as
// a human preparation-phase label. Steps are null/'post_start'/'post_clone'
// and phases 'setup'/'clone'/'hooks'; 'image.setup' is the legacy image step.
// Unknown values pass through verbatim.
export function hookPhrase(step: string): string {
  switch (step) {
    case 'setup':
    case 'image.setup':
      return 'Building image';
    case 'clone':
      return 'Fetching repositories';
    case 'post_start':
      return 'Post-start setup';
    case 'post_clone':
      return 'Post-clone setup';
    default:
      return step;
  }
}

// Human label for a timeline step: hooks sub-items keep their hook phrasing,
// image sub-items read as sentences, other sub-items (a clone's
// "owner/repo") read as themselves, whole phases go through the open-
// vocabulary phase labels.
function stepLabel(phase: string, step: string | null): string {
  if (step) {
    if (phase === 'hooks') return hookPhrase(step);
    if (phase === 'image') return imageStepLabel(step);
    return step;
  }
  return environmentPhaseLabel(phase);
}

// The environment story from the platform records of the LATEST preparation:
// ONE FLAT LOG of everything that happened on the way up, in feed order —
// each phase opening and closing (with its cache tier and duration) and every
// line of output those phases produced (image builds, clones, the customer's
// hooks).
//
// Environment records carry the message they prepare for, so a record for a
// later message begins a fresh story and drops the previous one's log rather
// than appending to it, as does one for a message requeued onto a fresh
// environment. null when no environment record has been seen. Records at or
// below `minFeedSeq` are skipped (a caller replaying from a cursor).
export function deriveEnvironmentState(
  records: readonly LogRecord[],
  minFeedSeq: bigint | number
): EnvironmentState | null {
  const after = BigInt(minFeedSeq);
  let seen = false;
  let done = false;
  let ready = false;
  let readySeconds: number | null = null;
  let log: EnvironmentLogLine[] = [];
  // Phases still open, so a `completed`/`failed` transition can close the line
  // it opened rather than adding a second one.
  let open = new Map<string, EnvironmentLogLine>();
  // The message the current story prepares for.
  let storyMessage: string | null = null;
  // The story's message went back to the inbox. It starts again on a fresh
  // environment, so its next environment record begins a new story.
  let requeued = false;
  const push = (
    record: LogRecord,
    kind: EnvironmentLogKind,
    text: string
  ): EnvironmentLogLine => {
    const entry = {
      key: `${recordView(record).seq}:${log.length}`,
      kind,
      text,
    };
    log.push(entry);
    return entry;
  };
  // Every environment record belongs to the story of the message it prepares
  // for; one for another message starts over.
  const begin = (record: LogRecord): void => {
    const message = messageOf(record);
    if (seen && (message !== storyMessage || requeued)) {
      log = [];
      open = new Map();
      done = false;
      ready = false;
      readySeconds = null;
    }
    seen = true;
    requeued = false;
    storyMessage = message;
  };

  for (const record of records) {
    const { seq, event, fields: p } = recordView(record);
    if (seq <= after || !isPlatformEvent(event)) continue;
    switch (event) {
      case 'ellipsis.environment.phase': {
        begin(record);
        const phase =
          typeof p.phase === 'string' && p.phase ? p.phase : 'setup';
        const step = typeof p.step === 'string' && p.step ? p.step : null;
        const key = step ? `${phase}:${step}` : phase;
        const label = stepLabel(phase, step);
        if (p.phase_status === 'completed' || p.phase_status === 'failed') {
          const detail =
            p.detail && typeof p.detail === 'object'
              ? (p.detail as Record<string, unknown>)
              : {};
          // "Preparing image, full build, 2s" — the label then its readout.
          const tier = cacheTierLabel(detail.cache_tier);
          const dur = msLabel(p.duration_ms);
          const failed = p.phase_status === 'failed';
          const base = failed ? `${label} failed` : label;
          const text = [
            base,
            ...(tier ? [tier] : []),
            ...(dur ? [dur] : []),
          ].join(', ');
          const line = open.get(key);
          if (line) {
            // Close the line this phase opened, in place: one line per phase,
            // not an opening line and a closing one.
            line.kind = failed ? 'failed' : 'done';
            line.text = text;
            open.delete(key);
          } else {
            push(record, failed ? 'failed' : 'done', text);
          }
        } else if (!open.has(key)) {
          open.set(key, push(record, 'step', `${label}…`));
        }
        break;
      }
      case null: {
        begin(record);
        for (const l of environmentOutputLines(record))
          push(record, 'output', l);
        break;
      }
      case 'ellipsis.environment.ready': {
        begin(record);
        // Anything still open finished when the environment came up.
        for (const [, line] of open) line.kind = 'done';
        open = new Map();
        const seconds =
          typeof p.duration_ms === 'number' &&
          isFinite(p.duration_ms) &&
          p.duration_ms > 0
            ? p.duration_ms / 1000
            : null;
        push(
          record,
          'done',
          seconds == null
            ? 'Environment ready'
            : `Environment ready, ${humanDuration(seconds)}`
        );
        readySeconds = seconds;
        ready = true;
        done = true;
        break;
      }
      case 'ellipsis.message.started':
      case 'ellipsis.message.ended':
        // The message this story prepared for is under way or over: the
        // preparation is done even when no ellipsis.environment.ready record
        // said so.
        if (seen && messageOf(record) === storyMessage) done = true;
        break;
      case 'ellipsis.message.requeued':
        if (seen && messageOf(record) === storyMessage) requeued = true;
        break;
      case 'ellipsis.session.closed':
        if (seen) done = true;
        break;
      default:
        break;
    }
  }
  // Only the innermost open milestone is live; the ones it sits inside are
  // headings over it until it closes and they become the live line again.
  const openLines = [...open.values()];
  if (openLines.length) openLines[openLines.length - 1].loading = true;
  if (!seen) return null;
  const failed = !ready && log.some((line) => line.kind === 'failed');
  return { done, readySeconds, failed, log };
}

// Every environment the feed prepared, by the message it was prepared for:
// the first message's, and each later one that found no warm agent (a
// follow-up after the environment was released, or a message requeued onto a
// fresh one), so a renderer can draw each under its own message. The null key
// is a preparation that named no message, such as one for a session started
// without a prompt.
export function deriveEnvironmentStates(
  records: readonly LogRecord[]
): Map<string | null, EnvironmentState> {
  // One pass over the feed, which grows with every agent record: each
  // message's platform records, in feed order, are all its story reads,
  // with the session's close, which settles every story begun before it.
  const groups = new Map<string | null, LogRecord[]>();
  const prepared = new Set<string | null>();
  for (const record of records) {
    const { event } = recordView(record);
    if (!isPlatformEvent(event)) continue;
    if (event === 'ellipsis.session.closed') {
      for (const group of groups.values()) group.push(record);
      continue;
    }
    const message = messageOf(record);
    if (ENVIRONMENT_EVENTS.has(event)) prepared.add(message);
    const group = groups.get(message);
    if (group) group.push(record);
    else groups.set(message, [record]);
  }
  const states = new Map<string | null, EnvironmentState>();
  for (const message of prepared) {
    const state = deriveEnvironmentState(groups.get(message) ?? [], 0);
    if (state) states.set(message, state);
  }
  return states;
}

// Whether the startup block has settled into its one-line summary: the
// preparation is over AND the turn status word is not narrating a new one (a
// later turn's status flips to pending before its environment records land).
export function startupSettled(
  environment: EnvironmentState | null,
  status: string
): boolean {
  return (environment?.done ?? false) && statusActivityText(status) == null;
}

// The live line above the environment log, ending in the house "…": the
// status word's activity when the feed's story is over or absent (a queued
// turn whose environment records have not landed yet), else the story's own
// headline.
export function startupHeadline(
  environment: EnvironmentState | null,
  status: string
): string {
  const text =
    !environment || environment.done
      ? (statusActivityText(status) ?? PREPARING_ENVIRONMENT)
      : PREPARING_ENVIRONMENT;
  return `${text}…`;
}

// The whole preparation compressed to one line, for the settled summary: how
// long the environment took, or that it failed. Falls back to "Environment
// ready" when no timing can be derived — an environment_ready record that
// carried no duration, or a story that settled without one.
export function environmentSummary(
  environment: EnvironmentState | null
): string {
  if (environment?.failed) return 'Environment failed';
  const seconds = environment?.readySeconds ?? null;
  return seconds
    ? `Environment ready in ${humanDuration(seconds)}`
    : 'Environment ready';
}

// The tail of the environment log: the last `max` lines, which is what you
// want while an environment comes up — the newest output, not the oldest.
export function lastLines(
  log: readonly EnvironmentLogLine[],
  max: number
): EnvironmentLogLine[] {
  return log.length <= max ? [...log] : log.slice(log.length - max);
}
