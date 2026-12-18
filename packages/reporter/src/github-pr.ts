import { appendFile } from "node:fs/promises";
import { z } from "zod";
import {
  DEFAULT_HTTP_TIMEOUT_MS,
  type FinishFailureSummary,
  type FinishHistoryVerdict,
} from "./ingest-client.js";

export const SPECRUN_PR_COMMENT_MARKER = "<!-- specrun-pr-comment -->";
export const DEFAULT_DASHBOARD_URL = "https://app.specs.run";
export const DEFAULT_GITHUB_API_URL = "https://api.github.com";

export interface RunSummaryTotals {
  total_tests: number;
  passed: number;
  failed: number;
  flaky: number;
  skipped: number;
}

export interface RunSummaryMarkdownInput {
  runId?: string;
  status: "passed" | "failed" | "cancelled";
  totals: RunSummaryTotals;
  durationMs: number;
  shardIndex?: number;
  shardTotal?: number;
  branch?: string;
  gitSha?: string;
  dashboardUrl?: string;
  allFailuresQuarantined?: boolean;
  failures: ReadonlyArray<FinishFailureSummary>;
}

export interface UpsertGitHubPrCommentOptions {
  prNumber: number;
  token?: string;
  repository?: string;
  apiUrl?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  onWarning?: (message: string) => void;
}

export interface UpsertGitHubPrCommentResult {
  action: "created" | "updated" | "skipped" | "failed";
  commentId?: number;
  htmlUrl?: string;
}

const GitHubCommentSchema = z.object({
  id: z.number().int().positive(),
  body: z.string().nullable().optional(),
  html_url: z.string().optional(),
});

const GitHubCommentsListSchema = z.array(GitHubCommentSchema);

const VERDICT_SORT_PRIORITY: Record<
  FinishHistoryVerdict["classification"],
  number
> = {
  true_regression: 0,
  infra_outage: 1,
  new_test: 2,
  known_flake: 3,
};

export function buildPlaywrightTraceViewerUrl(traceUrl: string): string {
  return `https://trace.playwright.dev/?trace=${encodeURIComponent(traceUrl)}`;
}

export function formatDurationMs(durationMs: number): string {
  const safeMs = Math.max(0, Math.round(durationMs));
  if (safeMs < 1_000) {
    return `${safeMs}ms`;
  }
  const totalSeconds = safeMs / 1_000;
  if (totalSeconds < 60) {
    return `${totalSeconds.toFixed(1)}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const remainingSeconds = totalSeconds - minutes * 60;
  return `${minutes}m ${remainingSeconds.toFixed(1)}s`;
}

function formatVerdictBadge(
  verdict: FinishHistoryVerdict | null | undefined,
): string {
  switch (verdict?.classification) {
    case "true_regression":
      return "🚨 TRUE REGRESSION";
    case "known_flake":
      return "🟡 KNOWN FLAKE";
    case "infra_outage":
      return "🔥 INFRA OUTAGE";
    case "new_test":
      return "🆕 NEW TEST";
    default:
      return "⚠️ ACTIVE FAILURE";
  }
}

function formatMainPassRate30d(
  verdict: FinishHistoryVerdict | null | undefined,
): string {
  if (!verdict || verdict.main_runs_30d <= 0) {
    return "—";
  }
  const normalizedRate =
    verdict.main_pass_rate_30d > 1
      ? verdict.main_pass_rate_30d / 100
      : verdict.main_pass_rate_30d;
  const clamped = Math.min(1, Math.max(0, normalizedRate));
  const passedRuns = Math.round(clamped * verdict.main_runs_30d);
  const pct = Math.round(clamped * 100);
  return `${passedRuns}/${verdict.main_runs_30d} (${pct}%)`;
}

function escapeMarkdownCell(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ")
    .trim();
}

function resolveDashboardRunUrl(
  dashboardUrl: string | undefined,
  runId: string | undefined,
): string {
  const base = (dashboardUrl?.trim() || DEFAULT_DASHBOARD_URL).replace(
    /\/+$/,
    "",
  );
  if (!runId) {
    return base;
  }
  if (base.includes(`/runs/${runId}`) || /\/runs\/[^/]+$/.test(base)) {
    return base;
  }
  return `${base}/runs/${encodeURIComponent(runId)}`;
}

function renderFailureTable(
  failures: ReadonlyArray<FinishFailureSummary>,
): string[] {
  const sorted = [...failures].sort((a, b) => {
    const pa = a.history_verdict
      ? VERDICT_SORT_PRIORITY[a.history_verdict.classification]
      : 4;
    const pb = b.history_verdict
      ? VERDICT_SORT_PRIORITY[b.history_verdict.classification]
      : 4;
    if (pa !== pb) return pa - pb;
    return a.spec_file.localeCompare(b.spec_file);
  });

  const lines: string[] = [
    "| Verdict | Test | 30d Main Pass Rate | Category | Trace |",
    "| --- | --- | --- | --- | --- |",
  ];

  for (const failure of sorted) {
    const verdict = formatVerdictBadge(failure.history_verdict);
    const specFile = escapeMarkdownCell(failure.spec_file);
    const title = escapeMarkdownCell(failure.test_title);
    const testCell = `\`${specFile}\`<br>${title}`;
    const passRate = formatMainPassRate30d(failure.history_verdict);
    const category = failure.error_category
      ? `\`${escapeMarkdownCell(failure.error_category)}\``
      : "—";
    const trace = failure.trace_url
      ? `[View Trace ↗](${buildPlaywrightTraceViewerUrl(failure.trace_url)})`
      : "—";
    lines.push(
      `| ${verdict} | ${testCell} | ${passRate} | ${category} | ${trace} |`,
    );
  }

  return lines;
}

