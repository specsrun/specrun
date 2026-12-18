import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  detectCiEnvironment,
  discoverSpecFiles,
  formatShardPlanSummary,
  parseShardArgs,
  runShardCli,
  type ShardPlanRequestPayload,
  type SpawnChildInput,
} from "./index.js";

async function readRequestJson(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw.trim() ? JSON.parse(raw) : undefined;
}

describe("shard-cli: argument parsing, smart sharding, fail-open fallback, and quarantine exit-0", () => {
  it("parses all CLI flags and defaults cleanly", () => {
    const minimal = parseShardArgs(["--shard=1/4"]);
    assert.equal(minimal.shardIndex, 1);
    assert.equal(minimal.shardTotal, 4);
    assert.equal(minimal.strategy, "risk_first");
    assert.equal(minimal.quarantineNonBlocking, false);
    assert.equal(minimal.outputDir, ".specrun");
    assert.deepEqual(minimal.playwrightCmd, ["npx", "playwright", "test"]);
    assert.equal(minimal.showHelp, false);

    const full = parseShardArgs([
      "--shard",
      "2/4",
      "--strategy=balanced",
      "--quarantine-non-blocking",
      "--output-dir=.custom-specrun",
      "--specs-dir=e2e/tests",
      "--",
      "pnpm",
      "exec",
      "playwright",
      "test",
      "--project=chromium",
    ]);
    assert.equal(full.shardIndex, 2);
    assert.equal(full.shardTotal, 4);
    assert.equal(full.strategy, "balanced");
    assert.equal(full.quarantineNonBlocking, true);
    assert.equal(full.outputDir, ".custom-specrun");
    assert.equal(full.specsDir, "e2e/tests");
    assert.deepEqual(full.playwrightCmd, [
      "pnpm",
      "exec",
      "playwright",
      "test",
      "--project=chromium",
    ]);

    assert.throws(() => parseShardArgs([]), /--shard/);
    assert.throws(() => parseShardArgs(["--shard=5/4"]), /exceed total/);
    assert.throws(() => parseShardArgs(["--shard=0/4"]), /positive integers/);
    assert.throws(
      () => parseShardArgs(["--shard=1/2", "--strategy=random"]),
      /Invalid --strategy/,
    );
  });

  it("reads PLAYWRIGHT_SHARD_INDEX and PLAYWRIGHT_SHARD_TOTAL in detectCiEnvironment when config.shard is null", () => {
    const ci = detectCiEnvironment(
      { shard: null },
      {
        GITHUB_ACTIONS: "true",
        GITHUB_REPOSITORY: "specsrun/platform",
        GITHUB_RUN_ID: "42",
        PLAYWRIGHT_SHARD_INDEX: "3",
        PLAYWRIGHT_SHARD_TOTAL: "4",
      },
    );
    assert.equal(ci.shard_index, 3);
    assert.equal(ci.shard_total, 4);
  });

  it("discovers spec files recursively under --specs-dir", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "specrun-discover-"));
    try {
      await mkdir(path.join(tmpDir, "e2e", "checkout"), { recursive: true });
      await mkdir(path.join(tmpDir, "node_modules", "pkg"), { recursive: true });
      await writeFile(path.join(tmpDir, "e2e", "auth.spec.ts"), "");
      await writeFile(path.join(tmpDir, "e2e", "checkout", "promo.spec.ts"), "");
      await writeFile(path.join(tmpDir, "e2e", "helper.ts"), "");
      await writeFile(
        path.join(tmpDir, "node_modules", "pkg", "ignored.spec.ts"),
        "",
      );

      const files = await discoverSpecFiles(tmpDir, ["npx", "playwright", "test"], {
        specsDir: "e2e",
      });
      assert.deepEqual(files, [
        "e2e/auth.spec.ts",
        "e2e/checkout/promo.spec.ts",
      ]);

      // Also verify Playwright --list --reporter=json output parsing
      const mockPwScript = path.join(tmpDir, "mock-pw.mjs");
      await writeFile(
        mockPwScript,
        `console.log(JSON.stringify({
          config: { rootDir: ${JSON.stringify(path.join(tmpDir, "e2e"))} },
          suites: [
            { file: "auth.spec.ts", specs: [{ file: "auth.spec.ts" }] },
            { file: "checkout/promo.spec.ts", suites: [{ file: "checkout/promo.spec.ts" }] }
          ]
        }));\n`,
        "utf8",
      );
      const fromJson = await discoverSpecFiles(tmpDir, [
        process.execPath,
        mockPwScript,
      ]);
      assert.deepEqual(fromJson, [
        "e2e/auth.spec.ts",
        "e2e/checkout/promo.spec.ts",
      ]);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("requests /v1/ingest/shard-plan, prints speedup summary, runs assigned specs, and sets shard env vars", async () => {
    let receivedRequest: ShardPlanRequestPayload | undefined;
    let receivedAuth: string | undefined;

    const server = http.createServer(async (req, res) => {
      if (req.method === "POST" && req.url === "/v1/ingest/shard-plan") {
        receivedAuth = req.headers.authorization;
        receivedRequest = (await readRequestJson(req)) as ShardPlanRequestPayload;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            shard_index: 2,
            shard_total: 4,
            strategy: "risk_first",
            assigned_specs: ["e2e/checkout.spec.ts", "e2e/cart.spec.ts"],
            estimated_duration_ms: 41_200,
            naive_duration_ms: 78_000,
            estimated_speedup_pct: 47,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    try {
      const stdoutChunks: string[] = [];
      const stderrChunks: string[] = [];
      let spawned: SpawnChildInput | undefined;

      const exitCode = await runShardCli(
        [
          "--shard=2/4",
          "--strategy=risk_first",
          "--",
          "npx",
          "playwright",
          "test",
          "--project=chromium",
        ],
        {
          cwd: "/workspace",
          env: {
            SPEC_RUN_API_KEY: "tbb_live_shard_key",
            SPEC_RUN_INGEST_URL: `http://127.0.0.1:${port}`,
            GITHUB_ACTIONS: "true",
            GITHUB_REPOSITORY: "specsrun/platform",
            GITHUB_RUN_ID: "424242",
            GITHUB_RUN_ATTEMPT: "2",
          },
          stdout: (c) => stdoutChunks.push(c),
          stderr: (c) => stderrChunks.push(c),
          discoverSpecs: async () => [
            "e2e/auth.spec.ts",
            "e2e/cart.spec.ts",
            "e2e/checkout.spec.ts",
            "e2e/profile.spec.ts",
          ],
          spawnChild: async (input) => {
            spawned = input;
            return 0;
          },
        },
      );

      assert.equal(exitCode, 0);
      assert.equal(receivedAuth, "Bearer tbb_live_shard_key");
      assert.deepEqual(receivedRequest, {
        shard_index: 2,
        shard_total: 4,
        spec_files: [
          "e2e/auth.spec.ts",
          "e2e/cart.spec.ts",
          "e2e/checkout.spec.ts",
          "e2e/profile.spec.ts",
        ],
        strategy: "risk_first",
        ci_run_key: "github:specsrun/platform:424242:2",
      });

      assert.ok(spawned);
      assert.equal(spawned.command, "npx");
      assert.deepEqual(spawned.args, [
        "playwright",
        "test",
        "--project=chromium",
        "e2e/checkout.spec.ts",
        "e2e/cart.spec.ts",
      ]);
      assert.equal(spawned.env.PLAYWRIGHT_SHARD_INDEX, "2");
      assert.equal(spawned.env.PLAYWRIGHT_SHARD_TOTAL, "4");
      assert.equal(stderrChunks.length, 0);
      assert.equal(
        stdoutChunks.join("").trim(),
        "[specrun-shard] Shard 2/4 (risk_first): 2 specs (~41.2s est vs 78.0s naive — 47% faster)",
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("falls back fail-open to native --shard=X/Y when SPEC_RUN_API_KEY is missing or API fails", async () => {
    // Case 1: missing API key
    const stderrNoKey: string[] = [];
    let spawnedNoKey: SpawnChildInput | undefined;
    const code1 = await runShardCli(["--shard=1/3", "--", "npx", "playwright", "test"], {
      cwd: "/workspace",
      env: {},
      stderr: (c) => stderrNoKey.push(c),
      spawnChild: async (input) => {
        spawnedNoKey = input;
        return 0;
      },
    });
    assert.equal(code1, 0);
    assert.ok(spawnedNoKey);
    assert.deepEqual(spawnedNoKey.args, ["playwright", "test", "--shard=1/3"]);
    assert.equal(spawnedNoKey.env.PLAYWRIGHT_SHARD_INDEX, "1");
    assert.equal(spawnedNoKey.env.PLAYWRIGHT_SHARD_TOTAL, "3");
    assert.match(stderrNoKey.join(""), /SPEC_RUN_API_KEY not set/);

    // Case 2: API returns 503
    const server = http.createServer((_req, res) => {
      res.writeHead(503);
      res.end("Service Unavailable");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    try {
      const stderr503: string[] = [];
      let spawned503: SpawnChildInput | undefined;
      const code2 = await runShardCli(
        ["--shard=3/4", "--", "npx", "playwright", "test"],
        {
          cwd: "/workspace",
          env: {
            SPEC_RUN_API_KEY: "tbb_live_503",
            SPEC_RUN_ENDPOINT: `http://127.0.0.1:${port}`,
          },
          stderr: (c) => stderr503.push(c),
          discoverSpecs: async () => ["e2e/a.spec.ts", "e2e/b.spec.ts"],
          spawnChild: async (input) => {
            spawned503 = input;
            return 0;
          },
        },
      );
      assert.equal(code2, 0);
      assert.ok(spawned503);
      assert.deepEqual(spawned503.args, ["playwright", "test", "--shard=3/4"]);
      assert.match(stderr503.join(""), /falling back to native/i);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("handles --quarantine-non-blocking accurately based on .specrun/last-finish.json", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "specrun-quarantine-"));
    try {
      const specrunDir = path.join(tmpDir, ".specrun");
      await mkdir(specrunDir, { recursive: true });

      // 1. all_failures_quarantined: true -> exits 0
      await writeFile(
        path.join(specrunDir, "last-finish.json"),
        JSON.stringify({
          run_id: "run_q_1",
          status: "failed",
          all_failures_quarantined: true,
          quarantined_test_uids: ["uid_1"],
          totals: {
            total_tests: 5,
            passed: 4,
            failed: 1,
            flaky: 0,
            skipped: 0,
          },
        }),
        "utf8",
      );

      const stdoutQ: string[] = [];
      const exitQuarantined = await runShardCli(
        ["--shard=1/2", "--quarantine-non-blocking"],
        {
          cwd: tmpDir,
          env: {},
          stdout: (c) => stdoutQ.push(c),
          stderr: () => {},
          spawnChild: async () => 1,
        },
      );
      assert.equal(exitQuarantined, 0);
      assert.match(
        stdoutQ.join(""),
        /All failures are quarantined flakes — exiting 0/,
      );

      // 2. Same file, without --quarantine-non-blocking -> preserves exit 1
      const exitWithoutFlag = await runShardCli(["--shard=1/2"], {
        cwd: tmpDir,
        env: {},
        stdout: () => {},
        stderr: () => {},
        spawnChild: async () => 1,
      });
      assert.equal(exitWithoutFlag, 1);

      // 3. all_failures_quarantined: false -> preserves exit 1 even with flag
      await writeFile(
        path.join(specrunDir, "last-finish.json"),
        JSON.stringify({
          run_id: "run_q_2",
          status: "failed",
          all_failures_quarantined: false,
          quarantined_test_uids: [],
          totals: {
            total_tests: 5,
            passed: 4,
            failed: 1,
            flaky: 0,
            skipped: 0,
          },
        }),
        "utf8",
      );

      const exitActiveRegression = await runShardCli(
        ["--shard=1/2", "--quarantine-non-blocking"],
        {
          cwd: tmpDir,
          env: {},
          stdout: () => {},
          stderr: () => {},
          spawnChild: async () => 1,
        },
      );
      assert.equal(exitActiveRegression, 1);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("formats shard plan summary cleanly with and without timing metadata", () => {
    assert.equal(
      formatShardPlanSummary(
        {
          shard_index: 2,
          shard_total: 4,
          strategy: "risk_first",
          assigned_specs: Array.from({ length: 12 }, (_, i) => `e2e/s${i}.spec.ts`),
          estimated_duration_ms: 41_200,
          naive_duration_ms: 78_000,
        },
        "risk_first",
      ),
      "[specrun-shard] Shard 2/4 (risk_first): 12 specs (~41.2s est vs 78.0s naive — 47% faster)",
    );

    assert.equal(
      formatShardPlanSummary(
        {
          shard_index: 1,
          shard_total: 2,
          assigned_specs: ["e2e/only.spec.ts"],
        },
        "balanced",
      ),
      "[specrun-shard] Shard 1/2 (balanced): 1 spec",
    );
  });
});
