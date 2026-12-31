"""The session stream WebSocket client — the Python mirror of
the TypeScript SDK's `./stream`: reconnect with capped backoff, `after_seq`
resume (only `records` and `checkpoint` frames advance the cursor), close-code
classification, and a heartbeat-lapse dead-socket rule.

Hand-written by design: the WS stream is not HTTP, so it cannot be generated
from the OpenAPI spec; its shape contract is `frames.schema.json` (the
generated `frames` module).
"""

import asyncio
import json
import time
from collections.abc import AsyncGenerator, Awaitable, Callable, Iterator
from contextlib import aclosing
from dataclasses import dataclass
from typing import Any, Literal, Union
from urllib.parse import quote

import websockets
from websockets.sync.client import connect as connect_sync

from . import frames
from ._errors import EllipsisError
from ._otlp import feed_seq, log_records
from ._transport import resolve_base_url

WS_CLOSE_NORMAL = 1000
WS_CLOSE_AUTH_FAILED = 1008
WS_CLOSE_SERVER_ERROR = 1011
WS_CLOSE_OVER_CAPACITY = 1013

# Server heartbeat cadence is 20s; ~2x that of silence means a dead socket.
HEARTBEAT_TIMEOUT_SECONDS = 45.0
DEFAULT_MAX_RECONNECTS = 5
# The server caps a records frame at 1 MiB but sends a larger entry alone.
MAX_FRAME_BYTES = 16 * 1024 * 1024

CloseKind = Literal["normal", "auth", "retry"]


class StreamUnavailableError(EllipsisError):
    """Streaming isn't usable (endpoint missing or reconnects exhausted)."""


class StreamAuthError(EllipsisError):
    """The server rejected the credential for this session."""


@dataclass
class StreamOutcome:
    """How stream_session() finished. `done` means the session closed and the
    server closed the socket normally (`session` is the last session frame);
    `error` is the server's terminal error frame; `aborted` means the caller
    cancelled."""

    type: Literal["done", "error", "aborted"]
    session: Any = None
    message: str = ""


def stream_query(after_seq: Union[int, str]) -> str:
    """The handshake query: after_seq omitted at 0 (full replay)."""
    position = stream_position(after_seq)
    return f"after_seq={position}" if position > 0 else ""


def stream_position(after_seq: Union[int, str]) -> int:
    """A position in the session's log, given as an int or a decimal string."""
    if isinstance(after_seq, bool):
        raise ValueError(f"after_seq must be a position, not {after_seq!r}")
    position = int(after_seq)
    if position < 0:
        raise ValueError(f"after_seq must not be negative: {after_seq!r}")
    return position


def delivered_through(frame: frames.StreamFrame, cursor: int) -> int:
    """The position a stream has delivered through once `frame` arrives:
    the last record of a `records` frame, or a checkpoint's `through_seq`.
    Other frames leave it where it was."""
    if isinstance(frame, frames.RecordsFrame):
        for entry in frame.records:
            for record in log_records(entry):
                try:
                    cursor = max(cursor, feed_seq(record))
                except (KeyError, ValueError):
                    continue
    elif isinstance(frame, frames.CheckpointFrame):
        cursor = max(cursor, stream_position(frame.through_seq))
    return cursor


def classify_close_code(code: int) -> CloseKind:
    if code == WS_CLOSE_NORMAL:
        return "normal"
    if code in (WS_CLOSE_AUTH_FAILED, 4401, 4403):
        return "auth"
    return "retry"  # 1011 server error, 1013 over capacity, 1006 abnormal, …


def next_reconnect_delay_seconds(attempt: int) -> float:
    """Exponential backoff, capped. Deterministic (no jitter), same curve as
    the TS client."""
    return min(8.0, 0.5 * 2 ** max(0, attempt - 1))


@dataclass
class ReconnectDecision:
    action: Literal["reconnect", "give-up", "fail-auth"]
    delay_seconds: float = 0.0


def decide_reconnect(
    *,
    close_kind: CloseKind | None,
    ever_received_frame: bool,
    attempt: int,
    max_reconnects: int,
) -> ReconnectDecision:
    """What to do after a connection ends without a terminal frame. `attempt`
    counts CONSECUTIVE failed connections — the caller resets it once a
    connection delivers a frame, so a long-lived stream that hiccups every few
    hours never exhausts its budget. Persistent once the server has actually
    streamed; bails fast otherwise so a backend without the endpoint fails
    promptly."""
    if close_kind == "auth":
        return ReconnectDecision("fail-auth")
    cap = max_reconnects if ever_received_frame else min(2, max_reconnects)
    if attempt >= cap:
        return ReconnectDecision("give-up")
    return ReconnectDecision("reconnect", next_reconnect_delay_seconds(attempt))


