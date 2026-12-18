#!/usr/bin/env node

import { execFile, spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { z } from "zod";
import { detectCiEnvironment } from "./ci-env.js";
import {
  DEFAULT_HTTP_TIMEOUT_MS,
  DEFAULT_INGEST_ENDPOINT,
  ShardStrategySchema,
  SpecRunIngestClient,
  type ShardPlanResponse,
  type ShardStrategy,
} from "./ingest-client.js";
import type { LastFinishSummary } from "./reporter.js";

const execFileAsync = promisify(execFile);

const DEFAULT_PLAYWRIGHT_CMD = ["npx", "playwright", "test"] as const;
const DEFAULT_OUTPUT_DIR = ".specrun";
const SPEC_FILE_RE = /\.(?:spec|test)\.(?:ts|js|mts|mjs|tsx|jsx)$/i;
const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "dist-test",
  "build",
  ".next",
  ".nuxt",
  ".specrun",
  "target",
  "playwright-report",
  "test-results",
]);

export interface ParsedShardCliArgs {
  shardIndex: number;
  shardTotal: number;
  strategy: ShardStrategy;
  quarantineNonBlocking: boolean;
  outputDir: string;
  specsDir?: string;
  endpoint?: string;
  apiKey?: string;
  playwrightCmd: string[];
  showHelp: boolean;
}

