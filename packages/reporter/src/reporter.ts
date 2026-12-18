import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  FullConfig,
  FullResult,
  Reporter,
  Suite,
  TestCase,
  TestResult,
} from "@playwright/test/reporter";
import { detectCiEnvironment, type CiEnvironment } from "./ci-env.js";
import { mapPlaywrightStatus, toRelativePath } from "./error-analyzer.js";
import {
  DEFAULT_DASHBOARD_URL,
  renderRunSummaryMarkdown,
  upsertGitHubPrComment,
  writeGitHubStepSummary,
} from "./github-pr.js";
import { computeTestUid } from "./hash.js";
import {
  DEFAULT_BLOB_UPLOAD_TIMEOUT_MS,
  DEFAULT_HTTP_TIMEOUT_MS,
  DEFAULT_INGEST_ENDPOINT,
  MAX_BLOB_UPLOAD_BYTES,
  SpecRunIngestClient,
  type BlobSource,
  type FinishFailureSummary,
  type IngestTestEventPayload,
  type PresignedUploadTarget,
  type RunFinishResponse,
} from "./ingest-client.js";
import {
  compileDiagnosticPacketFromPlaywright,
  formatPlaywrightFullTitle,
} from "./packet-builder.js";
import type { ErrorCategory, TestOutcomeStatus } from "./schema.js";

const DEFAULT_PASS_BATCH_SIZE = 50;
const DEFAULT_FLUSH_INTERVAL_MS = 1_000;

export interface SpecRunReporterOptions {
  /** Spec.run API key (`tbb_live_...`). Defaults to `process.env.SPEC_RUN_API_KEY`. When unset, runs in Free Local OSS Mode. */
  apiKey?: string;
  /** Cloud ingest base URL. Defaults to `process.env.SPEC_RUN_ENDPOINT`, `process.env.SPEC_RUN_INGEST_URL`, or `https://ingest.specs.run`. */
  endpoint?: string;
  /** Alias for `endpoint`. */
  ingestUrl?: string;
  /** Output directory for Free Local OSS Mode packets and `.specrun/last-finish.json`. Defaults to `<rootDir>/.specrun`. */
  outputDir?: string;
  /** Maximum passing-test events buffered before flushing a gzipped batch. Defaults to 50. */
  passBatchSize?: number;
  /** Periodic flush interval (ms) for buffered passing-test events. Defaults to 1000. */
  flushIntervalMs?: number;
  /** Per-request HTTP timeout (ms) for cloud mode. Defaults to 10000. */
  httpTimeoutMs?: number;
  /** Per-request HTTP timeout (ms) for direct R2/S3 blob uploads (`trace.zip` / `failure.png`). Defaults to 60000 (60s). */
  blobTimeoutMs?: number;
  /** Maximum blob size in bytes before skipping fail-open without buffering into memory. Defaults to 50 MiB. */
  maxBlobBytes?: number;
  /** Opt-in: upload Playwright `trace.zip` for passing tests too (defaults to `false` to preserve fail-only R2 economics). Also enabled via `SPEC_RUN_UPLOAD_PASSING_TRACES=true`. */
  uploadPassingTraces?: boolean;
  /** Post/update a sticky GitHub PR comment when `GITHUB_TOKEN`, `GITHUB_REPOSITORY`, and PR number are present. Defaults to `true` (disable via `false` or `SPEC_RUN_GITHUB_COMMENT=false`). */
  githubComment?: boolean;
  /** Append a Markdown summary to `$GITHUB_STEP_SUMMARY` when set. Defaults to `true` (disable via `false` or `SPEC_RUN_GITHUB_STEP_SUMMARY=false`). */
  githubStepSummary?: boolean;
  /** Spec.run dashboard base URL used in PR comments and step summaries. Defaults to `process.env.SPEC_RUN_DASHBOARD_URL ?? "https://app.specs.run"`. */
  dashboardUrl?: string;
  /** Optional process environment override (useful in tests). */
  env?: NodeJS.ProcessEnv;
  /** Optional warning callback (defaults to `console.warn`). */
  onWarning?: (message: string) => void;
}

