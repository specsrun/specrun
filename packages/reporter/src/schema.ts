import { z } from "zod";

/** Layer 4 (OSS Wedge): DiagnosticPacket v1 schema version. */
export const REPORTER_PACKET_VERSION = 1 as const;

export const MAX_CODE_FRAME_LINES = 7;
export const MAX_STACK_FRAMES = 5;
export const MAX_CONSOLE_ERRORS = 5;
export const MAX_FAILED_REQUESTS = 5;
export const MAX_FAILED_REQUEST_BODY_CHARS = 300;
export const MAX_DOM_SNIPPET_CHARS = 1200;
export const PACKET_TOKEN_TARGET_MIN = 600;
export const PACKET_TOKEN_MAX = 1200;

export const TestStatusSchema = z.enum([
  "passed",
  "failed",
  "timed_out",
  "flaky",
  "skipped",
]);
export type TestOutcomeStatus = z.infer<typeof TestStatusSchema>;

export const ErrorCategorySchema = z.enum([
  "assertion",
  "timeout",
  "network_5xx",
  "locator",
  "crash",
]);
export type ErrorCategory = z.infer<typeof ErrorCategorySchema>;

export const FailedRequestSchema = z.object({
  method: z.string().min(1),
  url: z.string().min(1),
  status: z.number().int().min(100).max(599),
  body_snippet: z.string().max(MAX_FAILED_REQUEST_BODY_CHARS).optional(),
});
export type FailedRequest = z.infer<typeof FailedRequestSchema>;

export const HistoryVerdictClassificationSchema = z.enum([
  "true_regression",
  "known_flake",
  "infra_outage",
  "new_test",
]);
export type HistoryVerdictClassification = z.infer<
  typeof HistoryVerdictClassificationSchema
>;

export const HistoryVerdictSchema = z.object({
  classification: HistoryVerdictClassificationSchema,
  main_pass_rate_30d: z.number().min(0).max(1),
  main_runs_30d: z.number().int().min(0),
  same_error_seen_before: z.boolean(),
  agent_guidance: z.string(),
});
export type HistoryVerdict = z.infer<typeof HistoryVerdictSchema>;

export const PacketArtifactsSchema = z.object({
  trace_url: z.string().url().optional(),
  screenshot_url: z.string().url().optional(),
});
export type PacketArtifacts = z.infer<typeof PacketArtifactsSchema>;

export const DiagnosticPacketV1Schema = z.object({
  v: z.literal(REPORTER_PACKET_VERSION),
  test: z.object({
    uid: z.string().min(1),
    file: z.string().min(1),
    line: z.number().int().min(0),
    title: z.string().min(1),
    attempt: z.number().int().min(1),
    duration_ms: z.number().int().min(0),
    status: TestStatusSchema,
  }),
  error: z.object({
    category: ErrorCategorySchema,
    fingerprint: z.string().min(1),
    message: z.string().min(1),
    expected: z.string().optional(),
    received: z.string().optional(),
    locator: z.string().optional(),
    code_frame: z.string().optional(),
    stack_top: z.array(z.string()).max(MAX_STACK_FRAMES),
  }),
  context: z.object({
    page_url: z.string().optional(),
    console_errors: z.array(z.string()).max(MAX_CONSOLE_ERRORS),
    failed_requests: z.array(FailedRequestSchema).max(MAX_FAILED_REQUESTS),
    dom_snippet: z.string().max(MAX_DOM_SNIPPET_CHARS).optional(),
  }),
  history_verdict: HistoryVerdictSchema.optional(),
  artifacts: PacketArtifactsSchema.optional(),
});

export type DiagnosticPacketV1 = z.infer<typeof DiagnosticPacketV1Schema>;
