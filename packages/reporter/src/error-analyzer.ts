import { readFileSync } from "node:fs";
import path from "node:path";
import type { Location, TestError, TestStep } from "@playwright/test/reporter";
import { normalizeSpecFilePath, stripAnsi } from "./hash.js";
import {
  MAX_CODE_FRAME_LINES,
  MAX_STACK_FRAMES,
  type ErrorCategory,
  type FailedRequest,
  type TestOutcomeStatus,
} from "./schema.js";

const MAX_CODE_LINE_CHARS = 160;
const STACK_LINE_RE = /^\s*at\s+(?:.+?\s+\()?(.+?):(\d+):(\d+)\)?\s*$/;

const CRASH_PATTERNS = [
  /target page, context or browser has been closed/i,
  /browser has been closed/i,
  /page crashed/i,
  /target closed/i,
  /sigsegv|sigabrt|worker process exited/i,
];

const LOCATOR_PATTERNS = [
  /strict mode violation/i,
  /resolved to \d+ elements/i,
  /malformed selector/i,
  /unknown engine/i,
  /element is not attached to the dom/i,
  /intercepts pointer events/i,
  /waiting for locator\(/i,
  /waiting for getby\w+\(/i,
];

const NETWORK_5XX_PATTERNS = [
  /\bhttp\s*5\d{2}\b/i,
  /\bstatus(?:\s+code)?\s*:?\s*5\d{2}\b/i,
  /\b500\s+internal server error\b/i,
  /\b502\s+bad gateway\b/i,
  /\b503\s+service unavailable\b/i,
  /\b504\s+gateway timeout\b/i,
];

const ASSERTION_PATTERNS = [
  /\bexpect\(/i,
  /\bAssertionError\b/,
  /\bExpected(?: string| pattern| value| substring)?:/i,
  /\bReceived(?: string| value)?:/i,
  /\btoHave(?:Text|Value|URL|Title|Attribute|Count|Class|CSS)\b/,
  /\btoBe(?:Visible|Hidden|Enabled|Disabled|Checked|Focused|Truthy|Falsy|Null)\b/,
  /\bto(?:Equal|Contain|Match)\b/,
];

const TIMEOUT_PATTERNS = [
  /test timeout of \d+ms exceeded/i,
  /timeout \d+ms exceeded/i,
  /timed out \d+ms/i,
  /navigation timeout/i,
  /\bETIMEDOUT\b/,
];

const INTERNAL_FRAME_PATTERNS = [
  /(?:^|\/)node_modules\//i,
  /^node:/i,
  /^internal\//i,
  /(?:^|\/)playwright(?:-core)?\//i,
  /(?:^|\/)@playwright\//i,
  /<anonymous>/i,
];

export function mapPlaywrightStatus(
  resultStatus: string,
  outcome?: string,
): TestOutcomeStatus {
  if (outcome === "flaky") {
    return "flaky";
  }
  switch (resultStatus) {
    case "passed":
      return "passed";
    case "timedOut":
      return "timed_out";
    case "skipped":
      return "skipped";
    case "failed":
    case "interrupted":
    default:
      return "failed";
  }
}

export function categorizeError(
  rawMessage: string,
  status: TestOutcomeStatus,
  failedRequests: ReadonlyArray<FailedRequest>,
): ErrorCategory {
  const message = stripAnsi(rawMessage);
  const has5xxRequest = failedRequests.some((req) => req.status >= 500);

  if (CRASH_PATTERNS.some((re) => re.test(message))) {
    return "crash";
  }
  if (ASSERTION_PATTERNS.some((re) => re.test(message))) {
    return "assertion";
  }
  if (LOCATOR_PATTERNS.some((re) => re.test(message))) {
    return "locator";
  }
  if (NETWORK_5XX_PATTERNS.some((re) => re.test(message))) {
    return "network_5xx";
  }
  if (status === "timed_out" || TIMEOUT_PATTERNS.some((re) => re.test(message))) {
    return "timeout";
  }
  if (has5xxRequest) {
    return "network_5xx";
  }
  return "crash";
}

export function extractExpectedAndReceived(rawMessage: string): {
  expected?: string;
  received?: string;
} {
  const clean = stripAnsi(rawMessage);
  const expectedMatch = clean.match(
    /^\s*Expected(?: string| pattern| value| substring)?:\s*(.+)$/im,
  );
  const receivedMatch = clean.match(
    /^\s*Received(?: string| value)?:\s*(.+)$/im,
  );

  let expected = expectedMatch?.[1]?.trim();
  let received = receivedMatch?.[1]?.trim();

  if (!expected) {
    const inlineExpected = clean.match(
      /to(?:HaveText|Equal|Be|Contain|HaveValue)\(\s*(['"`])(.+?)\1\s*\)/,
    );
    if (inlineExpected?.[2]) {
      expected = inlineExpected[2];
    }
  }
  if (!received) {
    const inlineReceived = clean.match(
      /(?:received|got)\s+(['"`])(.+?)\1/i,
    );
    if (inlineReceived?.[2]) {
      received = inlineReceived[2];
    }
  }

  return {
    ...(expected ? { expected: stripWrappingQuotes(expected) } : {}),
    ...(received ? { received: stripWrappingQuotes(received) } : {}),
  };
}

function stripWrappingQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function extractLocator(
  rawMessage: string,
  steps?: ReadonlyArray<TestStep>,
): string | undefined {
  const clean = stripAnsi(rawMessage);

  const locatorLine = clean.match(/^\s*Locator:\s*(.+)$/im);
  if (locatorLine?.[1]) {
    return locatorLine[1].trim();
  }

  const waitingMatch = clean.match(
    /waiting for ((?:locator|getBy\w+)\([^)\n]+\)(?:\.[a-zA-Z]+\([^)\n]*\))*)/i,
  );
  if (waitingMatch?.[1]) {
    return waitingMatch[1].trim();
  }

  const strictMatch = clean.match(
    /strict mode violation:\s*(.+?)\s+resolved to \d+ elements/i,
  );
  if (strictMatch?.[1]) {
    return strictMatch[1].trim();
  }

  const stepLocator = findLocatorInSteps(steps);
  if (stepLocator) {
    return stepLocator;
  }

  return undefined;
}

function findLocatorInSteps(
  steps?: ReadonlyArray<TestStep>,
): string | undefined {
  if (!steps || steps.length === 0) {
    return undefined;
  }
  // Search backwards so the most recent failing step wins
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const step = steps[i];
    if (!step) continue;
    const nested = findLocatorInSteps(step.steps);
    if (nested) return nested;
    if (step.error) {
      const paramLocator = step.params?.locator;
      if (typeof paramLocator === "string" && paramLocator.trim().length > 0) {
        return paramLocator.trim();
      }
      if (step.subtitle && step.subtitle.trim().length > 0) {
        return step.subtitle.trim();
      }
    }
  }
  return undefined;
}

function isInternalFrame(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  return INTERNAL_FRAME_PATTERNS.some((pattern) => pattern.test(normalized));
}

export function toRelativePath(filePath: string, rootDir?: string): string {
  const normalized = filePath.replace(/^file:\/\//, "");
  if (rootDir && path.isAbsolute(normalized)) {
    const rel = path.relative(rootDir, normalized);
    if (rel && !rel.startsWith("..")) {
      return normalizeSpecFilePath(rel);
    }
  }
  return normalizeSpecFilePath(normalized);
}

/**
 * Parses a JS/TS stack trace and retains at most `MAX_STACK_FRAMES` (5) app-only frames,
 * stripping `node_modules/`, Node internals, and Playwright runtime internals.
 */
export function extractAppStackTop(
  rawStack?: string,
  rootDir?: string,
): string[] {
  if (!rawStack) {
    return [];
  }
  const clean = stripAnsi(rawStack);
  const frames: string[] = [];
  const seen = new Set<string>();

  for (const line of clean.split(/\r?\n/)) {
    const match = line.match(STACK_LINE_RE);
    if (!match) continue;
    const [, rawFile, lineNum, colNum] = match;
    if (!rawFile || !lineNum || !colNum) continue;
    if (isInternalFrame(rawFile)) continue;

    const relFile = toRelativePath(rawFile, rootDir);
    if (isInternalFrame(relFile)) continue;

    const formatted = `${relFile}:${lineNum}:${colNum}`;
    if (!seen.has(formatted)) {
      seen.add(formatted);
      frames.push(formatted);
      if (frames.length >= MAX_STACK_FRAMES) {
        break;
      }
    }
  }

  return frames;
}

function truncateLine(line: string, maxChars = MAX_CODE_LINE_CHARS): string {
  if (line.length <= maxChars) return line;
  return `${line.slice(0, maxChars - 1)}…`;
}

/**
 * Formats a compact code frame of at most `MAX_CODE_FRAME_LINES` (7) lines centered
 * on the failing line, using Playwright's `error.snippet` or reading the source file on disk.
 */
export function extractCodeFrame(
  error?: Pick<TestError, "snippet" | "location">,
  fallbackLocation?: Location,
): string | undefined {
  if (error?.snippet) {
    const formatted = normalizeCodeFrameSnippet(error.snippet);
    if (formatted) return formatted;
  }

  const loc = error?.location ?? fallbackLocation;
  if (!loc?.file || !loc.line || loc.line <= 0) {
    return undefined;
  }

  try {
    const content = readFileSync(loc.file, "utf8");
    const lines = content.split(/\r?\n/);
    const targetIdx = Math.min(Math.max(loc.line - 1, 0), lines.length - 1);
    const radius = Math.floor(MAX_CODE_FRAME_LINES / 2);
    const startIdx = Math.max(0, targetIdx - radius);
    const endIdx = Math.min(
      lines.length - 1,
      startIdx + MAX_CODE_FRAME_LINES - 1,
    );

    const frameLines: string[] = [];
    for (let i = startIdx; i <= endIdx; i += 1) {
      const marker = i === targetIdx ? ">" : " ";
      const lineNumber = i + 1;
      const lineText = truncateLine(lines[i] ?? "");
      frameLines.push(`${marker}${lineNumber}| ${lineText}`);
    }
    return frameLines.join("\n");
  } catch {
    return undefined;
  }
}

function normalizeCodeFrameSnippet(rawSnippet: string): string | undefined {
  const clean = stripAnsi(rawSnippet);
  const rawLines = clean
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    // Skip column caret lines like `     |                                             ^`
    .filter((line) => !/^\s*\|\s*\^+\s*$/.test(line));

  if (rawLines.length === 0) {
    return undefined;
  }

  let focusIdx = rawLines.findIndex((line) => /^\s*>/.test(line));
  if (focusIdx === -1) {
    focusIdx = Math.floor(rawLines.length / 2);
  }

  const radius = Math.floor(MAX_CODE_FRAME_LINES / 2);
  const start = Math.max(0, focusIdx - radius);
  const end = Math.min(rawLines.length, start + MAX_CODE_FRAME_LINES);
  const sliced = rawLines.slice(start, end);

  return sliced
    .map((line) => {
      const trimmed = line.replace(/^\s*>\s*/, ">").replace(/^\s+/, "");
      return truncateLine(trimmed);
    })
    .join("\n");
}

export function extractPrimaryErrorMessage(
  error?: TestError,
  fallback = "Test failed with unknown error",
): string {
  const raw = error?.message ?? error?.value ?? fallback;
  const clean = stripAnsi(raw).trim();
  if (!clean) return fallback;

  // Compact verbose Playwright call logs while preserving key diagnostic lines
  const lines = clean.split(/\r?\n/).map((line) => line.trimEnd());
  const kept: string[] = [];
  for (const line of lines) {
    if (line.trim() === "Call log:") break;
    if (line.trim().length > 0) {
      kept.push(line.trim());
    }
    if (kept.length >= 4) break;
  }
  return kept.join(" — ") || clean.slice(0, 300);
}
