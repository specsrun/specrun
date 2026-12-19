import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as pkgIndex from "./index.js";
import {
  createCloudBridgeServer,
  createLocalMcpServer,
  DEFAULT_CLOUD_MCP_URL,
  findLocalPacket,
  formatCliHelp,
  MCP_CLI_NAME,
  MCP_CLI_VERSION,
  normalizeUidCandidates,
  packetsDirectory,
  parseCliArgs,
  readAllLocalPackets,
  readLatestRunSummary,
  readPacketFile,
  uidsMatch,
  watchLocalPackets,
  WatchRunInputShape,
  type DiagnosticPacketV1,
  type LocalLatestRunSummary,
} from "./index.js";

const execFileAsync = promisify(execFile);
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI_ENTRY = path.join(THIS_DIR, "cli.js");

function makePacket(
  uid: string,
  overrides: {
    attempt?: number;
    title?: string;
    category?: DiagnosticPacketV1["error"]["category"];
    fingerprint?: string;
  } = {},
): DiagnosticPacketV1 {
  return {
    v: 1,
    test: {
      uid,
      file: "e2e/auth.spec.ts",
      line: 18,
      title: overrides.title ?? "Auth > logs in",
      attempt: overrides.attempt ?? 1,
      duration_ms: 1200,
      status: "failed",
    },
    error: {
      category: overrides.category ?? "assertion",
      fingerprint: overrides.fingerprint ?? "abcd1234abcd1234",
      message: "expect(locator).toBeVisible() failed",
      stack_top: ["e2e/auth.spec.ts:18:10"],
    },
    context: {
      page_url: "https://app.example.com/login",
      console_errors: [],
      failed_requests: [],
    },
  };
}

function parseToolText<T>(result: CallToolResult): T {
  const block = result.content.find(
    (item): item is { type: "text"; text: string } => item.type === "text",
  );
  assert.ok(block, "expected text block");
  return JSON.parse(block.text) as T;
}

describe("@specsrun/mcp barrel exports & config edge cases", () => {
  it("re-exports all public APIs from index.ts", () => {
    assert.equal(typeof pkgIndex.createCloudBridgeServer, "function");
    assert.equal(typeof pkgIndex.createLocalMcpServer, "function");
    assert.equal(typeof pkgIndex.parseCliArgs, "function");
    assert.equal(typeof pkgIndex.formatCliHelp, "function");
    assert.equal(typeof pkgIndex.watchLocalPackets, "function");
    assert.equal(typeof pkgIndex.findLocalPacket, "function");
    assert.equal(pkgIndex.MCP_CLI_NAME, MCP_CLI_NAME);
  });

  it("parses all CLI flag forms, equals syntax, env fallbacks, and whitespace values", () => {
    const equalsCfg = parseCliArgs(
      [
        "",
        "--dir=/tmp/specrun-eq",
        "--url=https://custom.specs.run/mcp",
        "--api-key=tbb_live_eq_key",
        "--help",
        "--version",
      ],
      {},
      "/workspace",
    );
    assert.equal(equalsCfg.mode, "cloud");
    assert.equal(equalsCfg.specrunDir, path.resolve("/workspace", "/tmp/specrun-eq"));
    assert.equal(equalsCfg.cloudUrl, "https://custom.specs.run/mcp");
    assert.equal(equalsCfg.apiKey, "tbb_live_eq_key");
    assert.equal(equalsCfg.showHelp, true);
    assert.equal(equalsCfg.showVersion, true);

    const shortFlags = parseCliArgs(
      ["-h", "-v", "--api-key", "tbb_live_space_key", "--url", "   "],
      { SPECRUN_DIR: "rel-specrun" },
      "/workspace",
    );
    assert.equal(shortFlags.showHelp, true);
    assert.equal(shortFlags.showVersion, true);
    assert.equal(shortFlags.mode, "cloud");
    assert.equal(shortFlags.apiKey, "tbb_live_space_key");
    assert.equal(shortFlags.cloudUrl, DEFAULT_CLOUD_MCP_URL);
    assert.equal(shortFlags.specrunDir, path.resolve("/workspace", "rel-specrun"));

    const blankKey = parseCliArgs([], { SPEC_RUN_API_KEY: "   " }, "/workspace");
    assert.equal(blankKey.mode, "local");
    assert.equal(blankKey.apiKey, undefined);

    const help = formatCliHelp();
    assert.ok(help.includes("@specsrun/mcp"));
    assert.ok(help.includes("--local"));
    assert.ok(help.includes("--api-key"));
    assert.ok(help.includes(DEFAULT_CLOUD_MCP_URL));
  });
});

