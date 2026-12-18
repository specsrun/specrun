import type { TestCase, TestError, TestResult } from "@playwright/test/reporter";
import {
  extractContextFromPlaywrightResult,
  pruneDomSnippet,
} from "./context-extractor.js";
import {
  categorizeError,
  extractAppStackTop,
  extractCodeFrame,
  extractExpectedAndReceived,
  extractLocator,
  extractPrimaryErrorMessage,
  mapPlaywrightStatus,
  toRelativePath,
} from "./error-analyzer.js";
import {
  computeErrorFingerprint,
  computeTestUid,
  normalizeSpecFilePath,
} from "./hash.js";
import { redactDomSnippet, redactPacket, redactText } from "./redactor.js";
import {
  DiagnosticPacketV1Schema,
  MAX_DOM_SNIPPET_CHARS,
  PACKET_TOKEN_MAX,
  REPORTER_PACKET_VERSION,
  type DiagnosticPacketV1,
  type FailedRequest,
  type HistoryVerdict,
  type PacketArtifacts,
  type TestOutcomeStatus,
} from "./schema.js";
import { enforceTokenBudget, estimatePacketTokens } from "./token-budget.js";

export interface DiagnosticPacketInput {
  specFile: string;
  line: number;
  title: string;
  attempt: number;
  durationMs: number;
  status: TestOutcomeStatus;
  error?: TestError;
  errorMessage?: string;
  errorStack?: string;
  codeFrame?: string;
  expected?: string;
  received?: string;
  locator?: string;
  pageUrl?: string;
  consoleErrors?: string[];
  failedRequests?: FailedRequest[];
  domSnippet?: string;
  rootDir?: string;
  historyVerdict?: HistoryVerdict;
  artifacts?: PacketArtifacts;
  maxTokens?: number;
}

export interface CompiledDiagnosticPacket {
  packet: DiagnosticPacketV1;
  testUidU64: bigint;
  errorFingerprintU64: bigint;
  estimatedTokens: number;
}

export function formatPlaywrightFullTitle(
  test: TestCase,
  options?: { includeProjectName?: boolean },
): string {
  const pathParts = test.titlePath().filter((part) => part.trim().length > 0);
  const projectName = test.parent?.project()?.name?.trim();
  // Playwright titlePath() is typically [root(""), projectName, fileName, ...describeTitles, testTitle].
  // Drop leading project and file suite segments so the title matches `"Describe > test title"`.
  let baseTitle: string;
  if (pathParts.length >= 2) {
    const normalizedLocationFile = normalizeSpecFilePath(test.location.file);
    const filtered = pathParts.filter((part, idx) => {
      if (idx === 0 && projectName && part === projectName) return false;
      const normPart = normalizeSpecFilePath(part);
      if (
        normPart === normalizedLocationFile ||
        normalizedLocationFile.endsWith(`/${normPart}`)
      ) {
        return false;
      }
      return true;
    });
    baseTitle = filtered.length > 0 ? filtered.join(" > ") : pathParts.join(" > ");
  } else {
    baseTitle = pathParts.length > 0 ? pathParts.join(" > ") : test.title;
  }

  if (options?.includeProjectName && projectName) {
    return `[${projectName}] ${baseTitle}`;
  }
  return baseTitle;
}

/**
 * Compiles a redacted, token-capped, zod-validated `DiagnosticPacketV1` along with
 * exact 64-bit numeric hashes and estimated token count.
 */
