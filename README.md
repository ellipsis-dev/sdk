# Ellipsis SDKs

The official SDKs for the [Ellipsis](https://www.ellipsis.dev) agents
platform — every `/v1` operation in both languages, generated from the same
committed OpenAPI spec.

| Language   | Install                                        | Source                        |
| ---------- | ---------------------------------------------- | ----------------------------- |
| Python     | `pip install ellipsis-dev` (`import ellipsis`) | [`python/`](./python)         |
| TypeScript | `npm install @ellipsis-dev/sdk`                | [`typescript/`](./typescript) |

The contract documents both SDKs generate from are in
[`schema/`](./schema): the OpenAPI spec (`openapi.v1.json`), the WebSocket
stream frames (`frames.schema.json`), and the session log's event catalog
with each event's attributes (`events.schema.json`).

```python
from ellipsis import ClaudeCodeConfig, Ellipsis

client = Ellipsis(api_key="...")
handle = client.sessions.run(
    harness=ClaudeCodeConfig(type="claude_code", model="claude-opus-5-5"),
    prompt="Fix the flaky test in ci/",
)
print(handle.wait().status)
```

```typescript
import { Ellipsis } from "@ellipsis-dev/sdk";

const client = new Ellipsis({ apiKey: "..." });
const handle = await client.sessions.run({
  harness: { type: "claude_code", model: "claude-opus-5-5" },
  prompt: "Fix the flaky test in ci/",
});
await handle.wait();
```

Docs: https://www.ellipsis.dev/docs/sdk

## Session records are OpenTelemetry log records

`sessions.records.list`, the session stream, and `sessions.download` return
each entry of a session's log as an OTLP JSON `LogsData` object holding one
OpenTelemetry `LogRecord`, and `handle.stream()` yields the `LogRecord`
itself. Code written for the earlier record shape changes as follows.

| Earlier code                                  | Now                                                                                                                                                                            |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Branch on `kind`, `source`, and `record_type` | Read `record.event_name` in Python or `record.eventName` in TypeScript, and the `ellipsis.harness.name` attribute when needed.                                                 |
| Read `payload.text`                           | Read `record.body.string_value` in Python or `record.body?.stringValue` in TypeScript. Environment output carries a `log.iostream` attribute.                                  |
| Read `record.id` and `record.feed_seq`        | Call `record_uid(record)` and `feed_seq(record)` in Python, or `recordUid(record)` and `feedSeq(record)` in TypeScript. A position is a Python `int` or a TypeScript `bigint`. |
| Parse the `message_ended` record's `payload`  | `handle.wait()` returns the outcome decoded from the message's `ellipsis.message.ended` record.                                                                                |
| Save each record's JSON                       | Write each complete `LogsData` entry as one OTLP JSON line, keeping its resource and scope.                                                                                    |

[Session events](https://www.ellipsis.dev/docs/sdk/session-events) lists
every event and its attributes.

## About this repository

This is a **read-only mirror**: release snapshots are force-pushed from the
Ellipsis platform monorepo, which is the source of truth. Issues are
disabled and pull requests are not accepted — to report a problem, email
support@ellipsis.dev.
