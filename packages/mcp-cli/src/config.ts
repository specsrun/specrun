import path from "node:path";
import { DEFAULT_CLOUD_MCP_URL } from "./schemas.js";

export type CliMode = "local" | "cloud";

export interface CliConfig {
  mode: CliMode;
  specrunDir: string;
  cloudUrl: string;
  apiKey?: string;
  showHelp: boolean;
  showVersion: boolean;
}

/**
 * Parse CLI arguments and environment variables into a resolved [`CliConfig`].
 *
 * Mode resolution:
 * - `--local` explicitly forces Free Local OSS Mode.
 * - Otherwise, if `SPEC_RUN_API_KEY` (or `--api-key`) is non-empty, runs in Cloud Streaming Mode.
 * - When no API key is set, defaults to Free Local OSS Mode reading `.specrun/`.
 */
export function parseCliArgs(
  argv: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): CliConfig {
  let forceLocal = false;
  let dirArg: string | undefined;
  let urlArg: string | undefined;
  let apiKeyArg: string | undefined;
  let showHelp = false;
  let showVersion = false;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token) continue;

    if (token === "--local") {
      forceLocal = true;
    } else if (token === "--help" || token === "-h") {
      showHelp = true;
    } else if (token === "--version" || token === "-v") {
      showVersion = true;
    } else if (token === "--dir" && argv[i + 1]) {
      dirArg = argv[i + 1];
      i += 1;
    } else if (token.startsWith("--dir=")) {
      dirArg = token.slice("--dir=".length);
    } else if (token === "--url" && argv[i + 1]) {
      urlArg = argv[i + 1];
      i += 1;
    } else if (token.startsWith("--url=")) {
      urlArg = token.slice("--url=".length);
    } else if (token === "--api-key" && argv[i + 1]) {
      apiKeyArg = argv[i + 1];
      i += 1;
    } else if (token.startsWith("--api-key=")) {
      apiKeyArg = token.slice("--api-key=".length);
    }
  }

  const rawDir = dirArg ?? env.SPECRUN_DIR ?? path.join(cwd, ".specrun");
  const specrunDir = path.resolve(cwd, rawDir);

  const rawUrl = (urlArg ?? env.SPECRUN_MCP_URL ?? DEFAULT_CLOUD_MCP_URL).trim();
  const cloudUrl = rawUrl.length > 0 ? rawUrl : DEFAULT_CLOUD_MCP_URL;

  const rawApiKey = (apiKeyArg ?? env.SPEC_RUN_API_KEY ?? "").trim();
  const apiKey = rawApiKey.length > 0 ? rawApiKey : undefined;

  const mode: CliMode = forceLocal || !apiKey ? "local" : "cloud";

  return {
    mode,
    specrunDir,
    cloudUrl,
    apiKey,
    showHelp,
    showVersion,
  };
}

export function formatCliHelp(): string {
  return [
    "@specsrun/mcp — Spec.run MCP stdio bridge (Free Local OSS Mode + Cloud Streaming Mode)",
    "",
    "Usage:",
    "  npx @specsrun/mcp [options]",
    "",
    "Options:",
    "  --local            Force Free Local OSS Mode (read .specrun/packets/*.json)",
    "  --dir <path>       Directory containing packets/ and latest-run.json (env: SPECRUN_DIR, default: ./.specrun)",
    `  --url <url>        Remote Spec.run MCP endpoint (env: SPECRUN_MCP_URL, default: ${DEFAULT_CLOUD_MCP_URL})`,
    "  --api-key <key>    Spec.run API key with specrun:mcp scope (env: SPEC_RUN_API_KEY)",
    "  -h, --help         Show this help message",
    "  -v, --version      Show version",
  ].join("\n");
}