export interface DiscoverSpecFilesOptions {
  specsDir?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export interface SpawnChildInput {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export interface RunShardCliOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
  discoverSpecs?: (
    cwd: string,
    playwrightCmd: ReadonlyArray<string>,
    options?: DiscoverSpecFilesOptions,
  ) => Promise<string[]>;
  spawnChild?: (input: SpawnChildInput) => Promise<number>;
}

const LastFinishSummarySchema = z.object({
  run_id: z.string().optional(),
  status: z.enum(["passed", "failed", "cancelled"]),
  all_failures_quarantined: z.boolean(),
  quarantined_test_uids: z.array(z.string()).default([]),
  totals: z.object({
    total_tests: z.number().int().nonnegative(),
    passed: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    flaky: z.number().int().nonnegative(),
    skipped: z.number().int().nonnegative(),
  }),
});

export function formatShardCliHelp(): string {
  return [
    "Usage:",
    "  specrun-shard --shard=<index>/<total> [options] [--] [playwright command...]",
    "",
    "Options:",
    "  --shard=<index>/<total>     Required 1-based shard index and total (e.g. 2/4)",
    "  --strategy=<mode>           Sharding strategy: risk_first (default) | balanced",
    "  --quarantine-non-blocking   Exit 0 if all failures in .specrun/last-finish.json are quarantined",
    "  --output-dir=<dir>          Reporter output directory (default: .specrun)",
    "  --specs-dir=<dir>           Discover spec files recursively under <dir> instead of --list",
    "  --endpoint=<url>            Override SPEC_RUN_ENDPOINT / SPEC_RUN_INGEST_URL",
    "  --api-key=<key>             Override SPEC_RUN_API_KEY",
    "  -h, --help                  Show this help text",
    "",
    "Example:",
    "  specrun-shard --shard=1/4 --strategy=risk_first --quarantine-non-blocking -- npx playwright test",
  ].join("\n");
}

function parseShardSpec(raw: string): { index: number; total: number } {
  const match = raw.trim().match(/^(\d+)\/(\d+)$/);
  if (!match?.[1] || !match[2]) {
    throw new Error(
      `Invalid --shard value "${raw}". Expected <index>/<total> (e.g. 1/4).`,
    );
  }
  const index = Number.parseInt(match[1], 10);
  const total = Number.parseInt(match[2], 10);
  if (!Number.isInteger(index) || !Number.isInteger(total) || index < 1 || total < 1) {
    throw new Error(
      `Invalid --shard value "${raw}". Shard index and total must be positive integers.`,
    );
  }
  if (index > total) {
    throw new Error(
      `Invalid --shard value "${raw}". Shard index (${index}) cannot exceed total (${total}).`,
    );
  }
  return { index, total };
}

/**
 * Parses CLI arguments for `specrun-shard`.
 */
export function parseShardArgs(
  argv: ReadonlyArray<string>,
): ParsedShardCliArgs {
  let shardRaw: string | undefined;
  let strategy: ShardStrategy = "risk_first";
  let quarantineNonBlocking = false;
  let outputDir = DEFAULT_OUTPUT_DIR;
  let specsDir: string | undefined;
  let endpoint: string | undefined;
  let apiKey: string | undefined;
  let showHelp = false;
  let playwrightCmd: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;

    if (arg === "--") {
      playwrightCmd = argv.slice(i + 1);
      break;
    }

    if (arg === "-h" || arg === "--help") {
      showHelp = true;
      continue;
    }

    if (arg === "--quarantine-non-blocking") {
      quarantineNonBlocking = true;
      continue;
    }

    if (arg.startsWith("--shard=")) {
      shardRaw = arg.slice("--shard=".length);
      continue;
    }
    if (arg === "--shard") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error("Missing value for --shard (expected <index>/<total>).");
      }
      shardRaw = next;
      i += 1;
      continue;
    }

    if (arg.startsWith("--strategy=")) {
      const raw = arg.slice("--strategy=".length);
      const parsed = ShardStrategySchema.safeParse(raw);
      if (!parsed.success) {
        throw new Error(
          `Invalid --strategy "${raw}". Expected "risk_first" or "balanced".`,
        );
      }
      strategy = parsed.data;
      continue;
    }
    if (arg === "--strategy") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error('Missing value for --strategy ("risk_first" or "balanced").');
      }
      const parsed = ShardStrategySchema.safeParse(next);
      if (!parsed.success) {
        throw new Error(
          `Invalid --strategy "${next}". Expected "risk_first" or "balanced".`,
        );
      }
      strategy = parsed.data;
      i += 1;
      continue;
    }

    if (arg.startsWith("--output-dir=")) {
      outputDir = arg.slice("--output-dir=".length).trim() || DEFAULT_OUTPUT_DIR;
      continue;
    }
    if (arg === "--output-dir") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error("Missing value for --output-dir.");
      }
      outputDir = next.trim() || DEFAULT_OUTPUT_DIR;
      i += 1;
      continue;
    }

    if (arg.startsWith("--specs-dir=")) {
      specsDir = arg.slice("--specs-dir=".length).trim() || undefined;
      continue;
    }
    if (arg === "--specs-dir") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error("Missing value for --specs-dir.");
      }
      specsDir = next.trim() || undefined;
      i += 1;
      continue;
    }

    if (arg.startsWith("--endpoint=")) {
      endpoint = arg.slice("--endpoint=".length).trim() || undefined;
      continue;
    }
    if (arg === "--endpoint") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error("Missing value for --endpoint.");
      }
      endpoint = next.trim() || undefined;
      i += 1;
      continue;
    }

    if (arg.startsWith("--api-key=")) {
      apiKey = arg.slice("--api-key=".length).trim() || undefined;
      continue;
    }
    if (arg === "--api-key") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error("Missing value for --api-key.");
      }
      apiKey = next.trim() || undefined;
      i += 1;
      continue;
    }

    if (arg.startsWith("-")) {
      throw new Error(
        `Unknown option "${arg}". Pass Playwright flags after "--".`,
      );
    }

    // First non-flag token begins the child Playwright command
    playwrightCmd = argv.slice(i);
    break;
  }

  if (showHelp) {
    return {
      shardIndex: 1,
      shardTotal: 1,
      strategy,
      quarantineNonBlocking,
      outputDir,
      specsDir,
      endpoint,
      apiKey,
      playwrightCmd:
        playwrightCmd.length > 0 ? playwrightCmd : [...DEFAULT_PLAYWRIGHT_CMD],
      showHelp: true,
    };
  }

  if (!shardRaw) {
    throw new Error("Missing required flag --shard=<index>/<total> (e.g. --shard=1/4).");
  }

  const { index, total } = parseShardSpec(shardRaw);

  return {
    shardIndex: index,
    shardTotal: total,
    strategy,
    quarantineNonBlocking,
    outputDir,
    specsDir,
    endpoint,
    apiKey,
    playwrightCmd:
      playwrightCmd.length > 0 ? playwrightCmd : [...DEFAULT_PLAYWRIGHT_CMD],
    showHelp: false,
  };
}

interface PlaywrightJsonSuiteNode {
  file?: string;
  specs?: Array<{ file?: string }>;
  suites?: PlaywrightJsonSuiteNode[];
}

interface PlaywrightJsonListReport {
  config?: {
    rootDir?: string;
  };
  suites?: PlaywrightJsonSuiteNode[];
}

function normalizeRelativeSpecPath(
  filePath: string,
  baseDir: string,
  cwd: string,
): string {
  const abs = path.isAbsolute(filePath)
    ? filePath
    : path.resolve(baseDir, filePath);
  return path.relative(cwd, abs).replace(/\\/g, "/");
}