export interface LocalRunFailureEntry {
  test_uid: string;
  attempt: number;
  file: string;
  line: number;
  title: string;
  status: TestOutcomeStatus;
  category: ErrorCategory;
  packet_path: string;
  estimated_tokens: number;
}

export interface LocalLatestRunSummary {
  v: 1;
  mode: "local";
  status: "passed" | "failed" | "cancelled";
  started_at: string;
  finished_at: string;
  duration_ms: number;
  ci: CiEnvironment;
  totals: {
    total_tests: number;
    passed: number;
    failed: number;
    flaky: number;
    skipped: number;
  };
  failures: LocalRunFailureEntry[];
}

export interface LastFinishSummary {
  run_id?: string;
  status: "passed" | "failed" | "cancelled";
  all_failures_quarantined: boolean;
  quarantined_test_uids: string[];
  totals: LocalLatestRunSummary["totals"];
}

interface FailureAttachmentSources {
  trace?: BlobSource;
  screenshot?: BlobSource;
}

function isFailureOrFlakyStatus(status: TestOutcomeStatus): boolean {
  return status === "failed" || status === "timed_out" || status === "flaky";
}

function mapFullResultStatus(
  status: FullResult["status"],
): "passed" | "failed" | "cancelled" {
  if (status === "passed") return "passed";
  if (status === "interrupted") return "cancelled";
  return "failed";
}

function scoreScreenshotAttachment(
  nameLower: string,
  pathLower: string,
): number {
  // Priority 3 (highest): visual diff image (e.g., `*-diff.png` from `toHaveScreenshot()`)
  if (nameLower.includes("diff") || pathLower.includes("diff")) {
    return 3;
  }
  // Priority 2: failure screenshot or actual screenshot
  if (
    nameLower === "screenshot" ||
    nameLower.includes("actual") ||
    pathLower.includes("test-failed") ||
    pathLower.includes("actual")
  ) {
    return 2;
  }
  // Priority 0 (lowest): expected baseline snapshot (only used if no diff/actual/failure screenshot exists)
  if (nameLower.includes("expected") || pathLower.includes("expected")) {
    return 0;
  }
  // Priority 1: any other `.png` screenshot
  return 1;
}

function findFailureAttachments(result: TestResult): FailureAttachmentSources {
  const sources: FailureAttachmentSources = {};
  let bestScreenshotScore = -1;

  for (const attachment of result.attachments) {
    const nameLower = attachment.name.toLowerCase();
    const ctLower = attachment.contentType.toLowerCase();
    const pathLower = attachment.path?.toLowerCase() ?? "";

    if (
      !sources.trace &&
      (nameLower === "trace" ||
        ctLower === "application/zip" ||
        pathLower.endsWith("trace.zip"))
    ) {
      sources.trace = {
        path: attachment.path,
        body: attachment.body,
        contentType: "application/zip",
      };
    } else if (
      nameLower === "screenshot" ||
      ctLower === "image/png" ||
      pathLower.endsWith(".png")
    ) {
      const score = scoreScreenshotAttachment(nameLower, pathLower);
      if (score > bestScreenshotScore) {
        bestScreenshotScore = score;
        sources.screenshot = {
          path: attachment.path,
          body: attachment.body,
          contentType: "image/png",
        };
      }
    }
  }

  return sources;
}

/**
 * Official `@specsrun/reporter` Playwright Reporter.
 *
 * - **Free Local OSS Mode** (no `SPEC_RUN_API_KEY`): writes redacted ~900-token packets to
 *   `.specrun/packets/<test_uid>-attempt-<n>.json` and `.specrun/latest-run.json` with zero network calls.
 * - **Cloud Live Streaming Mode** (`SPEC_RUN_API_KEY` set): streams failures immediately mid-run,
 *   batches passing-test metadata gzipped with zero blob uploads, asynchronously uploads ONLY
 *   failed/flaky `trace.zip` + `failure.png` to presigned R2 `PUT` URLs, renders sticky GitHub PR
 *   comments & `$GITHUB_STEP_SUMMARY`, and always fails open.
 */
