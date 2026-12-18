import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { parseCliArgs } from "./config.js";
import {
  CheckFlakeHistoryInputShape,
  DEFAULT_CLOUD_MCP_URL,
  GetFailurePacketInputShape,
  ListRecentFailuresInputShape,
  WatchRunInputShape,
  type DiagnosticPacketV1,
  type LocalLatestRunSummary,
} from "./schemas.js";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI_ENTRY = path.join(THIS_DIR, "cli.js");

function parseToolJson<T>(result: CallToolResult): T {
  assert.notEqual(
    result.isError,
    true,
    `Expected tool success, got error: ${JSON.stringify(result)}`,
  );
  const textBlock = result.content.find(
    (item): item is { type: "text"; text: string } => item.type === "text",
  );
  assert.ok(textBlock, "Expected a text content block in tool result");
  return JSON.parse(textBlock.text) as T;
}

function makeFixturePacket(uid: string, title: string): DiagnosticPacketV1 {
  return {
    v: 1,
    test: {
      uid,
      file: "e2e/checkout.spec.ts",
      line: 42,
      title,
      attempt: 1,
      duration_ms: 4820,
      status: "failed",
    },
    error: {
      category: "assertion",
      fingerprint: "f9e8d7c6b5a49382",
      message: "expect(locator).toHaveText('₹899') failed — received '₹999'",
      expected: "₹899",
      received: "₹999",
      locator: "getByTestId('order-total')",
      code_frame:
        "40| await page.getByRole('button', { name: 'Apply' }).click();\n>42| await expect(page.getByTestId('order-total')).toHaveText('₹899');",
      stack_top: ["e2e/checkout.spec.ts:42:55"],
    },
    context: {
      page_url: "https://app.example.com/checkout",
      console_errors: [
        "Authorization: [REDACTED] TypeError: Cannot read properties of undefined",
      ],
      failed_requests: [
        {
          method: "POST",
          url: "/api/v1/promo/apply",
          status: 500,
          body_snippet: '{"error":"coupon_service_timeout"}',
        },
      ],
      dom_snippet: '<div data-testid="order-total">₹999</div>',
    },
  };
}

describe("@specsrun/mcp CLI config", () => {
  it("resolves local and cloud modes from flags and environment", () => {
    const localDefault = parseCliArgs([], {}, "/tmp/demo");
    assert.equal(localDefault.mode, "local");
    assert.equal(localDefault.specrunDir, path.resolve("/tmp/demo", ".specrun"));
    assert.equal(localDefault.cloudUrl, DEFAULT_CLOUD_MCP_URL);

    const cloudEnv = parseCliArgs(
      [],
      {
        SPEC_RUN_API_KEY: "tbb_live_test123",
        SPECRUN_MCP_URL: "http://127.0.0.1:8083/mcp",
      },
      "/tmp/demo",
    );
    assert.equal(cloudEnv.mode, "cloud");
    assert.equal(cloudEnv.apiKey, "tbb_live_test123");
    assert.equal(cloudEnv.cloudUrl, "http://127.0.0.1:8083/mcp");

    const forcedLocal = parseCliArgs(
      ["--local", "--dir", "./custom-specrun"],
      { SPEC_RUN_API_KEY: "tbb_live_test123" },
      "/tmp/demo",
    );
    assert.equal(forcedLocal.mode, "local");
    assert.equal(
      forcedLocal.specrunDir,
      path.resolve("/tmp/demo", "custom-specrun"),
    );
  });
});

