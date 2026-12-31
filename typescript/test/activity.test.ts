import { expect, it } from 'vitest';
import {
  activityLine,
  toolActivities,
  toolSummary,
  type TranscriptItem,
} from '../src/store';

const tool = (
  name: string,
  input: Record<string, unknown>
): TranscriptItem => ({
  key: 'tool',
  kind: 'tool',
  text: name,
  tool: { name, input },
});

it('shows native read and search actions instead of a shell wrapper', () => {
  const activities = toolActivities(
    tool('Bash', {
      command: 'bash -lc compound',
      commandActions: [
        {
          type: 'read',
          name: 'SessionChat.tsx',
          path: '/workspace/SessionChat.tsx',
        },
        { type: 'search', query: 'isError', path: 'ledger.ts' },
        { type: 'unknown', command: 'pnpm test' },
      ],
    })
  );
  expect(activities).toEqual([
    { kind: 'read', label: 'Read', detail: '/workspace/SessionChat.tsx' },
    { kind: 'search', label: 'Searched', detail: 'for isError in ledger.ts' },
    { kind: 'command', label: 'Ran', detail: 'pnpm test' },
  ]);
});

it('preserves opaque shell commands and supports Claude file tools', () => {
  expect(
    toolActivities(tool('Bash', { command: 'echo "cat file.ts"' }))
  ).toEqual([{ kind: 'command', label: 'Ran', detail: 'echo "cat file.ts"' }]);
  expect(
    toolActivities(tool('Read', { file_path: '/workspace/app.py' }))
  ).toEqual([{ kind: 'read', label: 'Read', detail: '/workspace/app.py' }]);
});

it("reads Codex's shell tool as the command it ran", () => {
  expect(
    toolActivities(
      tool('exec_command', { command: 'git status --short', cwd: '/sandbox' })
    )
  ).toEqual([{ kind: 'command', label: 'Ran', detail: 'git status --short' }]);
  expect(toolActivities(tool('exec_command', {}))).toEqual([
    { kind: 'tool', label: 'exec_command', detail: '' },
  ]);
  // A call recorded without its input reads as the harness described it.
  const read = tool('exec_command', {});
  read.tool!.title = "Read file 'scope.diff'";
  expect(toolActivities(read)).toEqual([
    { kind: 'tool', label: "Read file 'scope.diff'", detail: '' },
  ]);
});

it('shows each file in a native edit without dumping its JSON', () => {
  expect(
    toolActivities(
      tool('Edit', { changes: [{ path: 'a.ts' }, { path: 'b.ts' }] })
    ).map((row) => row.detail)
  ).toEqual(['a.ts', 'b.ts']);
});

it('keeps commands visible if native action metadata is malformed', () => {
  expect(
    toolActivities(
      tool('Bash', { command: 'pnpm test', commandActions: [null] })
    )
  ).toEqual([{ kind: 'command', label: 'Ran', detail: 'pnpm test' }]);
});

it("reads Antigravity's shell and file tools as what they did", () => {
  expect(
    ['run_command', 'read_file', 'write_file'].map((name) =>
      activityLine(
        toolActivities(
          tool(name, { CommandLine: 'pnpm test', Path: '/sandbox/web/app.py' })
        )[0]
      )
    )
  ).toEqual(['Ran pnpm test', 'Read app.py', 'Wrote app.py']);
});

it("sums a call up in the agent's own words, else by what it did", () => {
  expect(
    toolSummary(
      tool('Bash', { command: 'ls -la', description: 'List the files' })
    )
  ).toBe('List the files');
  expect(
    toolSummary(
      tool('run_command', { CommandLine: 'ls', toolSummary: 'List the files' })
    )
  ).toBe('List the files');
  expect(toolSummary(tool('Grep', { pattern: 'TODO', path: 'src' }))).toBe(
    'Searched for TODO in src'
  );
  // A description is the call's own only on the tools that define it so.
  const issue = tool('mcp__linear__create_issue', {
    title: 'Fix the build',
    description: 'The build fails.',
  });
  expect(toolSummary({ ...issue, detail: '({"title":"Fix"})' })).toBe(
    'linear:create_issue'
  );
});

it('says nothing for a call whose input has not arrived', () => {
  for (const name of ['Bash', 'Read', 'Write', 'Grep', 'WebFetch'])
    expect(toolSummary(tool(name, {}))).toBe('');
});
