import type { FullConfig } from "@playwright/test/reporter";

export type CiProvider =
  | "github_actions"
  | "gitlab_ci"
  | "circleci"
  | "buildkite"
  | "generic_ci"
  | "local";

export interface CiEnvironment {
  ci_provider: CiProvider;
  ci_run_key: string;
  git_sha: string;
  branch: string;
  pr_number: number;
  ci_run_url: string;
  shard_index: number;
  shard_total: number;
}

const ZERO_GIT_SHA = "0".repeat(40);
const GITHUB_PR_REF_RE = /^refs\/pull\/(\d+)\//;
const GITHUB_HEADS_REF_RE = /^refs\/heads\/(.+)$/;

export function parseGitHubPrNumber(env: NodeJS.ProcessEnv): number {
  const ref = env.GITHUB_REF ?? "";
  const match = ref.match(GITHUB_PR_REF_RE);
  if (match?.[1]) {
    const parsed = Number.parseInt(match[1], 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return 0;
}

function resolveGitHubBranch(env: NodeJS.ProcessEnv): string {
  if (env.GITHUB_HEAD_REF && env.GITHUB_HEAD_REF.trim().length > 0) {
    return env.GITHUB_HEAD_REF.trim();
  }
  if (env.GITHUB_REF_NAME && env.GITHUB_REF_NAME.trim().length > 0) {
    return env.GITHUB_REF_NAME.trim();
  }
  const ref = env.GITHUB_REF ?? "";
  const headsMatch = ref.match(GITHUB_HEADS_REF_RE);
  if (headsMatch?.[1]) {
    return headsMatch[1];
  }
  return "unknown";
}

function normalizeGitSha(sha?: string): string {
  const trimmed = sha?.trim() ?? "";
  if (/^[0-9a-f]{40}$/i.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  return ZERO_GIT_SHA;
}

function parsePositiveInt(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number.parseInt(value.trim(), 10);
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : undefined;
}

/**
 * Auto-detects CI metadata (GitHub Actions, GitLab CI, CircleCI, Buildkite, or local)
 * and shard indices from Playwright's `FullConfig.shard` or `PLAYWRIGHT_SHARD_INDEX` /
 * `PLAYWRIGHT_SHARD_TOTAL` (set by `specrun-shard`).
 *
 * Produces a deterministic `ci_run_key` across parallel CI shards so `specrun-ingest`
 * merges all shards of the same workflow attempt into a single `run_id`.
 */
export function detectCiEnvironment(
  config?: Pick<FullConfig, "shard">,
  env: NodeJS.ProcessEnv = process.env,
): CiEnvironment {
  const shard_index = Math.max(
    1,
    config?.shard?.current ?? parsePositiveInt(env.PLAYWRIGHT_SHARD_INDEX) ?? 1,
  );
  const shard_total = Math.max(
    shard_index,
    config?.shard?.total ?? parsePositiveInt(env.PLAYWRIGHT_SHARD_TOTAL) ?? 1,
  );

  if (env.GITHUB_ACTIONS === "true" || env.GITHUB_RUN_ID) {
    const repo = env.GITHUB_REPOSITORY?.trim() || "unknown/repo";
    const runId = env.GITHUB_RUN_ID?.trim() || "0";
    const runAttempt = env.GITHUB_RUN_ATTEMPT?.trim() || "1";
    const serverUrl = (
      env.GITHUB_SERVER_URL?.trim() || "https://github.com"
    ).replace(/\/+$/, "");

    return {
      ci_provider: "github_actions",
      ci_run_key: `github:${repo}:${runId}:${runAttempt}`,
      git_sha: normalizeGitSha(env.GITHUB_SHA),
      branch: resolveGitHubBranch(env),
      pr_number: parseGitHubPrNumber(env),
      ci_run_url: `${serverUrl}/${repo}/actions/runs/${runId}`,
      shard_index,
      shard_total,
    };
  }

  if (env.GITLAB_CI === "true") {
    const pipelineId = env.CI_PIPELINE_ID?.trim() || "0";
    const projectPath = env.CI_PROJECT_PATH?.trim() || "unknown/repo";
    const mrIid = Number.parseInt(env.CI_MERGE_REQUEST_IID ?? "0", 10);
    return {
      ci_provider: "gitlab_ci",
      ci_run_key: `gitlab:${projectPath}:${pipelineId}`,
      git_sha: normalizeGitSha(env.CI_COMMIT_SHA),
      branch: env.CI_COMMIT_REF_NAME?.trim() || "unknown",
      pr_number: Number.isFinite(mrIid) && mrIid > 0 ? mrIid : 0,
      ci_run_url: env.CI_PIPELINE_URL?.trim() || "",
      shard_index,
      shard_total,
    };
  }

  if (env.CIRCLECI === "true") {
    const workflowId =
      env.CIRCLE_WORKFLOW_ID?.trim() || env.CIRCLE_BUILD_NUM?.trim() || "0";
    const project = env.CIRCLE_PROJECT_REPONAME?.trim() || "unknown";
    return {
      ci_provider: "circleci",
      ci_run_key: `circleci:${project}:${workflowId}`,
      git_sha: normalizeGitSha(env.CIRCLE_SHA1),
      branch: env.CIRCLE_BRANCH?.trim() || "unknown",
      pr_number: 0,
      ci_run_url: env.CIRCLE_BUILD_URL?.trim() || "",
      shard_index,
      shard_total,
    };
  }

  if (env.BUILDKITE === "true") {
    const buildId = env.BUILDKITE_BUILD_ID?.trim() || "0";
    const prNum = Number.parseInt(env.BUILDKITE_PULL_REQUEST ?? "0", 10);
    return {
      ci_provider: "buildkite",
      ci_run_key: `buildkite:${buildId}`,
      git_sha: normalizeGitSha(env.BUILDKITE_COMMIT),
      branch: env.BUILDKITE_BRANCH?.trim() || "unknown",
      pr_number: Number.isFinite(prNum) && prNum > 0 ? prNum : 0,
      ci_run_url: env.BUILDKITE_BUILD_URL?.trim() || "",
      shard_index,
      shard_total,
    };
  }

  return {
    ci_provider: env.CI ? "generic_ci" : "local",
    ci_run_key: `local:${Date.now()}:${process.pid}`,
    git_sha: normalizeGitSha(env.GIT_SHA),
    branch: env.GIT_BRANCH?.trim() || "local",
    pr_number: 0,
    ci_run_url: "",
    shard_index,
    shard_total,
  };
}