describe("@specsrun/mcp Free Local OSS Mode over real MCP stdio", () => {
  it("serves list_recent_failures, get_failure_packet, check_flake_history, and replay watch_run from .specrun/packets/", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "specrun-mcp-local-"));
    const specrunDir = path.join(tmpRoot, ".specrun");
    const packetsDir = path.join(specrunDir, "packets");
    await mkdir(packetsDir, { recursive: true });

    const uidHex = "a1b2c3d4e5f60001";
    const uidDecimal = BigInt(`0x${uidHex}`).toString(10);
    const fixturePacket = makeFixturePacket(
      uidHex,
      "Checkout > applies promo code and shows discounted total",
    );

    await writeFile(
      path.join(packetsDir, `${uidHex}-attempt-1.json`),
      `${JSON.stringify(fixturePacket, null, 2)}\n`,
      "utf8",
    );

    const latestRun: LocalLatestRunSummary = {
      v: 1,
      mode: "local",
      status: "failed",
      started_at: "2026-12-16T19:00:00.000Z",
      finished_at: "2026-12-16T19:00:05.000Z",
      duration_ms: 5000,
      ci: {
        branch: "feat/checkout-promo",
        git_sha: "1111111111111111111111111111111111111111",
        ci_provider: "local",
      },
      totals: {
        total_tests: 3,
        passed: 2,
        failed: 1,
        flaky: 0,
        skipped: 0,
      },
      failures: [
        {
          test_uid: uidHex,
          attempt: 1,
          file: fixturePacket.test.file,
          line: 42,
          title: fixturePacket.test.title,
          status: "failed",
          category: "assertion",
          packet_path: `.specrun/packets/${uidHex}-attempt-1.json`,
          estimated_tokens: 420,
        },
      ],
    };
    await writeFile(
      path.join(specrunDir, "latest-run.json"),
      `${JSON.stringify(latestRun, null, 2)}\n`,
      "utf8",
    );

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [CLI_ENTRY, "--local", "--dir", specrunDir],
      stderr: "pipe",
    });
    const client = new Client(
      { name: "specrun-mcp-local-test", version: "0.1.0" },
      { capabilities: {} },
    );

    try {
      await client.connect(transport);

      const tools = await client.listTools();
      const toolNames = tools.tools.map((t) => t.name).sort();
      assert.deepEqual(toolNames, [
        "check_flake_history",
        "get_failure_packet",
        "list_recent_failures",
        "watch_run",
      ]);

      // 1. list_recent_failures
      const listRes = (await client.callTool({
        name: "list_recent_failures",
        arguments: { branch: "feat/checkout-promo", limit: 10 },
      })) as CallToolResult;
      const listJson = parseToolJson<{
        mode: string;
        count: number;
        failures: Array<{ test_uid: string; spec_file: string; error_category: string }>;
      }>(listRes);
      assert.equal(listJson.mode, "local");
      assert.equal(listJson.count, 1);
      assert.equal(listJson.failures[0]?.test_uid, uidHex);
      assert.equal(listJson.failures[0]?.spec_file, "e2e/checkout.spec.ts");
      assert.equal(listJson.failures[0]?.error_category, "assertion");

      // 2. get_failure_packet (hex lookup)
      const pktRes = (await client.callTool({
        name: "get_failure_packet",
        arguments: { run_id: "local", test_uid: uidHex },
      })) as CallToolResult;
      const pktJson = parseToolJson<{
        mode: string;
        test_uid: string;
        packet: DiagnosticPacketV1;
      }>(pktRes);
      assert.equal(pktJson.mode, "local");
      assert.equal(pktJson.test_uid, uidHex);
      assert.equal(pktJson.packet.error.locator, "getByTestId('order-total')");
      assert.ok(
        pktJson.packet.context.console_errors[0]?.includes("[REDACTED]"),
      );

      // 2b. get_failure_packet (decimal lookup parity)
      const decPktRes = (await client.callTool({
        name: "get_failure_packet",
        arguments: { run_id: "local", test_uid: uidDecimal },
      })) as CallToolResult;
      const decPktJson = parseToolJson<{ test_uid: string }>(decPktRes);
      assert.equal(decPktJson.test_uid, uidHex);

      // 3. check_flake_history in local mode
      const flakeRes = (await client.callTool({
        name: "check_flake_history",
        arguments: { test_uid: uidHex, days: 30 },
      })) as CallToolResult;
      const flakeJson = parseToolJson<{
        mode: string;
        local_failure_count: number;
        classification: string;
        agent_guidance: string;
      }>(flakeRes);
      assert.equal(flakeJson.mode, "local");
      assert.equal(flakeJson.local_failure_count, 1);
      assert.equal(flakeJson.classification, "local_only");
      assert.ok(flakeJson.agent_guidance.includes("SPEC_RUN_API_KEY"));

      // 4. watch_run immediate replay of existing packet
      const replayRes = (await client.callTool({
        name: "watch_run",
        arguments: { timeout_sec: 5 },
      })) as CallToolResult;
      const replayJson = parseToolJson<{
        status: string;
        replayed: boolean;
        test_uid: string;
      }>(replayRes);
      assert.equal(replayJson.status, "failure_detected");
      assert.equal(replayJson.replayed, true);
      assert.equal(replayJson.test_uid, uidHex);
    } finally {
      await client.close();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("detects newly written failure packets live via watch_run + fs.watch", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "specrun-mcp-watch-"));
    const specrunDir = path.join(tmpRoot, ".specrun");
    const packetsDir = path.join(specrunDir, "packets");
    await mkdir(packetsDir, { recursive: true });

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [CLI_ENTRY, "--local", "--dir", specrunDir],
      stderr: "pipe",
    });
    const client = new Client(
      { name: "specrun-mcp-watch-test", version: "0.1.0" },
      { capabilities: {} },
    );

    try {
      await client.connect(transport);

      const newUid = "b2c3d4e5f6010002";
      const newPacket = makeFixturePacket(
        newUid,
        "Cart > live local failure written mid-run",
      );

      // Start watching BEFORE the file exists
      const watchPromise = client.callTool({
        name: "watch_run",
        arguments: { timeout_sec: 5 },
      }) as Promise<CallToolResult>;

      await new Promise((resolve) => setTimeout(resolve, 150));
      const writeStart = Date.now();
      await writeFile(
        path.join(packetsDir, `${newUid}-attempt-1.json`),
        `${JSON.stringify(newPacket, null, 2)}\n`,
        "utf8",
      );

      const watchRes = await watchPromise;
      const elapsedMs = Date.now() - writeStart;
      assert.ok(
        elapsedMs < 1500,
        `Expected live fs.watch detection in <1500ms, took ${elapsedMs}ms`,
      );

      const watchJson = parseToolJson<{
        status: string;
        replayed: boolean;
        test_uid: string;
        packet: DiagnosticPacketV1;
      }>(watchRes);
      assert.equal(watchJson.status, "failure_detected");
      assert.equal(watchJson.replayed, false);
      assert.equal(watchJson.test_uid, newUid);
      assert.equal(watchJson.packet.test.title, newPacket.test.title);
    } finally {
      await client.close();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe("@specsrun/mcp Cloud Streaming Mode stdio -> Streamable HTTP bridge", () => {
  it("proxies tool calls transparently over stdio to a Streamable HTTP MCP server with Bearer auth", async () => {
    const expectedApiKey = "tbb_live_cloud_bridge_test_key";
    const expectedRunId = "01940000-0000-7000-8000-000000000001";
    const expectedUid = "c3d4e5f601020304";
    const seenAuthHeaders: string[] = [];

    const remoteSessions = new Map<
      string,
      { server: McpServer; transport: StreamableHTTPServerTransport }
    >();

    const buildMockRemoteServer = (): McpServer => {
      const remote = new McpServer({
        name: "mock-specrun-mcp",
        version: "0.1.0",
      });

      remote.registerTool(
        "list_recent_failures",
        { description: "mock list", inputSchema: ListRecentFailuresInputShape },
        async (args) => ({
          content: [
            {
              type: "text",
              text: JSON.stringify({
                count: 1,
                branch: args.branch ?? null,
                failures: [
                  {
                    run_id: expectedRunId,
                    test_uid: expectedUid,
                    spec_file: "e2e/checkout.spec.ts",
                    test_title: "Checkout > cloud bridged failure",
                    status: "failed",
                    attempt: 1,
                    error_category: "assertion",
                    branch: args.branch ?? "feat/cloud-bridge",
                    git_sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                    duration_ms: 4820,
                    started_at: "2026-12-16T19:30:00.000Z",
                  },
                ],
              }),
            },
          ],
        }),
      );

      remote.registerTool(
        "get_failure_packet",
        { description: "mock packet", inputSchema: GetFailurePacketInputShape },
        async (args) => ({
          content: [
            {
              type: "text",
              text: JSON.stringify({
                run_id: args.run_id,
                test_uid: args.test_uid,
                attempt: args.attempt ?? 1,
                packet: {
                  ...makeFixturePacket(
                    args.test_uid,
                    "Checkout > cloud bridged failure",
                  ),
                  artifacts: {
                    trace_url: "https://r2.specs.run/presigned/trace.zip",
                    screenshot_url: "https://r2.specs.run/presigned/failure.png",
                  },
                },
              }),
            },
          ],
        }),
      );

      remote.registerTool(
        "check_flake_history",
        { description: "mock flake", inputSchema: CheckFlakeHistoryInputShape },
        async (args) => ({
          content: [
            {
              type: "text",
              text: JSON.stringify({
                test_uid: args.test_uid,
                days: args.days ?? 30,
                total_runs: 50,
                passed_runs: 50,
                pass_rate: 1.0,
                classification: "true_regression",
              }),
            },
          ],
        }),
      );

      remote.registerTool(
        "watch_run",
        { description: "mock watch", inputSchema: WatchRunInputShape },
        async (args) => ({
          content: [
            {
              type: "text",
              text: JSON.stringify({
                status: "failure_detected",
                replayed: true,
                run_id: args.run_id ?? expectedRunId,
                test_uid: expectedUid,
                packet: makeFixturePacket(
                  expectedUid,
                  "Checkout > cloud watch_run",
                ),
              }),
            },
          ],
        }),
      );

      return remote;
    };

    const httpServer = createServer(async (req, res) => {
      if (req.url !== "/mcp") {
        res.statusCode = 404;
        res.end("Not Found");
        return;
      }

      const authHeader = req.headers.authorization;
      if (authHeader !== `Bearer ${expectedApiKey}`) {
        res.statusCode = 403;
        res.end("Forbidden");
        return;
      }
      seenAuthHeaders.push(authHeader);

      const sessionHeader = req.headers["mcp-session-id"];
      const sessionId = Array.isArray(sessionHeader)
        ? sessionHeader[0]
        : sessionHeader;

      let entry = sessionId ? remoteSessions.get(sessionId) : undefined;
      if (!entry) {
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (sid) => {
            remoteSessions.set(sid, { server: remote, transport });
          },
        });
        const remote = buildMockRemoteServer();
        await remote.connect(transport);
        entry = { server: remote, transport };
      }

      await entry.transport.handleRequest(req, res);
    });

    await new Promise<void>((resolve) => {
      httpServer.listen(0, "127.0.0.1", () => resolve());
    });
    const port = (httpServer.address() as AddressInfo).port;
    const remoteUrl = `http://127.0.0.1:${port}/mcp`;

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [CLI_ENTRY, "--url", remoteUrl],
      env: {
        ...process.env,
        SPEC_RUN_API_KEY: expectedApiKey,
      },
      stderr: "pipe",
    });
    const client = new Client(
      { name: "specrun-mcp-cloud-test", version: "0.1.0" },
      { capabilities: {} },
    );

    try {
      await client.connect(transport);

      const listRes = (await client.callTool({
        name: "list_recent_failures",
        arguments: { branch: "feat/cloud-bridge", limit: 5 },
      })) as CallToolResult;
      const listJson = parseToolJson<{
        count: number;
        failures: Array<{ run_id: string; test_uid: string }>;
      }>(listRes);
      assert.equal(listJson.count, 1);
      assert.equal(listJson.failures[0]?.run_id, expectedRunId);
      assert.equal(listJson.failures[0]?.test_uid, expectedUid);

      const pktRes = (await client.callTool({
        name: "get_failure_packet",
        arguments: { run_id: expectedRunId, test_uid: expectedUid },
      })) as CallToolResult;
      const pktJson = parseToolJson<{
        run_id: string;
        test_uid: string;
        packet: DiagnosticPacketV1;
      }>(pktRes);
      assert.equal(pktJson.run_id, expectedRunId);
      assert.equal(
        pktJson.packet.artifacts?.trace_url,
        "https://r2.specs.run/presigned/trace.zip",
      );

      const flakeRes = (await client.callTool({
        name: "check_flake_history",
        arguments: { test_uid: expectedUid, days: 30 },
      })) as CallToolResult;
      const flakeJson = parseToolJson<{ classification: string; total_runs: number }>(
        flakeRes,
      );
      assert.equal(flakeJson.classification, "true_regression");
      assert.equal(flakeJson.total_runs, 50);

      assert.ok(
        seenAuthHeaders.length >= 3,
        "Expected Bearer auth header on every bridged Streamable HTTP request",
      );
    } finally {
      await client.close();
      for (const { server, transport: t } of remoteSessions.values()) {
        await Promise.allSettled([server.close(), t.close()]);
      }
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });
});
