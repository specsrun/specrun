import { readFile, stat } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { z } from "zod";
import type { CiEnvironment } from "./ci-env.js";
import type {
  DiagnosticPacketV1,
  ErrorCategory,
  TestOutcomeStatus,
} from "./schema.js";

export const DEFAULT_INGEST_ENDPOINT = "https://ingest.specs.run";
export const DEFAULT_HTTP_TIMEOUT_MS = 10_000;
export const DEFAULT_BLOB_UPLOAD_TIMEOUT_MS = 60_000;
export const MAX_BLOB_UPLOAD_BYTES = 50 * 1024 * 1024;

export const RunStartResponseSchema = z.object({
  run_id: z.string().min(1),
  quarantined_test_uids: z.array(z.string()).optional(),
});
export type RunStartResponse = z.infer<typeof RunStartResponseSchema>;

export const FinishHistoryVerdictSchema = z.object({
  classification: z.enum([
    "true_regression",
    "known_flake",
    "infra_outage",
    "new_test",
  ]),
  main_pass_rate_30d: z.number(),
  main_runs_30d: z.number().int(),
  same_error_seen_before: z.boolean().optional(),
  same_error_seen_30d: z.number().int().optional(),
  last_green_sha: z.string().nullable().optional(),
  agent_guidance: z.string(),
});
export type FinishHistoryVerdict = z.infer<typeof FinishHistoryVerdictSchema>;

export const FinishFailureSummarySchema = z.object({
  test_uid: z.string(),
  spec_file: z.string(),
  test_title: z.string(),
  attempt: z.number().int(),
  status: z.enum(["passed", "failed", "timed_out", "flaky", "skipped"]),
  duration_ms: z.number().int().nonnegative(),
  error_category: z.string().default(""),
  quarantined: z.boolean().default(false),
  history_verdict: FinishHistoryVerdictSchema.nullable().optional(),
  trace_url: z.string().url().nullable().optional(),
});
export type FinishFailureSummary = z.infer<typeof FinishFailureSummarySchema>;

export const RunFinishResponseSchema = z.object({
  run_id: z.string().optional(),
  project_id: z.string().optional(),
  status: z.string().optional(),
  dashboard_url: z.string().optional(),
  quarantined_test_uids: z.array(z.string()).optional(),
  all_failures_quarantined: z.boolean().optional(),
  failures: z.array(FinishFailureSummarySchema).optional(),
});
export type RunFinishResponse = z.infer<typeof RunFinishResponseSchema>;

export const ShardStrategySchema = z.enum(["risk_first", "balanced"]);
export type ShardStrategy = z.infer<typeof ShardStrategySchema>;

export interface ShardPlanRequestPayload {
  shard_index: number;
  shard_total: number;
  spec_files: string[];
  strategy: ShardStrategy;
  ci_run_key?: string;
}

export interface ShardPlanResponse {
  shard_index: number;
  shard_total: number;
  strategy?: ShardStrategy;
  assigned_specs: string[];
  estimated_duration_ms?: number;
  naive_duration_ms?: number;
  balanced_max_duration_ms?: number;
  estimated_speedup_pct?: number;
  historical_coverage?: number;
  fallback_used?: boolean;
}

export const ShardPlanResponseSchema = z
  .object({
    shard_index: z.number().int().min(1),
    shard_total: z.number().int().min(1),
    strategy: ShardStrategySchema.optional(),
    assigned_specs: z.array(z.string()).optional(),
    spec_files: z.array(z.string()).optional(),
    specs: z.array(z.string()).optional(),
    estimated_duration_ms: z.number().nonnegative().optional(),
    naive_duration_ms: z.number().nonnegative().optional(),
    naive_max_duration_ms: z.number().nonnegative().optional(),
    balanced_max_duration_ms: z.number().nonnegative().optional(),
    estimated_speedup_pct: z.number().optional(),
    historical_coverage: z.number().min(0).max(1).optional(),
    fallback_used: z.boolean().optional(),
  })
  .refine(
    (data) =>
      data.assigned_specs !== undefined ||
      data.spec_files !== undefined ||
      data.specs !== undefined,
    {
      message:
        "Shard plan response must include assigned_specs, spec_files, or specs",
    },
  )
  .transform((data): ShardPlanResponse => {
    const naiveDuration = data.naive_duration_ms ?? data.naive_max_duration_ms;
    return {
      shard_index: data.shard_index,
      shard_total: data.shard_total,
      ...(data.strategy !== undefined ? { strategy: data.strategy } : {}),
      assigned_specs:
        data.assigned_specs ?? data.spec_files ?? data.specs ?? [],
      ...(data.estimated_duration_ms !== undefined
        ? { estimated_duration_ms: data.estimated_duration_ms }
        : {}),
      ...(naiveDuration !== undefined
        ? { naive_duration_ms: naiveDuration }
        : {}),
      ...(data.balanced_max_duration_ms !== undefined
        ? { balanced_max_duration_ms: data.balanced_max_duration_ms }
        : {}),
      ...(data.estimated_speedup_pct !== undefined
        ? { estimated_speedup_pct: data.estimated_speedup_pct }
        : {}),
      ...(data.historical_coverage !== undefined
        ? { historical_coverage: data.historical_coverage }
        : {}),
      ...(data.fallback_used !== undefined
        ? { fallback_used: data.fallback_used }
        : {}),
    };
  });

