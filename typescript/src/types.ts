// The SDK's public type surface. Everything here is re-exported from the
// generated modules — the frame types from the frame DTOs' JSON Schema, the
// REST types from the OpenAPI document — never hand-written, so the types
// cannot drift from the server (the backend's test suite pins the committed
// schema documents to the models).

import type { components } from './generated/openapi';
export type {
  CollectionStreamFrame,
  SessionListStreamMessage,
  AgentListStreamMessage,
  CollectionStreamHeartbeat,
} from './generated/collection-frames';
import type { SessionStreamFrame } from './generated/frames';
export * from './generated/exports';

// The transport ignores unknown frame types before invoking callbacks.
// Known frames retain literal tags for narrowing.
export type StreamFrame = SessionStreamFrame;

// REST DTOs of the SDK's public surface, by OpenAPI component name.
export type SendSessionMessageRequest =
  components['schemas']['SendSessionMessageRequest'];
export type SessionRecordsListResponse =
  components['schemas']['SessionRecordsListResponse'];
export type SessionResponse = components['schemas']['SessionResponse'];
export type UpdateSessionRequest =
  components['schemas']['UpdateSessionRequest'];
export type SessionMessageResponse =
  components['schemas']['SessionMessageResponse'];
export type SessionsListResponse =
  components['schemas']['SessionsListResponse'];
export type Review = components['schemas']['Review'];
export type ReviewSummary = components['schemas']['ReviewSummary'];
export type ReviewReviewer = components['schemas']['ReviewReviewer'];
export type PullRequest = components['schemas']['PullRequest'];
export type ReviewerComment = components['schemas']['ReviewerComment'];
export type CombineComment = components['schemas']['CombineComment'];
export type ReviewCombine = components['schemas']['ReviewCombine'];
export type ReviewGithub = components['schemas']['ReviewGithub'];
export type ReviewsListResponse = components['schemas']['ReviewsListResponse'];
export type ReviewConfig = components['schemas']['ReviewConfig'];
export type ReviewConfigsListResponse =
  components['schemas']['ReviewConfigsListResponse'];

export type { paths, components } from './generated/openapi';