export class SpecRunReporter implements Reporter {
  private readonly apiKey?: string;
  private readonly endpoint: string;
  private readonly configuredOutputDir?: string;
  private readonly passBatchSize: number;
  private readonly flushIntervalMs: number;
  private readonly httpTimeoutMs: number;
  private readonly blobTimeoutMs: number;
  private readonly maxBlobBytes: number;
  private readonly uploadPassingTraces: boolean;
  private readonly githubComment: boolean;
  private readonly githubStepSummary: boolean;
  private readonly dashboardUrl: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly onWarning?: (message: string) => void;

  private rootDir: string = process.cwd();
  private outputDir: string = path.join(process.cwd(), ".specrun");
  private multiProjectConfig = false;
  private ciEnv: CiEnvironment = detectCiEnvironment();
  private totalExpectedTests = 0;
  private runStartedAt = new Date().toISOString();

  private client?: SpecRunIngestClient;
  private runStartPromise?: Promise<string | undefined>;
  private runId?: string;
  private cloudDegraded = false;
  private readonly quarantinedTestUids = new Set<string>();

  private passBuffer: IngestTestEventPayload[] = [];
  private readonly pendingPassTraces = new Map<string, BlobSource>();
  private flushTimer?: ReturnType<typeof setInterval>;
  private readonly pendingTasks: Set<Promise<void>> = new Set();
  private readonly testFinalStatus = new Map<string, TestOutcomeStatus>();
  private readonly localFailures: LocalRunFailureEntry[] = [];
  private readonly observedFailures = new Map<string, FinishFailureSummary>();

  constructor(options: SpecRunReporterOptions = {}) {
    this.env = options.env ?? process.env;
    const rawKey = options.apiKey ?? this.env.SPEC_RUN_API_KEY;
    this.apiKey = rawKey && rawKey.trim().length > 0 ? rawKey.trim() : undefined;
    this.endpoint = (
      options.endpoint ??
      options.ingestUrl ??
      this.env.SPEC_RUN_ENDPOINT ??
      this.env.SPEC_RUN_INGEST_URL ??
      DEFAULT_INGEST_ENDPOINT
    ).trim();
    this.configuredOutputDir = options.outputDir;
    this.passBatchSize = Math.max(
      1,
      options.passBatchSize ?? DEFAULT_PASS_BATCH_SIZE,
    );
    this.flushIntervalMs = Math.max(
      50,
      options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS,
    );
    this.httpTimeoutMs = options.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
    this.blobTimeoutMs = options.blobTimeoutMs ?? DEFAULT_BLOB_UPLOAD_TIMEOUT_MS;
    this.maxBlobBytes = options.maxBlobBytes ?? MAX_BLOB_UPLOAD_BYTES;
    this.uploadPassingTraces =
      options.uploadPassingTraces ??
      isTruthyEnv(this.env.SPEC_RUN_UPLOAD_PASSING_TRACES);
    this.githubComment =
      options.githubComment !== undefined
        ? options.githubComment
        : !isFalsyEnv(this.env.SPEC_RUN_GITHUB_COMMENT);
    this.githubStepSummary =
      options.githubStepSummary !== undefined
        ? options.githubStepSummary
        : !isFalsyEnv(this.env.SPEC_RUN_GITHUB_STEP_SUMMARY);
    this.dashboardUrl = (
      options.dashboardUrl ??
      this.env.SPEC_RUN_DASHBOARD_URL ??
      DEFAULT_DASHBOARD_URL
    ).trim();
    this.onWarning = options.onWarning;
  }

  printsToStdio(): boolean {
    return false;
  }

