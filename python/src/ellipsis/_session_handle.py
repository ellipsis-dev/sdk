"""The session sugar: a handle over one agent session.

Hand-written by design (the start -> stream -> message -> stop flow is an
ergonomics judgment, not a projection of the spec). Everything the handle
does rides the generated core + the stream client; it only carries the
session id and the message it is waiting on.

    client = Ellipsis(api_key=...)
    handle = client.sessions.run(
        harness=ClaudeCodeConfig(type="claude_code", model="claude-opus-5-5"),
        prompt="fix the flaky test",
    )
    for record in handle.stream():   # each record, live, until it is answered
        print(record.event_name)
    handle.send("also update the changelog")
    ended = handle.wait()            # the message's events.MessageEnded

    async with AsyncEllipsis(api_key=...) as client:
        handle = await client.sessions.run(
            harness=ClaudeCodeConfig(type="claude_code", model="claude-opus-5-5"),
            prompt="...",
        )
        async for record in handle.stream():   # the same loop, async
            print(record.event_name)
"""

import asyncio
import time
from collections.abc import AsyncIterator, Iterable, Iterator
from contextlib import aclosing
from typing import TYPE_CHECKING, Union

from . import events, frames, models
from ._errors import ForbiddenError
from ._otlp import event_attributes, feed_seq, log_records
from ._stream import (
    DEFAULT_MAX_RECONNECTS,
    StreamUnavailableError,
    aiter_session_stream,
    iter_session_stream,
    stream_position,
)
from ._transport import NOT_GIVEN, NotGiven

if TYPE_CHECKING:
    from ._client import _AsyncSessions, _SyncSessions

SETTLED_SESSION_STATUSES = frozenset({"idle", "closed"})

DEFAULT_POLL_INTERVAL_SECONDS = 3.0

RECORDS_PAGE_LIMIT = 1000

MESSAGE_ENDED = "ellipsis.message.ended"


def is_session_settled(status: object) -> bool:
    """Whether every message sent to the session has been answered: the
    session is idle or closed."""
    return str(status) in SETTLED_SESSION_STATUSES


def _open_session(
    session: Union[models.Session, models.LockedSession],
) -> models.Session:
    """The session a `get` returned, or the error every other route on a
    session you cannot open answers with."""
    if isinstance(session, models.Session):
        return session
    owner = session.owner
    name = owner.user.name if isinstance(owner, models.UserOwner) else None
    raise ForbiddenError(
        status=403,
        code="locked",
        message=f"This session is private. Ask {name or 'an account admin'} for access.",
        request_id=None,
    )


def _message_ended(record: models.LogRecord) -> Union[events.MessageEnded, None]:
    if record.event_name != MESSAGE_ENDED:
        return None
    ended = event_attributes(record)
    return ended if isinstance(ended, events.MessageEnded) else None


def _last_message_ended(
    entries: Iterable[models.LogsData], message_id: Union[str, None]
) -> Union[events.MessageEnded, None]:
    for entry in entries:
        for record in log_records(entry):
            ended = _message_ended(record)
            if ended is not None and message_id in (None, ended.message_id):
                return ended
    return None


class _StreamState:
    """What a handle's stream has yielded so far: it yields a record only past
    the last position it yielded or skipped, and it is done at a checkpoint
    that says the session is idle or closed through the last record it
    yielded. A stream that yielded nothing, such as one that starts past the
    session's last record, is done at the first idle or closed checkpoint."""

    def __init__(self, after_seq: Union[int, str]) -> None:
        self.last = stream_position(after_seq)
        self.yielded: Union[int, None] = None

    def fresh(self, frame: frames.RecordsFrame) -> list[models.LogRecord]:
        records = []
        for entry in frame.records:
            for record in log_records(entry):
                position = feed_seq(record)
                if position > self.last:
                    self.last = position
                    self.yielded = position
                    records.append(record)
        return records

    def done(self, frame: frames.CheckpointFrame) -> bool:
        return is_session_settled(frame.status) and (
            self.yielded is None or stream_position(frame.through_seq) >= self.yielded
        )


