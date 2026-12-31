"""The Ellipsis Python SDK.

    from ellipsis import ClaudeCodeConfig, Ellipsis

    client = Ellipsis(api_key=...)
    session = client.sessions.start(
        harness=ClaudeCodeConfig(type="claude_code", model="claude-opus-5-5"),
        prompt="...",
    ).session

Every model and enum imports from the package itself.

`Ellipsis` is sync, `AsyncEllipsis` is async; both cover every /v1 operation.
The generated modules are all emitted by `ellipsis.pyscripts.sdk.generate_sdks`
in the monorepo: `models` and `_client` from the committed OpenAPI spec,
`frames` from the stream-frame schema, and `events` from the session log's
event schema. A session's log is OpenTelemetry `LogsData` entries, and
`log_records`, `attributes`, `event_attributes`, `feed_seq`, and `record_uid`
read them.
"""

from . import events, frames, models
from ._client import AsyncEllipsis, Ellipsis
from ._errors import (
    APIError,
    AuthenticationError,
    ConflictError,
    EllipsisError,
    ForbiddenError,
    NotFoundError,
    RateLimitError,
    ServerError,
    TransportError,
    UnprocessableError,
)
from ._otlp import (
    attributes,
    event_attributes,
    feed_seq,
    log_records,
    record_uid,
)
from ._pagination import AsyncPage, SyncPage
from ._session_handle import (
    SETTLED_SESSION_STATUSES,
    AsyncSessionHandle,
    SessionHandle,
    is_session_settled,
)
from ._stream import (
    StreamAuthError,
    StreamOutcome,
    StreamUnavailableError,
    aiter_session_stream,
    iter_session_stream,
    stream_session,
)
from ._transport import NOT_GIVEN, NotGiven

# Every model and enum is importable from the package itself:
# `from ellipsis import AgentConfig, GithubAction`.
from .models import *  # noqa: F403

__all__ = [
    "APIError",
    "AsyncEllipsis",
    "AsyncPage",
    "AuthenticationError",
    "ConflictError",
    "Ellipsis",
    "EllipsisError",
    "NOT_GIVEN",
    "NotGiven",
    "ForbiddenError",
    "NotFoundError",
    "RateLimitError",
    "ServerError",
    "SyncPage",
    "TransportError",
    "SETTLED_SESSION_STATUSES",
    "is_session_settled",
    "AsyncSessionHandle",
    "SessionHandle",
    "StreamAuthError",
    "StreamOutcome",
    "StreamUnavailableError",
    "UnprocessableError",
    "aiter_session_stream",
    "attributes",
    "event_attributes",
    "events",
    "feed_seq",
    "frames",
    "iter_session_stream",
    "log_records",
    "models",
    "record_uid",
    "stream_session",
]
__all__ += models.__all__