export const PresignedUploadTargetSchema = z.object({
  test_uid: z.string().min(1),
  attempt: z.number().int().min(1),
  trace_put_url: z.string().url().optional(),
  screenshot_put_url: z.string().url().optional(),
});
export type PresignedUploadTarget = z.infer<typeof PresignedUploadTargetSchema>;

export const IngestEventsResponseSchema = z.object({
  accepted: z.number().int().min(0).optional(),
  uploads: z.array(PresignedUploadTargetSchema).optional(),
});
export type IngestEventsResponse = z.infer<typeof IngestEventsResponseSchema>;

export interface IngestTestEventPayload {
  test_uid: string;
  test_uid_u64: string;
  spec_file: string;
  test_title: string;
  shard_index: number;
  attempt: number;
  status: TestOutcomeStatus;
  duration_ms: number;
  error_fingerprint: string;
  error_fingerprint_u64: string;
  error_category: ErrorCategory | "";
  started_at: string;
  packet?: DiagnosticPacketV1;
  requested_uploads?: {
    trace?: boolean;
    screenshot?: boolean;
  };
}

export interface RunStartRequestPayload extends CiEnvironment {
  total_tests: number;
  started_at: string;
}

export interface RunFinishRequestPayload {
  shard_index: number;
  shard_total: number;
  status: "passed" | "failed" | "cancelled";
  total_tests: number;
  passed: number;
  failed: number;
  flaky: number;
  skipped: number;
  duration_ms: number;
  finished_at: string;
}

export interface BlobSource {
  path?: string;
  body?: Buffer;
  contentType: string;
}

export interface IngestClientOptions {
  endpoint: string;
  apiKey: string;
  timeoutMs?: number;
  blobTimeoutMs?: number;
  maxBlobBytes?: number;
  onWarning?: (message: string) => void;
}