export async function compileDiagnosticPacket(
  input: DiagnosticPacketInput,
): Promise<CompiledDiagnosticPacket> {
  const normalizedFile = normalizeSpecFilePath(
    toRelativePath(input.specFile, input.rootDir),
  );
  const fullTitle = input.title.trim() || "unnamed test";

  const rawErrorText =
    input.errorMessage ??
    input.error?.message ??
    input.error?.value ??
    "Test failed with unknown error";

  const failedRequests = input.failedRequests ?? [];
  const consoleErrors = input.consoleErrors ?? [];

  const category = categorizeError(rawErrorText, input.status, failedRequests);
  const parsedDiff = extractExpectedAndReceived(rawErrorText);
  const expected = input.expected ?? parsedDiff.expected;
  const received = input.received ?? parsedDiff.received;
  const locator = input.locator ?? extractLocator(rawErrorText);

  const primaryMessage = extractPrimaryErrorMessage(
    input.error ?? { message: rawErrorText },
    rawErrorText,
  );
  const stackTop = extractAppStackTop(
    input.errorStack ?? input.error?.stack,
    input.rootDir,
  );
  const codeFrame =
    input.codeFrame ??
    extractCodeFrame(input.error, {
      file: input.specFile,
      line: input.line,
      column: 1,
    });

  // Redact DOM *before* pruning so boundary truncation can never leave half a secret intact.
  const redactedRawDom = input.domSnippet
    ? redactDomSnippet(input.domSnippet)
    : undefined;
  const prunedDom = pruneDomSnippet(
    redactedRawDom,
    locator,
    MAX_DOM_SNIPPET_CHARS,
  );

  const [testUid, errorFingerprint] = await Promise.all([
    computeTestUid(normalizedFile, fullTitle),
    computeErrorFingerprint(redactText(primaryMessage)),
  ]);

  const draft: DiagnosticPacketV1 = {
    v: REPORTER_PACKET_VERSION,
    test: {
      uid: testUid.hex,
      file: normalizedFile,
      line: Math.max(0, Math.floor(input.line)),
      title: fullTitle,
      attempt: Math.max(1, Math.floor(input.attempt)),
      duration_ms: Math.max(0, Math.round(input.durationMs)),
      status: input.status,
    },
    error: {
      category,
      fingerprint: errorFingerprint.hex,
      message: primaryMessage,
      ...(expected !== undefined ? { expected } : {}),
      ...(received !== undefined ? { received } : {}),
      ...(locator !== undefined ? { locator } : {}),
      ...(codeFrame !== undefined ? { code_frame: codeFrame } : {}),
      stack_top: stackTop,
    },
    context: {
      ...(input.pageUrl !== undefined ? { page_url: input.pageUrl } : {}),
      console_errors: consoleErrors,
      failed_requests: failedRequests,
      ...(prunedDom !== undefined ? { dom_snippet: prunedDom } : {}),
    },
    ...(input.historyVerdict !== undefined
      ? { history_verdict: input.historyVerdict }
      : {}),
    ...(input.artifacts !== undefined ? { artifacts: input.artifacts } : {}),
  };

  // Run full packet redaction first, enforce token budget, then re-redact to guarantee zero leaks.
  const redacted = redactPacket(draft);
  const budgeted = enforceTokenBudget(
    redacted,
    input.maxTokens ?? PACKET_TOKEN_MAX,
  );
  const finalPacket = DiagnosticPacketV1Schema.parse(redactPacket(budgeted));

  return {
    packet: finalPacket,
    testUidU64: testUid.u64,
    errorFingerprintU64: errorFingerprint.u64,
    estimatedTokens: estimatePacketTokens(finalPacket),
  };
}

export async function buildDiagnosticPacket(
  input: DiagnosticPacketInput,
): Promise<DiagnosticPacketV1> {
  const { packet } = await compileDiagnosticPacket(input);
  return packet;
}

/**
 * Builds a `DiagnosticPacketV1` directly from Playwright's `TestCase` and `TestResult`.
 */
export async function compileDiagnosticPacketFromPlaywright(
  test: TestCase,
  result: TestResult,
  options: {
    rootDir?: string;
    maxTokens?: number;
    includeProjectName?: boolean;
  } = {},
): Promise<CompiledDiagnosticPacket> {
  const primaryError = result.error ?? result.errors[0];
  const rawErrorText =
    primaryError?.message ??
    primaryError?.value ??
    `Test ${result.status} with no error details`;

  const extractedContext = extractContextFromPlaywrightResult(result);
  const locator = extractLocator(rawErrorText, result.steps);
  const status = mapPlaywrightStatus(result.status, test.outcome());
  const errorLine = primaryError?.location?.line ?? test.location.line;

  return compileDiagnosticPacket({
    specFile: primaryError?.location?.file ?? test.location.file,
    line: errorLine,
    title: formatPlaywrightFullTitle(test, {
      includeProjectName: options.includeProjectName,
    }),
    attempt: result.retry + 1,
    durationMs: result.duration,
    status,
    error: primaryError,
    locator,
    pageUrl: extractedContext.page_url,
    consoleErrors: extractedContext.console_errors,
    failedRequests: extractedContext.failed_requests,
    domSnippet: extractedContext.dom_snippet,
    rootDir: options.rootDir,
    maxTokens: options.maxTokens,
  });
}

export async function buildDiagnosticPacketFromPlaywright(
  test: TestCase,
  result: TestResult,
  options: {
    rootDir?: string;
    maxTokens?: number;
    includeProjectName?: boolean;
  } = {},
): Promise<DiagnosticPacketV1> {
  const { packet } = await compileDiagnosticPacketFromPlaywright(
    test,
    result,
    options,
  );
  return packet;
}