class SessionHandle:
    """One started session, on the sync client."""

    def __init__(self, sessions: "_SyncSessions", session: models.Session) -> None:
        self._sessions = sessions
        self.id = session.id
        self.session = session
        self.message_id: str | None = None

    def refresh(self) -> models.Session:
        self.session = _open_session(self._sessions.get(self.id).session)
        return self.session

    def wait(
        self,
        *,
        timeout: float | None = None,
        poll_interval: float = DEFAULT_POLL_INTERVAL_SECONDS,
    ) -> events.MessageEnded | None:
        """Poll until the session is idle or closed, then return how the
        message this handle waits on ended: the attributes of its
        `ellipsis.message.ended` record. The message is the last one sent
        through `send()`, else the session's latest message. None when the
        session has no message."""
        deadline = None if timeout is None else time.monotonic() + timeout
        while True:
            session = self.refresh()
            if is_session_settled(session.status):
                break
            if deadline is not None and time.monotonic() >= deadline:
                raise TimeoutError(f"session {self.id} not settled after {timeout}s")
            time.sleep(poll_interval)
        return _last_message_ended(
            self._sessions.records.list(
                self.id,
                message_id=self.message_id,
                limit=RECORDS_PAGE_LIMIT,
                order=models.ListOrder.DESC,
            ),
            self.message_id,
        )

    def send(
        self,
        message: str,
        *,
        images: list[models.ImageAttachment] | NotGiven = NOT_GIVEN,
        idempotency_key: str | None | NotGiven = NOT_GIVEN,
    ) -> models.SessionMessage:
        """Send a message to the session; `wait()` then waits for it to be
        answered. `images` ride the message as content blocks the model sees."""
        response = self._sessions.messages.create(
            self.id, message=message, images=images, idempotency_key=idempotency_key
        )
        self.message_id = response.message.id
        return response.message

    def stop(self) -> models.Session:
        self.session = self._sessions.stop(self.id).session
        return self.session

    def records(
        self,
        *,
        cursor: str | None = None,
        limit: int | None = None,
        message_id: str | None = None,
    ):
        return self._sessions.records.list(
            self.id, cursor=cursor, limit=limit, message_id=message_id
        )

    def stream(
        self,
        *,
        after_seq: Union[int, str] = 0,
        max_reconnects: int = DEFAULT_MAX_RECONNECTS,
    ) -> Iterator[models.LogRecord]:
        """Yield each record of this session's log as it is written, once and
        in order, until every message sent to the session has been answered:
        the server's checkpoint says the session is idle or closed and every
        record has arrived. A record is one event of the session, such as a
        message, a step the agent took, or how a message ended.

        It reads the session's WebSocket, reconnecting after the last record
        it yielded, and yields only the records. `after_seq` starts it after
        a position you saved. The stream's other frames (the whole session
        resent on every change, heartbeats, partial text a record replaces)
        are not yielded, and `iter_session_stream` yields every frame. Raises
        StreamUnavailableError with the server's message when the stream
        fails."""
        transport = self._sessions._transport  # type: ignore[attr-defined]
        state = _StreamState(after_seq)
        for frame in iter_session_stream(
            session_id=self.id,
            api_key=transport.api_key,
            base_url=transport.base_url,
            after_seq=state.last,
            max_reconnects=max_reconnects,
        ):
            if isinstance(frame, frames.ErrorFrame):
                raise StreamUnavailableError(frame.message)
            if isinstance(frame, frames.SessionFrame):
                self.session = frame.session
            elif isinstance(frame, frames.RecordsFrame):
                yield from state.fresh(frame)
            elif isinstance(frame, frames.CheckpointFrame) and state.done(frame):
                return