def parse_frame(data: str | bytes) -> frames.StreamFrame | None:
    """One wire message -> a typed frame, or None for anything to ignore
    (non-JSON keepalives, unknown frame types)."""
    try:
        payload = json.loads(data)
    except (ValueError, TypeError):
        return None
    if not isinstance(payload, dict):
        return None
    frame_cls = _FRAME_TYPES.get(payload.get("type"))
    if frame_cls is None:
        return None
    try:
        return frame_cls.model_validate(payload)
    except Exception:
        return None  # a malformed frame is ignored, like an unknown type


_FRAME_TYPES: dict[Any, Any] = {
    "session": frames.SessionFrame,
    "records": frames.RecordsFrame,
    "checkpoint": frames.CheckpointFrame,
    "delta": frames.DeltaFrame,
    "heartbeat": frames.HeartbeatFrame,
    "error": frames.ErrorFrame,
}


def session_status_word(session: Any) -> str:
    """The session's status, shared by REST and session streams."""
    return str(session.status)


def _closed(frame: frames.StreamFrame) -> bool:
    if isinstance(frame, frames.CheckpointFrame):
        return str(frame.status) == "closed"
    if isinstance(frame, frames.SessionFrame):
        return str(frame.session.status) == "closed"
    return False


def _ws_url(base_url: str, session_id: str, after_seq: int) -> str:
    root = base_url.rstrip("/")
    if root.startswith("https://"):
        root = "wss://" + root[len("https://") :]
    elif root.startswith("http://"):
        root = "ws://" + root[len("http://") :]
    session = quote(session_id, safe="")
    query = stream_query(after_seq)
    return f"{root}/v1/sessions/{session}/stream" + (f"?{query}" if query else "")


async def aiter_session_stream(
    *,
    session_id: str,
    api_key: str,
    base_url: str | None = None,
    after_seq: Union[int, str] = 0,
    max_reconnects: int = DEFAULT_MAX_RECONNECTS,
) -> AsyncGenerator[frames.StreamFrame, None]:
    """Yield every frame of an agent session's stream, including each
    `checkpoint`, reconnecting with backoff and resuming after the last
    position delivered so a dropped socket loses no records (records and
    checkpoints advance the position; the session frame is re-sent fresh on
    reconnect). `after_seq` is a position, an int or a decimal string, to
    start after. It ends after the server's error frame, or once the session
    is closed and the socket closes normally after its `closed` checkpoint. A
    caller that has seen enough stops iterating, which closes the socket.
    Raises StreamUnavailableError / StreamAuthError."""
    resolved_base_url = resolve_base_url(base_url)
    cursor = stream_position(after_seq)
    ever_received_frame = False
    attempt = 0
    closed = False

    while True:
        close_code: int | None = None
        failure = ""
        try:
            async with websockets.connect(
                _ws_url(resolved_base_url, session_id, cursor),
                additional_headers={"Authorization": f"Bearer {api_key}"},
                max_size=MAX_FRAME_BYTES,
            ) as socket:
                while True:
                    data = await asyncio.wait_for(
                        socket.recv(), timeout=HEARTBEAT_TIMEOUT_SECONDS
                    )
                    frame = parse_frame(data)
                    if frame is None:
                        continue
                    ever_received_frame = True
                    # A delivered frame proves this connection works — reset
                    # the consecutive-failure counter.
                    attempt = 0
                    cursor = delivered_through(frame, cursor)
                    closed = closed or _closed(frame)
                    yield frame
                    if isinstance(frame, frames.ErrorFrame):
                        return
        except asyncio.TimeoutError:
            failure = "heartbeat timeout"
        except websockets.ConnectionClosed as exc:
            # 1006: the connection dropped with no close frame.
            close_code = exc.rcvd.code if exc.rcvd is not None else 1006
            failure = f"stream closed (code {close_code})"
            if close_code == WS_CLOSE_NORMAL and closed:
                return
        except OSError as exc:
            failure = str(exc)
        except websockets.WebSocketException as exc:
            failure = str(exc)

        attempt += 1
        decision = decide_reconnect(
            close_kind=classify_close_code(close_code)
            if close_code is not None
            else None,
            ever_received_frame=ever_received_frame,
            attempt=attempt,
            max_reconnects=max_reconnects,
        )
        if decision.action == "fail-auth":
            raise StreamAuthError("not authorized to stream this session")
        if decision.action == "give-up":
            raise StreamUnavailableError(failure or "stream unavailable")
        await asyncio.sleep(decision.delay_seconds)