function collectFilesFromPlaywrightReport(
  report: PlaywrightJsonListReport,
  cwd: string,
): string[] {
  const rootDir = report.config?.rootDir
    ? path.resolve(cwd, report.config.rootDir)
    : cwd;
  const discovered = new Set<string>();

  const walk = (suite: PlaywrightJsonSuiteNode): void => {
    if (suite.file) {
      discovered.add(normalizeRelativeSpecPath(suite.file, rootDir, cwd));
    }
    for (const spec of suite.specs ?? []) {
      if (spec.file) {
        discovered.add(normalizeRelativeSpecPath(spec.file, rootDir, cwd));
      }
    }
    for (const child of suite.suites ?? []) {
      walk(child);
    }
  };

  for (const suite of report.suites ?? []) {
    walk(suite);
  }

  return [...discovered].filter((f) => f.length > 0).sort();
}

async function scanSpecFilesRecursive(
  scanRoot: string,
  cwd: string,
): Promise<string[]> {
  const results = new Set<string>();

  async function walk(dir: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) {
          continue;
        }
        await walk(path.join(dir, entry.name));
      } else if (entry.isFile() && SPEC_FILE_RE.test(entry.name)) {
        const abs = path.join(dir, entry.name);
        results.add(path.relative(cwd, abs).replace(/\\/g, "/"));
      }
    }
  }

  await walk(scanRoot);
  return [...results].sort();
}

/**
 * Discovers unique relative spec file paths via `playwright test --list --reporter=json`
 * (or recursive filesystem scan when `--specs-dir` is given or `--list` fails).
 */
export async function discoverSpecFiles(
  cwd: string,
  playwrightCmd: ReadonlyArray<string>,
  options: DiscoverSpecFilesOptions = {},
): Promise<string[]> {
  if (options.specsDir) {
    const scanRoot = path.resolve(cwd, options.specsDir);
    return scanSpecFilesRecursive(scanRoot, cwd);
  }

  const [cmd, ...baseArgs] = playwrightCmd;
  if (cmd) {
    try {
      const { stdout } = await execFileAsync(
        cmd,
        [...baseArgs, "--list", "--reporter=json"],
        {
          cwd,
          env: options.env ?? process.env,
          timeout: options.timeoutMs ?? 30_000,
          maxBuffer: 16 * 1024 * 1024,
          shell: process.platform === "win32",
        },
      );

      const firstBrace = stdout.indexOf("{");
      const lastBrace = stdout.lastIndexOf("}");
      if (firstBrace !== -1 && lastBrace > firstBrace) {
        const jsonSlice = stdout.slice(firstBrace, lastBrace + 1);
        const report = JSON.parse(jsonSlice) as PlaywrightJsonListReport;
        const files = collectFilesFromPlaywrightReport(report, cwd);
        if (files.length > 0) {
          return files;
        }
      }
    } catch {
      // Fall through to filesystem scan
    }
  }

  return scanSpecFilesRecursive(cwd, cwd);
}

/**
 * Formats the single-line shard plan summary printed before launching Playwright.
 */
export function formatShardPlanSummary(
  plan: ShardPlanResponse,
  requestedStrategy: ShardStrategy,
): string {
  const strategy = plan.strategy ?? requestedStrategy;
  const specCount = plan.assigned_specs.length;
  const specWord = specCount === 1 ? "spec" : "specs";
  const prefix = `[specrun-shard] Shard ${plan.shard_index}/${plan.shard_total} (${strategy}): ${specCount} ${specWord}`;

  const estMs = plan.estimated_duration_ms ?? plan.balanced_max_duration_ms;
  const naiveMs = plan.naive_duration_ms;

  if (estMs !== undefined && naiveMs !== undefined && naiveMs > 0) {
    const estSec = (estMs / 1_000).toFixed(1);
    const naiveSec = (naiveMs / 1_000).toFixed(1);
    const speedupPct =
      plan.estimated_speedup_pct !== undefined
        ? Math.round(plan.estimated_speedup_pct)
        : Math.round(((naiveMs - estMs) / naiveMs) * 100);
    if (speedupPct > 0) {
      return `${prefix} (~${estSec}s est vs ${naiveSec}s naive — ${speedupPct}% faster)`;
    }
    return `${prefix} (~${estSec}s est vs ${naiveSec}s naive)`;
  }

  if (estMs !== undefined) {
    return `${prefix} (~${(estMs / 1_000).toFixed(1)}s est)`;
  }

  return prefix;
}

/**
 * Reads `<outputDir>/last-finish.json` written by `SpecRunReporter.onEnd()`.
 */