  onBegin(config: FullConfig, suite: Suite): void {
    this.rootDir = config.rootDir || process.cwd();
    this.outputDir =
      this.configuredOutputDir ?? path.join(this.rootDir, ".specrun");
    this.multiProjectConfig = (config.projects?.length ?? 0) > 1;
    this.ciEnv = detectCiEnvironment(config, this.env);
    this.totalExpectedTests = suite.allTests().length;
    this.runStartedAt = new Date().toISOString();
    this.cloudDegraded = false;
    this.runId = undefined;
    this.quarantinedTestUids.clear();
    this.passBuffer = [];
    this.pendingPassTraces.clear();
    this.testFinalStatus.clear();
    this.localFailures.length = 0;
    this.observedFailures.clear();

    if (!this.apiKey) {
      return;
    }

    this.client = new SpecRunIngestClient({
      endpoint: this.endpoint,
      apiKey: this.apiKey,
      timeoutMs: this.httpTimeoutMs,
      blobTimeoutMs: this.blobTimeoutMs,
      maxBlobBytes: this.maxBlobBytes,
      onWarning: this.onWarning,
    });

    this.runStartPromise = this.client
      .startRunWithDetails({
        ...this.ciEnv,
        total_tests: this.totalExpectedTests,
        started_at: this.runStartedAt,
      })
      .then((details) => {
        if (!details) {
          this.cloudDegraded = true;
          return undefined;
        }
        this.runId = details.run_id;
        for (const uid of details.quarantined_test_uids ?? []) {
          this.quarantinedTestUids.add(uid);
        }
        return details.run_id;
      });

    this.flushTimer = setInterval(() => {
      if (this.passBuffer.length > 0) {
        this.track(this.flushPassBuffer());
      }
    }, this.flushIntervalMs);
    this.flushTimer.unref();
  }

  onTestEnd(test: TestCase, result: TestResult): void {
    const task = this.handleTestEnd(test, result).catch((err) => {
      this.warnFailOpen(`onTestEnd failed (${formatError(err)})`);
    });
    this.track(task);
  }

  async onEnd(result: FullResult): Promise<void> {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = undefined;
    }

