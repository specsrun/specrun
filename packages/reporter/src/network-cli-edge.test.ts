import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { FullConfig, FullResult, Suite, TestCase, TestResult } from "@playwright/test/reporter";
import {
  discoverSpecFiles,
  formatDurationMs,
  formatShardCliHelp,
  formatShardPlanSummary,
  parseShardArgs,
  readLastFinishSummary,
  renderRunSummaryMarkdown,
  runShardCli,
  SPECRUN_PR_COMMENT_MARKER,
  SpecRunIngestClient,
  SpecRunReporter,
  upsertGitHubPrComment,
  writeGitHubStepSummary,
  type ShardPlanResponse,
} from "./index.js";

const execFileAsync = promisify(execFile);
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const SHARD_CLI_ENTRY = path.join(THIS_DIR, "shard-cli.js");

async function startHttpMock(
  handler: (
    req: import("node:http").IncomingMessage,
    res: import("node:http").ServerResponse,
  ) => void | Promise<void>,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch(() => {
      res.statusCode = 500;
      res.end("err");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("shard-cli: arg parsing, spec discovery, formatting, finish summaries, CLI execution", () => {
  it("parses all shard-cli flag variants, equals & space forms, positional commands, and validation errors", () => {
    const spaceArgs = parseShardArgs([
      "--shard",
      "2/4",
      "--strategy",
      "balanced",
      "--output-dir",
      ".out",
      "--specs-dir",
      "e2e",
      "--endpoint",
      "https://ingest.test",
      "--api-key",
      "tbb_live_abc",
      "--quarantine-non-blocking",
      "npx",
      "playwright",
      "test",
      "--headed",
    ]);
    assert.equal(spaceArgs.shardIndex, 2);
    assert.equal(spaceArgs.shardTotal, 4);
    assert.equal(spaceArgs.strategy, "balanced");
    assert.equal(spaceArgs.outputDir, ".out");
    assert.equal(spaceArgs.specsDir, "e2e");
    assert.equal(spaceArgs.endpoint, "https://ingest.test");
    assert.equal(spaceArgs.apiKey, "tbb_live_abc");
    assert.equal(spaceArgs.quarantineNonBlocking, true);
    assert.deepEqual(spaceArgs.playwrightCmd, ["npx", "playwright", "test", "--headed"]);

    const eqArgs = parseShardArgs([
      "--shard=1/2",
      "--strategy=risk_first",
      "--output-dir=.custom",
      "--specs-dir=tests",
      "--endpoint=https://ep.test",
      "--api-key=key123",
    ]);
    assert.equal(eqArgs.outputDir, ".custom");
    assert.equal(eqArgs.specsDir, "tests");
    assert.equal(eqArgs.endpoint, "https://ep.test");
    assert.equal(eqArgs.apiKey, "key123");

    const helpArgs = parseShardArgs(["--help"]);
    assert.equal(helpArgs.showHelp, true);
    assert.ok(formatShardCliHelp().includes("specrun-shard"));

    // Validation errors
    assert.throws(() => parseShardArgs([]), /Missing required flag --shard/);
    assert.throws(() => parseShardArgs(["--shard"]), /Missing value for --shard/);
    assert.throws(() => parseShardArgs(["--shard=abc"]), /Invalid --shard/);
    assert.throws(() => parseShardArgs(["--shard=0/4"]), /positive integers/);
    assert.throws(() => parseShardArgs(["--shard=5/4"]), /cannot exceed total/);
    assert.throws(() => parseShardArgs(["--shard=1/2", "--strategy=nope"]), /Invalid --strategy/);
    assert.throws(() => parseShardArgs(["--shard=1/2", "--strategy"]), /Missing value for --strategy/);
    assert.throws(() => parseShardArgs(["--shard=1/2", "--strategy", "bad"]), /Invalid --strategy/);
    assert.throws(() => parseShardArgs(["--shard=1/2", "--output-dir"]), /Missing value for --output-dir/);
    assert.throws(() => parseShardArgs(["--shard=1/2", "--specs-dir"]), /Missing value for --specs-dir/);
    assert.throws(() => parseShardArgs(["--shard=1/2", "--endpoint"]), /Missing value for --endpoint/);
    assert.throws(() => parseShardArgs(["--shard=1/2", "--api-key"]), /Missing value for --api-key/);
    assert.throws(() => parseShardArgs(["--shard=1/2", "--unknown"]), /Unknown option/);
  });

  it("discovers spec files via JSON --list command, falls back to filesystem scan, and ignores build dirs", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "specrun-discover-"));
    try {
      await mkdir(path.join(tmp, "e2e"), { recursive: true });
      await mkdir(path.join(tmp, "node_modules", "pkg"), { recursive: true });
      await writeFile(path.join(tmp, "e2e", "a.spec.ts"), "", "utf8");
      await writeFile(path.join(tmp, "e2e", "helper.ts"), "", "utf8");
      await writeFile(path.join(tmp, "node_modules", "pkg", "ignored.spec.ts"), "", "utf8");

      // Direct --specs-dir recursive scan
      const scanned = await discoverSpecFiles(tmp, [], { specsDir: "e2e" });
      assert.deepEqual(scanned, ["e2e/a.spec.ts"]);

      // Non-existent dir returns []
      const missing = await discoverSpecFiles(tmp, [], { specsDir: "does-not-exist" });
      assert.deepEqual(missing, []);

      // Successful --list --reporter=json command via a helper script
      const listScriptPath = path.join(tmp, "list-mock.mjs");
      await writeFile(
        listScriptPath,
        `console.log(JSON.stringify({ config: { rootDir: "e2e" }, suites: [{ file: "a.spec.ts", specs: [{ file: "nested/b.spec.ts" }], suites: [{ file: "c.spec.ts" }] }] }));\n`,
        "utf8",
      );
      const fromJson = await discoverSpecFiles(tmp, [process.execPath, listScriptPath]);
      assert.deepEqual(fromJson, ["e2e/a.spec.ts", "e2e/c.spec.ts", "e2e/nested/b.spec.ts"]);

      // Failing command falls back to recursive scan of cwd (ignoring node_modules)
      const fallback = await discoverSpecFiles(tmp, [process.execPath, "-e", "process.exit(1)"]);
      assert.deepEqual(fallback, ["e2e/a.spec.ts"]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("formats shard plan summaries for all combinations and reads last-finish.json safely", async () => {
    const basePlan: ShardPlanResponse = {
      shard_index: 1,
      shard_total: 2,
      assigned_specs: ["e2e/a.spec.ts"],
    };
    assert.equal(
      formatShardPlanSummary(basePlan, "balanced"),
      "[specrun-shard] Shard 1/2 (balanced): 1 spec",
    );
    assert.equal(
      formatShardPlanSummary({ ...basePlan, estimated_duration_ms: 12_500 }, "risk_first"),
      "[specrun-shard] Shard 1/2 (risk_first): 1 spec (~12.5s est)",
    );
    assert.equal(
      formatShardPlanSummary(
        { ...basePlan, estimated_duration_ms: 10_000, naive_duration_ms: 10_000 },
        "balanced",
      ),
      "[specrun-shard] Shard 1/2 (balanced): 1 spec (~10.0s est vs 10.0s naive)",
    );
    assert.equal(
      formatShardPlanSummary(
        { ...basePlan, estimated_duration_ms: 5_000, naive_duration_ms: 10_000 },
        "balanced",
      ),
      "[specrun-shard] Shard 1/2 (balanced): 1 spec (~5.0s est vs 10.0s naive — 50% faster)",
    );

    const tmp = await mkdtemp(path.join(os.tmpdir(), "specrun-finish-"));
    try {
      assert.equal(await readLastFinishSummary(tmp), undefined);
      await writeFile(path.join(tmp, "last-finish.json"), JSON.stringify({ bad: true }), "utf8");
      assert.equal(await readLastFinishSummary(tmp), undefined);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("runs shard-cli help, empty-specs fallback, real child process spawn, and bin entrypoint error path", async () => {
    let out = "";
    let err = "";
    const helpCode = await runShardCli(["--help"], {
      stdout: (c) => {
        out += c;
      },
      stderr: (c) => {
        err += c;
      },
    });
    assert.equal(helpCode, 0);
    assert.ok(out.includes("Usage:"));

    // Empty discovered specs falls back to native --shard=1/2
    const spawned: string[][] = [];
    const emptySpecsCode = await runShardCli(
      ["--shard=1/2", "--api-key=tbb_live_123", "--", "npx", "playwright", "test"],
      {
        discoverSpecs: async () => [],
        spawnChild: async (input) => {
          spawned.push(input.args);
          return 0;
        },
        stderr: (c) => {
          err += c;
        },
      },
    );
    assert.equal(emptySpecsCode, 0);
    assert.ok(err.includes("No spec files discovered"));
    assert.deepEqual(spawned[0], ["playwright", "test", "--shard=1/2"]);

    // Default spawnChild executing a real node script
    const spawnTmp = await mkdtemp(path.join(os.tmpdir(), "specrun-spawn-"));
    try {
      const okScript = path.join(spawnTmp, "ok.mjs");
      await writeFile(okScript, "process.exit(0);\n", "utf8");
      const realSpawnCode = await runShardCli(
        ["--shard=1/1", "--", process.execPath, okScript],
        { cwd: spawnTmp, env: {}, stderr: () => {} },
      );
      assert.equal(realSpawnCode, 0);
    } finally {
      await rm(spawnTmp, { recursive: true, force: true });
    }

    // Executing bin directly with --help and with invalid args
    const { stdout: binHelp } = await execFileAsync(process.execPath, [SHARD_CLI_ENTRY, "--help"]);
    assert.ok(binHelp.includes("specrun-shard"));

    await assert.rejects(
      execFileAsync(process.execPath, [SHARD_CLI_ENTRY, "--invalid"]),
      (e: unknown) => {
        const ex = e as { code?: number; stderr?: string };
        assert.equal(ex.code, 1);
        assert.ok(ex.stderr?.includes("[specrun-shard] error:"));
        return true;
      },
    );
  });
});

describe("ingest-client: HTTP errors, invalid schemas, empty payloads, and blob edge cases", () => {
  it("handles HTTP 500, invalid JSON schemas, empty 200 bodies, network failures, and empty/missing blobs fail-open", async () => {
    let routeMode = "http500";
    const mock = await startHttpMock((req, res) => {
      if (routeMode === "http500") {
        res.statusCode = 500;
        res.end("server error");
        return;
      }
      if (routeMode === "bad-schema") {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ unexpected: true, failures: "not-an-array", uploads: "bad" }));
        return;
      }
      if (routeMode === "empty-200") {
        res.statusCode = 200;
        res.end("   ");
        return;
      }
      if (routeMode === "valid-start") {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ run_id: "run-ok" }));
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    const startPayload = {
      ci_provider: "local" as const,
      ci_run_key: "local:1",
      git_sha: "0".repeat(40),
      branch: "main",
      pr_number: 0,
      ci_run_url: "",
      shard_index: 1,
      shard_total: 1,
      total_tests: 1,
      started_at: new Date().toISOString(),
    };

    const finishPayload = {
      shard_index: 1,
      shard_total: 1,
      status: "passed" as const,
      total_tests: 1,
      passed: 1,
      failed: 0,
      flaky: 0,
      skipped: 0,
      duration_ms: 100,
      finished_at: new Date().toISOString(),
    };

    const eventPayload = {
      test_uid: "0123456789abcdef",
      test_uid_u64: "123",
      spec_file: "a.spec.ts",
      test_title: "t",
      shard_index: 1,
      attempt: 1,
      status: "passed" as const,
      duration_ms: 10,
      error_fingerprint: "0",
      error_fingerprint_u64: "0",
      error_category: "" as const,
      started_at: new Date().toISOString(),
    };

    try {
      const warnings: string[] = [];
      const mkClient = () =>
        new SpecRunIngestClient({
          endpoint: mock.url,
          apiKey: "tbb_live_key",
          onWarning: (m) => warnings.push(m),
        });

      // Empty events array short-circuits without HTTP call
      assert.deepEqual(await mkClient().sendEvents("run-1", []), []);

      // HTTP 500 across startRun, sendEvents, uploadBlob, finishRun, requestShardPlan
      assert.equal(await mkClient().startRun(startPayload), undefined);
      assert.deepEqual(await mkClient().sendEvents("run-1", [eventPayload]), []);
      assert.equal(
        await mkClient().uploadBlob(`${mock.url}/put`, {
          body: Buffer.from("abc"),
          contentType: "application/octet-stream",
        }),
        false,
      );
      assert.equal(await mkClient().finishRun("run-1", finishPayload), undefined);
      assert.equal(
        await mkClient().requestShardPlan({
          shard_index: 1,
          shard_total: 2,
          spec_files: ["a.spec.ts"],
          strategy: "balanced",
        }),
        undefined,
      );

      // Invalid schema payloads
      routeMode = "bad-schema";
      assert.equal(await mkClient().startRun(startPayload), undefined);
      assert.deepEqual(await mkClient().sendEvents("run-1", [eventPayload]), []);
      assert.equal(await mkClient().finishRun("run-1", finishPayload), undefined);
      assert.equal(
        await mkClient().requestShardPlan({
          shard_index: 1,
          shard_total: 2,
          spec_files: ["a.spec.ts"],
          strategy: "balanced",
        }),
        undefined,
      );

      // Empty 200 bodies
      routeMode = "empty-200";
      assert.deepEqual(await mkClient().sendEvents("run-1", [eventPayload]), []);
      assert.deepEqual(await mkClient().finishRun("run-1", finishPayload), {});

      // Valid startRun wrapper
      routeMode = "valid-start";
      assert.equal(await mkClient().startRun(startPayload), "run-ok");

      // Blob edge cases: neither body nor path, 0-byte body, missing file path
      assert.equal(
        await mkClient().uploadBlob(`${mock.url}/put`, { contentType: "image/png" }),
        false,
      );
      assert.equal(
        await mkClient().uploadBlob(`${mock.url}/put`, {
          body: Buffer.alloc(0),
          contentType: "image/png",
        }),
        false,
      );
      assert.equal(
        await mkClient().uploadBlob(`${mock.url}/put`, {
          path: "/nonexistent/blob.zip",
          contentType: "application/zip",
        }),
        false,
      );

      // Unreachable endpoint across all methods (exercises catch + formatError with cause)
      const dead = new SpecRunIngestClient({
        endpoint: "http://127.0.0.1:1",
        apiKey: "key",
        onWarning: (m) => warnings.push(m),
      });
      assert.deepEqual(await dead.sendEvents("r", [eventPayload]), []);
      assert.equal(await dead.finishRun("r", finishPayload), undefined);
      assert.equal(
        await dead.requestShardPlan({
          shard_index: 1,
          shard_total: 2,
          spec_files: ["a.spec.ts"],
          strategy: "risk_first",
        }),
        undefined,
      );
      assert.ok(warnings.length > 0);
    } finally {
      await mock.close();
    }
  });
});

describe("github-pr: formatting edge cases, step summary failure, and upsert HTTP errors", () => {
  it("formats durations, cancelled runs, missing verdicts, >1 pass rate percentages, and custom dashboard URLs", () => {
    assert.equal(formatDurationMs(450), "450ms");
    assert.equal(formatDurationMs(12_300), "12.3s");
    assert.equal(formatDurationMs(125_000), "2m 5.0s");

    const md = renderRunSummaryMarkdown({
      status: "cancelled",
      totals: { total_tests: 2, passed: 0, failed: 2, flaky: 0, skipped: 0 },
      durationMs: 65_000,
      dashboardUrl: "https://app.specs.run/runs/already-included",
      failures: [
        {
          test_uid: "u1",
          spec_file: "b.spec.ts",
          test_title: "no verdict test",
          attempt: 1,
          status: "failed",
          duration_ms: 100,
          error_category: "",
          quarantined: false,
          history_verdict: null,
        },
        {
          test_uid: "u2",
          spec_file: "a.spec.ts",
          test_title: "percent rate test",
          attempt: 1,
          status: "failed",
          duration_ms: 200,
          error_category: "timeout",
          quarantined: false,
          history_verdict: {
            classification: "known_flake",
            main_pass_rate_30d: 85, // percentage > 1
            main_runs_30d: 20,
            agent_guidance: "flaky",
          },
        },
      ],
    });
    assert.ok(md.includes("⚪ Cancelled"));
    assert.ok(md.includes("⚠️ ACTIVE FAILURE"));
    assert.ok(md.includes("17/20 (85%)"));
    assert.ok(md.includes("https://app.specs.run/runs/already-included"));
  });

  it("handles missing/unwritable step summary, invalid repo, bad payloads, PATCH/POST HTTP errors, and network errors", async () => {
    assert.equal(await writeGitHubStepSummary("md", {}), false);

    const tmp = await mkdtemp(path.join(os.tmpdir(), "specrun-ghpr-edge-"));
    const warnings: string[] = [];
    try {
      // Directory path causes appendFile EISDIR -> fail-open false
      assert.equal(
        await writeGitHubStepSummary("md", { GITHUB_STEP_SUMMARY: tmp }, (m) => warnings.push(m)),
        false,
      );
      assert.ok(warnings.some((w) => w.includes("Failed to write GITHUB_STEP_SUMMARY")));

      // Skipped when missing token or invalid repository
      assert.deepEqual(await upsertGitHubPrComment("md", { prNumber: 1, env: {} }), {
        action: "skipped",
      });
      assert.deepEqual(
        await upsertGitHubPrComment("md", {
          prNumber: 1,
          token: "tok",
          repository: "invalid-repo",
          onWarning: (m) => warnings.push(m),
        }),
        { action: "skipped" },
      );

      let mode = "bad-list";
      const mock = await startHttpMock((req, res) => {
        if (mode === "bad-list") {
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ not: "an array" }));
          return;
        }
        if (mode === "patch-fail") {
          if (req.method === "GET") {
            res.setHeader("Content-Type", "application/json");
            res.end(
              JSON.stringify([
                { id: 99, body: `${SPECRUN_PR_COMMENT_MARKER}\nold`, html_url: "https://gh/99" },
              ]),
            );
            return;
          }
          res.statusCode = 500;
          res.end("patch err");
          return;
        }
        if (mode === "post-fail") {
          if (req.method === "GET") {
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify([]));
            return;
          }
          res.statusCode = 422;
          res.end("post err");
          return;
        }
      });

      try {
        assert.deepEqual(
          await upsertGitHubPrComment("md", {
            prNumber: 5,
            token: "tok",
            repository: "acme/web",
            apiUrl: mock.url,
            onWarning: (m) => warnings.push(m),
          }),
          { action: "failed" },
        );

        mode = "patch-fail";
        assert.deepEqual(
          await upsertGitHubPrComment("md", {
            prNumber: 5,
            token: "tok",
            repository: "acme/web",
            apiUrl: mock.url,
            onWarning: (m) => warnings.push(m),
          }),
          { action: "failed" },
        );

        mode = "post-fail";
        assert.deepEqual(
          await upsertGitHubPrComment("md", {
            prNumber: 5,
            token: "tok",
            repository: "acme/web",
            apiUrl: mock.url,
            onWarning: (m) => warnings.push(m),
          }),
          { action: "failed" },
        );

        // Network failure
        assert.deepEqual(
          await upsertGitHubPrComment("md", {
            prNumber: 5,
            token: "tok",
            repository: "acme/web",
            apiUrl: "http://127.0.0.1:1",
            onWarning: (m) => warnings.push(m),
          }),
          { action: "failed" },
        );
      } finally {
        await mock.close();
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("reporter: flaky fallback error, skipped tests, and cancelled/interrupted runs", () => {
  it("handles flaky tests inheriting previous attempt error, skipped tests, and interrupted status in local mode", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "specrun-rep-edge-"));
    try {
      const reporter = new SpecRunReporter({
        outputDir: tmp,
        env: { SPECRUN_PR_COMMENT: "false", SPECRUN_UPLOAD_PASSING_TRACES: "true" },
        onWarning: () => {},
      });

      const config = {
        rootDir: tmp,
        projects: [{ name: "chromium" }],
      } as unknown as FullConfig;
      const suite = { allTests: () => [{}, {}] } as unknown as Suite;
      reporter.onBegin(config, suite);

      const flakyTest = {
        id: "t-flaky",
        title: "flaky checkout",
        titlePath: () => ["", "chromium", "e2e/a.spec.ts", "flaky checkout"],
        location: { file: path.join(tmp, "e2e/a.spec.ts"), line: 10, column: 1 },
        parent: { project: () => ({ name: "chromium" }) },
        outcome: () => "flaky",
        results: [
          {
            status: "failed",
            error: { message: "expect(locator).toBeVisible() failed" },
            errors: [{ message: "expect(locator).toBeVisible() failed" }],
          },
        ],
      } as unknown as TestCase;

      // Second attempt passes with no error on result -> resolves previous failure error
      reporter.onTestEnd(flakyTest, {
        status: "passed",
        duration: 120,
        retry: 1,
        errors: [],
        attachments: [],
        stderr: [],
        stdout: [],
        steps: [],
      } as unknown as TestResult);

      const skippedTest = {
        id: "t-skip",
        title: "skipped test",
        titlePath: () => ["skipped test"],
        location: { file: path.join(tmp, "e2e/a.spec.ts"), line: 20, column: 1 },
        parent: { project: () => ({ name: "chromium" }) },
        outcome: () => "skipped",
        results: [],
      } as unknown as TestCase;

      reporter.onTestEnd(skippedTest, {
        status: "skipped",
        duration: 0,
        retry: 0,
        errors: [],
        attachments: [],
        stderr: [],
        stdout: [],
        steps: [],
      } as unknown as TestResult);

      await reporter.onEnd({ status: "interrupted", duration: 200 } as FullResult);

      const lastFinish = await readLastFinishSummary(tmp);
      assert.equal(lastFinish?.status, "cancelled");
      assert.equal(lastFinish?.totals.flaky, 1);
      assert.equal(lastFinish?.totals.skipped, 1);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