/**
 * Renders a crisp, high-signal Markdown report for sticky GitHub PR comments
 * and `$GITHUB_STEP_SUMMARY`.
 */
export function renderRunSummaryMarkdown(
  input: RunSummaryMarkdownInput,
): string {
  const activeFailures = input.failures.filter((f) => !f.quarantined);
  const quarantinedFailures = input.failures.filter((f) => f.quarantined);

  const isQuarantinedOnly =
    Boolean(input.allFailuresQuarantined) &&
    activeFailures.length === 0 &&
    (quarantinedFailures.length > 0 ||
      input.totals.failed > 0 ||
      input.status === "failed");

  let statusHeader: string;
  if (isQuarantinedOnly) {
    statusHeader = "🔇 Passed (Quarantined Flakes Only)";
  } else if (input.status === "passed") {
    statusHeader = "✅ Passed";
  } else if (input.status === "cancelled") {
    statusHeader = "⚪ Cancelled";
  } else {
    statusHeader = "🔴 Failed";
  }

  const dashboardHref = resolveDashboardRunUrl(input.dashboardUrl, input.runId);
  const durationLabel = formatDurationMs(input.durationMs);
  const shardTotal = input.shardTotal ?? 1;
  const shardIndex = input.shardIndex ?? 1;
  const shardLabel = `Shard ${shardIndex}/${shardTotal}`;

  const lines: string[] = [
    SPECRUN_PR_COMMENT_MARKER,
    `## Spec.run — ${statusHeader}`,
    "",
    `**Passed:** ${input.totals.passed} · **Failed:** ${input.totals.failed} · **Flaky:** ${input.totals.flaky} · **Skipped:** ${input.totals.skipped} · **Duration:** ${durationLabel} · **${shardLabel}** · [Open Dashboard ↗](${dashboardHref})`,
  ];

  if (activeFailures.length > 0) {
    lines.push(
      "",
      `### 🚨 True Regressions & Active Failures (${activeFailures.length})`,
      "",
      ...renderFailureTable(activeFailures),
    );
  }

  if (quarantinedFailures.length > 0) {
    lines.push(
      "",
      `### 🔇 Quarantined Flakes (${quarantinedFailures.length} — non-blocking)`,
      "",
      "_These tests are quarantined as known flakes and do not block merge._",
      "",
      ...renderFailureTable(quarantinedFailures),
    );
  }

  if (activeFailures.length > 0) {
    const runRef = input.runId ?? "latest";
    lines.push(
      "",
      "### 🤖 Fix in 1 prompt (Claude Code / Cursor)",
      "",
      "```text",
      `Fix the true regression(s) in Spec.run run ${runRef} using Spec.run MCP (ignore known/quarantined flakes).`,
      "```",
    );
  }

  return `${lines.join("\n")}\n`;
}

/**
 * Appends rendered Markdown to `$GITHUB_STEP_SUMMARY` when available.
 * Always fails open and never throws.
 */
export async function writeGitHubStepSummary(
  markdown: string,
  env: NodeJS.ProcessEnv = process.env,
  onWarning?: (message: string) => void,
): Promise<boolean> {
  const summaryPath = env.GITHUB_STEP_SUMMARY?.trim();
  if (!summaryPath) {
    return false;
  }

  try {
    await appendFile(summaryPath, `${markdown}\n`, "utf8");
    return true;
  } catch (error) {
    const warn =
      onWarning ??
      ((msg: string) => {
        console.warn(`[specrun] ${msg}`);
      });
    warn(
      `Failed to write GITHUB_STEP_SUMMARY (${formatError(error)}); continuing fail-open.`,
    );
    return false;
  }
}

