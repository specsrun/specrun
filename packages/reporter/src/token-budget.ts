import {
  MAX_CODE_FRAME_LINES,
  MAX_CONSOLE_ERRORS,
  MAX_DOM_SNIPPET_CHARS,
  MAX_FAILED_REQUESTS,
  MAX_FAILED_REQUEST_BODY_CHARS,
  MAX_STACK_FRAMES,
  PACKET_TOKEN_MAX,
  type DiagnosticPacketV1,
  type FailedRequest,
} from "./schema.js";

/**
 * Conservative UTF-8 bytes-per-token ratio calibrated for JSON + code + HTML payloads
 * under BPE tokenizers (cl100k_base / o200k_base / SentencePiece).
 * Using 3.5 bytes/token is intentionally stricter than the ~4.0 rule-of-thumb so real
 * LLM tokenizers stay safely below the 1,200-token cap.
 */
const CONSERVATIVE_BYTES_PER_TOKEN = 3.5;

const MAX_ERROR_MESSAGE_CHARS = 500;
const MAX_EXPECTED_RECEIVED_CHARS = 240;
const MAX_LOCATOR_CHARS = 200;
const MAX_PAGE_URL_CHARS = 300;
const MAX_CONSOLE_ERROR_CHARS = 240;
const MAX_REQUEST_URL_CHARS = 240;
const MAX_STACK_FRAME_CHARS = 160;
const MAX_CODE_LINE_CHARS = 160;

export function estimateTokens(text: string): number {
  if (text.length === 0) return 0;
  const utf8Bytes = Buffer.byteLength(text, "utf8");
  return Math.ceil(utf8Bytes / CONSERVATIVE_BYTES_PER_TOKEN);
}

export function estimatePacketTokens(packet: DiagnosticPacketV1): number {
  return estimateTokens(JSON.stringify(packet));
}

function truncateText(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  if (maxChars === 1) return "…";
  return `${text.slice(0, maxChars - 1)}…`;
}

function capCodeFrame(
  codeFrame: string | undefined,
  maxLines: number,
  maxLineChars: number,
): string | undefined {
  if (!codeFrame) return undefined;
  const lines = codeFrame
    .split(/\r?\n/)
    .filter((line) => line.length > 0)
    .map((line) => truncateText(line, maxLineChars));
  if (lines.length <= maxLines) {
    return lines.join("\n") || undefined;
  }

  let focusIdx = lines.findIndex((line) => line.trimStart().startsWith(">"));
  if (focusIdx === -1) {
    focusIdx = Math.floor(lines.length / 2);
  }
  const radius = Math.floor(maxLines / 2);
  const start = Math.max(0, Math.min(focusIdx - radius, lines.length - maxLines));
  return lines.slice(start, start + maxLines).join("\n") || undefined;
}

function capFailedRequests(
  requests: ReadonlyArray<FailedRequest>,
  maxCount: number,
  maxBodyChars: number,
): FailedRequest[] {
  return requests.slice(0, maxCount).map((req) => {
    const body =
      maxBodyChars > 0 && req.body_snippet
        ? truncateText(req.body_snippet, maxBodyChars)
        : undefined;
    return {
      method: req.method,
      url: truncateText(req.url, MAX_REQUEST_URL_CHARS),
      status: req.status,
      ...(body ? { body_snippet: body } : {}),
    };
  });
}

