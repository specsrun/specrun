/** Layer 4 (OSS Wedge): Zero-install npx @specsrun/mcp stdio bridge for local and cloud modes. */

export {
  createCloudBridgeServer,
  type CloudBridgeHandle,
} from "./cloud-bridge.js";
export {
  formatCliHelp,
  parseCliArgs,
  type CliConfig,
  type CliMode,
} from "./config.js";
export { createLocalMcpServer } from "./local-server.js";
export {
  findLocalPacket,
  normalizeUidCandidates,
  packetsDirectory,
  readAllLocalPackets,
  readLatestRunSummary,
  readPacketFile,
  uidsMatch,
  watchLocalPackets,
  type LocalPacketRecord,
  type LocalWatchResult,
} from "./local-store.js";
export {
  CheckFlakeHistoryInputSchema,
  CheckFlakeHistoryInputShape,
  DEFAULT_CLOUD_MCP_URL,
  DiagnosticPacketV1Schema,
  GetFailurePacketInputSchema,
  GetFailurePacketInputShape,
  ListRecentFailuresInputSchema,
  ListRecentFailuresInputShape,
  LocalLatestRunSummarySchema,
  MCP_CLI_NAME,
  MCP_CLI_VERSION,
  WatchRunInputSchema,
  WatchRunInputShape,
  type CheckFlakeHistoryInput,
  type DiagnosticPacketV1,
  type GetFailurePacketInput,
  type ListRecentFailuresInput,
  type LocalLatestRunSummary,
  type WatchRunInput,
} from "./schemas.js";
