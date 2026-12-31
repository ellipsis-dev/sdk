"""Read the records of a session's log.

Every entry of a session's log is an OpenTelemetry `LogsData` holding one
`LogRecord`, the same object whether it came from `sessions.records.list`, a
stream's `records` frame, or a line of a download. Each helper accepts the
model or the plain JSON object decoded from any of them.

    for entry in client.sessions.records.list(session_id):
        for record in log_records(entry):
            ended = event_attributes(record)
            if isinstance(ended, events.MessageEnded):
                print(feed_seq(record), ended.status)
"""

import base64
from collections.abc import Iterable, Mapping
from typing import Any, Union

from . import events, models

FEED_SEQ = "ellipsis.feed.seq"
RECORD_UID = "log.record.uid"

Entry = Union[models.LogsData, Mapping[str, Any]]
"""One entry of a session's log: a `models.LogsData` or its OTLP JSON object."""

Record = Union[models.LogRecord, Mapping[str, Any]]
"""One record of a session's log: a `models.LogRecord` or its OTLP JSON object."""


def log_records(entry: Entry) -> list[models.LogRecord]:
    """The records an entry holds, in order. An entry from Ellipsis holds
    exactly one."""
    data = (
        entry
        if isinstance(entry, models.LogsData)
        else models.LogsData.model_validate(entry)
    )
    return [
        record
        for resource in data.resource_logs
        for scope in resource.scope_logs
        for record in scope.log_records
    ]


def attributes(record: Record) -> dict[str, Any]:
    """A record's attributes as a dict keyed by attribute name. A string,
    boolean, or double is its Python value, an `intValue` is an `int`, a list
    is a `list`, an object is a `dict`, `bytesValue` is `bytes`, and an empty
    value is None."""
    return {key: _decode_value(value) for key, value in _attribute_items(record)}


def feed_seq(record: Record) -> int:
    """The record's position in the session's log, its `ellipsis.feed.seq`.
    Pass the last one you read as `after_seq` to resume a stream after it."""
    value = _attribute(record, FEED_SEQ)
    if isinstance(value, bool) or not isinstance(value, int):
        raise ValueError(f"The record's {FEED_SEQ} is not an integer: {value!r}")
    return value


def record_uid(record: Record) -> str:
    """The record's stable ID, its `log.record.uid`. Two writes of one record
    share it."""
    value = _attribute(record, RECORD_UID)
    if not isinstance(value, str):
        raise ValueError(f"The record's {RECORD_UID} is not a string: {value!r}")
    return value


def event_attributes(record: Record) -> events.EllipsisAttributes:
    """A record's attributes as the model of its event in `events.EVENTS`,
    such as `events.MessageEnded` for `ellipsis.message.ended`. A record with
    no event name is environment output. An event this version does not
    know reads as `events.LogAttributes`, the attributes every record has."""
    event = events.EVENTS.get(_event_name(record))
    model = event.attributes if event is not None else events.LogAttributes
    return model.model_validate(attributes(record))


def _decode_value(value: Union[models.AnyValue, Mapping[str, Any], None]) -> Any:
    if isinstance(value, models.AnyValue):
        # Python mode keeps a NaN or infinite double, which JSON mode nulls.
        value = value.model_dump()
    if not isinstance(value, Mapping):
        return None
    if "stringValue" in value:
        return value["stringValue"]
    if "boolValue" in value:
        return value["boolValue"]
    if "intValue" in value:
        return int(value["intValue"])
    if "doubleValue" in value:
        return float(value["doubleValue"])
    if "arrayValue" in value:
        return [_decode_value(item) for item in _values(value["arrayValue"])]
    if "kvlistValue" in value:
        return {
            str(item.get("key")): _decode_value(item.get("value"))
            for item in _values(value["kvlistValue"])
            if isinstance(item, Mapping)
        }
    if "bytesValue" in value:
        return base64.b64decode(value["bytesValue"])
    return None


def _values(container: Any) -> Iterable[Any]:
    if not isinstance(container, Mapping):
        return ()
    return container.get("values") or ()


def _event_name(record: Record) -> Union[str, None]:
    if isinstance(record, models.LogRecord):
        return record.event_name
    name = record.get("eventName")
    return name if isinstance(name, str) else None


def _attribute_items(record: Record) -> Iterable[tuple[str, Any]]:
    if isinstance(record, models.LogRecord):
        return ((item.key, item.value) for item in record.attributes)
    return (
        (str(item.get("key")), item.get("value"))
        for item in record.get("attributes") or ()
        if isinstance(item, Mapping)
    )


def _attribute(record: Record, key: str) -> Any:
    for name, value in _attribute_items(record):
        if name == key:
            return _decode_value(value)
    raise KeyError(f"The record has no {key} attribute")


__all__ = [
    "Entry",
    "Record",
    "attributes",
    "event_attributes",
    "feed_seq",
    "log_records",
    "record_uid",
]
