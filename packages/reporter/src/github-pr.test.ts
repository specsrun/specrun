import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type {
  FullConfig,
  FullResult,
  Suite,
  TestCase,
  TestResult,
} from "@playwright/test/reporter";
import {
  SPECRUN_PR_COMMENT_MARKER,
  SpecRunReporter,
  buildPlaywrightTraceViewerUrl,
  renderRunSummaryMarkdown,
  upsertGitHubPrComment,
  writeGitHubStepSummary,
  type FinishFailureSummary,
  type LastFinishSummary,
} from "./index.js";

async function readRequestJson(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw.trim() ? JSON.parse(raw) : undefined;
}

describe("github-pr: Markdown rendering, sticky PR comments, and $GITHUB_STEP_SUMMARY", () => {
  it("renders a passing run summary without failure tables or AI prompt block", () => {
    const md = renderRunSummaryMarkdown({
      runId: "run_pass_001",
      status: "passed",
      totals: {
        total_tests: 48,
        passed: 48,
        failed: 0,
        flaky: 0,
        skipped: 0,
      },
      durationMs: 12_500,
      shardIndex: 1,
      shardTotal: 2,
      dashboardUrl: "https://app.specs.run",
      failures: [],
    });

    assert.ok(md.startsWith(`${SPECRUN_PR_COMMENT_MARKER}\n`));
    assert.ok(md.includes("## Spec.run — ✅ Passed"));
    assert.ok(md.includes("**Passed:** 48"));
    assert.ok(md.includes("**Duration:** 12.5s"));
    assert.ok(md.includes("**Shard 1/2**"));
    assert.ok(md.includes("https://app.specs.run/runs/run_pass_001"));
    assert.ok(!md.includes("True Regressions & Active Failures"));
    assert.ok(!md.includes("Quarantined Flakes"));
    assert.ok(!md.includes("Fix in 1 prompt"));
  });

  it("renders true regressions, known flakes, infra outages, new tests, quarantined flakes, trace viewer links, and AI prompt", () => {
    const traceUrl = "https://r2.specs.run/traces/run_abc/checkout-trace.zip?sig=123";
    const failures: FinishFailureSummary[] = [
      {
        test_uid: "aaa111",
        spec_file: "e2e/checkout.spec.ts",
        test_title: "Checkout > applies promo code",
        attempt: 1,
        status: "failed",
        duration_ms: 4200,
        error_category: "assertion",
        quarantined: false,
        history_verdict: {
          classification: "true_regression",
          main_pass_rate_30d: 1.0,
          main_runs_30d: 42,
          same_error_seen_30d: 0,
          last_green_sha: "abc1234",
          agent_guidance: "Fix immediately.",
        },
        trace_url: traceUrl,
      },
      {
        test_uid: "bbb222",
        spec_file: "e2e/search.spec.ts",
        test_title: "Search > filters by category",
        attempt: 2,
        status: "failed",
        duration_ms: 3100,
        error_category: "timeout",
        quarantined: false,
        history_verdict: {
          classification: "known_flake",
          main_pass_rate_30d: 0.75,
          main_runs_30d: 20,
          same_error_seen_30d: 5,
          last_green_sha: null,
          agent_guidance: "Known flake.",
        },
        trace_url: null,
      },
      {
        test_uid: "ccc333",
        spec_file: "e2e/billing.spec.ts",
        test_title: "Billing > loads invoices",
        attempt: 1,
        status: "failed",
        duration_ms: 1500,
        error_category: "network_5xx",
        quarantined: false,
        history_verdict: {
          classification: "infra_outage",
          main_pass_rate_30d: 0.9,
          main_runs_30d: 30,
          same_error_seen_30d: 3,
          agent_guidance: "Upstream 5xx.",
        },
      },
      {
        test_uid: "ddd444",
        spec_file: "e2e/onboarding.spec.ts",
        test_title: "Onboarding > completes wizard",
        attempt: 1,
        status: "failed",
        duration_ms: 2100,
        error_category: "locator",
        quarantined: false,
        history_verdict: {
          classification: "new_test",
          main_pass_rate_30d: 0,
          main_runs_30d: 0,
          same_error_seen_30d: 0,
          agent_guidance: "New test.",
        },
      },
      {
        test_uid: "eee555",
        spec_file: "e2e/legacy-chart.spec.ts",
        test_title: "Charts > animates tooltip",
        attempt: 1,
        status: "failed",
        duration_ms: 6000,
        error_category: "timeout",
        quarantined: true,
        history_verdict: {
          classification: "known_flake",
          main_pass_rate_30d: 0.6,
          main_runs_30d: 50,
          same_error_seen_30d: 18,
          agent_guidance: "Quarantined.",
        },
        trace_url: "https://r2.specs.run/traces/run_abc/chart.zip",
      },
    ];

    const md = renderRunSummaryMarkdown({
      runId: "run_abc_99",
      status: "failed",
      totals: {
        total_tests: 50,
        passed: 45,
        failed: 5,
        flaky: 0,
        skipped: 0,
      },
      durationMs: 75_200,
      shardIndex: 2,
      shardTotal: 4,
      dashboardUrl: "https://app.specs.run/runs/run_abc_99",
      allFailuresQuarantined: false,
      failures,
    });

    assert.ok(md.startsWith(`${SPECRUN_PR_COMMENT_MARKER}\n`));
    assert.ok(md.includes("## Spec.run — 🔴 Failed"));
    assert.ok(md.includes("**Duration:** 1m 15.2s"));
    assert.ok(md.includes("### 🚨 True Regressions & Active Failures (4)"));
    assert.ok(md.includes("### 🔇 Quarantined Flakes (1 — non-blocking)"));
    assert.ok(md.includes("🚨 TRUE REGRESSION"));
    assert.ok(md.includes("🟡 KNOWN FLAKE"));
    assert.ok(md.includes("🔥 INFRA OUTAGE"));
    assert.ok(md.includes("🆕 NEW TEST"));
    assert.ok(md.includes("42/42 (100%)"));
    assert.ok(md.includes("15/20 (75%)"));
    assert.ok(md.includes("30/50 (60%)"));
    assert.ok(
      md.includes(
        `[View Trace ↗](${buildPlaywrightTraceViewerUrl(traceUrl)})`,
      ),
    );
    assert.ok(md.includes("### 🤖 Fix in 1 prompt (Claude Code / Cursor)"));
    assert.ok(
      md.includes(
        "Fix the true regression(s) in Spec.run run run_abc_99 using Spec.run MCP (ignore known/quarantined flakes).",
      ),
    );
  });

  it("renders Quarantined Flakes Only status without blocking AI prompt when all failures are quarantined", () => {
    const md = renderRunSummaryMarkdown({
      runId: "run_q_001",
      status: "failed",
      totals: {
        total_tests: 10,
        passed: 9,
        failed: 1,
        flaky: 0,
        skipped: 0,
      },
      durationMs: 3200,
      allFailuresQuarantined: true,
      failures: [
        {
          test_uid: "q111",
          spec_file: "e2e/flaky.spec.ts",
          test_title: "Flaky > hovers tooltip",
          attempt: 1,
          status: "failed",
          duration_ms: 1200,
          error_category: "timeout",
          quarantined: true,
          history_verdict: {
            classification: "known_flake",
            main_pass_rate_30d: 0.5,
            main_runs_30d: 10,
            same_error_seen_30d: 5,
            agent_guidance: "Quarantined.",
          },
        },
      ],
    });

    assert.ok(md.includes("## Spec.run — 🔇 Passed (Quarantined Flakes Only)"));
    assert.ok(!md.includes("True Regressions & Active Failures"));
    assert.ok(md.includes("### 🔇 Quarantined Flakes (1 — non-blocking)"));
    assert.ok(!md.includes("Fix in 1 prompt"));
  });

  it("creates a new sticky comment via POST and updates it via PATCH on subsequent runs", async () => {
    const comments: Array<{ id: number; body: string; html_url: string }> = [
      {
        id: 101,
        body: "Some human reviewer comment",
        html_url: "https://github.com/specsrun/demo/pull/42#issuecomment-101",
      },
    ];
    const requests: Array<{ method: string; url: string }> = [];

    const server = http.createServer(async (req, res) => {
      const url = req.url ?? "/";
      requests.push({ method: req.method ?? "", url });
      assert.equal(req.headers.authorization, "Bearer ghp_mock_token");

      if (
        req.method === "GET" &&
        url === "/repos/specsrun/demo/issues/42/comments?per_page=100"
      ) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(comments));
        return;
      }

      if (
        req.method === "POST" &&
        url === "/repos/specsrun/demo/issues/42/comments"
      ) {
        const body = (await readRequestJson(req)) as { body: string };
        const created = {
          id: 202,
          body: body.body,
          html_url: "https://github.com/specsrun/demo/pull/42#issuecomment-202",
        };
        comments.push(created);
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify(created));
        return;
      }

      if (
        req.method === "PATCH" &&
        url === "/repos/specsrun/demo/issues/comments/202"
      ) {
        const body = (await readRequestJson(req)) as { body: string };
        const target = comments.find((c) => c.id === 202);
        assert.ok(target);
        target.body = body.body;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(target));
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const warnings: string[] = [];
      const firstMd = `${SPECRUN_PR_COMMENT_MARKER}\nFirst run summary\n`;
      const createRes = await upsertGitHubPrComment(firstMd, {
        token: "ghp_mock_token",
        repository: "specsrun/demo",
        prNumber: 42,
        apiUrl: `http://127.0.0.1:${port}`,
        onWarning: (msg) => warnings.push(msg),
      });

      assert.equal(createRes.action, "created");
      assert.equal(createRes.commentId, 202);
      assert.equal(warnings.length, 0);

      const secondMd = `${SPECRUN_PR_COMMENT_MARKER}\nUpdated run summary\n`;
      const updateRes = await upsertGitHubPrComment(secondMd, {
        token: "ghp_mock_token",
        repository: "specsrun/demo",
        prNumber: 42,
        apiUrl: `http://127.0.0.1:${port}`,
        onWarning: (msg) => warnings.push(msg),
      });

      assert.equal(updateRes.action, "updated");
      assert.equal(updateRes.commentId, 202);
      assert.equal(warnings.length, 0);
      assert.equal(comments.length, 2);
      assert.equal(comments[1]?.body, secondMd);
      assert.deepEqual(
        requests.map((r) => `${r.method} ${r.url}`),
        [
          "GET /repos/specsrun/demo/issues/42/comments?per_page=100",
          "POST /repos/specsrun/demo/issues/42/comments",
          "GET /repos/specsrun/demo/issues/42/comments?per_page=100",
          "PATCH /repos/specsrun/demo/issues/comments/202",
        ],
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("fails open with a single warning on HTTP 403 and never throws", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: "Resource not accessible by integration" }));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const warnings: string[] = [];
      const result = await upsertGitHubPrComment(
        `${SPECRUN_PR_COMMENT_MARKER}\nSummary`,
        {
          token: "ghp_readonly",
          repository: "specsrun/demo",
          prNumber: 7,
          apiUrl: `http://127.0.0.1:${port}`,
          onWarning: (msg) => warnings.push(msg),
        },
      );

      assert.equal(result.action, "failed");
      assert.equal(warnings.length, 1);
      assert.match(warnings[0]!, /403/);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("appends Markdown to $GITHUB_STEP_SUMMARY", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "specrun-summary-"));
    try {
      const summaryFile = path.join(tmpDir, "step-summary.md");
      await writeFile(summaryFile, "# Existing header\n", "utf8");

      const md = `${SPECRUN_PR_COMMENT_MARKER}\n## Spec.run — ✅ Passed\n`;
      const written = await writeGitHubStepSummary(md, {
        GITHUB_STEP_SUMMARY: summaryFile,
      });

      assert.equal(written, true);
      const contents = await readFile(summaryFile, "utf8");
      assert.ok(contents.includes("# Existing header"));
      assert.ok(contents.includes(SPECRUN_PR_COMMENT_MARKER));
      assert.ok(contents.includes("## Spec.run — ✅ Passed"));
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("wires enriched finishRun, .specrun/last-finish.json, $GITHUB_STEP_SUMMARY, and sticky PR comment inside SpecRunReporter", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "specrun-pr-wire-"));
    const stepSummaryPath = path.join(tmpRoot, "github-step-summary.md");
    const postedComments: string[] = [];

    const ingestServer = http.createServer(async (req, res) => {
      const url = req.url ?? "/";
      if (req.method === "POST" && url === "/v1/ingest/runs/start") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            run_id: "run_enriched_77",
            quarantined_test_uids: ["uid_quarantined_1"],
          }),
        );
        return;
      }
      if (req.method === "POST" && url === "/v1/ingest/events") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ accepted: 1, uploads: [] }));
        return;
      }
      if (
        req.method === "POST" &&
        url === "/v1/ingest/runs/run_enriched_77/finish"
      ) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            run_id: "run_enriched_77",
            project_id: "proj_1",
            status: "failed",
            dashboard_url: "https://app.specs.run/runs/run_enriched_77",
            quarantined_test_uids: ["uid_quarantined_1"],
            all_failures_quarantined: false,
            failures: [
              {
                test_uid: "uid_reg_1",
                spec_file: "e2e/checkout.spec.ts",
                test_title: "Checkout > applies promo code",
                attempt: 1,
                status: "failed",
                duration_ms: 4200,
                error_category: "assertion",
                quarantined: false,
                history_verdict: {
                  classification: "true_regression",
                  main_pass_rate_30d: 1,
                  main_runs_30d: 42,
                  same_error_seen_30d: 0,
                  last_green_sha: "abc1234",
                  agent_guidance: "True regression.",
                },
                trace_url: "https://r2.specs.run/traces/run_enriched_77/t1.zip",
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const ghServer = http.createServer(async (req, res) => {
      const url = req.url ?? "/";
      if (
        req.method === "GET" &&
        url === "/repos/specsrun/platform/issues/88/comments?per_page=100"
      ) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([]));
        return;
      }
      if (
        req.method === "POST" &&
        url === "/repos/specsrun/platform/issues/88/comments"
      ) {
        const body = (await readRequestJson(req)) as { body: string };
        postedComments.push(body.body);
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: 901, body: body.body }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) =>
      ingestServer.listen(0, "127.0.0.1", resolve),
    );
    await new Promise<void>((resolve) =>
      ghServer.listen(0, "127.0.0.1", resolve),
    );

    const ingestPort = (ingestServer.address() as { port: number }).port;
    const ghPort = (ghServer.address() as { port: number }).port;

    try {
      const warnings: string[] = [];
      const reporter = new SpecRunReporter({
        endpoint: `http://127.0.0.1:${ingestPort}`,
        env: {
          SPEC_RUN_API_KEY: "tbb_live_enriched",
          GITHUB_ACTIONS: "true",
          GITHUB_SHA: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          GITHUB_REF: "refs/pull/88/merge",
          GITHUB_HEAD_REF: "feat/checkout",
          GITHUB_RUN_ID: "777001",
          GITHUB_RUN_ATTEMPT: "1",
          GITHUB_REPOSITORY: "specsrun/platform",
          GITHUB_TOKEN: "ghp_test_token",
          GITHUB_API_URL: `http://127.0.0.1:${ghPort}`,
          GITHUB_STEP_SUMMARY: stepSummaryPath,
        },
        onWarning: (msg) => warnings.push(msg),
      });

      const absFile = path.join(tmpRoot, "e2e/checkout.spec.ts");
      const mockTest = {
        title: "applies promo code",
        location: { file: absFile, line: 12, column: 3 },
        titlePath: () => [
          "",
          "chromium",
          "e2e/checkout.spec.ts",
          "Checkout",
          "applies promo code",
        ],
        outcome: () => "unexpected",
        parent: { project: () => ({ name: "chromium" }) },
        results: [],
      } as unknown as TestCase;

      const mockResult = {
        status: "failed",
        retry: 0,
        duration: 4200,
        startTime: new Date("2026-12-17T12:00:00.000Z"),
        error: { message: "expect(locator).toHaveText('₹899') failed" },
        errors: [],
        steps: [],
        stderr: [],
        stdout: [],
        attachments: [],
      } as unknown as TestResult;

      reporter.onBegin(
        { rootDir: tmpRoot, shard: { current: 1, total: 2 } } as FullConfig,
        { allTests: () => [mockTest] } as unknown as Suite,
      );
      reporter.onTestEnd(mockTest, mockResult);
      await reporter.onEnd({
        status: "failed",
        startTime: new Date("2026-12-17T12:00:00.000Z"),
        duration: 4500,
      } as FullResult);

      assert.equal(warnings.length, 0, `Unexpected warnings: ${warnings.join("; ")}`);

      // Verify .specrun/last-finish.json
      const lastFinishRaw = await readFile(
        path.join(tmpRoot, ".specrun", "last-finish.json"),
        "utf8",
      );
      const lastFinish = JSON.parse(lastFinishRaw) as LastFinishSummary;
      assert.equal(lastFinish.run_id, "run_enriched_77");
      assert.equal(lastFinish.status, "failed");
      assert.equal(lastFinish.all_failures_quarantined, false);
      assert.deepEqual(lastFinish.quarantined_test_uids, ["uid_quarantined_1"]);
      assert.equal(lastFinish.totals.failed, 1);

      // Verify sticky PR comment
      assert.equal(postedComments.length, 1);
      assert.ok(postedComments[0]!.includes(SPECRUN_PR_COMMENT_MARKER));
      assert.ok(postedComments[0]!.includes("🚨 TRUE REGRESSION"));
      assert.ok(postedComments[0]!.includes("42/42 (100%)"));
      assert.ok(postedComments[0]!.includes("https://trace.playwright.dev/?trace="));
      assert.ok(postedComments[0]!.includes("run_enriched_77"));

      // Verify $GITHUB_STEP_SUMMARY
      const summaryMd = await readFile(stepSummaryPath, "utf8");
      assert.ok(summaryMd.includes(SPECRUN_PR_COMMENT_MARKER));
      assert.ok(summaryMd.includes("run_enriched_77"));
    } finally {
      await new Promise<void>((resolve) => ingestServer.close(() => resolve()));
      await new Promise<void>((resolve) => ghServer.close(() => resolve()));
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
