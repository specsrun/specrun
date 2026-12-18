#!/usr/bin/env node

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createCloudBridgeServer } from "./cloud-bridge.js";
import { formatCliHelp, parseCliArgs } from "./config.js";
import { createLocalMcpServer } from "./local-server.js";
import { MCP_CLI_NAME, MCP_CLI_VERSION } from "./schemas.js";

async function main(): Promise<void> {
  const config = parseCliArgs(process.argv.slice(2), process.env, process.cwd());

  if (config.showHelp) {
    process.stdout.write(`${formatCliHelp()}\n`);
    return;
  }

  if (config.showVersion) {
    process.stdout.write(`${MCP_CLI_NAME} ${MCP_CLI_VERSION}\n`);
    return;
  }

  const stdioTransport = new StdioServerTransport();

  if (config.mode === "cloud" && config.apiKey) {
    process.stderr.write(
      `[specrun-mcp] starting Cloud Streaming Mode -> ${config.cloudUrl}\n`,
    );
    const bridge = await createCloudBridgeServer({
      url: config.cloudUrl,
      apiKey: config.apiKey,
    });

    const shutdown = (): void => {
      void bridge.close().finally(() => process.exit(0));
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);

    await bridge.server.connect(stdioTransport);
    return;
  }

  process.stderr.write(
    `[specrun-mcp] starting Free Local OSS Mode (dir: ${config.specrunDir})\n`,
  );
  const localServer = createLocalMcpServer(config.specrunDir);

  const shutdown = (): void => {
    void localServer.close().finally(() => process.exit(0));
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  await localServer.connect(stdioTransport);
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.stack ?? err.message : String(err);
  process.stderr.write(`[specrun-mcp] fatal error: ${message}\n`);
  process.exit(1);
});
