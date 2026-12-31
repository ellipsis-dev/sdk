// Group agent records by message and pair tool updates with their calls.
import type { LogRecord } from '../generated/frames';
import { agentContent } from './agentRecord';
import { messageProgress, type MessageProgress } from './progress';
import { oneLine, summarizeToolInput } from './transcript';
import {
  environmentOutputLines,
  environmentOutputStep,
  lifecycleText,
  SCM_EVENTS,
} from './lifecycle';
import {
  ENVIRONMENT_EVENTS,
  isPlatformEvent,
  recordView,
  type RecordView,
} from './logRecord';

// One card per tool call. Start and completion share the same ACP ID.
export interface ChatToolNode {
  key: string;
  kind: 'tool';
  name: string;
  title?: string | null;
  input: Record<string, unknown> | null;
  summary: string;
  result: string | null;
  changes?: { path: string; before: string; after: string }[];
  resultDetails?: unknown;
  isError: boolean;
  startedAt: string | null;
  completedAt: string | null;
}

export type ChatNode =
  | {
      key: string;
      kind: 'assistant';
      text: string;
      createdAt?: string;
    }
  | { key: string; kind: 'thinking'; text: string; createdAt?: string }
  | { key: string; kind: 'user'; text: string }
  | {
      key: string;
      kind: 'lifecycle';
      text: string;
      // The record's event, or null for environment output.
      eventName: string | null;
      // The preparation step an environment output chunk came from (an
      // "owner/name" for clone, image.setup, post_start / post_clone);
      // consecutive chunks of the same step collapse into one line.
      step?: string;
      // The step's full accumulated output across its chunks (environment
      // output nodes only), so a renderer can expand the one-line summary
      // into the whole build log.
      lines?: string[];
      // The node's record (its first chunk, for environment output), whose
      // `eventAttributes` let a renderer compose richer copy than the
      // one-line `text` (e.g. ellipsis.environment.ready's repositories and
      // duration_ms, ellipsis.message.ended's reason).
      record: LogRecord;
    }
  | ChatToolNode;

// A conversation turn: one human message, or one agent response (its nodes).
// Agent turns carry timing so the UI can run a count-up timer: `startedAt` is
// the first record's timestamp, `completedAt` / `durationMs` come from the
// turn's `result` event (null while the turn is still running). `resumed`
// marks an agent turn answered by a later agent process than the first — see
// the environment wake event.
export interface ChatTurn {
  key: string;
  // Durable ownership, independent of when queued messages appear in the feed.
  messageId?: string;
  role: 'assistant' | 'user' | 'lifecycle';
  nodes: ChatNode[];
  startedAt: string | null;
  completedAt: string | null;
  durationMs: number | null;
  resumed: boolean;
  isError: boolean;
  // User-message ownership and timing from platform events, even before
  // there is an assistant content turn to display.
  progress?: MessageProgress;
}

