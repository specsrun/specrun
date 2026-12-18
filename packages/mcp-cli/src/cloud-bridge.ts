import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  CheckFlakeHistoryInputShape,
  GetFailurePacketInputShape,
  ListRecentFailuresInputShape,
  MCP_CLI_NAME,
  MCP_CLI_VERSION,
  WatchRunInputShape,
} from "./schemas.js";

export interface CloudBridgeHandle {
  server: McpServer;
  remoteClient: Client;
  remoteTransport: StreamableHTTPClientTransport;
  close: () => Promise<void>;
}

/**
 * Connect an official `@modelcontextprotocol/sdk` `Client` to a remote Spec.run Streamable HTTP
 * MCP server (`specrun-mcp`) with `Authorization: Bearer <apiKey>` and expose all 4 surgical
 * tools transparently on a local stdio-ready `McpServer`.
 */
export async function createCloudBridgeServer(options: {
  url: string;
  apiKey: string;
}): Promise<CloudBridgeHandle> {
  const remoteClient = new Client(
    {
      name: `${MCP_CLI_NAME}-bridge`,
      version: MCP_CLI_VERSION,
    },
    {
      capabilities: {},
    },
  );

  const remoteTransport = new StreamableHTTPClientTransport(new URL(options.url), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${options.apiKey}`,
      },
    },
  });

  await remoteClient.connect(remoteTransport);

  const server = new McpServer(
    {
      name: `${MCP_CLI_NAME} (cloud)`,
      version: MCP_CLI_VERSION,
    },
    {
      instructions:
        "Spec.run Cloud Streaming Mode MCP stdio bridge connected to hosted specrun-mcp (live mid-CI NATS JetStream replay + ClickHouse 30d flake history + presigned R2 trace/screenshot URLs).",
    },
  );

  const forwardTool = async (
    name: string,
    args: Record<string, unknown>,
  ): Promise<CallToolResult> => {
    const cleanedArgs = Object.fromEntries(
      Object.entries(args).filter(([, v]) => v !== undefined),
    );
    const result = await remoteClient.callTool({
      name,
      arguments: cleanedArgs,
    });
    return result as CallToolResult;
  };

  server.registerTool(
    "watch_run",
    {
      description:
        "Stream or await the first failure packet mid-CI-run via NATS JetStream (replaying any earlier failures in the same run immediately).",
      inputSchema: WatchRunInputShape,
    },
    async (args) => forwardTool("watch_run", args),
  );

  server.registerTool(
    "get_failure_packet",
    {
      description:
        "Fetch the stored ~900-token redacted DiagnosticPacket v1 for a specific (run_id, test_uid) with fresh presigned R2 trace/screenshot URLs.",
      inputSchema: GetFailurePacketInputShape,
    },
    async (args) => forwardTool("get_failure_packet", args),
  );

  server.registerTool(
    "check_flake_history",
    {
      description:
        "Query ClickHouse 30-day main/master history for a test_uid and return pass rate, recent error fingerprints, last green SHA, and deterministic classification.",
      inputSchema: CheckFlakeHistoryInputShape,
    },
    async (args) => forwardTool("check_flake_history", args),
  );

  server.registerTool(
    "list_recent_failures",
    {
      description:
        "List the latest failing and flaky test executions for the authenticated project.",
      inputSchema: ListRecentFailuresInputShape,
    },
    async (args) => forwardTool("list_recent_failures", args),
  );

  const close = async (): Promise<void> => {
    await Promise.allSettled([server.close(), remoteClient.close()]);
  };

  return { server, remoteClient, remoteTransport, close };
}
