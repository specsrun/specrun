export {
  DiagnosticPacketV1Schema,
  ErrorCategorySchema,
  FailedRequestSchema,
  HistoryVerdictClassificationSchema,
  HistoryVerdictSchema,
  MAX_CODE_FRAME_LINES,
  MAX_CONSOLE_ERRORS,
  MAX_DOM_SNIPPET_CHARS,
  MAX_FAILED_REQUESTS,
  MAX_FAILED_REQUEST_BODY_CHARS,
  MAX_STACK_FRAMES,
  PACKET_TOKEN_MAX,
  PACKET_TOKEN_TARGET_MIN,
  PacketArtifactsSchema,
  REPORTER_PACKET_VERSION,
  TestStatusSchema,
  type DiagnosticPacketV1,
  type ErrorCategory,
  type FailedRequest,
  type HistoryVerdict,
  type HistoryVerdictClassification,
  type PacketArtifacts,
  type TestOutcomeStatus,
} from "./schema.js";

export {
  HASH_ALGORITHM,
  computeErrorFingerprint,
  computeTestUid,
  getHasher,
  hash64,
  normalizeErrorMessage,
  normalizeSpecFilePath,
  stripAnsi,
  type HashDigest64,
} from "./hash.js";

export {
  REDACTED_PLACEHOLDER,
  redactDomSnippet,
  redactFailedRequest,
  redactHeaders,
  redactPacket,
  redactText,
  redactUrl,
} from "./redactor.js";

export {
  categorizeError,
  extractAppStackTop,
  extractCodeFrame,
  extractExpectedAndReceived,
  extractLocator,
  extractPrimaryErrorMessage,
  mapPlaywrightStatus,
  toRelativePath,
} from "./error-analyzer.js";

export {
  extractContextFromPlaywrightResult,
  extractContextFromTraceZip,
  extractLocatorHints,
  pruneDomSnippet,
  type ExtractedContext,
} from "./context-extractor.js";

export {
  enforceTokenBudget,
  estimatePacketTokens,
  estimateTokens,
} from "./token-budget.js";

export {
  buildDiagnosticPacket,
  buildDiagnosticPacketFromPlaywright,
  compileDiagnosticPacket,
  compileDiagnosticPacketFromPlaywright,
  formatPlaywrightFullTitle,
  type CompiledDiagnosticPacket,
  type DiagnosticPacketInput,
} from "./packet-builder.js";

export {
  detectCiEnvironment,
  parseGitHubPrNumber,
  type CiEnvironment,
  type CiProvider,
} from "./ci-env.js";

export {
  DEFAULT_BLOB_UPLOAD_TIMEOUT_MS,
  DEFAULT_HTTP_TIMEOUT_MS,
  DEFAULT_INGEST_ENDPOINT,
  MAX_BLOB_UPLOAD_BYTES,
  FinishFailureSummarySchema,
  FinishHistoryVerdictSchema,
  IngestEventsResponseSchema,
  PresignedUploadTargetSchema,
  RunFinishResponseSchema,
  RunStartResponseSchema,
  ShardPlanResponseSchema,
  ShardStrategySchema,
  SpecRunIngestClient,
  type BlobSource,
  type FinishFailureSummary,
  type FinishHistoryVerdict,
  type IngestClientOptions,
  type IngestEventsResponse,
  type IngestTestEventPayload,
  type PresignedUploadTarget,
  type RunFinishRequestPayload,
  type RunFinishResponse,
  type RunStartRequestPayload,
  type RunStartResponse,
  type ShardPlanRequestPayload,
  type ShardPlanResponse,
  type ShardStrategy,
} from "./ingest-client.js";

export {
  DEFAULT_DASHBOARD_URL,
  DEFAULT_GITHUB_API_URL,
  SPECRUN_PR_COMMENT_MARKER,
  buildPlaywrightTraceViewerUrl,
  formatDurationMs,
  renderRunSummaryMarkdown,
  upsertGitHubPrComment,
  writeGitHubStepSummary,
  type RunSummaryMarkdownInput,
  type RunSummaryTotals,
  type UpsertGitHubPrCommentOptions,
  type UpsertGitHubPrCommentResult,
} from "./github-pr.js";

export {
  discoverSpecFiles,
  formatShardCliHelp,
  formatShardPlanSummary,
  parseShardArgs,
  readLastFinishSummary,
  runShardCli,
  type DiscoverSpecFilesOptions,
  type ParsedShardCliArgs,
  type RunShardCliOptions,
  type SpawnChildInput,
} from "./shard-cli.js";

export {
  SpecRunReporter,
  SpecRunReporter as default,
  type LastFinishSummary,
  type LocalLatestRunSummary,
  type LocalRunFailureEntry,
  type SpecRunReporterOptions,
} from "./reporter.js";
