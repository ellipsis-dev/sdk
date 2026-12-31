# ellipsis-dev — the Ellipsis Python SDK

Drive Ellipsis agent sessions from Python. Every `/v1` operation, sync and
async, generated from the platform's committed OpenAPI spec.

```python
from ellipsis import ClaudeCodeConfig, Ellipsis

client = Ellipsis(api_key="...")  # an API key from app.ellipsis.dev

session = client.sessions.start(
    harness=ClaudeCodeConfig(
        type="claude_code",
        model="claude-opus-5-5",
    ),
    prompt="Fix the flaky test in ci/",
).session
for s in client.sessions.list():  # cursor pagination walks every page
    print(s.id, s.status)
```

A session's log is a list of OpenTelemetry log records, one for each event
of the session: a message, a step the agent took, how a message ended.
`stream()` yields each record as it is written, until every message has been
answered, and `wait()` returns how the message ended:

```python
from ellipsis import ClaudeCodeConfig, Ellipsis, event_attributes, events

client = Ellipsis(api_key="...")

handle = client.sessions.run(
    harness=ClaudeCodeConfig(type="claude_code", model="claude-opus-5-5"),
    prompt="Fix the flaky test in ci/",
)
for record in handle.stream():
    details = event_attributes(record)  # typed by the record's event
    if isinstance(details, events.ToolCall):
        print(record.event_name, details.title)

ended = handle.wait()  # the message's events.MessageEnded
if ended is not None:
    print(ended.status)
```

`feed_seq(record)` is a record's position in the log; pass the last one you
read as `stream(after_seq=...)` to resume after it. `client.sessions.records.list(id)`
pages through the stored log, where each item is an OTLP `LogsData` and
`log_records(item)` returns its records. `attributes(record)` decodes every
attribute of a record to a plain Python value.

Async is the same surface:

```python
from ellipsis import AsyncEllipsis

async with AsyncEllipsis(api_key="...") as client:
    me = await client.identity()
```

Docs: https://www.ellipsis.dev/docs/sdk