async def stream_session(
    *,
    session_id: str,
    api_key: str,
    on_frame: Callable[[frames.StreamFrame], None | Awaitable[None]],
    base_url: str | None = None,
    after_seq: Union[int, str] = 0,
    max_reconnects: int = DEFAULT_MAX_RECONNECTS,
) -> StreamOutcome:
    """Stream an agent session to completion over `aiter_session_stream`,
    calling `on_frame` for every frame. Returns `done` once the session is
    closed and the socket closes normally, and `error` after the server's
    error frame. Cancel by cancelling the task (returns `aborted`). Raises
    StreamUnavailableError / StreamAuthError."""
    last_session: Any = None
    try:
        async with aclosing(
            aiter_session_stream(
                session_id=session_id,
                api_key=api_key,
                base_url=base_url,
                after_seq=after_seq,
                max_reconnects=max_reconnects,
            )
        ) as stream:
            async for frame in stream:
                if isinstance(frame, frames.SessionFrame):
                    last_session = frame.session
                result = on_frame(frame)
                if result is not None:
                    await result
                if isinstance(frame, frames.ErrorFrame):
                    return StreamOutcome("error", message=frame.message)
    except asyncio.CancelledError:
        return StreamOutcome("aborted")
    return StreamOutcome("done", session=last_session)


def iter_session_stream(
    *,
    session_id: str,
    api_key: str,
    base_url: str | None = None,
    after_seq: Union[int, str] = 0,
    max_reconnects: int = DEFAULT_MAX_RECONNECTS,
) -> Iterator[frames.StreamFrame]:
    """The sync twin of aiter_session_stream: it yields every frame,
    including each `checkpoint`, with the same reconnect, resume, and
    heartbeat rules. It ends after the server's error frame, or once the
    session is closed and the socket closes normally after its `closed`
    checkpoint. A caller that has seen enough stops iterating, which closes
    the socket. Raises StreamUnavailableError / StreamAuthError."""
    resolved_base_url = resolve_base_url(base_url)
    cursor = stream_position(after_seq)
    ever_received_frame = False
    attempt = 0
    closed = False

    while True:
        close_code: int | None = None
        failure = ""
        try:
            with connect_sync(
                _ws_url(resolved_base_url, session_id, cursor),
                additional_headers={"Authorization": f"Bearer {api_key}"},
                max_size=MAX_FRAME_BYTES,
            ) as socket:
                while True:
                    frame = parse_frame(socket.recv(timeout=HEARTBEAT_TIMEOUT_SECONDS))
                    if frame is None:
                        continue
                    ever_received_frame = True
                    # A delivered frame proves this connection works — reset
                    # the consecutive-failure counter.
                    attempt = 0
                    cursor = delivered_through(frame, cursor)
                    closed = closed or _closed(frame)
                    yield frame
                    if isinstance(frame, frames.ErrorFrame):
                        return
        except TimeoutError:
            failure = "heartbeat timeout"
        except websockets.ConnectionClosed as exc:
            # 1006: the connection dropped with no close frame.
            close_code = exc.rcvd.code if exc.rcvd is not None else 1006
            failure = f"stream closed (code {close_code})"
            if close_code == WS_CLOSE_NORMAL and closed:
                return
        except OSError as exc:
            failure = str(exc)
        except websockets.WebSocketException as exc:
            failure = str(exc)

        attempt += 1
        decision = decide_reconnect(
            close_kind=classify_close_code(close_code)
            if close_code is not None
            else None,
            ever_received_frame=ever_received_frame,
            attempt=attempt,
            max_reconnects=max_reconnects,
        )
        if decision.action == "fail-auth":
            raise StreamAuthError("not authorized to stream this session")
        if decision.action == "give-up":
            raise StreamUnavailableError(failure or "stream unavailable")
        time.sleep(decision.delay_seconds)


__all__ = [
    "MAX_FRAME_BYTES",
    "ReconnectDecision",
    "StreamAuthError",
    "StreamOutcome",
    "StreamUnavailableError",
    "aiter_session_stream",
    "classify_close_code",
    "decide_reconnect",
    "delivered_through",
    "iter_session_stream",
    "next_reconnect_delay_seconds",
    "parse_frame",
    "session_status_word",
    "stream_position",
    "stream_query",
    "stream_session",
]