export function groupRecordsToChatTurns(
  records: readonly LogRecord[],
  session?: {
    prompt?: string | null;
    created_at: string;
  } | null
): ChatTurn[] {
  const turns: ChatTurn[] = [];
  // Tool IDs are scoped to the owning message.
  const toolNodeByUseId = new Map<string, ChatToolNode>();
  const userTurnByMessageId = new Map<string, ChatTurn>();
  const unansweredMessageIds = new Set<string>();
  let lastDeliveredMessageId: string | undefined;
  // The message started and not yet ended: one a follow-up can be steered
  // into.
  let answering: string | undefined;
  // A key counts only the keys made from the same record, so a record's
  // turns and nodes keep their keys when older records are read in above
  // it (a client that reads the latest records first and pages back).
  const keysMade = new Map<string, number>();
  const nextKey = (base: string) => {
    const made = keysMade.get(base) ?? 0;
    keysMade.set(base, made + 1);
    return `${base}:${made}`;
  };

  // Index of the currently-open agent turn in `turns` (-1 = none open).
  // Tracked as an index, not a nullable closure var, so the mutations below
  // type-narrow cleanly.
  let openIdx = -1;
  // A wake applies to the next agent turn.
  let pendingResume = false;
  const openSessionTurn = (record: RecordView): ChatTurn => {
    const messageId = record.messageId ?? lastDeliveredMessageId;
    if (openIdx >= 0 && turns[openIdx].messageId !== messageId) {
      openIdx = -1;
    }
    if (openIdx < 0) {
      turns.push({
        key: nextKey(record.uid),
        messageId,
        role: 'assistant',
        nodes: [],
        startedAt: record.createdAt,
        completedAt: null,
        durationMs: null,
        resumed: pendingResume,
        isError: false,
      });
      pendingResume = false;
      openIdx = turns.length - 1;
    }
    return turns[openIdx];
  };

  for (const source of records) {
    const record = recordView(source);
    const { event, messageId } = record;
    // Platform records render as their own feed item between turns. The
    // environment family (phase transitions, output chunks, ready) folds
    // into ONE turn whose node list is the whole preparation story, so a
    // renderer can draw one card that updates in place while the environment
    // builds and opens up into the full setup log. Other platform records
    // (a turn's outcome, the conversation closing) each stand alone.
    if (isPlatformEvent(event)) {
      // The environment's first start is not a resume, so only one after the
      // agent answered counts.
      if (event === 'ellipsis.environment.awake')
        pendingResume = turns.some((turn) => turn.role === 'assistant');
      if (event === 'ellipsis.message.received' && messageId) {
        const body = record.body;
        if (!body.trim() || userTurnByMessageId.has(messageId)) continue;
        const turn: ChatTurn = {
          resumed: false,
          isError: false,
          key: `msg:${messageId}`,
          messageId,
          role: 'user',
          nodes: [{ key: `msg:${messageId}`, kind: 'user', text: body.trim() }],
          startedAt: record.createdAt,
          completedAt: record.createdAt,
          durationMs: null,
        };
        userTurnByMessageId.set(messageId, turn);
        turns.push(turn);
        continue;
      }
      if (event === 'ellipsis.message.started' && messageId) {
        // A follow-up steered into a running turn: a call the agent opened
        // for the message it joined finishes under the follow-up's id. It
        // moves to the follow-up's scope and stays on the message that
        // opened it.
        if (answering !== undefined && answering !== messageId) {
          const from = `${answering}:`;
          for (const [key, node] of [...toolNodeByUseId]) {
            const moved = messageId + ':' + key.slice(from.length);
            if (!key.startsWith(from) || toolNodeByUseId.has(moved)) continue;
            toolNodeByUseId.delete(key);
            toolNodeByUseId.set(moved, node);
          }
        }
        answering = messageId;
        lastDeliveredMessageId = messageId;
        continue;
      }
      if (event === 'ellipsis.message.requeued' && messageId) {
        // Back in the inbox: an earlier outcome no longer speaks for it.
        unansweredMessageIds.delete(messageId);
        if (answering === messageId) answering = undefined;
        continue;
      }
      if (event === 'ellipsis.message.ended' && messageId) {
        if (answering === messageId) answering = undefined;
        if (record.fields.status !== 'completed')
          unansweredMessageIds.add(messageId);
      }
      // A pull request or a push shows in its response's changes card.
      if (event !== null && SCM_EVENTS.has(event)) continue;
      const text = lifecycleText(source);
      if (!text) continue;
      const isEnvironment = ENVIRONMENT_EVENTS.has(event);
      const isOutput = event === null;
      const step = isOutput ? environmentOutputStep(source) : undefined;
      const lines = isOutput ? environmentOutputLines(source) : undefined;

      // The turn to fold into: the most recent environment turn among the
      // TRAILING run of lifecycle turns, when it prepares the same message
      // this record does. Another lifecycle line may sit between the card and
      // its later records — scan past those, but never past a conversation
      // turn. Records preparing a different message begin a fresh card.
      const messageKey = messageId ?? undefined;
      let foldTarget: ChatTurn | null = null;
      if (isEnvironment) {
        for (let i = turns.length - 1; i >= 0; i--) {
          const candidate = turns[i];
          if (candidate.role !== 'lifecycle') break;
          if (
            candidate.nodes.some(
              (n) =>
                n.kind === 'lifecycle' && ENVIRONMENT_EVENTS.has(n.eventName)
            )
          ) {
            if (candidate.messageId === messageKey) foldTarget = candidate;
            break;
          }
        }
      }
      if (foldTarget) {
        // Fold into the open environment turn. Consecutive environment
        // output chunks of the same step collapse into one node whose text
        // tracks the script's latest output line while `lines` accumulates
        // the step's whole log.
        const last = foldTarget.nodes[foldTarget.nodes.length - 1];
        if (
          isOutput &&
          last &&
          last.kind === 'lifecycle' &&
          last.eventName === null &&
          last.step === step
        ) {
          last.text = text;
          last.lines = [...(last.lines ?? []), ...(lines ?? [])];
        } else {
          foldTarget.nodes.push({
            key: nextKey(record.uid),
            kind: 'lifecycle',
            text,
            eventName: event,
            step,
            lines,
            record: source,
          });
        }
        foldTarget.completedAt = record.createdAt;
        continue;
      }
      turns.push({
        key: nextKey(record.uid),
        messageId: messageKey,
        role: 'lifecycle',
        nodes: [
          {
            key: nextKey(record.uid),
            kind: 'lifecycle',
            text,
            eventName: event,
            step,
            lines,
            record: source,
          },
        ],
        startedAt: record.createdAt,
        completedAt: record.createdAt,
        durationMs: null,
        resumed: false,
        isError: false,
      });
      continue;
    }
    if (messageId) lastDeliveredMessageId = messageId;
    const data = agentContent(source);
    if (!data) continue;
    if (data.kind === 'tool') {
      const id = (messageId ?? '') + ':' + data.id;
      let node = toolNodeByUseId.get(id);
      if (!node) {
        node = {
          key: nextKey(record.uid),
          kind: 'tool',
          name: data.name,
          title: data.title,
          input: data.input,
          summary: summarizeToolInput(data.name, data.input),
          result: null,
          isError: false,
          startedAt: record.createdAt,
          completedAt: null,
        };
        toolNodeByUseId.set(id, node);
        openSessionTurn(record).nodes.push(node);
      }
      if (data.title) node.title = data.title;
      if (data.input) {
        node.name = data.name;
        node.input = data.input;
        node.summary = summarizeToolInput(data.name, data.input);
      }
      if (data.done) {
        node.result = data.output;
        if (data.changes.length) node.changes = data.changes;
        if (data.details !== undefined) node.resultDetails = data.details;
        node.isError = data.failed;
        node.completedAt = record.createdAt;
        toolNodeByUseId.delete(id);
      }
      continue;
    }
    if (
      data.text &&
      !(
        data.kind === 'end' &&
        openIdx >= 0 &&
        turns[openIdx].nodes.some(
          (n) => n.kind === 'assistant' && n.text === data.text
        )
      )
    ) {
      const turn = openSessionTurn(record);
      turn.nodes.push({
        key: nextKey(record.uid),
        kind: data.kind === 'thinking' ? 'thinking' : 'assistant',
        text: data.text,
        createdAt: record.createdAt,
      });
      if (data.kind === 'error') turn.isError = true;
    }
    if ((data.kind === 'end' || data.kind === 'error') && openIdx >= 0) {
      const turn = turns[openIdx];
      turn.completedAt = record.createdAt;
      if (turn.startedAt)
        turn.durationMs = Math.max(
          0,
          Date.parse(record.createdAt) - Date.parse(turn.startedAt)
        );
      openIdx = -1;
    }
  }

  for (const [messageId, turn] of userTurnByMessageId) {
    turn.isError = unansweredMessageIds.has(messageId);
  }
  for (const [messageId, progress] of messageProgress(records)) {
    const turn = userTurnByMessageId.get(messageId);
    if (turn) turn.progress = progress;
  }
  // The opening prompt is saved on the session before its message row
  // exists. Message zero identifies that row, even in historical feeds where
  // follow-ups were recorded first. Never deduplicate by message text.
  const initialMessage = records
    .map(recordView)
    .find(
      (r) => r.event === 'ellipsis.message.received' && r.fields.index === 0
    );
  const initialId = initialMessage?.messageId;
  const opening = initialId ? userTurnByMessageId.get(initialId) : undefined;
  // A feed that holds message zero includes the session's start; a feed
  // replayed from later history must not resurrect the opening prompt.
  const includesStart = records.length === 0 || initialMessage != null;
  const opener = session?.prompt;
  const prompt = typeof opener === 'string' ? opener : null;
  if (prompt?.trim() && session && (opening || includesStart)) {
    const first: ChatTurn = opening ?? {
      key: 'prompt',
      role: 'user',
      nodes: [{ key: 'prompt', kind: 'user', text: prompt }],
      startedAt: session.created_at,
      completedAt: session.created_at,
      durationMs: null,
      resumed: false,
      isError: false,
      progress: {
        phase: 'preparing',
        timing: { startedAt: null, completedAt: null },
      },
    };
    if (opening) turns.splice(turns.indexOf(opening), 1);
    first.key = 'prompt';
    first.startedAt = session.created_at;
    turns.unshift(first);
    if (!opening) {
      for (const turn of turns) {
        if (
          turn !== first &&
          turn.role === 'user' &&
          turn.progress &&
          turn.progress.timing.startedAt == null
        ) {
          turn.progress.phase = turn.progress.phase === null ? null : 'queued';
        }
      }
    }
  }
  return turns;
}