function applyFieldCaps(packet: DiagnosticPacketV1): DiagnosticPacketV1 {
  return {
    ...packet,
    error: {
      ...packet.error,
      message: truncateText(packet.error.message, MAX_ERROR_MESSAGE_CHARS),
      ...(packet.error.expected !== undefined
        ? {
            expected: truncateText(
              packet.error.expected,
              MAX_EXPECTED_RECEIVED_CHARS,
            ),
          }
        : {}),
      ...(packet.error.received !== undefined
        ? {
            received: truncateText(
              packet.error.received,
              MAX_EXPECTED_RECEIVED_CHARS,
            ),
          }
        : {}),
      ...(packet.error.locator !== undefined
        ? { locator: truncateText(packet.error.locator, MAX_LOCATOR_CHARS) }
        : {}),
      ...(packet.error.code_frame !== undefined
        ? {
            code_frame: capCodeFrame(
              packet.error.code_frame,
              MAX_CODE_FRAME_LINES,
              MAX_CODE_LINE_CHARS,
            ),
          }
        : {}),
      stack_top: packet.error.stack_top
        .slice(0, MAX_STACK_FRAMES)
        .map((frame) => truncateText(frame, MAX_STACK_FRAME_CHARS)),
    },
    context: {
      ...(packet.context.page_url !== undefined
        ? {
            page_url: truncateText(packet.context.page_url, MAX_PAGE_URL_CHARS),
          }
        : {}),
      console_errors: packet.context.console_errors
        .slice(0, MAX_CONSOLE_ERRORS)
        .map((err) => truncateText(err, MAX_CONSOLE_ERROR_CHARS)),
      failed_requests: capFailedRequests(
        packet.context.failed_requests,
        MAX_FAILED_REQUESTS,
        MAX_FAILED_REQUEST_BODY_CHARS,
      ),
      ...(packet.context.dom_snippet !== undefined
        ? {
            dom_snippet: truncateText(
              packet.context.dom_snippet,
              MAX_DOM_SNIPPET_CHARS,
            ),
          }
        : {}),
    },
  };
}

/**
 * Enforces all field-level caps (`code_frame` <= 7 lines, `stack_top` <= 5 frames,
 * `console_errors` <= 5, `failed_requests` <= 5 with <= 300 chars/body, `dom_snippet` <= 1,200 chars)
 * and progressively trims lowest-priority context fields until the serialized JSON packet
 * is strictly under `maxTokens` (default: 1,200 tokens).
 */
export function enforceTokenBudget(
  input: DiagnosticPacketV1,
  maxTokens = PACKET_TOKEN_MAX,
): DiagnosticPacketV1 {
  let packet = applyFieldCaps(input);
  if (estimatePacketTokens(packet) < maxTokens) {
    return packet;
  }

  // Stage 1: progressively shrink DOM snippet (1200 -> 600 -> 300 -> omit)
  for (const domCap of [600, 300, 0]) {
    if (estimatePacketTokens(packet) < maxTokens) return packet;
    const { dom_snippet: prevDom, ...restCtx } = packet.context;
    packet = {
      ...packet,
      context:
        domCap > 0 && prevDom
          ? { ...restCtx, dom_snippet: truncateText(prevDom, domCap) }
          : restCtx,
    };
  }

  // Stage 2: shrink failed request bodies and count
  for (const [count, bodyCap] of [
    [5, 150],
    [3, 100],
    [2, 0],
    [1, 0],
  ] as const) {
    if (estimatePacketTokens(packet) < maxTokens) return packet;
    packet = {
      ...packet,
      context: {
        ...packet.context,
        failed_requests: capFailedRequests(
          packet.context.failed_requests,
          count,
          bodyCap,
        ),
      },
    };
  }

  // Stage 3: shrink console errors length and count
  for (const [count, charCap] of [
    [5, 140],
    [3, 100],
    [1, 100],
    [0, 0],
  ] as const) {
    if (estimatePacketTokens(packet) < maxTokens) return packet;
    packet = {
      ...packet,
      context: {
        ...packet.context,
        console_errors: packet.context.console_errors
          .slice(0, count)
          .map((err) => truncateText(err, charCap)),
      },
    };
  }

  // Stage 4: shrink code frame & stack frames
  for (const [frameLines, stackCount] of [
    [5, 3],
    [3, 2],
    [0, 1],
  ] as const) {
    if (estimatePacketTokens(packet) < maxTokens) return packet;
    const { code_frame: prevFrame, ...restErr } = packet.error;
    const nextFrame =
      frameLines > 0 ? capCodeFrame(prevFrame, frameLines, 120) : undefined;
    packet = {
      ...packet,
      error: {
        ...restErr,
        ...(nextFrame ? { code_frame: nextFrame } : {}),
        stack_top: packet.error.stack_top.slice(0, stackCount),
      },
    };
  }

  // Stage 5: last-resort cap on error message / expected / received
  if (estimatePacketTokens(packet) >= maxTokens) {
    packet = {
      ...packet,
      error: {
        ...packet.error,
        message: truncateText(packet.error.message, 240),
        ...(packet.error.expected !== undefined
          ? { expected: truncateText(packet.error.expected, 100) }
          : {}),
        ...(packet.error.received !== undefined
          ? { received: truncateText(packet.error.received, 100) }
          : {}),
      },
    };
  }

  return packet;
}
