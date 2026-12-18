import xxhash, { type XXHashAPI } from "xxhash-wasm";

/**
 * Deterministic 64-bit hashing for `test_uid` and `error_fingerprint`.
 *
 * Algorithm: **xxHash64 (seed = 0)** over UTF-8 bytes (`xxhash-wasm` `h64`).
 * Cross-language parity:
 * - ClickHouse: `xxHash64(concat(spec_file, '::', full_title))`
 * - Rust (`xxhash-rust`, feature `xxh64`): `xxhash_rust::xxh64::xxh64(input.as_bytes(), 0)`
 *
 * Note: If the backend uses `xxhash-rust` `xxh3` (`xxh3_64`), note that `xxhash-wasm`
 * implements classic `xxHash64` (matching `docs/specs/specrun-lake0-lake1.md` §2.2
 * `xxHash64(spec_file + '::' + full_title)`). Both hex (16 lowercase chars) and unsigned
 * 64-bit decimal (`u64.toString()`) representations are returned so ingest can persist
 * the exact `UInt64` value directly into ClickHouse without re-hashing.
 */
export const HASH_ALGORITHM = "xxhash64-seed0" as const;
const XXHASH64_SEED = 0n;

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\u001b\[[0-9;]*[a-zA-Z]/g;
const UUID_RE =
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const ISO_TIMESTAMP_RE =
  /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})\b/g;
const DURATION_RE = /\b\d+(?:\.\d+)?\s*(?:ms|s|sec|seconds)\b/gi;
const LONG_HEX_RE = /\b[0-9a-f]{16,}\b/gi;
const LOCALHOST_PORT_RE = /\b(localhost|127\.0\.0\.1):\d+\b/gi;
const WHITESPACE_RE = /\s+/g;

let hasherPromise: Promise<XXHashAPI> | undefined;

export function getHasher(): Promise<XXHashAPI> {
  if (!hasherPromise) {
    hasherPromise = xxhash();
  }
  return hasherPromise;
}

export interface HashDigest64 {
  /** 16-character lowercase hex encoding of the unsigned 64-bit xxHash64 digest. */
  hex: string;
  /** Unsigned 64-bit integer digest matching ClickHouse `UInt64`. */
  u64: bigint;
  /** Decimal string encoding of `u64` for lossless JSON transport to Rust/ClickHouse. */
  decimal: string;
}

export function normalizeSpecFilePath(specFile: string): string {
  return specFile.replace(/\\/g, "/").replace(/^\.\//, "").trim();
}

export function stripAnsi(input: string): string {
  return input.replace(ANSI_ESCAPE_RE, "");
}

/**
 * Normalizes volatile runtime tokens (UUIDs, timestamps, durations, dynamic ports, long hex IDs)
 * so identical errors across runs produce a stable `error_fingerprint`.
 */
export function normalizeErrorMessage(message: string): string {
  return stripAnsi(message)
    .replace(ISO_TIMESTAMP_RE, "<timestamp>")
    .replace(UUID_RE, "<uuid>")
    .replace(DURATION_RE, "<duration>")
    .replace(LOCALHOST_PORT_RE, "$1:<port>")
    .replace(LONG_HEX_RE, "<hex>")
    .replace(WHITESPACE_RE, " ")
    .trim();
}

export async function hash64(input: string): Promise<HashDigest64> {
  const api = await getHasher();
  const u64 = api.h64(input, XXHASH64_SEED);
  return {
    hex: u64.toString(16).padStart(16, "0"),
    u64,
    decimal: u64.toString(10),
  };
}

/**
 * Computes deterministic `test_uid` as `xxHash64(normalized_spec_file + '::' + full_title)`.
 */
export async function computeTestUid(
  specFile: string,
  fullTitle: string,
): Promise<HashDigest64> {
  const normalizedFile = normalizeSpecFilePath(specFile);
  return hash64(`${normalizedFile}::${fullTitle.trim()}`);
}

/**
 * Computes deterministic `error_fingerprint` as `xxHash64(normalizeErrorMessage(message))`.
 */
export async function computeErrorFingerprint(
  message: string,
): Promise<HashDigest64> {
  return hash64(normalizeErrorMessage(message));
}
