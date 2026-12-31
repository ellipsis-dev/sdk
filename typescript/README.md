# @ellipsis-dev/sdk

TypeScript SDK for the [Ellipsis](https://www.ellipsis.dev) agents platform.
Three subpath exports, all dependency-free at runtime:

- **`@ellipsis-dev/sdk`** — the `Ellipsis` client, one method per `/v1`
  operation, with every model type and enum the API names, and the helpers
  that read a session's log (`logRecords`, `attributes`, `eventAttributes`,
  `feedSeq`, `recordUid`, and the `EVENTS` catalog).
- **`@ellipsis-dev/sdk/stream`** — the session stream WebSocket client
  (`streamSession`): heartbeat liveness,
  reconnect-with-backoff, and lossless resume via the `after_seq` cursor, the
  last record's `ellipsis.feed.seq`. Transport is an injected `openSocket`, so
  the same machinery runs in a browser, a terminal, or a server.
- **`@ellipsis-dev/sdk/store`** — `SessionTranscriptStore`
  (`subscribe`/`getSnapshot`, shaped for React's `useSyncExternalStore` but
  framework-free) plus the pure shaping helpers that turn the records of a
  session's log into renderable transcript items and chat turns.

```typescript
import { Ellipsis } from '@ellipsis-dev/sdk';

const client = new Ellipsis(); // reads ELLIPSIS_API_TOKEN
const handle = await client.sessions.run({
  harness: {
    type: 'claude_code',
    model: 'claude-opus-5-5',
  },
  prompt: 'Fix the flaky test in ci/',
});
for await (const record of handle.stream()) {
  console.log(
    record.eventName ?? 'environment output',
    record.body?.stringValue
  );
}
const ended = await handle.wait();
console.log(ended?.status);
```

## Session log

Each entry of a session's log, an item of `sessions.records.list`, a line of
a download, or an entry of a stream `records` frame, is an OpenTelemetry
`LogsData` in OTLP JSON, holding one `LogRecord`. `logRecords(entry)` returns
the records inside an entry. A record's `eventName` names its event, and
environment output has none.

- `attributes(record)` decodes its attributes by attribute name. An
  `intValue` is a `number` when it is a safe integer, else a `bigint`.
- `eventAttributes(record)` names them by the snake_case fields of the
  record's event in `EVENTS`, such as `status` and `cost` for
  `ellipsis.message.ended`, with `feed_seq` as a `bigint`. A record of an
  event the SDK does not know has the attributes every record carries.
- `feedSeq(record)` is the record's position as a `bigint`, since positions
  can pass 2^53, and `recordUid(record)` is its ID, shared by repeated writes.

The `events` namespace holds each event's attributes interface
(`events.MessageEnded`, `events.ToolCall`, …). `handle.wait()` returns the
awaited message's `ellipsis.message.ended` attributes as an
`events.MessageEnded`, or `null` when the session has no message.

## Types are generated, never hand-written

- `schema/frames.schema.json` — JSON Schema of the WebSocket frames, produced
  from the server's frame models.
- `schema/openapi.v1.json` — the OpenAPI document for the SDK's REST surface.
- `schema/events.schema.json` — the session log's events, each with its
  attributes model, severity, and body. It becomes `src/generated/events.ts`,
  the `events` namespace and `EVENTS`.

`pnpm gen` derives `src/generated/` from those documents
(`json-schema-to-typescript` + `openapi-typescript`). CI regenerates and
diffs, and the server's own test suite pins the committed schema documents to
its models, so types cannot drift from the deployed API in either direction.

`test/fixtures/golden_stream.json` is a frame sequence recorded from the real
server stream loop (ids and timestamps normalized); the store's tests replay
it, so client behavior is validated against real emissions, not hand-written
examples.

## Stream

The stream (frame taxonomy, delivery classes, resume/close-code contract) is
documented at https://www.ellipsis.dev/docs. Clients **ignore unknown frame
types, events, and attributes**.

`streamSession` hands over every frame and takes `afterSeq` as a `bigint`, a
decimal string, or a number. Once the session is `idle` or `closed`, the
server sends a `checkpoint` frame (`status`, `through_seq`) after every record
through `through_seq`, and it closes the socket normally after the `closed`
one. `handle.stream()` yields each record once, in `ellipsis.feed.seq` order,
and ends at the first `idle` or `closed` checkpoint at or past the last record
it yielded.

## Shared chat work sections

Web and CLI renderers can use `splitLedger(groupRecordsToChatTurns(records))`
and `entryBody(entry, { live, now, liveText, liveSummary, harness })` from `@ellipsis-dev/sdk/store`.
`now` is epoch milliseconds, and `harness` is `harnessName(session)`. The returned `items` are the collapsed view.
Every entry keeps the agent's messages, `liveText`, the turn outcome and closing
notices in order, and folds each stretch of work between two messages (tool
calls, their results and the thoughts among them) into one `isWorkFold(item)`
row: `Worked for 14s`, or `Thought for 7s` when the stretch is only thoughts. A
stretch lasts from the row before it to the row after it.
`members.get(item.key)` contains that stretch's calls, results and thoughts. A
thought carries `startedAt` and `createdAt`, so its own duration can be shown,
and `toolActivities(item)` reads a call as what it did (`Ran pnpm test`,
`Read app.py`). Renderers own expansion state.

A live entry ends on its work header, which holds the work since the latest
message. Its label advances from `Preparing environment` to `Starting Claude
Code` (the harness's name, or `Starting agent` without one) to `Working` as the
platform and native turn events arrive. While the agent works, the label says
what it is doing: the heading of the thought it is having, from
`store.getSnapshot().liveSummary`, or else its latest call or thought since its
latest message (`toolSummary(item)`), and `Working` when there is neither. Pass
the summary only to the entry being answered (`loading: true`, add a loading
indicator in the renderer). `entry.progress.phase` identifies each message's
activity independently of the latest message or session status. Only the work
header is loading, and partial text stays above it. When the entry settles, its
last stretch of work folds under the header's key, so that row keeps its key.

The store holds the `LogRecord` of each entry in `getSnapshot().records`, in
`ellipsis.feed.seq` order, and its `cursor` is a `bigint`.
`deriveEnvironmentStates(records)` keys each environment preparation by the
message it was prepared for (`null` for one that named no message). While one
is not `done`, draw the tail of its `log` (`lastLines`) under that message's
work header; once it is, `environmentSummary` reads `Environment ready in 18s`,
or `Environment failed` when it never came up.
No DOM, React, or terminal dependencies are required.