/**
 * Creates or updates a single sticky PR comment identified by `SPECRUN_PR_COMMENT_MARKER`.
 * 100% fail-open: catches HTTP 403/network/timeout errors, emits a single warning, and never throws.
 */
export async function upsertGitHubPrComment(
  markdown: string,
  options: UpsertGitHubPrCommentOptions,
): Promise<UpsertGitHubPrCommentResult> {
  const env = options.env ?? process.env;
  const token = (options.token ?? env.GITHUB_TOKEN)?.trim();
  const repository = (options.repository ?? env.GITHUB_REPOSITORY)?.trim();
  const prNumber = options.prNumber;
  const timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const warn =
    options.onWarning ??
    ((msg: string) => {
      console.warn(`[specrun] ${msg}`);
    });

  if (!token || !repository || !Number.isInteger(prNumber) || prNumber <= 0) {
    return { action: "skipped" };
  }

  const slashIdx = repository.indexOf("/");
  if (slashIdx <= 0 || slashIdx === repository.length - 1) {
    warn(
      `Invalid GITHUB_REPOSITORY "${repository}"; skipping GitHub PR comment.`,
    );
    return { action: "skipped" };
  }
  const owner = encodeURIComponent(repository.slice(0, slashIdx));
  const repo = encodeURIComponent(repository.slice(slashIdx + 1));

  const apiBase = (
    options.apiUrl ??
    env.GITHUB_API_URL ??
    DEFAULT_GITHUB_API_URL
  )
    .trim()
    .replace(/\/+$/, "");

  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "@specsrun/reporter",
  };

  try {
    const listUrl = `${apiBase}/repos/${owner}/${repo}/issues/${prNumber}/comments?per_page=100`;
    const listResponse = await fetch(listUrl, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!listResponse.ok) {
      warn(
        `GitHub PR comments list returned HTTP ${listResponse.status}; skipping sticky PR comment (fail-open).`,
      );
      return { action: "failed" };
    }

    const listJson: unknown = await listResponse.json();
    const parsedList = GitHubCommentsListSchema.safeParse(listJson);
    if (!parsedList.success) {
      warn(
        "GitHub PR comments list returned unexpected payload; skipping sticky PR comment (fail-open).",
      );
      return { action: "failed" };
    }

    const existing = parsedList.data.find(
      (comment) =>
        typeof comment.body === "string" &&
        comment.body.includes(SPECRUN_PR_COMMENT_MARKER),
    );

    if (existing) {
      const updateUrl = `${apiBase}/repos/${owner}/${repo}/issues/comments/${existing.id}`;
      const updateResponse = await fetch(updateUrl, {
        method: "PATCH",
        headers: {
          ...headers,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ body: markdown }),
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!updateResponse.ok) {
        warn(
          `GitHub PR comment update returned HTTP ${updateResponse.status}; continuing fail-open.`,
        );
        return { action: "failed" };
      }

      const updatedJson: unknown = await updateResponse.json().catch(() => ({}));
      const parsedUpdated = GitHubCommentSchema.safeParse(updatedJson);
      return {
        action: "updated",
        commentId: parsedUpdated.success ? parsedUpdated.data.id : existing.id,
        htmlUrl: parsedUpdated.success
          ? parsedUpdated.data.html_url
          : existing.html_url,
      };
    }

    const createUrl = `${apiBase}/repos/${owner}/${repo}/issues/${prNumber}/comments`;
    const createResponse = await fetch(createUrl, {
      method: "POST",
      headers: {
        ...headers,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ body: markdown }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!createResponse.ok) {
      warn(
        `GitHub PR comment create returned HTTP ${createResponse.status}; continuing fail-open.`,
      );
      return { action: "failed" };
    }

    const createdJson: unknown = await createResponse.json().catch(() => ({}));
    const parsedCreated = GitHubCommentSchema.safeParse(createdJson);
    return {
      action: "created",
      commentId: parsedCreated.success ? parsedCreated.data.id : undefined,
      htmlUrl: parsedCreated.success ? parsedCreated.data.html_url : undefined,
    };
  } catch (error) {
    warn(
      `Failed to upsert GitHub PR comment (${formatError(error)}); continuing fail-open.`,
    );
    return { action: "failed" };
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
