import type { LogRecord } from '../generated/frames';
import { recordView } from './logRecord';

const object = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

// What an agent record shows: a tool call, a message, a thought, a notice,
// an error, or the turn's result. Null for a record that shows nothing,
// including every platform record and any event the SDK does not know.
export function agentContent(record: LogRecord) {
  const { event, fields, body, uid } = recordView(record);
  switch (event) {
    case 'ellipsis.tool.started':
    case 'ellipsis.tool.completed':
    case 'ellipsis.tool.failed': {
      const failed = event === 'ellipsis.tool.failed';
      const content = Array.isArray(fields.content) ? fields.content : [];
      const changes = content.flatMap((entry) => {
        const diff = object(entry);
        if (
          diff?.type !== 'diff' ||
          typeof diff.path !== 'string' ||
          typeof diff.newText !== 'string' ||
          (diff.oldText != null && typeof diff.oldText !== 'string')
        )
          return [];
        return [
          { path: diff.path, before: diff.oldText ?? '', after: diff.newText },
        ];
      });
      const output = content
        .map((entry) => {
          const block = object(entry);
          const part = object(block?.content);
          if (typeof part?.text === 'string') return part.text;
          if (typeof block?.path === 'string') return block.path;
          return '';
        })
        .filter(Boolean)
        .join('\n');
      return {
        kind: 'tool' as const,
        id: typeof fields.call_id === 'string' ? fields.call_id : uid,
        name:
          typeof fields.name === 'string'
            ? fields.name
            : typeof fields.title === 'string'
              ? fields.title
              : 'Tool',
        // The harness's one-line description of the call ("Read file
        // 'app.py'"), for a call recorded without its input.
        title: typeof fields.title === 'string' ? fields.title : null,
        input: object(fields.arguments),
        changes,
        details: fields.result,
        done: event !== 'ellipsis.tool.started',
        output:
          output ||
          (typeof fields.result === 'string'
            ? fields.result
            : fields.result == null
              ? ''
              : JSON.stringify(fields.result)),
        failed,
      };
    }
    case 'ellipsis.agent.message':
      return { kind: 'assistant' as const, text: body };
    case 'ellipsis.child.updated':
      return {
        kind: 'notice' as const,
        text: [fields.title, fields.status].filter(Boolean).join(' '),
      };
    case 'ellipsis.child.message':
      return { kind: 'notice' as const, text: body };
    case 'ellipsis.agent.thought':
      return { kind: 'thinking' as const, text: body };
    case 'ellipsis.agent.error':
      return { kind: 'error' as const, text: body };
    case 'ellipsis.agent.plan': {
      const entries = Array.isArray(fields.entries) ? fields.entries : [];
      return {
        kind: 'notice' as const,
        text: entries
          .map((entry) => object(entry)?.content)
          .filter((value) => typeof value === 'string')
          .join('\n'),
      };
    }
    case 'ellipsis.agent.result':
      return {
        kind: 'end' as const,
        text: fields.structured_output
          ? JSON.stringify(fields.structured_output)
          : '',
      };
    default:
      return null;
  }
}