    try {
      await this.drainPendingTasks();
      await this.flushPassBuffer();
      await this.drainPendingTasks();

      const totals = this.computeTotals();
      const finishedAt = new Date().toISOString();
      const status = mapFullResultStatus(result.status);
      const durationMs = Math.max(0, Math.round(result.duration));

      let activeRunId: string | undefined;
      let finishResponse: RunFinishResponse | undefined;

      if (!this.apiKey) {
        await this.writeLocalRunSummary({
          v: 1,
          mode: "local",
          status,
          started_at: this.runStartedAt,
          finished_at: finishedAt,
          duration_ms: durationMs,
          ci: this.ciEnv,
          totals,
          failures: this.localFailures,
        });
      } else {
        activeRunId = await this.ensureRunId();
        if (activeRunId && this.client && !this.cloudDegraded) {
          finishResponse = await this.client.finishRun(activeRunId, {
            shard_index: this.ciEnv.shard_index,
            shard_total: this.ciEnv.shard_total,
            status,
            total_tests: totals.total_tests,
            passed: totals.passed,
            failed: totals.failed,
            flaky: totals.flaky,
            skipped: totals.skipped,
            duration_ms: durationMs,
            finished_at: finishedAt,
          });
        }
      }

      const quarantinedSet = new Set<string>(this.quarantinedTestUids);
      for (const uid of finishResponse?.quarantined_test_uids ?? []) {
        quarantinedSet.add(uid);
      }

      const mergedFailures: FinishFailureSummary[] =
        finishResponse?.failures !== undefined
          ? finishResponse.failures.map((failure) => ({
              ...failure,
              quarantined:
                failure.quarantined || quarantinedSet.has(failure.test_uid),
            }))
          : [...this.observedFailures.values()].map((failure) => ({
              ...failure,
              quarantined:
                failure.quarantined || quarantinedSet.has(failure.test_uid),
            }));

      const failingEntries = mergedFailures.filter(
        (failure) =>
          failure.status === "failed" || failure.status === "timed_out",
      );
      const allFailuresQuarantined =
        finishResponse?.all_failures_quarantined !== undefined
          ? finishResponse.all_failures_quarantined
          : failingEntries.length > 0 &&
            failingEntries.every((failure) => failure.quarantined);

      const resolvedRunId = finishResponse?.run_id ?? activeRunId;
      await this.writeLastFinishSummary({
        ...(resolvedRunId ? { run_id: resolvedRunId } : {}),
        status,
        all_failures_quarantined: allFailuresQuarantined,
        quarantined_test_uids: [...quarantinedSet],
        totals,
      });

      const shouldWriteStepSummary =
        this.githubStepSummary && Boolean(this.env.GITHUB_STEP_SUMMARY?.trim());
      const shouldPostPrComment =
        this.githubComment &&
        this.ciEnv.pr_number > 0 &&
        Boolean(this.env.GITHUB_TOKEN?.trim()) &&
        Boolean(this.env.GITHUB_REPOSITORY?.trim());

      if (shouldWriteStepSummary || shouldPostPrComment) {
        const markdown = renderRunSummaryMarkdown({
          runId: resolvedRunId,
          status,
          totals,
          durationMs,
          shardIndex: this.ciEnv.shard_index,
          shardTotal: this.ciEnv.shard_total,
          branch: this.ciEnv.branch,
          gitSha: this.ciEnv.git_sha,
          dashboardUrl: finishResponse?.dashboard_url ?? this.dashboardUrl,
          allFailuresQuarantined,
          failures: mergedFailures,
        });

        if (shouldWriteStepSummary) {
          await writeGitHubStepSummary(markdown, this.env, (msg) =>
            this.warnFailOpen(msg),
          );
        }

        if (shouldPostPrComment) {
          await upsertGitHubPrComment(markdown, {
            prNumber: this.ciEnv.pr_number,
            env: this.env,
            timeoutMs: this.httpTimeoutMs,
            onWarning: (msg) => this.warnFailOpen(msg),
          });
        }
      }
    } catch (error) {
      this.warnFailOpen(`onEnd failed (${formatError(error)})`);
    }
  }

  private track(promise: Promise<void>): void {
    this.pendingTasks.add(promise);
    void promise.finally(() => {
      this.pendingTasks.delete(promise);
    });
  }

  private async drainPendingTasks(): Promise<void> {
    while (this.pendingTasks.size > 0) {
      await Promise.allSettled([...this.pendingTasks]);
    }
  }

  private async ensureRunId(): Promise<string | undefined> {
    if (this.cloudDegraded) return undefined;
    if (this.runId) return this.runId;
    if (!this.runStartPromise) return undefined;
    const id = await this.runStartPromise;
    return id;
  }

  private async handleTestEnd(test: TestCase, result: TestResult): Promise<void> {
    const status = mapPlaywrightStatus(result.status, test.outcome());
    const relSpecFile = toRelativePath(test.location.file, this.rootDir);
    const fullTitle = formatPlaywrightFullTitle(test, {
      includeProjectName: this.multiProjectConfig,
    });
    const testUid = await computeTestUid(relSpecFile, fullTitle);
    const attempt = result.retry + 1;
    const startedAt =
      result.startTime instanceof Date
        ? result.startTime.toISOString()
        : new Date().toISOString();

    this.testFinalStatus.set(testUid.hex, status);

    if (!isFailureOrFlakyStatus(status)) {
      if (!this.apiKey || this.cloudDegraded) {
        return;
      }
      const passTrace =
        status === "passed" && this.uploadPassingTraces
          ? findFailureAttachments(result).trace
          : undefined;
      if (passTrace) {
        this.pendingPassTraces.set(`${testUid.hex}:${attempt}`, passTrace);
      }
      this.passBuffer.push({
        test_uid: testUid.hex,
        test_uid_u64: testUid.decimal,
        spec_file: relSpecFile,
        test_title: fullTitle,
        shard_index: this.ciEnv.shard_index,
        attempt,
        status,
        duration_ms: Math.max(0, Math.round(result.duration)),
        error_fingerprint: "0",
        error_fingerprint_u64: "0",
        error_category: "",
        started_at: startedAt,
        ...(passTrace ? { requested_uploads: { trace: true } } : {}),
      });

      if (this.passBuffer.length >= this.passBatchSize) {
        await this.flushPassBuffer();
      }
      return;
    }

    // Failed, timed_out, or flaky: compile redacted ~900-token diagnostic packet immediately
    const effectiveResult = this.resolveFlakyFallbackError(test, result);
    const compiled = await compileDiagnosticPacketFromPlaywright(
      test,
      effectiveResult,
      {
        rootDir: this.rootDir,
        includeProjectName: this.multiProjectConfig,
      },
    );

    this.observedFailures.set(compiled.packet.test.uid, {
      test_uid: compiled.packet.test.uid,
      spec_file: compiled.packet.test.file,
      test_title: compiled.packet.test.title,
      attempt: compiled.packet.test.attempt,
      status: compiled.packet.test.status,
      duration_ms: compiled.packet.test.duration_ms,
      error_category: compiled.packet.error.category,
      quarantined: this.quarantinedTestUids.has(compiled.packet.test.uid),
      history_verdict: null,
      trace_url: null,
    });

    if (!this.apiKey) {
      await this.writeLocalPacket(compiled.packet, compiled.estimatedTokens);
      return;
    }

    const activeRunId = await this.ensureRunId();
    if (!activeRunId || !this.client || this.cloudDegraded) {
      return;
    }

    const attachments = findFailureAttachments(result);
    const eventPayload: IngestTestEventPayload = {
      test_uid: compiled.packet.test.uid,
      test_uid_u64: compiled.testUidU64.toString(10),
      spec_file: compiled.packet.test.file,
      test_title: compiled.packet.test.title,
      shard_index: this.ciEnv.shard_index,
      attempt: compiled.packet.test.attempt,
      status: compiled.packet.test.status,
      duration_ms: compiled.packet.test.duration_ms,
      error_fingerprint: compiled.packet.error.fingerprint,
      error_fingerprint_u64: compiled.errorFingerprintU64.toString(10),
      error_category: compiled.packet.error.category,
      started_at: startedAt,
      packet: compiled.packet,
      ...(attachments.trace || attachments.screenshot
        ? {
            requested_uploads: {
              ...(attachments.trace ? { trace: true } : {}),
              ...(attachments.screenshot ? { screenshot: true } : {}),
            },
          }
        : {}),
    };

    // Stream failure packet immediately (zero waiting for run end!)
    const uploadTargets = await this.client.sendEvents(activeRunId, [
      eventPayload,
    ]);

    // Upload ONLY trace.zip & failure.png asynchronously to presigned R2 PUT URLs
    const matchingTarget = findUploadTarget(
      uploadTargets,
      compiled.packet.test.uid,
      compiled.packet.test.attempt,
    );
    if (matchingTarget) {
      this.enqueueBlobUploads(matchingTarget, attachments);
    }
  }

  private resolveFlakyFallbackError(
    test: TestCase,
    result: TestResult,
  ): TestResult {
    if (result.error || result.errors.length > 0) {
      return result;
    }
    const previousFailure = test.results?.find(
      (prev) => prev.error || prev.errors.length > 0,
    );
    if (!previousFailure) {
      return result;
    }
    return {
      ...result,
      error: previousFailure.error ?? previousFailure.errors[0],
      errors: previousFailure.errors,
    };
  }

  private enqueueBlobUploads(
    target: PresignedUploadTarget,
    attachments: FailureAttachmentSources,
  ): void {
    const client = this.client;
    if (!client) return;

    if (target.trace_put_url && attachments.trace) {
      const url = target.trace_put_url;
      const src = attachments.trace;
      this.track(
        client.uploadBlob(url, src).then(() => undefined),
      );
    }
    if (target.screenshot_put_url && attachments.screenshot) {
      const url = target.screenshot_put_url;
      const src = attachments.screenshot;
      this.track(
        client.uploadBlob(url, src).then(() => undefined),
      );
    }
  }

  private async flushPassBuffer(): Promise<void> {
    if (this.passBuffer.length === 0 || !this.apiKey || this.cloudDegraded) {
      this.passBuffer = [];
      return;
    }

    const activeRunId = await this.ensureRunId();
    if (!activeRunId || !this.client || this.cloudDegraded) {
      this.passBuffer = [];
      return;
    }

    const batch = this.passBuffer.splice(0, this.passBuffer.length);
    const uploadTargets = await this.client.sendEvents(activeRunId, batch);
    for (const target of uploadTargets) {
      const traceKey = `${target.test_uid}:${target.attempt}`;
      const traceSrc = this.pendingPassTraces.get(traceKey);
      this.pendingPassTraces.delete(traceKey);
      if (target.trace_put_url && traceSrc) {
        this.enqueueBlobUploads(target, { trace: traceSrc });
      }
    }
  }

  private async writeLocalPacket(
    packet: Awaited<ReturnType<typeof compileDiagnosticPacketFromPlaywright>>["packet"],
    estimatedTokens: number,
  ): Promise<void> {
    const packetsDir = path.join(this.outputDir, "packets");
    await mkdir(packetsDir, { recursive: true });
    const filename = `${packet.test.uid}-attempt-${packet.test.attempt}.json`;
    const fullPath = path.join(packetsDir, filename);
    await writeFile(fullPath, `${JSON.stringify(packet, null, 2)}\n`, "utf8");

    this.localFailures.push({
      test_uid: packet.test.uid,
      attempt: packet.test.attempt,
      file: packet.test.file,
      line: packet.test.line,
      title: packet.test.title,
      status: packet.test.status,
      category: packet.error.category,
      packet_path: path.relative(this.rootDir, fullPath).replace(/\\/g, "/"),
      estimated_tokens: estimatedTokens,
    });
  }

  private async writeLocalRunSummary(
    summary: LocalLatestRunSummary,
  ): Promise<void> {
    await mkdir(this.outputDir, { recursive: true });
    const summaryPath = path.join(this.outputDir, "latest-run.json");
    await writeFile(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  }

  private async writeLastFinishSummary(
    summary: LastFinishSummary,
  ): Promise<void> {
    try {
      await mkdir(this.outputDir, { recursive: true });
      const finishPath = path.join(this.outputDir, "last-finish.json");
      await writeFile(finishPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
    } catch (error) {
      this.warnFailOpen(
        `Failed to write last-finish.json (${formatError(error)})`,
      );
    }
  }

  private computeTotals(): LocalLatestRunSummary["totals"] {
    let passed = 0;
    let failed = 0;
    let flaky = 0;
    let skipped = 0;

    for (const status of this.testFinalStatus.values()) {
      switch (status) {
        case "passed":
          passed += 1;
          break;
        case "flaky":
          flaky += 1;
          break;
        case "skipped":
          skipped += 1;
          break;
        case "failed":
        case "timed_out":
          failed += 1;
          break;
      }
    }

    return {
      total_tests: Math.max(this.totalExpectedTests, this.testFinalStatus.size),
      passed,
      failed,
      flaky,
      skipped,
    };
  }

  private warnFailOpen(message: string): void {
    if (this.onWarning) {
      this.onWarning(message);
    } else {
      console.warn(`[specrun] ${message}`);
    }
  }
}

function findUploadTarget(
  targets: ReadonlyArray<PresignedUploadTarget>,
  testUid: string,
  attempt: number,
): PresignedUploadTarget | undefined {
  return (
    targets.find((t) => t.test_uid === testUid && t.attempt === attempt) ??
    (targets.length === 1 ? targets[0] : undefined)
  );
}

function isTruthyEnv(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

function isFalsyEnv(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "0" || normalized === "false" || normalized === "no";
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export default SpecRunReporter;
