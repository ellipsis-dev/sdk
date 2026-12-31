import type { TranscriptItem } from './transcript';

export interface ToolActivity {
  kind: 'read' | 'search' | 'list' | 'edit' | 'command' | 'web' | 'tool';
  label: string;
  detail: string;
}

const text = (value: unknown): string =>
  typeof value === 'string' ? value : '';

// Use the harness's parsed command actions when available. A shell command
// without that metadata remains a command; guessing from shell text would
// mislabel pipelines, quoted strings, and compound commands.
export function toolActivities(item: TranscriptItem): ToolActivity[] {
  const input = item.tool?.input ?? {};
  const name = item.tool?.name ?? item.text;
  const actions = input.commandActions;
  if (Array.isArray(actions) && actions.length) {
    const parsed = actions.flatMap((value): ToolActivity[] => {
      if (!value || typeof value !== 'object') return [];
      const action = value as Record<string, unknown>;
      switch (action.type) {
        case 'read':
          return [
            {
              kind: 'read',
              label: 'Read',
              detail: text(action.path) || text(action.name),
            },
          ];
        case 'search': {
          const query = text(action.query);
          const path = text(action.path);
          return [
            {
              kind: 'search',
              label: 'Searched',
              detail:
                (query ? `for ${query}` : 'code') + (path ? ` in ${path}` : ''),
            },
          ];
        }
        case 'listFiles':
          return [
            {
              kind: 'list',
              label: 'Listed',
              detail: text(action.path) || 'files',
            },
          ];
        default:
          return [
            {
              kind: 'command',
              label: 'Ran',
              detail: text(action.command) || text(input.command),
            },
          ];
      }
    });
    if (parsed.length) return parsed;
  }
  const path =
    text(input.file_path) || text(input.path) || text(input.notebook_path);
  switch (name.toLowerCase()) {
    case 'read':
      return [{ kind: 'read', label: 'Read', detail: path }];
    case 'edit':
    case 'write':
    case 'multiedit':
      if (Array.isArray(input.changes)) {
        return input.changes.map((change) => ({
          kind: 'edit',
          label: 'Edited',
          detail: text(change?.path),
        }));
      }
      return [
        {
          kind: 'edit',
          label: name.toLowerCase() === 'write' ? 'Wrote' : 'Edited',
          detail: path,
        },
      ];
    case 'grep':
    case 'glob':
      return [
        {
          kind: 'search',
          label: 'Searched',
          detail: `for ${text(input.pattern)}` + (path ? ` in ${path}` : ''),
        },
      ];
    case 'bash':
      return [{ kind: 'command', label: 'Ran', detail: text(input.command) }];
    // Codex's shell tool.
    case 'exec_command':
      if (text(input.command))
        return [{ kind: 'command', label: 'Ran', detail: text(input.command) }];
      break;
    // Antigravity's shell and file tools.
    case 'run_command':
      if (text(input.CommandLine))
        return [
          { kind: 'command', label: 'Ran', detail: text(input.CommandLine) },
        ];
      break;
    case 'read_file':
    case 'write_file':
      if (text(input.Path))
        return [
          name.toLowerCase() === 'read_file'
            ? { kind: 'read', label: 'Read', detail: text(input.Path) }
            : { kind: 'edit', label: 'Wrote', detail: text(input.Path) },
        ];
      break;
    case 'websearch':
      return [
        { kind: 'web', label: 'Searched the web', detail: text(input.query) },
      ];
    case 'webfetch':
      return [{ kind: 'web', label: 'Opened', detail: text(input.url) }];
  }
  // A call recorded without its input reads as the harness described it.
  const title = item.tool?.title;
  if (!item.detail && title && title !== name)
    return [{ kind: 'tool', label: title, detail: '' }];
  return [
    {
      kind: 'tool',
      label: name.replace(/^mcp__/, '').replace('__', ':'),
      detail: item.detail ?? '',
    },
  ];
}

// An activity on one line: what was done and to what, a file by its name.
export function activityLine({ kind, label, detail }: ToolActivity): string {
  const shown =
    kind === 'read' || kind === 'edit'
      ? (detail.split('/').at(-1) ?? '')
      : detail;
  return shown ? `${label} ${shown}` : label;
}

// A call in a few words, for a row that stands for it: the agent's own
// description of the call when it wrote one, else what the call did. Empty
// for a call whose input has not arrived yet.
export function toolSummary(item: TranscriptItem): string {
  const input = item.tool?.input ?? {};
  const name = (item.tool?.name ?? item.text).toLowerCase();
  const described =
    text(input.toolSummary) ||
    (['bash', 'agent', 'task'].includes(name) ? text(input.description) : '');
  if (described) return described;
  const activity = toolActivities(item).at(-1);
  if (!activity) return '';
  // A tool with no reading of its own shows its name, not its input as JSON.
  if (activity.kind === 'tool') return activity.label;
  return activity.detail && Object.keys(input).length
    ? activityLine(activity)
    : '';
}