describe("@specsrun/mcp CLI entry point (--help, --version, fatal errors, signals)", () => {
  it("prints help text for --help and exits 0", async () => {
    const { stdout } = await execFileAsync(process.execPath, [CLI_ENTRY, "--help"]);
    assert.ok(stdout.includes("Usage:"));
    assert.ok(stdout.includes("SPEC_RUN_API_KEY"));
  });

  it("prints version string for --version and exits 0", async () => {
    const { stdout } = await execFileAsync(process.execPath, [CLI_ENTRY, "-v"]);
    assert.equal(stdout.trim(), `${MCP_CLI_NAME} ${MCP_CLI_VERSION}`);
  });

  it("exits non-zero with fatal error message when cloud endpoint is unreachable", async () => {
    await assert.rejects(
      execFileAsync(process.execPath, [
        CLI_ENTRY,
        "--url",
        "http://127.0.0.1:1/unreachable-mcp",
        "--api-key",
        "tbb_live_unreachable",
      ]),
      (err: unknown) => {
        const execErr = err as { code?: number; stderr?: string };
        assert.equal(execErr.code, 1);
        assert.ok(execErr.stderr?.includes("[specrun-mcp] fatal error:"));
        return true;
      },
    );
  });

  it("shuts down cleanly on SIGTERM in local mode", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "specrun-mcp-sig-"));
    try {
      const child = spawn(process.execPath, [CLI_ENTRY, "--local", "--dir", tmpRoot], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      await new Promise<void>((resolve, reject) => {
        let stderr = "";
        child.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
          if (stderr.includes("starting Free Local OSS Mode")) {
            setTimeout(() => child.kill("SIGTERM"), 50);
          }
        });
        child.once("error", reject);
        child.once("exit", (code) => {
          assert.equal(code, 0);
          resolve();
        });
      });
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe("@specsrun/mcp local-store unit & edge cases", () => {
  it("normalizes hex, 0x-prefixed hex, leading zeros, decimal, empty, and >u64 strings", () => {
    assert.equal(normalizeUidCandidates("   ").size, 0);
    assert.equal(uidsMatch("", "abc"), false);
    assert.equal(uidsMatch("deadbeef", "cafebabe"), false);

    const zeroHex = normalizeUidCandidates("0x0000");
    assert.ok(zeroHex.has("0"));
    assert.ok(zeroHex.has("0000000000000000"));
    assert.equal(uidsMatch("0x0", "0"), true);

    const hexUid = "00000000000000ff";
    assert.equal(uidsMatch(hexUid, "255"), true);
    assert.equal(uidsMatch("0xFF", "255"), true);

    // > u64 max decimal should not throw and should still keep trimmed string
    const hugeDec = "99999999999999999999999999999";
    const hugeSet = normalizeUidCandidates(hugeDec);
    assert.ok(hugeSet.has(hugeDec));
    assert.equal(uidsMatch(hugeDec, "255"), false);

    // Non-hex non-decimal string
    const custom = normalizeUidCandidates("not-a-hex-uid");
    assert.ok(custom.has("not-a-hex-uid"));
  });

  it("handles missing dirs, corrupt JSON, invalid schemas, tie-breaking sort, and attempt filtering", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "specrun-store-edge-"));
    try {
      // Missing dir & missing summary
      assert.equal(await readLatestRunSummary(tmpRoot), undefined);
      assert.deepEqual(await readAllLocalPackets(tmpRoot), []);
      assert.equal(await findLocalPacket(tmpRoot, "deadbeef"), undefined);
      assert.equal(await readPacketFile(path.join(tmpRoot, "missing.json")), undefined);

      // Corrupt latest-run.json and schema-invalid latest-run.json
      await writeFile(path.join(tmpRoot, "latest-run.json"), "{invalid-json", "utf8");
      assert.equal(await readLatestRunSummary(tmpRoot), undefined);

      await writeFile(
        path.join(tmpRoot, "latest-run.json"),
        JSON.stringify({ v: 99, wrong: true }),
        "utf8",
      );
      assert.equal(await readLatestRunSummary(tmpRoot), undefined);

      // Packets dir with non-json, corrupt json, schema-invalid json, and multiple attempts
      const dir = packetsDirectory(tmpRoot);
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "README.txt"), "ignore me", "utf8");
      await writeFile(path.join(dir, "broken.json"), "{bad", "utf8");
      await writeFile(
        path.join(dir, "bad-schema.json"),
        JSON.stringify({ v: 2, nope: true }),
        "utf8",
      );

      const uid = "000000000000cafe";
      const f1 = path.join(dir, `${uid}-a1.json`);
      const f2 = path.join(dir, `${uid}-a2.json`);
      const f3 = path.join(dir, `${uid}-a2-newer.json`);
      await writeFile(f1, JSON.stringify(makePacket(uid, { attempt: 1 })), "utf8");
      await writeFile(f2, JSON.stringify(makePacket(uid, { attempt: 2, title: "attempt 2 old" })), "utf8");
      await writeFile(f3, JSON.stringify(makePacket(uid, { attempt: 2, title: "attempt 2 new" })), "utf8");

      // Set identical mtimes on f1 and f2 to exercise attempt tie-breaker in readAllLocalPackets,
      // and newer mtime on f3 to exercise mtime tie-breaker in findLocalPacket.
      const tOld = new Date("2026-01-01T00:00:00.000Z");
      const tNew = new Date("2026-01-01T00:01:00.000Z");
      await utimes(f1, tOld, tOld);
      await utimes(f2, tOld, tOld);
      await utimes(f3, tNew, tNew);

      const all = await readAllLocalPackets(tmpRoot);
      assert.equal(all.length, 3);
      assert.equal(all[0]?.filename, `${uid}-a2-newer.json`);
      assert.equal(all[1]?.packet.test.attempt, 2);
      assert.equal(all[2]?.packet.test.attempt, 1);

      // findLocalPacket without attempt picks highest attempt, then newest mtime
      const best = await findLocalPacket(tmpRoot, uid);
      assert.equal(best?.filename, `${uid}-a2-newer.json`);

      // findLocalPacket with specific attempt filters accurately
      const a1 = await findLocalPacket(tmpRoot, uid, 1);
      assert.equal(a1?.packet.test.attempt, 1);
      assert.equal(await findLocalPacket(tmpRoot, uid, 9), undefined);
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("watchLocalPackets returns timeout when no packets arrive and passed when latest-run passed", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "specrun-watch-timeout-"));
    try {
      // Directory doesn't exist yet — watchLocalPackets creates it and times out after 1s
      const timeoutRes = await watchLocalPackets(tmpRoot, { timeoutSec: 1 });
      assert.equal(timeoutRes.status, "timeout");
      assert.equal(timeoutRes.mode, "local");
      assert.equal(timeoutRes.timeout_sec, 1);
      assert.ok(timeoutRes.message?.includes("No local failure packets detected"));

      // Write a passing latest-run.json -> timeout resolves as status: "passed"
      const passedSummary: LocalLatestRunSummary = {
        v: 1,
        mode: "local",
        status: "passed",
        started_at: "2026-12-16T20:00:00.000Z",
        finished_at: "2026-12-16T20:00:03.000Z",
        duration_ms: 3000,
        ci: { branch: "main", ci_provider: "local" },
        totals: { total_tests: 4, passed: 4, failed: 0, flaky: 0, skipped: 0 },
        failures: [],
      };
      await writeFile(
        path.join(tmpRoot, "latest-run.json"),
        JSON.stringify(passedSummary),
        "utf8",
      );

      const passedRes = await watchLocalPackets(tmpRoot, { timeoutSec: 1 });
      assert.equal(passedRes.status, "passed");
      assert.equal(passedRes.run_id, "local:2026-12-16T20:00:00.000Z");
      assert.equal(passedRes.summary?.totals.passed, 4);
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("watchLocalPackets respects branch filtering during live writes and fallback scan", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "specrun-watch-branch-"));
    const packetsDir = packetsDirectory(tmpRoot);
    await mkdir(packetsDir, { recursive: true });
    try {
      const uid = "000000000000beef";
      // Existing packet on branch "other-branch" should NOT be replayed when watching "target-branch"
      await writeFile(
        path.join(packetsDir, `${uid}-1.json`),
        JSON.stringify(makePacket(uid)),
        "utf8",
      );
      const otherSummary: LocalLatestRunSummary = {
        v: 1,
        mode: "local",
        status: "failed",
        started_at: "2026-12-16T21:00:00.000Z",
        finished_at: "2026-12-16T21:00:05.000Z",
        duration_ms: 5000,
        ci: { branch: "other-branch", ci_provider: "local" },
        totals: { total_tests: 1, passed: 0, failed: 1, flaky: 0, skipped: 0 },
        failures: [],
      };
      await writeFile(
        path.join(tmpRoot, "latest-run.json"),
        JSON.stringify(otherSummary),
        "utf8",
      );

      const watchPromise = watchLocalPackets(tmpRoot, {
        timeoutSec: 3,
        branch: "target-branch",
      });

      // Switch latest-run.json to target-branch after a brief delay; poll fallback should pick up packet
      await new Promise((r) => setTimeout(r, 150));
      const targetSummary: LocalLatestRunSummary = {
        ...otherSummary,
        started_at: "2026-12-16T21:01:00.000Z",
        ci: { branch: "target-branch", ci_provider: "local" },
      };
      await writeFile(
        path.join(tmpRoot, "latest-run.json"),
        JSON.stringify(targetSummary),
        "utf8",
      );

      const res = await watchPromise;
      assert.equal(res.status, "failure_detected");
      assert.equal(res.replayed, false);
      assert.equal(res.branch, "target-branch");
      assert.equal(res.run_id, "local:2026-12-16T21:01:00.000Z");
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe("@specsrun/mcp local-server error & empty paths", () => {
  it("handles missing failure packet, zero flake matches, and empty/filtered list_recent_failures", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "specrun-local-srv-"));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createLocalMcpServer(tmpRoot);
    const client = new Client({ name: "local-edge-test", version: "0.1.0" }, { capabilities: {} });

    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);

      // get_failure_packet not found -> isError: true
      const missingPkt = (await client.callTool({
        name: "get_failure_packet",
        arguments: { run_id: "local", test_uid: "nonexistent0001" },
      })) as CallToolResult;
      assert.equal(missingPkt.isError, true);
      const errBody = parseToolText<{ error: string }>(missingPkt);
      assert.ok(errBody.error.includes("No local failure packet found"));

      // check_flake_history with 0 matches
      const noFlake = (await client.callTool({
        name: "check_flake_history",
        arguments: { test_uid: "nonexistent0001" },
      })) as CallToolResult;
      const flakeBody = parseToolText<{
        local_failure_count: number;
        spec_file?: string;
        agent_guidance: string;
      }>(noFlake);
      assert.equal(flakeBody.local_failure_count, 0);
      assert.equal(flakeBody.spec_file, undefined);
      assert.ok(flakeBody.agent_guidance.includes("No local failure packets recorded"));

      // list_recent_failures with no latest-run.json and non-matching branch
      const dir = packetsDirectory(tmpRoot);
      await mkdir(dir, { recursive: true });
      await writeFile(
        path.join(dir, "pkt1.json"),
        JSON.stringify(makePacket("1111222233334444")),
        "utf8",
      );

      const defaultList = (await client.callTool({
        name: "list_recent_failures",
        arguments: {},
      })) as CallToolResult;
      const defaultBody = parseToolText<{
        count: number;
        failures: Array<{ run_id: string; branch: string; git_sha: string }>;
      }>(defaultList);
      assert.equal(defaultBody.count, 1);
      assert.equal(defaultBody.failures[0]?.run_id, "local");
      assert.equal(defaultBody.failures[0]?.branch, "local");
      assert.equal(defaultBody.failures[0]?.git_sha, "");

      const filteredEmpty = (await client.callTool({
        name: "list_recent_failures",
        arguments: { branch: "does-not-match" },
      })) as CallToolResult;
      const filteredBody = parseToolText<{ count: number; branch: string }>(filteredEmpty);
      assert.equal(filteredBody.count, 0);
      assert.equal(filteredBody.branch, "does-not-match");

      // get_failure_packet with invalid empty run_id fails input validation
      const badRunId = (await client.callTool({
        name: "get_failure_packet",
        arguments: { run_id: "", test_uid: "1111222233334444" },
      })) as CallToolResult;
      assert.equal(badRunId.isError, true);

      // get_failure_packet without latest-run.json uses explicit run_id
      const foundNoSummary = (await client.callTool({
        name: "get_failure_packet",
        arguments: { run_id: "explicit-run", test_uid: "1111222233334444" },
      })) as CallToolResult;
      const foundBody = parseToolText<{ run_id: string }>(foundNoSummary);
      assert.equal(foundBody.run_id, "explicit-run");
    } finally {
      await client.close();
      await server.close();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe("@specsrun/mcp cloud-bridge watch_run & error handling", () => {
  it("forwards watch_run tool calls and closes cleanly", async () => {
    const apiKey = "tbb_live_watch_bridge";
    const remoteSessions = new Map<
      string,
      { server: McpServer; transport: StreamableHTTPServerTransport }
    >();

    const httpServer = createServer(async (req, res) => {
      if (req.headers.authorization !== `Bearer ${apiKey}`) {
        res.statusCode = 403;
        res.end("Forbidden");
        return;
      }
      const sidHeader = req.headers["mcp-session-id"];
      const sid = Array.isArray(sidHeader) ? sidHeader[0] : sidHeader;
      let entry = sid ? remoteSessions.get(sid) : undefined;
      if (!entry) {
        const remote = new McpServer({ name: "mock-remote", version: "0.1.0" });
        remote.registerTool(
          "watch_run",
          { description: "mock watch", inputSchema: WatchRunInputShape },
          async (args) => ({
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  status: "passed",
                  run_id: args.run_id ?? "run-123",
                  branch: args.branch ?? "main",
                }),
              },
            ],
          }),
        );
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (id) => {
            remoteSessions.set(id, { server: remote, transport });
          },
        });
        await remote.connect(transport);
        entry = { server: remote, transport };
      }
      await entry.transport.handleRequest(req, res);
    });

    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
    const port = (httpServer.address() as AddressInfo).port;
    const url = `http://127.0.0.1:${port}/mcp`;

    const bridge = await createCloudBridgeServer({ url, apiKey });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const localClient = new Client(
      { name: "bridge-watch-client", version: "0.1.0" },
      { capabilities: {} },
    );

    try {
      await bridge.server.connect(serverTransport);
      await localClient.connect(clientTransport);

      const res = (await localClient.callTool({
        name: "watch_run",
        arguments: { run_id: "run-999", branch: "feat/test", timeout_sec: 10 },
      })) as CallToolResult;
      const body = parseToolText<{ status: string; run_id: string; branch: string }>(res);
      assert.equal(body.status, "passed");
      assert.equal(body.run_id, "run-999");
      assert.equal(body.branch, "feat/test");
    } finally {
      await localClient.close();
      await bridge.close();
      for (const { server, transport } of remoteSessions.values()) {
        await Promise.allSettled([server.close(), transport.close()]);
      }
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });
});
