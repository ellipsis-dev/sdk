// Human copy for the platform's records — the environment, message, and
// session events interleaved into the session's log. Pure string shaping,
// shared by every renderer. Attribute shapes are the generated event models
// (schema/events.schema.json, pinned to the server models); readers stay
// defensive because attributes arrive as untyped wire JSON and older records
// may predate newer attributes (additive-only contract).

import type { LogRecord } from '../generated/frames';
import { recordView } from './logRecord';

// The step label for an environment output chunk (the record with no event
// name): the sub-item when there is one (an "owner/name" for clone, the hook
// name for hooks), else the phase.
export function environmentOutputStep(record: LogRecord): string {
  const { fields } = recordView(record);
  if (typeof fields.step === 'string' && fields.step) return fields.step;
  return typeof fields.phase === 'string' ? fields.phase : 'setup';
}

// Every non-empty output line of an environment output chunk, whose body
// holds its lines — what a full build-log view accumulates across a step's
// chunks.
export function environmentOutputLines(record: LogRecord): string[] {
  return recordView(record)
    .body.split('\n')
    .filter((line) => line.trim().length > 0);
}

// The last non-empty output line of an environment output chunk — what a
// live "Preparing environment" sub-line and the record view both show.
export function environmentOutputLine(record: LogRecord): string | null {
  const lines = environmentOutputLines(record);
  return lines.length ? lines[lines.length - 1].trim() : null;
}

// Customer-facing wording for a cache_tier, explaining why the start was fast
// or slow.
export function cacheTierLabel(tier: unknown): string | null {
  switch (tier) {
    case 'exact':
      return 'cached image';
    case 'incremental':
      return 'incremental build';
    case 'full':
      return 'full build';
    default:
      return null;
  }
}

// Human label for an environment phase. Phases are an OPEN vocabulary
// unknown values render generically off the raw slug, so a
// new server phase never blanks the narrative.
export function environmentPhaseLabel(phase: unknown): string {
  switch (phase) {
    case 'image':
      return 'Preparing image';
    case 'clone':
      return 'Fetching repositories';
    case 'setup':
      return 'Running setup';
    case 'snapshot':
      return 'Snapshotting';
    case 'hooks':
      return 'Running hooks';
    case 'restore':
      return 'Restoring workspace';
    default:
      return typeof phase === 'string' && phase
        ? phase.charAt(0).toUpperCase() + phase.slice(1)
        : 'Working';
  }
}

function durationLabel(ms: unknown): string | null {
  if (typeof ms !== 'number' || !isFinite(ms) || ms < 0) return null;
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}

// One transition of environment preparation ({phase, status, duration_ms,
// detail}); statuses are an open vocabulary too — unknown statuses fall back
// to the bare phase label.
function environmentPhaseText(
  payload: Readonly<Record<string, unknown>>
): string {
  const label = environmentPhaseLabel(payload.phase);
  const detail =
    payload.detail && typeof payload.detail === 'object'
      ? (payload.detail as Record<string, unknown>)
      : {};
  switch (payload.phase_status) {
    case 'started':
      return `${label}…`;
    case 'completed': {
      const parts = [label];
      const tier = cacheTierLabel(detail.cache_tier);
      if (tier) parts.push(tier);
      const duration = durationLabel(payload.duration_ms);
      if (duration) parts.push(duration);
      return parts.join(', ');
    }
    case 'failed': {
      const duration = durationLabel(payload.duration_ms);
      return duration ? `${label} failed, ${duration}` : `${label} failed`;
    }
    default:
      return label;
  }
}