class AsyncSessionHandle:
    """One started session, on the async client."""

    def __init__(self, sessions: "_AsyncSessions", session: models.Session) -> None:
        self._sessions = sessions
        self.id = session.id
        self.session = session
        self.message_id: str | None = None

    async def refresh(self) -> models.Session:
        self.session = _open_session((await self._sessions.get(self.id)).session)
        return self.session

    async def wait(
        self,
        *,
        timeout: float | None = None,
        poll_interval: float = DEFAULT_POLL_INTERVAL_SECONDS,
    ) -> events.MessageEnded | None:
        """The async twin of `SessionHandle.wait`."""
        deadline = None if timeout is None else time.monotonic() + timeout
        while True:
            session = await self.refresh()
            if is_session_settled(session.status):
                break
            if deadline is not None and time.monotonic() >= deadline:
                raise TimeoutError(f"session {self.id} not settled after {timeout}s")
            await asyncio.sleep(poll_interval)
        page = await self._sessions.records.list(
            self.id,
            message_id=self.message_id,
            limit=RECORDS_PAGE_LIMIT,
            order=models.ListOrder.DESC,
        )
        async for entry in page:
            ended = _last_message_ended([entry], self.message_id)
            if ended is not None:
                return ended
        return None

    async def send(
        self,
        message: str,
        *,
        images: list[models.ImageAttachment] | NotGiven = NOT_GIVEN,
        idempotency_key: str | None | NotGiven = NOT_GIVEN,
    ) -> models.SessionMessage:
        response = await self._sessions.messages.create(
            self.id, message=message, images=images, idempotency_key=idempotency_key
        )
        self.message_id = response.message.id
        return response.message

    async def stop(self) -> models.Session:
        self.session = (await self._sessions.stop(self.id)).session
        return self.session

    async def records(
        self,
        *,
        cursor: str | None = None,
        limit: int | None = None,
        message_id: str | None = None,
    ):
        return await self._sessions.records.list(
            self.id, cursor=cursor, limit=limit, message_id=message_id
        )

    async def stream(
        self,
        *,
        after_seq: Union[int, str] = 0,
        max_reconnects: int = DEFAULT_MAX_RECONNECTS,
    ) -> AsyncIterator[models.LogRecord]:
        """Yield each record of this session's log as it is written, once and
        in order, until the server's checkpoint says the session is idle or
        closed and every record has arrived. The async twin of
        `SessionHandle.stream`, with the same rules; `aiter_session_stream`
        yields every frame."""
        transport = self._sessions._transport  # type: ignore[attr-defined]
        state = _StreamState(after_seq)
        # Leaving the loop early does not close an async generator the way it
        # closes a sync one, so close it here and the socket with it.
        async with aclosing(
            aiter_session_stream(
                session_id=self.id,
                api_key=transport.api_key,
                base_url=transport.base_url,
                after_seq=state.last,
                max_reconnects=max_reconnects,
            )
        ) as stream:
            async for frame in stream:
                if isinstance(frame, frames.ErrorFrame):
                    raise StreamUnavailableError(frame.message)
                if isinstance(frame, frames.SessionFrame):
                    self.session = frame.session
                elif isinstance(frame, frames.RecordsFrame):
                    for record in state.fresh(frame):
                        yield record
                elif isinstance(frame, frames.CheckpointFrame) and state.done(frame):
                    return


class SyncSessionsSugar:
    """Mixin on the generated sync `sessions` namespace: the session sugar
    (`run`, `handle`) beside the generated methods."""

    def run(self, **start_kwargs) -> SessionHandle:
        """Start a session and return a handle over it. Accepts exactly
        `sessions.start`'s keyword arguments."""
        response = self.start(**start_kwargs)  # type: ignore[attr-defined]
        return SessionHandle(self, response.session)  # type: ignore[arg-type]

    def handle(self, session_id: str) -> SessionHandle:
        """A handle over an existing session. Raises a ForbiddenError with
        the code `locked` for a session you cannot open."""
        response = self.get(session_id)  # type: ignore[attr-defined]
        return SessionHandle(self, _open_session(response.session))  # type: ignore[arg-type]


class AsyncSessionsSugar:
    """The async twin of SyncSessionsSugar."""

    async def run(self, **start_kwargs) -> AsyncSessionHandle:
        response = await self.start(**start_kwargs)  # type: ignore[attr-defined]
        return AsyncSessionHandle(self, response.session)  # type: ignore[arg-type]

    async def handle(self, session_id: str) -> AsyncSessionHandle:
        response = await self.get(session_id)  # type: ignore[attr-defined]
        return AsyncSessionHandle(self, _open_session(response.session))  # type: ignore[arg-type]


__all__ = [
    "SETTLED_SESSION_STATUSES",
    "AsyncSessionHandle",
    "AsyncSessionsSugar",
    "SessionHandle",
    "SyncSessionsSugar",
    "is_session_settled",
]