export async function readLastFinishSummary(
  outputDir: string,
  cwd: string = process.cwd(),
): Promise<LastFinishSummary | undefined> {
  const resolvedDir = path.isAbsolute(outputDir)
    ? outputDir
    : path.resolve(cwd, outputDir);
  const finishPath = path.join(resolvedDir, "last-finish.json");
  try {
    const raw = await readFile(finishPath, "utf8");
    const parsed = LastFinishSummarySchema.safeParse(JSON.parse(raw));
    if (!parsed.success) {
      return undefined;
    }
    return parsed.data;
  } catch {
    return undefined;
  }
}

async function defaultSpawnChild(input: SpawnChildInput): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const child = spawn(input.command, input.args, {
      cwd: input.cwd,
      env: input.env,
      stdio: "inherit",
      shell: process.platform === "win32",
    });

    child.once("error", (err) => {
      reject(err);
    });

    child.once("close", (code, signal) => {
      if (typeof code === "number") {
        resolve(code);
        return;
      }
      if (signal) {
        resolve(1);
        return;
      }
      resolve(1);
    });
  });
}

/**
 * Executes the full `specrun-shard` workflow and returns the process exit code.
 */
export async function runShardCli(
  argv: ReadonlyArray<string>,
  options: RunShardCliOptions = {},
): Promise<number> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const stdout = options.stdout ?? ((chunk: string) => process.stdout.write(chunk));
  const stderr = options.stderr ?? ((chunk: string) => process.stderr.write(chunk));
  const discover = options.discoverSpecs ?? discoverSpecFiles;
  const spawnChild = options.spawnChild ?? defaultSpawnChild;

  const args = parseShardArgs(argv);
  if (args.showHelp) {
    stdout(`${formatShardCliHelp()}\n`);
    return 0;
  }

  const [command, ...baseArgs] = args.playwrightCmd;
  if (!command) {
    throw new Error("Playwright command cannot be empty.");
  }

  const apiKey = (args.apiKey ?? env.SPEC_RUN_API_KEY)?.trim();
  const endpoint = (
    args.endpoint ??
    env.SPEC_RUN_ENDPOINT ??
    env.SPEC_RUN_INGEST_URL ??
    DEFAULT_INGEST_ENDPOINT
  ).trim();

  const childEnv: NodeJS.ProcessEnv = {
    ...env,
    PLAYWRIGHT_SHARD_INDEX: String(args.shardIndex),
    PLAYWRIGHT_SHARD_TOTAL: String(args.shardTotal),
  };

  let childArgs: string[] | undefined;

  if (!apiKey) {
    stderr(
      `[specrun-shard] SPEC_RUN_API_KEY not set; falling back to native Playwright --shard=${args.shardIndex}/${args.shardTotal}.\n`,
    );
  } else {
    const specFiles = await discover(cwd, args.playwrightCmd, {
      specsDir: args.specsDir,
      env: childEnv,
    });

    if (specFiles.length === 0) {
      stderr(
        `[specrun-shard] No spec files discovered; falling back to native Playwright --shard=${args.shardIndex}/${args.shardTotal}.\n`,
      );
    } else {
      const client = new SpecRunIngestClient({
        endpoint,
        apiKey,
        timeoutMs: options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS,
        onWarning: (msg) => {
          stderr(`[specrun-shard] ${msg}\n`);
        },
      });

      const ciRunKey = detectCiEnvironment(undefined, env).ci_run_key;
      const plan = await client.requestShardPlan({
        shard_index: args.shardIndex,
        shard_total: args.shardTotal,
        spec_files: specFiles,
        strategy: args.strategy,
        ci_run_key: ciRunKey,
      });

      if (plan && plan.assigned_specs.length > 0) {
        stdout(`${formatShardPlanSummary(plan, args.strategy)}\n`);
        childArgs = [...baseArgs, ...plan.assigned_specs];
      } else {
        stderr(
          `[specrun-shard] Shard plan unavailable or empty; falling back to native Playwright --shard=${args.shardIndex}/${args.shardTotal}.\n`,
        );
      }
    }
  }

  if (!childArgs) {
    childArgs = [...baseArgs, `--shard=${args.shardIndex}/${args.shardTotal}`];
  }

  const exitCode = await spawnChild({
    command,
    args: childArgs,
    cwd,
    env: childEnv,
  });

  if (exitCode !== 0 && args.quarantineNonBlocking) {
    const lastFinish = await readLastFinishSummary(args.outputDir, cwd);
    if (lastFinish?.all_failures_quarantined === true) {
      stdout(
        "[specrun-shard] All failures are quarantined flakes — exiting 0\n",
      );
      return 0;
    }
  }

  return exitCode;
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return (
      realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entry)
    );
  } catch {
    return fileURLToPath(import.meta.url) === path.resolve(entry);
  }
}

if (isMainModule()) {
  runShardCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[specrun-shard] error: ${message}\n`);
      process.exitCode = 1;
    });
}
