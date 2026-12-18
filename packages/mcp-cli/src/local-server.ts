import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  findLocalPacket,
  readAllLocalPackets,
  readLatestRunSummary,
  uidsMatch,
  watchLocalPackets,
} from "./local-store.js";
import {
  CheckFlakeHistoryInputShape,
  GetFailurePacketInputShape,
  ListRecentFailuresInputShape,
  MCP_CLI_NAME,
  MCP_CLI_VERSION,
  WatchRunInputShape,
} from "./schemas.js";

function jsonResult(payload: unknown): CallToolResult {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

function errorResult(message: string): CallToolResult {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify({ error: message }, null, 2),
      },
    ],
  };
}

/**
 * Create an official `@modelcontextprotocol/sdk` `McpServer` operating in **Free Local OSS Mode**.
 *
 * Reads `.specrun/packets/*.json` and `.specrun/latest-run.json` produced by `@specsrun/reporter`
 * with zero network calls or API key required.
 */
export function createLocalMcpServer(specrunDir: string): McpServer {
  const server = new McpServer(
    {
      name: `${MCP_CLI_NAME} (local)`,
      version: MCP_CLI_VERSION,
    },
    {
      instructions:
        "Spec.run Free Local OSS Mode MCP server reading redacted ~900-token diagnostic packets from local .specrun/packets/*.json. Set SPEC_RUN_API_KEY to enable Cloud Streaming Mode (live mid-CI NATS replay + 30-day ClickHouse flake history).",
    },
  );

  server.registerTool(
    "watch_run",
    {
      description:
        "Watch local .specrun/packets/ for Playwright failure packets (replays existing local failure packets immediately, or awaits newly written packets via fs.watch).",
      inputSchema: WatchRunInputShape,
    },
    async (args) => {
      const timeoutSec = Math.min(Math.max(args.timeout_sec ?? 300, 1), 600);
      const result = await watchLocalPackets(specrunDir, {
        timeoutSec,
        branch: args.branch,
      });
      return jsonResult(result);
    },
  );

  server.registerTool(
    "get_failure_packet",
    {
      description:
        "Read the ~900-token redacted DiagnosticPacket v1 for a local failing test from .specrun/packets/*.json.",
      inputSchema: GetFailurePacketInputShape,
    },
    async (args) => {
      const record = await findLocalPacket(specrunDir, args.test_uid, args.attempt);
      if (!record) {
        return errorResult(
          `No local failure packet found for test_uid=${args.test_uid} in ${specrunDir}/packets`,
        );
      }

      const summary = await readLatestRunSummary(specrunDir);
      const runId = args.run_id || (summary?.started_at ? `local:${summary.started_at}` : "local");

      return jsonResult({
        mode: "local",
        run_id: runId,
        test_uid: record.packet.test.uid,
        attempt: record.packet.test.attempt,
        packet_file: record.filename,
        packet: record.packet,
      });
    },
  );

  server.registerTool(
    "check_flake_history",
    {
      description:
        "Inspect local failure occurrences for a test_uid and provide guidance for enabling 30-day ClickHouse flake history via Spec.run Cloud Mode.",
      inputSchema: CheckFlakeHistoryInputShape,
    },
    async (args) => {
      const days = Math.min(Math.max(args.days ?? 30, 1), 365);
      const allPackets = await readAllLocalPackets(specrunDir);
      const matching = allPackets.filter((rec) =>
        uidsMatch(rec.packet.test.uid, args.test_uid),
      );
      const latest = matching[0];
      const fingerprints = Array.from(
        new Set(matching.map((rec) => rec.packet.error.fingerprint)),
      );
      const categories = Array.from(
        new Set(matching.map((rec) => rec.packet.error.category)),
      );

      return jsonResult({
        mode: "local",
        test_uid: latest?.packet.test.uid ?? args.test_uid,
        ...(latest ? { spec_file: latest.packet.test.file, test_title: latest.packet.test.title } : {}),
        days,
        local_failure_count: matching.length,
        recent_error_fingerprints: fingerprints,
        error_categories: categories,
        classification: "local_only",
        agent_guidance:
          matching.length > 0
            ? `Observed ${matching.length} local failure packet(s) in ${specrunDir}/packets. Running in Free Local OSS Mode — 30-day main-branch pass rate and deterministic flake-vs-regression verdicts require Spec.run Cloud Mode (set SPEC_RUN_API_KEY).`
            : `No local failure packets recorded for test_uid=${args.test_uid} in ${specrunDir}/packets. Set SPEC_RUN_API_KEY to query 30-day main-branch ClickHouse flake history.`,
      });
    },
  );

  server.registerTool(
    "list_recent_failures",
    {
      description:
        "List recent local failing/flaky tests from .specrun/packets/*.json and .specrun/latest-run.json.",
      inputSchema: ListRecentFailuresInputShape,
    },
    async (args) => {
      const limit = Math.min(Math.max(args.limit ?? 20, 1), 100);
      const [summary, packets] = await Promise.all([
        readLatestRunSummary(specrunDir),
        readAllLocalPackets(specrunDir),
      ]);

      const runId = summary?.started_at ? `local:${summary.started_at}` : "local";
      const branch = summary?.ci?.branch ?? "local";
      const gitSha = summary?.ci?.git_sha ?? "";

      const filtered = packets
        .filter(() => !args.branch || branch === args.branch)
        .slice(0, limit)
        .map((rec) => ({
          run_id: runId,
          test_uid: rec.packet.test.uid,
          spec_file: rec.packet.test.file,
          test_title: rec.packet.test.title,
          status: rec.packet.test.status,
          attempt: rec.packet.test.attempt,
          error_category: rec.packet.error.category,
          branch,
          git_sha: gitSha,
          duration_ms: rec.packet.test.duration_ms,
          started_at: new Date(rec.mtimeMs).toISOString(),
        }));

      return jsonResult({
        mode: "local",
        count: filtered.length,
        ...(args.branch ? { branch: args.branch } : {}),
        failures: filtered,
      });
    },
  );

  return server;
}