export class SpecRunIngestClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly blobTimeoutMs: number;
  private readonly maxBlobBytes: number;
  private readonly warn: (message: string) => void;
  private warnedUnavailable = false;

  constructor(options: IngestClientOptions) {
    this.baseUrl = options.endpoint.replace(/\/+$/, "");
    this.apiKey = options.apiKey;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
    this.blobTimeoutMs = options.blobTimeoutMs ?? DEFAULT_BLOB_UPLOAD_TIMEOUT_MS;
    this.maxBlobBytes = options.maxBlobBytes ?? MAX_BLOB_UPLOAD_BYTES;
    this.warn =
      options.onWarning ??
      ((msg: string) => {
        console.warn(`[specrun] ${msg}`);
      });
  }

  private emitWarning(message: string): void {
    if (!this.warnedUnavailable) {
      this.warnedUnavailable = true;
      this.warn(message);
    }
  }

  async startRunWithDetails(
    payload: RunStartRequestPayload,
  ): Promise<RunStartResponse | undefined> {
    try {
      const response = await fetch(`${this.baseUrl}/v1/ingest/runs/start`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (!response.ok) {
        this.emitWarning(
          `Ingest /v1/ingest/runs/start returned HTTP ${response.status}; continuing fail-open.`,
        );
        return undefined;
      }

      const json: unknown = await response.json();
      const parsed = RunStartResponseSchema.safeParse(json);
      if (!parsed.success) {
        this.emitWarning(
          `Ingest /v1/ingest/runs/start returned invalid payload; continuing fail-open.`,
        );
        return undefined;
      }
      return parsed.data;
    } catch (error) {
      this.emitWarning(
        `Ingest endpoint unreachable (${formatError(error)}); continuing fail-open.`,
      );
      return undefined;
    }
  }

  async startRun(payload: RunStartRequestPayload): Promise<string | undefined> {
    const details = await this.startRunWithDetails(payload);
    return details?.run_id;
  }

  async sendEvents(
    runId: string,
    events: ReadonlyArray<IngestTestEventPayload>,
  ): Promise<PresignedUploadTarget[]> {
    if (events.length === 0) return [];
    try {
      const rawJson = JSON.stringify({ run_id: runId, events });
      const gzipped = gzipSync(Buffer.from(rawJson, "utf8"));

      const response = await fetch(`${this.baseUrl}/v1/ingest/events`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Encoding": "gzip",
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: gzipped,
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (!response.ok) {
        this.emitWarning(
          `Ingest /v1/ingest/events returned HTTP ${response.status}; continuing fail-open.`,
        );
        return [];
      }

      const text = await response.text();
      if (!text.trim()) return [];

      const parsed = IngestEventsResponseSchema.safeParse(JSON.parse(text));
      if (!parsed.success) {
        return [];
      }
      return parsed.data.uploads ?? [];
    } catch (error) {
      this.emitWarning(
        `Failed to stream events to ingest (${formatError(error)}); continuing fail-open.`,
      );
      return [];
    }
  }

  async uploadBlob(putUrl: string, source: BlobSource): Promise<boolean> {
    try {
      let sizeBytes: number;
      if (source.body !== undefined) {
        sizeBytes = source.body.byteLength;
      } else if (source.path) {
        const fileStat = await stat(source.path);
        sizeBytes = fileStat.size;
      } else {
        return false;
      }

      if (sizeBytes === 0) {
        return false;
      }

      if (sizeBytes > this.maxBlobBytes) {
        this.warn(
          `Skipping blob upload (${(sizeBytes / (1024 * 1024)).toFixed(1)} MB exceeds ${(this.maxBlobBytes / (1024 * 1024)).toFixed(0)} MB limit)`,
        );
        return false;
      }

      const bytes = source.body ?? (source.path ? await readFile(source.path) : undefined);
      if (!bytes || bytes.byteLength === 0) {
        return false;
      }

      const body = new Uint8Array(bytes.byteLength);
      body.set(bytes);
      const response = await fetch(putUrl, {
        method: "PUT",
        headers: {
          "Content-Type": source.contentType,
          "Content-Length": String(body.byteLength),
        },
        body,
        signal: AbortSignal.timeout(this.blobTimeoutMs),
      });

      if (!response.ok) {
        this.emitWarning(
          `Direct blob upload returned HTTP ${response.status}; continuing fail-open.`,
        );
        return false;
      }
      return true;
    } catch (error) {
      this.emitWarning(
        `Direct blob upload failed (${formatError(error)}); continuing fail-open.`,
      );
      return false;
    }
  }

  async finishRun(
    runId: string,
    payload: RunFinishRequestPayload,
  ): Promise<RunFinishResponse | undefined> {
    try {
      const response = await fetch(
        `${this.baseUrl}/v1/ingest/runs/${encodeURIComponent(runId)}/finish`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(this.timeoutMs),
        },
      );

      if (!response.ok) {
        this.emitWarning(
          `Ingest /v1/ingest/runs/${runId}/finish returned HTTP ${response.status}; continuing fail-open.`,
        );
        return undefined;
      }

      const text = await response.text();
      if (!text.trim()) {
        return {};
      }

      const json: unknown = JSON.parse(text);
      const parsed = RunFinishResponseSchema.safeParse(json);
      if (!parsed.success) {
        this.emitWarning(
          `Ingest /v1/ingest/runs/${runId}/finish returned invalid payload; continuing fail-open.`,
        );
        return undefined;
      }
      return parsed.data;
    } catch (error) {
      this.emitWarning(
        `Failed to finish ingest run (${formatError(error)}); continuing fail-open.`,
      );
      return undefined;
    }
  }

  async requestShardPlan(
    req: ShardPlanRequestPayload,
  ): Promise<ShardPlanResponse | undefined> {
    try {
      const response = await fetch(`${this.baseUrl}/v1/ingest/shard-plan`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(req),
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (!response.ok) {
        this.emitWarning(
          `Ingest /v1/ingest/shard-plan returned HTTP ${response.status}; falling back to native sharding.`,
        );
        return undefined;
      }

      const json: unknown = await response.json();
      const parsed = ShardPlanResponseSchema.safeParse(json);
      if (!parsed.success) {
        this.emitWarning(
          `Ingest /v1/ingest/shard-plan returned invalid payload; falling back to native sharding.`,
        );
        return undefined;
      }
      return parsed.data;
    } catch (error) {
      this.emitWarning(
        `Failed to request shard plan (${formatError(error)}); falling back to native sharding.`,
      );
      return undefined;
    }
  }
}

function formatError(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as Error & { cause?: unknown }).cause;
    if (cause instanceof Error && cause.message) {
      return `${error.message}: ${cause.message}`;
    }
    return error.message;
  }
  return String(error);
}
