import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { gunzipSync } from "node:zlib";
import { strToU8, zipSync } from "fflate";
import type {
  FullConfig,
  FullResult,
  Suite,
  TestCase,
  TestResult,
} from "@playwright/test/reporter";
import SpecRunReporterDefault, {
  DiagnosticPacketV1Schema,
  PACKET_TOKEN_MAX,
  SpecRunReporter,
  detectCiEnvironment,
  estimatePacketTokens,
  type IngestTestEventPayload,
  type LocalLatestRunSummary,
  type RunFinishRequestPayload,
  type RunStartRequestPayload,
} from "./index.js";

const SECRET_JWT =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyXzk5In0.signatureSecretValue12345";
const SECRET_STRIPE = ["sk", "live", "51TestReporterSecretKey99887766"].join("_");
const SECRET_PASSWORD = "LiveRunSecretPassword!2026";

function createFakeTraceZip(): Buffer {
  const trace = JSON.stringify({
    type: "before",
    method: "goto",
    params: { url: `https://app.example.com/checkout?jwt=${SECRET_JWT}` },
  });
  const consoleErr = JSON.stringify({
    type: "console",
    messageType: "error",
    text: `Uncaught error using Stripe ${SECRET_STRIPE}`,
  });
  const network = JSON.stringify({
    type: "resource-snapshot",
    snapshot: {
      request: { method: "POST", url: "https://app.example.com/api/v1/promo/apply" },
      response: {
        status: 500,
        content: {
          mimeType: "application/json",
          text: JSON.stringify({ error: "timeout", password: SECRET_PASSWORD }),
        },
      },
    },
  });

  return Buffer.from(
    zipSync({
      "0-trace.trace": strToU8(`${trace}\n${consoleErr}\n`),
      "0-trace.network": strToU8(`${network}\n`),
    }),
  );
}

function createFakePng(): Buffer {
  // Minimal PNG signature + dummy payload
  return Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    0x49, 0x48, 0x44, 0x52,
  ]);
}

function makeMockConfig(
  rootDir: string,
  shard?: { current: number; total: number },
  projects?: Array<{ name: string }>,
): FullConfig {
  return {
    rootDir,
    shard: shard ?? null,
    ...(projects !== undefined ? { projects } : {}),
  } as unknown as FullConfig;
}

function makeMockSuite(tests: TestCase[]): Suite {
  return {
    allTests: () => tests,
  } as unknown as Suite;
}

function makeMockTestCase(
  rootDir: string,
  relFile: string,
  line: number,
  describeTitle: string,
  testTitle: string,
  outcome: "expected" | "unexpected" | "flaky" | "skipped",
  projectName = "chromium",
): TestCase {
  const absFile = path.join(rootDir, relFile);
  return {
    title: testTitle,
    location: { file: absFile, line, column: 3 },
    titlePath: () => ["", projectName, relFile, describeTitle, testTitle],
    outcome: () => outcome,
    parent: { project: () => ({ name: projectName }) },
    results: [],
  } as unknown as TestCase;
}

function makePassResult(
  duration: number,
  extraAttachments: TestResult["attachments"] = [],
): TestResult {
  return {
    status: "passed",
    retry: 0,
    duration,
    startTime: new Date("2026-12-16T18:45:00.000Z"),
    error: undefined,
    errors: [],
    steps: [],
    stderr: [],
    stdout: [],
    attachments: extraAttachments,
  } as unknown as TestResult;
}

function makeFailResult(
  rootDir: string,
  relFile: string,
  line: number,
  attachments: TestResult["attachments"],
): TestResult {
  const absFile = path.join(rootDir, relFile);
  return {
    status: "failed",
    retry: 0,
    duration: 4820,
    startTime: new Date("2026-12-16T18:45:02.000Z"),
    error: {
      message: [
        `expect(locator).toHaveText('₹899') failed — Authorization: Bearer ${SECRET_JWT}`,
        "Locator: getByTestId('order-total')",
        'Expected string: "₹899"',
        'Received string: "₹999"',
      ].join("\n"),
      stack: `Error: expect failed\n    at ${absFile}:${line}:55\n    at /repo/node_modules/@playwright/test/lib/expect.js:10:5`,
      snippet: `  40 | await page.getByRole('button', { name: 'Apply' }).click();\n> 42 | await expect(page.getByTestId('order-total')).toHaveText('₹899');`,
      location: { file: absFile, line, column: 55 },
    },
    errors: [],
    steps: [],
    stderr: [],
    stdout: [],
    attachments,
  } as unknown as TestResult;
}

