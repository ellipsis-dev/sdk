import type { LogRecord } from '../generated/frames';
import { isPlatformEvent, recordView } from './logRecord';

// Where a message's work is: waiting for a worker, its environment being
// prepared, its agent starting, or the agent at work.
export type WorkPhase = 'queued' | 'preparing' | 'starting' | 'working';

export interface MessageTiming {
  startedAt: string | null;
  completedAt: string | null;
}

// Message progress follows the platform's message records, independently of
// whether a native item has produced anything the transcript can render yet.
// `phase` is null once the message ended, or once a later message was
// steered into its turn: one message is at work at a time.
export interface MessageProgress {
  phase: WorkPhase | null;
  // A later message was steered into this message's turn, and the turn still
  // runs: the platform ends every message of a steered turn only when the
  // turn ends.
  handedOff?: boolean;
  timing: MessageTiming;
}

export function messageProgress(
  records: readonly LogRecord[]
): Map<string, MessageProgress> {
  const messages = new Map<string, MessageProgress>();
  // Messages the agent has not started on yet.
  const pending = new Set<string>();
  // Whether an agent process is up in the current environment: a message
  // that starts under a running agent is at work at once, one that starts in
  // a fresh environment first waits for the agent to boot.
  let ready = false;

  const get = (id: string) => {
    let message = messages.get(id);
    if (!message) {
      message = {
        phase: 'queued',
        timing: { startedAt: null, completedAt: null },
      };
      messages.set(id, message);
    }
    return message;
  };
  // Pending messages follow the preparation of the environment; a record
  // that names no message speaks for every pending message.
  const setPending = (messageId: string | null, phase: WorkPhase): void => {
    for (const id of pending) {
      if (messageId == null || messageId === id) get(id).phase = phase;
    }
  };

  for (const record of records) {
    const { event, messageId, createdAt } = recordView(record);
    if (isPlatformEvent(event)) {
      switch (event) {
        case 'ellipsis.message.received':
          if (messageId && !messages.has(messageId)) {
            get(messageId);
            pending.add(messageId);
          }
          break;
        case 'ellipsis.message.requeued':
          if (messageId && messages.has(messageId)) {
            pending.add(messageId);
            const message = get(messageId);
            message.phase = 'queued';
            message.handedOff = false;
            message.timing.startedAt = null;
            message.timing.completedAt = null;
          }
          break;
        case 'ellipsis.environment.phase':
        case null:
          ready = false;
          setPending(messageId, 'preparing');
          break;
        case 'ellipsis.environment.ready':
          ready = false;
          setPending(messageId, 'starting');
          break;
        case 'ellipsis.message.started':
          if (messageId) {
            // A follow-up steered into a running turn takes the turn over:
            // every record after this start carries its id. The message it
            // joined stops here, though the platform ends both only when the
            // turn ends.
            for (const [id, other] of messages) {
              if (
                id !== messageId &&
                other.phase !== null &&
                other.timing.startedAt != null
              ) {
                other.phase = null;
                other.handedOff = true;
                other.timing.completedAt = createdAt;
              }
            }
            const message = get(messageId);
            message.timing.startedAt = createdAt;
            message.phase = ready ? 'working' : 'starting';
            pending.delete(messageId);
          }
          break;
        case 'ellipsis.message.ended':
          if (messageId) {
            const message = get(messageId);
            // A message handed to a steered follow-up keeps the time of the
            // hand-off, when its own work stopped.
            message.timing.completedAt ??= createdAt;
            message.phase = null;
            message.handedOff = false;
            pending.delete(messageId);
          }
          break;
        case 'ellipsis.session.closed':
          ready = false;
          for (const id of pending) get(id).phase = null;
          pending.clear();
          break;
      }
      continue;
    }

    // Any other record is the agent at work.
    ready = true;
    if (messageId) {
      const message = get(messageId);
      if (message.timing.completedAt == null) {
        message.timing.startedAt ??= createdAt;
        message.phase = 'working';
        pending.delete(messageId);
      }
    }
  }
  return messages;
}
