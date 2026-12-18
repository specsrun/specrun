import { z } from "zod";

/** Canonical default hosted Spec.run MCP endpoint. */
export const DEFAULT_CLOUD_MCP_URL = "https://mcp.specs.run/mcp" as const;

export const MCP_CLI_NAME = "@specsrun/mcp" as const;
export const MCP_CLI_VERSION = "0.1.0" as const;

// ---------------------------------------------------------------------------
// 4 Surgical MCP Tool Input Schemas (matching crates/specrun-mcp 1:1)
// ---------------------------------------------------------------------------

export const WatchRunInputShape = {
  pr_number: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Optional pull request number to resolve the latest CI run for."),
  branch: z
    .string()
    .min(1)
    .optional()
    .describe("Optional git branch name to filter/resolve the CI run."),
  run_id: z
    .string()
    .min(1)
    .optional()
    .describe("Optional explicit Spec.run run_id (UUID)."),
  timeout_sec: z
    .number()
    .int()
    .min(1)
    .max(600)
    .optional()
    .describe("Maximum seconds to wait for a failure before returning (default 300, max 600)."),
};
export const WatchRunInputSchema = z.object(WatchRunInputShape);
export type WatchRunInput = z.infer<typeof WatchRunInputSchema>;

export const GetFailurePacketInputShape = {
  run_id: z
    .string()
    .min(1)
    .describe("Spec.run CI run_id (UUID in cloud mode, or 'local' / summary timestamp in local mode)."),
  test_uid: z
    .string()
    .min(1)
    .describe("Stable test UID (hex or unsigned 64-bit decimal)."),
  attempt: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("Optional retry attempt number (defaults to the latest failing attempt)."),
};
export const GetFailurePacketInputSchema = z.object(GetFailurePacketInputShape);
export type GetFailurePacketInput = z.infer<typeof GetFailurePacketInputSchema>;

export const CheckFlakeHistoryInputShape = {
  test_uid: z
    .string()
    .min(1)
    .describe("Stable test UID (hex or unsigned 64-bit decimal)."),
  days: z
    .number()
    .int()
    .min(1)
    .max(365)
    .optional()
    .describe("Lookback window in days on main/master (default 30, max 365)."),
};
export const CheckFlakeHistoryInputSchema = z.object(CheckFlakeHistoryInputShape);
export type CheckFlakeHistoryInput = z.infer<typeof CheckFlakeHistoryInputSchema>;

export const ListRecentFailuresInputShape = {
  branch: z
    .string()
    .min(1)
    .optional()
    .describe("Optional git branch filter."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe("Maximum number of failing/flaky test entries to return (default 20, max 100)."),
};
export const ListRecentFailuresInputSchema = z.object(ListRecentFailuresInputShape);
export type ListRecentFailuresInput = z.infer<typeof ListRecentFailuresInputSchema>;

// ---------------------------------------------------------------------------
// Local @specsrun/reporter file schemas (.specrun/packets/*.json & latest-run.json)
// ---------------------------------------------------------------------------

export const DiagnosticPacketV1Schema = z.object({
  v: z.literal(1),
  test: z.object({
    uid: z.string().min(1),
    file: z.string().min(1),
    line: z.number().int().min(0).optional(),
    title: z.string().min(1),
    attempt: z.number().int().min(1),
    duration_ms: z.number().int().min(0),
    status: z.enum(["passed", "failed", "timed_out", "flaky", "skipped"]),
  }),
  error: z.object({
    category: z.string().min(1),
    fingerprint: z.string().min(1),
    message: z.string().min(1),
    expected: z.string().optional(),
    received: z.string().optional(),
    locator: z.string().optional(),
    code_frame: z.string().optional(),
    stack_top: z.array(z.string()).default([]),
  }),
  context: z.object({
    page_url: z.string().optional(),
    console_errors: z.array(z.string()).default([]),
    failed_requests: z
      .array(
        z.object({
          method: z.string(),
          url: z.string(),
          status: z.number().int(),
          body_snippet: z.string().optional(),
        }),
      )
      .default([]),
    dom_snippet: z.string().optional(),
  }),
  history_verdict: z
    .object({
      classification: z.enum([
        "true_regression",
        "known_flake",
        "infra_outage",
        "new_test",
      ]),
      main_pass_rate_30d: z.number(),
      main_runs_30d: z.number().int(),
      same_error_seen_before: z.boolean(),
      agent_guidance: z.string(),
    })
    .optional(),
  artifacts: z
    .object({
      trace_url: z.string().optional(),
      screenshot_url: z.string().optional(),
    })
    .optional(),
});
export type DiagnosticPacketV1 = z.infer<typeof DiagnosticPacketV1Schema>;

export const LocalLatestRunSummarySchema = z.object({
  v: z.literal(1),
  mode: z.literal("local"),
  status: z.enum(["passed", "failed", "cancelled"]),
  started_at: z.string(),
  finished_at: z.string(),
  duration_ms: z.number().int().min(0),
  ci: z
    .object({
      branch: z.string().optional(),
      git_sha: z.string().optional(),
      pr_number: z.number().int().nullable().optional(),
      ci_provider: z.string().optional(),
    })
    .passthrough()
    .optional(),
  totals: z.object({
    total_tests: z.number().int().min(0),
    passed: z.number().int().min(0),
    failed: z.number().int().min(0),
    flaky: z.number().int().min(0),
    skipped: z.number().int().min(0),
  }),
  failures: z
    .array(
      z.object({
        test_uid: z.string(),
        attempt: z.number().int().min(1),
        file: z.string(),
        line: z.number().int().min(0).optional(),
        title: z.string(),
        status: z.string(),
        category: z.string(),
        packet_path: z.string(),
        estimated_tokens: z.number().int().optional(),
      }),
    )
    .default([]),
});
export type LocalLatestRunSummary = z.infer<typeof LocalLatestRunSummarySchema>;