async function readStreamBuffer(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

describe("T15: SpecRunReporter (CI detection, local mode, live cloud streaming, fail-open)", () => {
  it("exports SpecRunReporter as default export and detects GitHub Actions + Playwright shards", () => {
    assert.equal(SpecRunReporterDefault, SpecRunReporter);
    const reporter = new SpecRunReporter();
    assert.equal(reporter.printsToStdio(), false);

    const ghEnv: NodeJS.ProcessEnv = {
      GITHUB_ACTIONS: "true",
      GITHUB_SHA: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2",
      GITHUB_REF: "refs/pull/42/merge",
      GITHUB_HEAD_REF: "feat/checkout-promo",
      GITHUB_REF_NAME: "42/merge",
      GITHUB_RUN_ID: "987654321",
      GITHUB_RUN_ATTEMPT: "2",
      GITHUB_SERVER_URL: "https://github.com",
      GITHUB_REPOSITORY: "specsrun/demo",
    };

    const shard1 = detectCiEnvironment(
      { shard: { current: 1, total: 4 } },
      ghEnv,
    );
    const shard2 = detectCiEnvironment(
      { shard: { current: 2, total: 4 } },
      ghEnv,
    );

    assert.equal(shard1.ci_provider, "github_actions");
    assert.equal(shard1.git_sha, "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2");
    assert.equal(shard1.branch, "feat/checkout-promo");
    assert.equal(shard1.pr_number, 42);
    assert.equal(
      shard1.ci_run_url,
      "https://github.com/specsrun/demo/actions/runs/987654321",
    );
    assert.equal(shard1.shard_index, 1);
    assert.equal(shard1.shard_total, 4);
    assert.equal(shard2.shard_index, 2);
    assert.equal(shard2.shard_total, 4);
    // Identical idempotency key across shards so ingest merges all shards into 1 run_id
    assert.equal(shard1.ci_run_key, shard2.ci_run_key);
    assert.equal(shard1.ci_run_key, "github:specsrun/demo:987654321:2");
  });

  it("runs in Free Local OSS Mode without API key, writing redacted <1200-token packets and latest-run.json", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "specrun-local-"));
    try {
      const tracePath = path.join(tmpRoot, "trace.zip");
      const pngPath = path.join(tmpRoot, "failure.png");
      await writeFile(tracePath, createFakeTraceZip());
      await writeFile(pngPath, createFakePng());

      const test1 = makeMockTestCase(
        tmpRoot,
        "e2e/auth.spec.ts",
        10,
        "Auth",
        "logs in successfully",
        "expected",
      );
      const test2 = makeMockTestCase(
        tmpRoot,
        "e2e/cart.spec.ts",
        20,
        "Cart",
        "adds item to cart",
        "expected",
      );
      const test3 = makeMockTestCase(
        tmpRoot,
        "e2e/checkout.spec.ts",
        42,
        "Checkout",
        "applies promo code and shows discounted total",
        "unexpected",
      );

      const reporter = new SpecRunReporter({
        env: {}, // Explicitly unset SPEC_RUN_API_KEY
      });

      reporter.onBegin(
        makeMockConfig(tmpRoot),
        makeMockSuite([test1, test2, test3]),
      );
      reporter.onTestEnd(test1, makePassResult(210));
      reporter.onTestEnd(test2, makePassResult(340));
      reporter.onTestEnd(
        test3,
        makeFailResult(tmpRoot, "e2e/checkout.spec.ts", 42, [
          { name: "trace", contentType: "application/zip", path: tracePath },
          { name: "screenshot", contentType: "image/png", path: pngPath },
          {
            name: "error-context",
            contentType: "text/html",
            body: Buffer.from(
              `<div data-testid="order-summary"><input type="password" value="${SECRET_PASSWORD}" /><span data-testid="order-total">₹999</span></div>`,
            ),
          },
        ]),
      );

      await reporter.onEnd({
        status: "failed",
        startTime: new Date("2026-12-16T18:45:00.000Z"),
        duration: 5400,
      } as FullResult);

      const packetsDir = path.join(tmpRoot, ".specrun", "packets");
      const packetFiles = await readdir(packetsDir);
      assert.equal(packetFiles.length, 1, "Only the 1 failed test should write a packet");
      assert.match(packetFiles[0]!, /^[0-9a-f]{16}-attempt-1\.json$/);

      const packetRaw = await readFile(
        path.join(packetsDir, packetFiles[0]!),
        "utf8",
      );
      const packet = DiagnosticPacketV1Schema.parse(JSON.parse(packetRaw));
      assert.equal(packet.test.file, "e2e/checkout.spec.ts");
      assert.equal(packet.error.category, "assertion");
      assert.ok(estimatePacketTokens(packet) < PACKET_TOKEN_MAX);
      assert.ok(!packetRaw.includes(SECRET_JWT));
      assert.ok(!packetRaw.includes(SECRET_STRIPE));
      assert.ok(!packetRaw.includes(SECRET_PASSWORD));

      const latestRunRaw = await readFile(
        path.join(tmpRoot, ".specrun", "latest-run.json"),
        "utf8",
      );
      const latestRun = JSON.parse(latestRunRaw) as LocalLatestRunSummary;
      assert.equal(latestRun.mode, "local");
      assert.equal(latestRun.status, "failed");
      assert.deepEqual(latestRun.totals, {
        total_tests: 3,
        passed: 2,
        failed: 1,
        flaky: 0,
        skipped: 0,
      });
      assert.equal(latestRun.failures.length, 1);
      assert.equal(latestRun.failures[0]?.test_uid, packet.test.uid);
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("streams failures immediately mid-run in Cloud Mode, gzips batches, and uploads blobs ONLY for failed tests", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "specrun-cloud-"));
    const traceBytes = createFakeTraceZip();
    const pngBytes = createFakePng();

    const state: {
      startPayload?: RunStartRequestPayload;
      finishPayload?: RunFinishRequestPayload;
    } = {};
    const receivedBatches: Array<{
      gzipped: boolean;
      events: IngestTestEventPayload[];
    }> = [];
    const uploadedBlobs: Array<{
      url: string;
      contentType: string;
      bytes: Buffer;
    }> = [];

    let resolveFirstFailureArrived!: () => void;
    const firstFailureArrived = new Promise<void>((resolve) => {
      resolveFirstFailureArrived = resolve;
    });

    const server = http.createServer(async (req, res) => {
      const url = req.url ?? "/";

      if (req.method === "POST" && url === "/v1/ingest/runs/start") {
        assert.equal(req.headers.authorization, "Bearer tbb_live_mockkey123");
        const body = await readStreamBuffer(req);
        state.startPayload = JSON.parse(body.toString("utf8")) as RunStartRequestPayload;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ run_id: "run_mock_001" }));
        return;
      }

      if (req.method === "POST" && url === "/v1/ingest/events") {
        assert.equal(req.headers.authorization, "Bearer tbb_live_mockkey123");
        const isGzip = req.headers["content-encoding"] === "gzip";
        const raw = await readStreamBuffer(req);
        const decoded = isGzip ? gunzipSync(raw) : raw;
        const payload = JSON.parse(decoded.toString("utf8")) as {
          run_id: string;
          events: IngestTestEventPayload[];
        };
        assert.equal(payload.run_id, "run_mock_001");
        receivedBatches.push({ gzipped: isGzip, events: payload.events });

        const addr = server.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        const uploads = payload.events
          .filter((ev) => ev.requested_uploads)
          .map((ev) => ({
            test_uid: ev.test_uid,
            attempt: ev.attempt,
            ...(ev.requested_uploads?.trace
              ? {
                  trace_put_url: `http://127.0.0.1:${port}/r2/${ev.test_uid}/attempt-${ev.attempt}/trace.zip`,
                }
              : {}),
            ...(ev.requested_uploads?.screenshot
              ? {
                  screenshot_put_url: `http://127.0.0.1:${port}/r2/${ev.test_uid}/attempt-${ev.attempt}/failure.png`,
                }
              : {}),
          }));

        if (payload.events.some((ev) => ev.status === "failed")) {
          resolveFirstFailureArrived();
        }

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            accepted: payload.events.length,
            uploads,
          }),
        );
        return;
      }

      if (req.method === "PUT" && url.startsWith("/r2/")) {
        const bytes = await readStreamBuffer(req);
        uploadedBlobs.push({
          url,
          contentType: String(req.headers["content-type"] ?? ""),
          bytes,
        });
        res.writeHead(200);
        res.end();
        return;
      }

      if (req.method === "POST" && url === "/v1/ingest/runs/run_mock_001/finish") {
        assert.equal(req.headers.authorization, "Bearer tbb_live_mockkey123");
        const body = await readStreamBuffer(req);
        state.finishPayload = JSON.parse(body.toString("utf8")) as RunFinishRequestPayload;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const tracePath = path.join(tmpRoot, "trace.zip");
      const pngPath = path.join(tmpRoot, "failure.png");
      await writeFile(tracePath, traceBytes);
      await writeFile(pngPath, pngBytes);

      const test1 = makeMockTestCase(
        tmpRoot,
        "e2e/auth.spec.ts",
        10,
        "Auth",
        "logs in successfully",
        "expected",
      );
      const test2 = makeMockTestCase(
        tmpRoot,
        "e2e/cart.spec.ts",
        20,
        "Cart",
        "adds item to cart",
        "expected",
      );
      const test3 = makeMockTestCase(
        tmpRoot,
        "e2e/checkout.spec.ts",
        42,
        "Checkout",
        "applies promo code and shows discounted total",
        "unexpected",
      );

      const warnings: string[] = [];
      const reporter = new SpecRunReporter({
        endpoint: `http://127.0.0.1:${port}`,
        env: {
          SPEC_RUN_API_KEY: "tbb_live_mockkey123",
          GITHUB_ACTIONS: "true",
          GITHUB_SHA: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          GITHUB_REF: "refs/pull/7/merge",
          GITHUB_HEAD_REF: "fix/promo",
          GITHUB_RUN_ID: "555001",
          GITHUB_RUN_ATTEMPT: "1",
          GITHUB_REPOSITORY: "specsrun/platform",
        },
        passBatchSize: 10,
        onWarning: (msg) => warnings.push(msg),
      });

      reporter.onBegin(
        makeMockConfig(tmpRoot, { current: 2, total: 3 }),
        makeMockSuite([test1, test2, test3]),
      );

      // Even if a passing test carries attachments, reporter MUST upload 0 blobs for passing tests
      reporter.onTestEnd(
        test1,
        makePassResult(180, [
          { name: "trace", contentType: "application/zip", body: traceBytes },
        ]),
      );
      reporter.onTestEnd(
        test3,
        makeFailResult(tmpRoot, "e2e/checkout.spec.ts", 42, [
          { name: "trace", contentType: "application/zip", path: tracePath },
          { name: "screenshot", contentType: "image/png", path: pngPath },
        ]),
      );

      // Verify failure streamed LIVE mid-run BEFORE test2 finishes and BEFORE onEnd()!
      await firstFailureArrived;
      assert.equal(
        Boolean(state.finishPayload),
        false,
        "Failure must arrive before run finishes",
      );

      reporter.onTestEnd(test2, makePassResult(290));

      await reporter.onEnd({
        status: "failed",
        startTime: new Date("2026-12-16T18:45:00.000Z"),
        duration: 5300,
      } as FullResult);

      assert.equal(warnings.length, 0, `Unexpected warnings: ${warnings.join("; ")}`);
      assert.ok(state.startPayload);
      assert.equal(state.startPayload.ci_provider, "github_actions");
      assert.equal(state.startPayload.pr_number, 7);
      assert.equal(state.startPayload.shard_index, 2);
      assert.equal(state.startPayload.shard_total, 3);
      assert.equal(state.startPayload.total_tests, 3);

      // Every event batch must be gzipped
      assert.ok(receivedBatches.length >= 2);
      assert.ok(receivedBatches.every((b) => b.gzipped));

      const allEvents = receivedBatches.flatMap((b) => b.events);
      assert.equal(allEvents.length, 3);

      const passingEvents = allEvents.filter((e) => e.status === "passed");
      const failingEvents = allEvents.filter((e) => e.status === "failed");
      assert.equal(passingEvents.length, 2);
      assert.equal(failingEvents.length, 1);

      for (const passEv of passingEvents) {
        assert.equal(passEv.packet, undefined);
        assert.equal(passEv.requested_uploads, undefined);
        assert.equal(passEv.error_fingerprint, "0");
      }

      const failEv = failingEvents[0]!;
      assert.ok(failEv.packet);
      const parsedPacket = DiagnosticPacketV1Schema.parse(failEv.packet);
      assert.ok(estimatePacketTokens(parsedPacket) < PACKET_TOKEN_MAX);
      const failJson = JSON.stringify(parsedPacket);
      assert.ok(!failJson.includes(SECRET_JWT));
      assert.ok(!failJson.includes(SECRET_STRIPE));
      assert.ok(!failJson.includes(SECRET_PASSWORD));

      // Exactly 2 blob uploads (trace.zip + failure.png), ONLY for the 1 failed test
      assert.equal(uploadedBlobs.length, 2);
      const traceUpload = uploadedBlobs.find((b) => b.url.endsWith("/trace.zip"));
      const pngUpload = uploadedBlobs.find((b) => b.url.endsWith("/failure.png"));
      assert.ok(traceUpload);
      assert.ok(pngUpload);
      assert.ok(traceUpload.url.includes(failEv.test_uid));
      assert.ok(pngUpload.url.includes(failEv.test_uid));
      assert.equal(traceUpload.contentType, "application/zip");
      assert.equal(pngUpload.contentType, "image/png");
      assert.deepEqual(traceUpload.bytes, traceBytes);
      assert.deepEqual(pngUpload.bytes, pngBytes);

      assert.ok(state.finishPayload);
      assert.equal(state.finishPayload.status, "failed");
      assert.equal(state.finishPayload.total_tests, 3);
      assert.equal(state.finishPayload.passed, 2);
      assert.equal(state.finishPayload.failed, 1);
      assert.equal(state.finishPayload.shard_index, 2);
      assert.equal(state.finishPayload.shard_total, 3);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("fails open with a warning when the ingest server is unreachable and never crashes test runs", async () => {
    // Bind and immediately close a server to get an unused localhost port
    const deadServer = http.createServer();
    await new Promise<void>((resolve) =>
      deadServer.listen(0, "127.0.0.1", resolve),
    );
    const addr = deadServer.address();
    const deadPort = typeof addr === "object" && addr ? addr.port : 1;
    await new Promise<void>((resolve) => deadServer.close(() => resolve()));

    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "specrun-failopen-"));
    try {
      const warnings: string[] = [];
      const reporter = new SpecRunReporter({
        endpoint: `http://127.0.0.1:${deadPort}`,
        apiKey: "tbb_live_unreachable_test",
        httpTimeoutMs: 1_500,
        onWarning: (msg) => warnings.push(msg),
      });

      const test1 = makeMockTestCase(
        tmpRoot,
        "e2e/smoke.spec.ts",
        5,
        "Smoke",
        "loads homepage",
        "expected",
      );
      const test2 = makeMockTestCase(
        tmpRoot,
        "e2e/smoke.spec.ts",
        12,
        "Smoke",
        "handles error",
        "unexpected",
      );

      reporter.onBegin(makeMockConfig(tmpRoot), makeMockSuite([test1, test2]));
      reporter.onTestEnd(test1, makePassResult(100));
      reporter.onTestEnd(
        test2,
        makeFailResult(tmpRoot, "e2e/smoke.spec.ts", 12, []),
      );

      const endResult = await reporter.onEnd({
        status: "failed",
        startTime: new Date(),
        duration: 500,
      } as FullResult);

      // Must never override Playwright exit status or throw
      assert.equal(endResult, undefined);
      assert.ok(
        warnings.length >= 1,
        "Expected fail-open warning when ingest endpoint is unreachable",
      );
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("uploads passing test traces when uploadPassingTraces is explicitly enabled", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "specrun-passtrace-"));
    const traceBytes = createFakeTraceZip();
    const uploadedBlobs: Array<{ url: string; contentType: string; bytes: Buffer }> = [];
    const receivedEvents: IngestTestEventPayload[] = [];

    const server = http.createServer(async (req, res) => {
      const url = req.url ?? "/";
      if (req.method === "POST" && url === "/v1/ingest/runs/start") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ run_id: "run_pass_trace_001" }));
        return;
      }
      if (req.method === "POST" && url === "/v1/ingest/events") {
        const raw = await readStreamBuffer(req);
        const decoded = req.headers["content-encoding"] === "gzip" ? gunzipSync(raw) : raw;
        const payload = JSON.parse(decoded.toString("utf8")) as {
          events: IngestTestEventPayload[];
        };
        receivedEvents.push(...payload.events);
        const addr = server.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        const uploads = payload.events
          .filter((ev) => ev.requested_uploads?.trace)
          .map((ev) => ({
            test_uid: ev.test_uid,
            attempt: ev.attempt,
            trace_put_url: `http://127.0.0.1:${port}/r2/${ev.test_uid}/attempt-${ev.attempt}/trace.zip`,
          }));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ accepted: payload.events.length, uploads }));
        return;
      }
      if (req.method === "PUT" && url.startsWith("/r2/")) {
        const bytes = await readStreamBuffer(req);
        uploadedBlobs.push({
          url,
          contentType: String(req.headers["content-type"] ?? ""),
          bytes,
        });
        res.writeHead(200);
        res.end();
        return;
      }
      if (req.method === "POST" && url.endsWith("/finish")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const tracePath = path.join(tmpRoot, "pass-trace.zip");
      await writeFile(tracePath, traceBytes);

      const reporter = new SpecRunReporter({
        endpoint: `http://127.0.0.1:${port}`,
        apiKey: "tbb_live_passtrace",
        uploadPassingTraces: true,
        passBatchSize: 10,
      });

      const passTest = makeMockTestCase(
        tmpRoot,
        "e2e/smoke.spec.ts",
        5,
        "Smoke",
        "loads homepage",
        "expected",
      );

      reporter.onBegin(makeMockConfig(tmpRoot), makeMockSuite([passTest]));
      const passRes = makePassResult(120);
      passRes.attachments = [
        { name: "trace", contentType: "application/zip", path: tracePath },
      ];
      reporter.onTestEnd(passTest, passRes);
      await reporter.onEnd({
        status: "passed",
        startTime: new Date(),
        duration: 120,
      } as FullResult);

      assert.equal(receivedEvents.length, 1);
      assert.deepEqual(receivedEvents[0]?.requested_uploads, { trace: true });
      assert.equal(uploadedBlobs.length, 1);
      assert.equal(uploadedBlobs[0]?.contentType, "application/zip");
      assert.deepEqual(uploadedBlobs[0]?.bytes, traceBytes);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("prefixes [projectName] in multi-project configs so chromium and webkit produce distinct test_uids", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "specrun-multibrowser-"));
    const receivedEvents: IngestTestEventPayload[] = [];

    const server = http.createServer(async (req, res) => {
      const url = req.url ?? "/";
      if (req.method === "POST" && url === "/v1/ingest/runs/start") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ run_id: "run_multibrowser_001" }));
        return;
      }
      if (req.method === "POST" && url === "/v1/ingest/events") {
        const raw = await readStreamBuffer(req);
        const decoded = req.headers["content-encoding"] === "gzip" ? gunzipSync(raw) : raw;
        const payload = JSON.parse(decoded.toString("utf8")) as {
          events: IngestTestEventPayload[];
        };
        receivedEvents.push(...payload.events);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ accepted: payload.events.length, uploads: [] }));
        return;
      }
      if (req.method === "POST" && url.endsWith("/finish")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    try {
      const chromiumTest = makeMockTestCase(
        tmpRoot,
        "e2e/checkout.spec.ts",
        42,
        "Checkout",
        "applies promo code",
        "unexpected",
        "chromium",
      );
      const webkitTest = makeMockTestCase(
        tmpRoot,
        "e2e/checkout.spec.ts",
        42,
        "Checkout",
        "applies promo code",
        "unexpected",
        "webkit",
      );

      const reporter = new SpecRunReporter({
        endpoint: `http://127.0.0.1:${port}`,
        apiKey: "tbb_live_multibrowser",
        passBatchSize: 10,
      });

      reporter.onBegin(
        makeMockConfig(tmpRoot, undefined, [
          { name: "chromium" },
          { name: "webkit" },
        ]),
        makeMockSuite([chromiumTest, webkitTest]),
      );
      reporter.onTestEnd(
        chromiumTest,
        makeFailResult(tmpRoot, "e2e/checkout.spec.ts", 42, []),
      );
      reporter.onTestEnd(
        webkitTest,
        makeFailResult(tmpRoot, "e2e/checkout.spec.ts", 42, []),
      );

      await reporter.onEnd({
        status: "failed",
        startTime: new Date(),
        duration: 2_000,
      } as FullResult);

      assert.equal(receivedEvents.length, 2);
      const chromiumEv = receivedEvents.find((e) =>
        e.test_title.startsWith("[chromium]"),
      );
      const webkitEv = receivedEvents.find((e) =>
        e.test_title.startsWith("[webkit]"),
      );
      assert.ok(chromiumEv, "expected chromium event with [chromium] title prefix");
      assert.ok(webkitEv, "expected webkit event with [webkit] title prefix");
      assert.equal(chromiumEv.test_title, "[chromium] Checkout > applies promo code");
      assert.equal(webkitEv.test_title, "[webkit] Checkout > applies promo code");
      assert.notEqual(
        chromiumEv.test_uid,
        webkitEv.test_uid,
        "same spec+title across chromium & webkit must generate distinct test_uids",
      );
      assert.equal(chromiumEv.packet?.test.uid, chromiumEv.test_uid);
      assert.equal(webkitEv.packet?.test.uid, webkitEv.test_uid);
      assert.equal(chromiumEv.packet?.test.title, chromiumEv.test_title);
      assert.equal(webkitEv.packet?.test.title, webkitEv.test_title);

      // Single-project config preserves backwards-compatible unprefixed title.
      const localSingleDir = path.join(tmpRoot, "single-project");
      const singleReporter = new SpecRunReporter({
        env: {},
        outputDir: localSingleDir,
      });
      singleReporter.onBegin(
        makeMockConfig(tmpRoot, undefined, [{ name: "chromium" }]),
        makeMockSuite([chromiumTest]),
      );
      singleReporter.onTestEnd(
        chromiumTest,
        makeFailResult(tmpRoot, "e2e/checkout.spec.ts", 42, []),
      );
      await singleReporter.onEnd({
        status: "failed",
        startTime: new Date(),
        duration: 500,
      } as FullResult);

      const singleSummary = JSON.parse(
        await readFile(path.join(localSingleDir, "latest-run.json"), "utf8"),
      ) as LocalLatestRunSummary;
      assert.equal(
        singleSummary.failures[0]?.title,
        "Checkout > applies promo code",
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("prioritizes visual-diff screenshots (diff > actual > expected) and skips oversized blobs fail-open", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "specrun-media-"));
    const uploadedBlobs: Array<{ url: string; bytes: Buffer }> = [];

    const server = http.createServer(async (req, res) => {
      const url = req.url ?? "/";
      if (req.method === "POST" && url === "/v1/ingest/runs/start") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ run_id: "run_media_001" }));
        return;
      }
      if (req.method === "POST" && url === "/v1/ingest/events") {
        const raw = await readStreamBuffer(req);
        const decoded = req.headers["content-encoding"] === "gzip" ? gunzipSync(raw) : raw;
        const payload = JSON.parse(decoded.toString("utf8")) as {
          events: IngestTestEventPayload[];
        };
        const addr = server.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        const uploads = payload.events
          .filter((ev) => ev.requested_uploads)
          .map((ev) => ({
            test_uid: ev.test_uid,
            attempt: ev.attempt,
            ...(ev.requested_uploads?.trace
              ? {
                  trace_put_url: `http://127.0.0.1:${port}/r2/${ev.test_uid}/trace.zip`,
                }
              : {}),
            ...(ev.requested_uploads?.screenshot
              ? {
                  screenshot_put_url: `http://127.0.0.1:${port}/r2/${ev.test_uid}/failure.png`,
                }
              : {}),
          }));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ accepted: payload.events.length, uploads }));
        return;
      }
      if (req.method === "PUT" && url.startsWith("/r2/")) {
        const bytes = await readStreamBuffer(req);
        uploadedBlobs.push({ url, bytes });
        res.writeHead(200);
        res.end();
        return;
      }
      if (req.method === "POST" && url.endsWith("/finish")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    try {
      const expectedPng = Buffer.concat([createFakePng(), Buffer.from("EXPECTED")]);
      const actualPng = Buffer.concat([createFakePng(), Buffer.from("ACTUAL")]);
      const diffPng = Buffer.concat([createFakePng(), Buffer.from("DIFF")]);

      const expectedPath = path.join(tmpRoot, "homepage-expected.png");
      const actualPath = path.join(tmpRoot, "homepage-actual.png");
      const diffPath = path.join(tmpRoot, "homepage-diff.png");
      await writeFile(expectedPath, expectedPng);
      await writeFile(actualPath, actualPng);
      await writeFile(diffPath, diffPng);

      // Case 1: expected + actual + diff -> selects diff.png
      const diffTest = makeMockTestCase(
        tmpRoot,
        "e2e/visual.spec.ts",
        10,
        "Visual",
        "matches homepage snapshot",
        "unexpected",
      );
      // Case 2: expected + actual (no diff) -> selects actual.png
      const actualTest = makeMockTestCase(
        tmpRoot,
        "e2e/visual.spec.ts",
        20,
        "Visual",
        "matches pricing snapshot",
        "unexpected",
      );

      const warnings: string[] = [];
      const reporter = new SpecRunReporter({
        endpoint: `http://127.0.0.1:${port}`,
        apiKey: "tbb_live_media",
        onWarning: (msg) => warnings.push(msg),
      });

      reporter.onBegin(
        makeMockConfig(tmpRoot),
        makeMockSuite([diffTest, actualTest]),
      );
      reporter.onTestEnd(
        diffTest,
        makeFailResult(tmpRoot, "e2e/visual.spec.ts", 10, [
          { name: "homepage-expected.png", contentType: "image/png", path: expectedPath },
          { name: "homepage-actual.png", contentType: "image/png", path: actualPath },
          { name: "homepage-diff.png", contentType: "image/png", path: diffPath },
        ]),
      );
      reporter.onTestEnd(
        actualTest,
        makeFailResult(tmpRoot, "e2e/visual.spec.ts", 20, [
          { name: "homepage-expected.png", contentType: "image/png", path: expectedPath },
          { name: "homepage-actual.png", contentType: "image/png", path: actualPath },
        ]),
      );

      await reporter.onEnd({
        status: "failed",
        startTime: new Date(),
        duration: 1_000,
      } as FullResult);

      assert.equal(warnings.length, 0);
      assert.equal(uploadedBlobs.length, 2);
      assert.ok(
        uploadedBlobs.some((b) => b.bytes.equals(diffPng)),
        "expected diff.png to be selected over expected.png and actual.png",
      );
      assert.ok(
        uploadedBlobs.some((b) => b.bytes.equals(actualPng)),
        "expected actual.png to be selected over expected.png",
      );
      assert.ok(
        !uploadedBlobs.some((b) => b.bytes.equals(expectedPng)),
        "expected.png must NOT be uploaded when diff or actual exists",
      );

      // Case 3: Blob size guard rejects oversized file on disk with warning and ZERO PUT calls
      uploadedBlobs.length = 0;
      const oversizeWarnings: string[] = [];
      const oversizedTracePath = path.join(tmpRoot, "huge-trace.zip");
      await writeFile(oversizedTracePath, Buffer.alloc(4_096, 0x41));

      const guardedReporter = new SpecRunReporter({
        endpoint: `http://127.0.0.1:${port}`,
        apiKey: "tbb_live_media_guard",
        maxBlobBytes: 1_024, // 1 KiB guard override for fast unit test
        blobTimeoutMs: 5_000,
        onWarning: (msg) => oversizeWarnings.push(msg),
      });

      const bigTest = makeMockTestCase(
        tmpRoot,
        "e2e/heavy.spec.ts",
        5,
        "Heavy",
        "generates massive trace",
        "unexpected",
      );
      guardedReporter.onBegin(makeMockConfig(tmpRoot), makeMockSuite([bigTest]));
      guardedReporter.onTestEnd(
        bigTest,
        makeFailResult(tmpRoot, "e2e/heavy.spec.ts", 5, [
          { name: "trace", contentType: "application/zip", path: oversizedTracePath },
        ]),
      );
      await guardedReporter.onEnd({
        status: "failed",
        startTime: new Date(),
        duration: 500,
      } as FullResult);

      assert.equal(
        uploadedBlobs.length,
        0,
        "oversized blob must NOT issue any PUT request",
      );
      assert.ok(
        oversizeWarnings.some((w) => /Skipping blob upload/i.test(w)),
        `expected fail-open Skipping blob upload warning, got: ${oversizeWarnings.join("; ")}`,
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
