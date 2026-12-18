import { watch as fsWatch, type FSWatcher } from "node:fs";
import { mkdir, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import {
  DiagnosticPacketV1Schema,
  LocalLatestRunSummarySchema,
  type DiagnosticPacketV1,
  type LocalLatestRunSummary,
} from "./schemas.js";

export interface LocalPacketRecord {
  filename: string;
  filePath: string;
  mtimeMs: number;
  packet: DiagnosticPacketV1;
}

/**
 * Normalize a `test_uid` (hex, `0x`-prefixed hex, or unsigned 64-bit decimal) into a set of
 * comparable lowercase canonical forms so hex and decimal queries match losslessly.
 */
export function normalizeUidCandidates(raw: string): Set<string> {
  const trimmed = raw.trim().toLowerCase();
  const candidates = new Set<string>();
  if (!trimmed) return candidates;

  candidates.add(trimmed);
  const withoutPrefix = trimmed.startsWith("0x") ? trimmed.slice(2) : trimmed;
  if (withoutPrefix) {
    candidates.add(withoutPrefix);
    candidates.add(withoutPrefix.replace(/^0+/, "") || "0");
    if (/^[0-9a-f]{1,16}$/.test(withoutPrefix)) {
      candidates.add(withoutPrefix.padStart(16, "0"));
      try {
        candidates.add(BigInt(`0x${withoutPrefix}`).toString(10));
      } catch {
        // ignore overflow
      }
    }
  }

  if (/^\d+$/.test(trimmed)) {
    try {
      const asBigInt = BigInt(trimmed);
      if (asBigInt >= 0n && asBigInt <= 0xffff_ffff_ffff_ffffn) {
        const hex = asBigInt.toString(16);
        candidates.add(hex);
        candidates.add(hex.padStart(16, "0"));
      }
    } catch {
      // ignore overflow
    }
  }

  return candidates;
}

export function uidsMatch(a: string, b: string): boolean {
  const setA = normalizeUidCandidates(a);
  const setB = normalizeUidCandidates(b);
  for (const val of setA) {
    if (setB.has(val)) return true;
  }
  return false;
}

export function packetsDirectory(specrunDir: string): string {
  return path.join(specrunDir, "packets");
}

export async function readLatestRunSummary(
  specrunDir: string,
): Promise<LocalLatestRunSummary | undefined> {
  const summaryPath = path.join(specrunDir, "latest-run.json");
  try {
    const raw = await readFile(summaryPath, "utf8");
    const parsed = LocalLatestRunSummarySchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export async function readPacketFile(
  filePath: string,
): Promise<LocalPacketRecord | undefined> {
  try {
    const [raw, info] = await Promise.all([readFile(filePath, "utf8"), stat(filePath)]);
    const parsed = DiagnosticPacketV1Schema.safeParse(JSON.parse(raw));
    if (!parsed.success) return undefined;
    return {
      filename: path.basename(filePath),
      filePath,
      mtimeMs: info.mtimeMs,
      packet: parsed.data,
    };
  } catch {
    return undefined;
  }
}

/** Read and parse all valid `.specrun/packets/*.json` diagnostic packets sorted newest-first. */
export async function readAllLocalPackets(
  specrunDir: string,
): Promise<LocalPacketRecord[]> {
  const dir = packetsDirectory(specrunDir);
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return [];
  }

  const jsonFiles = entries
    .filter((name) => name.endsWith(".json"))
    .map((name) => path.join(dir, name));

  const records = await Promise.all(jsonFiles.map((file) => readPacketFile(file)));
  return records
    .filter((rec): rec is LocalPacketRecord => rec !== undefined)
    .sort((a, b) => {
      if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
      return b.packet.test.attempt - a.packet.test.attempt;
    });
}

export async function findLocalPacket(
  specrunDir: string,
  testUid: string,
  attempt?: number,
): Promise<LocalPacketRecord | undefined> {
  const all = await readAllLocalPackets(specrunDir);
  const matching = all.filter((rec) => {
    if (!uidsMatch(rec.packet.test.uid, testUid)) return false;
    if (attempt !== undefined && rec.packet.test.attempt !== attempt) return false;
    return true;
  });

  if (matching.length === 0) return undefined;
  matching.sort((a, b) => {
    if (b.packet.test.attempt !== a.packet.test.attempt) {
      return b.packet.test.attempt - a.packet.test.attempt;
    }
    return b.mtimeMs - a.mtimeMs;
  });
  return matching[0];
}

export interface LocalWatchResult {
  status: "failure_detected" | "passed" | "timeout";
  mode: "local";
  replayed?: boolean;
  run_id: string;
  test_uid?: string;
  attempt?: number;
  branch?: string;
  packet?: DiagnosticPacketV1;
  summary?: LocalLatestRunSummary;
  timeout_sec?: number;
  message?: string;
}

/**
 * Watch `.specrun/packets/` for a failure packet:
 * - If a failure packet already exists on disk, replays it immediately (`replayed: true`).
 * - Otherwise watches `.specrun/packets/` via `fs.watch` (with a lightweight poll fallback for
 *   cross-platform rename reliability) until a new failure packet is written (`replayed: false`)
 *   or `timeoutSec` elapses.
 */
export async function watchLocalPackets(
  specrunDir: string,
  options: { timeoutSec: number; branch?: string },
): Promise<LocalWatchResult> {
  const summary = await readLatestRunSummary(specrunDir);
  const runId = summary?.started_at ? `local:${summary.started_at}` : "local";
  const summaryBranch = summary?.ci?.branch;

  // 1. Replay existing packet immediately if present and matching optional branch filter.
  const existing = await readAllLocalPackets(specrunDir);
  if (
    existing.length > 0 &&
    (!options.branch || !summaryBranch || summaryBranch === options.branch)
  ) {
    const first = existing[0]!;
    return {
      status: "failure_detected",
      mode: "local",
      replayed: true,
      run_id: runId,
      test_uid: first.packet.test.uid,
      attempt: first.packet.test.attempt,
      ...(summaryBranch ? { branch: summaryBranch } : {}),
      packet: first.packet,
    };
  }

  // 2. Ensure packets directory exists and watch via fs.watch for newly written packets.
  const dir = packetsDirectory(specrunDir);
  await mkdir(dir, { recursive: true });

  const timeoutMs = Math.max(1, options.timeoutSec) * 1000;

  return new Promise<LocalWatchResult>((resolve) => {
    let settled = false;
    let watcher: FSWatcher | undefined;
    let pollInterval: ReturnType<typeof setInterval> | undefined;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

    const finish = (result: LocalWatchResult): void => {
      if (settled) return;
      settled = true;
      watcher?.close();
      if (pollInterval) clearInterval(pollInterval);
      if (timeoutHandle) clearTimeout(timeoutHandle);
      resolve(result);
    };

    const inspectFile = async (filename?: string): Promise<void> => {
      if (settled) return;
      if (filename && filename.endsWith(".json")) {
        const rec = await readPacketFile(path.join(dir, filename));
        if (rec) {
          const latest = await readLatestRunSummary(specrunDir);
          const branch = latest?.ci?.branch;
          if (!options.branch || !branch || branch === options.branch) {
            finish({
              status: "failure_detected",
              mode: "local",
              replayed: false,
              run_id: latest?.started_at ? `local:${latest.started_at}` : "local",
              test_uid: rec.packet.test.uid,
              attempt: rec.packet.test.attempt,
              ...(branch ? { branch } : {}),
              packet: rec.packet,
            });
            return;
          }
        }
      }

      const fresh = await readAllLocalPackets(specrunDir);
      if (fresh.length > 0) {
        const latest = await readLatestRunSummary(specrunDir);
        const branch = latest?.ci?.branch;
        if (!options.branch || !branch || branch === options.branch) {
          const first = fresh[0]!;
          finish({
            status: "failure_detected",
            mode: "local",
            replayed: false,
            run_id: latest?.started_at ? `local:${latest.started_at}` : "local",
            test_uid: first.packet.test.uid,
            attempt: first.packet.test.attempt,
            ...(branch ? { branch } : {}),
            packet: first.packet,
          });
        }
      }
    };

    try {
      watcher = fsWatch(dir, (_eventType, filename) => {
        void inspectFile(typeof filename === "string" ? filename : undefined);
      });
      watcher.on("error", () => {
        // Fall back to polling interval if fs.watch encounters a platform error.
      });
    } catch {
      // Fall back to polling interval cleanly.
    }

    pollInterval = setInterval(() => {
      void inspectFile();
    }, 100);
    pollInterval.unref();

    timeoutHandle = setTimeout(() => {
      void readLatestRunSummary(specrunDir).then((latest) => {
        if (latest && latest.status === "passed" && latest.totals.failed === 0) {
          finish({
            status: "passed",
            mode: "local",
            run_id: `local:${latest.started_at}`,
            summary: latest,
            message: `Local run passed (${latest.totals.passed}/${latest.totals.total_tests} passed, 0 failed).`,
          });
          return;
        }
        finish({
          status: "timeout",
          mode: "local",
          run_id: runId,
          timeout_sec: options.timeoutSec,
          message: `No local failure packets detected in ${dir} within ${options.timeoutSec}s.`,
        });
      });
    }, timeoutMs);
    timeoutHandle.unref();
  });
}
