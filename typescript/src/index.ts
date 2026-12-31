// @ellipsis-dev/sdk — the TypeScript SDK for the Ellipsis agents platform.
//
//   .          this module: generated REST types + the generated client
//   ./stream   the session stream WebSocket client (reconnect/resume)
//   ./store    the session transcript store + pure shaping helpers
//
// Each entry of a session's log is an OTLP JSON `LogsData`; `logRecords`,
// `attributes`, and `eventAttributes` read the records inside it, and
// `events` holds the event catalog (`EVENTS`) and each event's attributes.
//
// The client core (`Ellipsis`) is generated from the committed OpenAPI spec
// plus the operation map — one method per /v1 operation, cursor pagination
// walked transparently. The transport is hand-written once (bearer auth,
// retries, typed errors) and zero-dependency so the CLI's `bun --compile`
// can bundle it.

export * from './types';
export { Ellipsis } from './core/client';
export {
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
} from './core/errors';
export { Page } from './core/pagination';
export { SessionHandle, isSessionSettled } from './core/sessionHandle';
export {
  attributes,
  eventAttributes,
  feedSeq,
  logRecords,
  recordUid,
  type AttributeValue,
} from './otlp';
export { EVENTS } from './generated/events';
export * as events from './generated/events';
export {
  API_KEY_ENV,
  BASE_URL_ENV,
  DEFAULT_BASE_URL,
  resolveApiKey,
  resolveBaseUrl,
  Transport,
  type TransportOptions,
} from './core/transport';
