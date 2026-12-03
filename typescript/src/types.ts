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
  SandboxSnapshotFrame,
  SandboxUpdateFrame,
} from './generated/collection-frames';
import type {
  ClaudeSessionRecord,
  CodexSessionRecord,
  CodexAppServerSessionRecord,
  GeminiSessionRecord,
  PlatformSessionRecord,
  ClaudeNativeSessionRecord,
  RecordsFrame,
  SessionStreamFrame,
} from './generated/frames';

// Every frame, platform variant, and native payload model is public, and so
// is every model and enum the API names.
export * from './generated/exports';

// `kind` selects the producer's typed data or an opaque unknown record.
// Platform records then narrow on `record_type`; native events use their tags.
export type SessionRecord = RecordsFrame['records'][number];
export type LifecycleSessionRecord = PlatformSessionRecord;
export type ClaudeNativeEvent = ClaudeNativeSessionRecord['payload'];

// The typed payloads, named off the envelope so they stay pinned to it.
export type SdkRecord = ClaudeSessionRecord['payload'];
export type SdkAssistantRecord = Extract<SdkRecord, { kind: 'assistant' }>;
export type SdkUserRecord = Extract<SdkRecord, { kind: 'user' }>;
export type SdkSystemRecord = Extract<SdkRecord, { kind: 'system' }>;
export type SdkResultRecord = Extract<SdkRecord, { kind: 'result' }>;
export type SdkRateLimitRecord = Extract<SdkRecord, { kind: 'rate_limit' }>;
export type SdkContentBlock = NonNullable<
  SdkAssistantRecord['content']
>[number];
export type CodexEvent = CodexSessionRecord['payload'];
export type CodexAppServerEvent = CodexAppServerSessionRecord['payload'];
export type GeminiStreamEvent = GeminiSessionRecord['payload'];
export type CodexItem = Extract<CodexEvent, { type: 'item.completed' }>['item'];

// The transport ignores unknown frame types before invoking callbacks.
// Known frames retain literal tags for narrowing.
export type StreamFrame = SessionStreamFrame;

// REST DTOs of the SDK's public surface, by OpenAPI component name.
export type SendSessionMessageRequest =
  components['schemas']['SendSessionMessageRequest'];
export type SessionRecordsListResponse =
  components['schemas']['SessionRecordsListResponse'];
export type SessionResponse = components['schemas']['SessionResponse'];
export type MessageEndedPayload = components['schemas']['MessageEndedPayload'];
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