// The outcome line of an `ellipsis.message.ended` record, from its
// attributes as `eventAttributes` or `SessionHandle.wait()` return them:
// nothing for an answered message (the agent's reply is its outcome), else
// the platform's explanation of why answering failed, stopped, or was
// cancelled, or the bare status when it gave none.
export function messageEndedText(source: object): string | null {
  const payload = source as Record<string, unknown>;
  const status = typeof payload.status === 'string' ? payload.status : '';
  if (!status || status === 'completed') return null;
  const error =
    payload.error && typeof payload.error === 'object'
      ? (payload.error as Record<string, unknown>)
      : {};
  const detail = typeof error.detail === 'string' ? error.detail.trim() : '';
  return detail || `Message ${status}`;
}

// The events of what a session did on GitHub. The web chat shows them in
// the changes card under the response they belong to, not as lines.
export const SCM_EVENTS: ReadonlySet<string> = new Set([
  'ellipsis.github.pull_request.opened',
  'ellipsis.github.commit.pushed',
]);

// The repositories of an ellipsis.github.* record's `scm`, the part of the
// session's `scm` the record added.
function scmRepos(
  payload: Readonly<Record<string, unknown>>
): Record<string, unknown>[] {
  const scm = payload.scm;
  if (!scm || typeof scm !== 'object') return [];
  const github = (scm as Record<string, unknown>).github;
  if (!github || typeof github !== 'object') return [];
  const repos = (github as Record<string, unknown>).repos;
  return Array.isArray(repos)
    ? repos.filter(
        (repo): repo is Record<string, unknown> =>
          Boolean(repo) && typeof repo === 'object'
      )
    : [];
}

function pullRequestOpenedText(
  payload: Readonly<Record<string, unknown>>
): string | null {
  const urls = scmRepos(payload).flatMap((repo) =>
    Array.isArray(repo.prs)
      ? repo.prs.flatMap((pr: unknown) =>
          pr &&
          typeof pr === 'object' &&
          typeof (pr as Record<string, unknown>).url === 'string'
            ? [(pr as Record<string, unknown>).url as string]
            : []
        )
      : []
  );
  return urls.length ? `Opened pull request ${urls.join(', ')}` : null;
}

function commitPushedText(
  payload: Readonly<Record<string, unknown>>
): string | null {
  const pushes = scmRepos(payload).flatMap((repo) =>
    typeof repo.full_name !== 'string'
      ? []
      : typeof repo.remote_branch === 'string' && repo.remote_branch
        ? [`${repo.remote_branch} to ${repo.full_name}`]
        : [repo.full_name]
  );
  return pushes.length ? `Pushed ${pushes.join(', ')}` : null;
}

// Human one-liner for a platform record. Returns null for an event we don't
// surface — including unknown events, which additive server versions may
// introduce (ignore, don't crash).
export function lifecycleText(record: LogRecord): string | null {
  const { event, fields: payload } = recordView(record);
  switch (event) {
    case 'ellipsis.environment.phase':
      return environmentPhaseText(payload);
    case null: {
      // One chunk of preparation output ({phase, step, iostream, chunk}, its
      // lines in the body): show the step's latest line so a live viewer sees
      // the work progressing.
      const last = environmentOutputLine(record);
      return last ? `${environmentOutputStep(record)}, ${last}` : null;
    }
    case 'ellipsis.environment.ready': {
      const repos = Array.isArray(payload.repositories)
        ? (payload.repositories as unknown[]).filter(
            (r): r is string => typeof r === 'string'
          )
        : [];
      const parts = ['Environment ready'];
      if (repos.length) parts.push(repos.join(', '));
      const duration = durationLabel(payload.duration_ms);
      if (duration) parts.push(duration);
      return parts.join(', ');
    }
    case 'ellipsis.message.queued':
      return typeof payload.limit === 'number'
        ? `Waiting because ${payload.limit} sessions are already alive on this account`
        : null;
    case 'ellipsis.message.ended':
      return messageEndedText(payload);
    case 'ellipsis.session.closed':
      return 'Session closed';
    case 'ellipsis.github.pull_request.opened':
      return pullRequestOpenedText(payload);
    case 'ellipsis.github.commit.pushed':
      return commitPushedText(payload);
    default:
      return null;
  }
}
