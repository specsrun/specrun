import { readFileSync } from "node:fs";
import { unzipSync } from "fflate";
import type { TestResult } from "@playwright/test/reporter";
import { stripAnsi } from "./hash.js";
import {
  MAX_CONSOLE_ERRORS,
  MAX_DOM_SNIPPET_CHARS,
  MAX_FAILED_REQUESTS,
  MAX_FAILED_REQUEST_BODY_CHARS,
  type FailedRequest,
} from "./schema.js";

const TEXT_DECODER = new TextDecoder("utf-8", { fatal: false });
const MAX_TRACE_ZIP_BYTES = 50 * 1024 * 1024; // 50 MB guard against pathological files

const STRIP_BLOCKS_RE =
  /<(script|style|svg|noscript|template)\b[^>]*>[\s\S]*?<\/\1>/gi;
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;
const MULTI_SPACE_RE = /\s+/g;

export interface ExtractedContext {
  page_url?: string;
  console_errors: string[];
  failed_requests: FailedRequest[];
  dom_snippet?: string;
}

/**
 * Extracts anchor search terms from a Playwright locator expression
 * (e.g., `getByTestId('order-total')`, `[data-testid="order-total"]`, `#submit`, `.alert`).
 */
export function extractLocatorHints(locator?: string): string[] {
  if (!locator) return [];
  const hints: string[] = [];

  const testIdMatch = locator.match(/getByTestId\(\s*['"`]([^'"`]+)['"`]\s*\)/i);
  if (testIdMatch?.[1]) {
    hints.push(`data-testid="${testIdMatch[1]}"`);
    hints.push(`data-testid='${testIdMatch[1]}'`);
    hints.push(testIdMatch[1]);
  }

  const attrMatch = locator.match(/\[([a-zA-Z0-9_-]+)=['"`]?([^'"`\]]+)['"`]?\]/);
  if (attrMatch?.[1] && attrMatch?.[2]) {
    hints.push(`${attrMatch[1]}="${attrMatch[2]}"`);
    hints.push(attrMatch[2]);
  }

  const idMatch = locator.match(/#([a-zA-Z0-9_-]+)/);
  if (idMatch?.[1]) {
    hints.push(`id="${idMatch[1]}"`);
    hints.push(idMatch[1]);
  }

  const roleMatch = locator.match(/getByRole\(\s*['"`]([^'"`]+)['"`]/i);
  if (roleMatch?.[1]) {
    hints.push(`role="${roleMatch[1]}"`);
  }

  const nameOrTextMatch = locator.match(
    /(?:name:\s*|getByText\(|getByLabel\(|getByPlaceholder\()\s*['"`]([^'"`]+)['"`]/i,
  );
  if (nameOrTextMatch?.[1]) {
    hints.push(nameOrTextMatch[1]);
  }

  const classMatch = locator.match(/\.([a-zA-Z0-9_-]{3,})/);
  if (classMatch?.[1]) {
    hints.push(classMatch[1]);
  }

  return [...new Set(hints)].filter((h) => h.length > 0);
}

/**
 * Strips heavy non-semantic blocks (`<script>`, `<style>`, `<svg>`, comments) and
 * extracts a concise DOM window centered around the failing locator, strictly capped at `maxChars`.
 */
export function pruneDomSnippet(
  rawDom?: string,
  locator?: string,
  maxChars = MAX_DOM_SNIPPET_CHARS,
): string | undefined {
  if (!rawDom || rawDom.trim().length === 0) {
    return undefined;
  }

  const cleaned = rawDom
    .replace(STRIP_BLOCKS_RE, "")
    .replace(HTML_COMMENT_RE, "")
    .replace(MULTI_SPACE_RE, " ")
    .trim();

  if (cleaned.length <= maxChars) {
    return cleaned;
  }

  const lower = cleaned.toLowerCase();
  const hints = extractLocatorHints(locator);
  let anchorIndex = -1;

  for (const hint of hints) {
    const idx = lower.indexOf(hint.toLowerCase());
    if (idx !== -1) {
      anchorIndex = idx;
      break;
    }
  }

  if (anchorIndex === -1) {
    for (const fallbackMarker of ['role="alert"', "<main", "<form", "<body"]) {
      const idx = lower.indexOf(fallbackMarker);
      if (idx !== -1) {
        anchorIndex = idx;
        break;
      }
    }
  }

  if (anchorIndex === -1) {
    return `${cleaned.slice(0, maxChars - 1)}…`;
  }

  const half = Math.floor(maxChars / 2);
  let start = Math.max(0, anchorIndex - half);
  // Snap forward to nearest tag opening when slicing inside a tag
  const openTag = cleaned.indexOf("<", start);
  if (openTag !== -1 && openTag < anchorIndex && openTag - start < 80) {
    start = openTag;
  }

  const available = maxChars - (start > 0 ? 1 : 0);
  let end = Math.min(cleaned.length, start + available);
  const needsTrailingEllipsis = end < cleaned.length;
  if (needsTrailingEllipsis) {
    end = Math.max(start, end - 1);
  }

  const slice = cleaned.slice(start, end).trim();
  const prefix = start > 0 ? "…" : "";
  const suffix = needsTrailingEllipsis ? "…" : "";
  const result = `${prefix}${slice}${suffix}`;
  return result.length <= maxChars ? result : result.slice(0, maxChars);
}

/**
 * Inspects a Playwright `trace.zip` buffer using `fflate` and extracts `page_url`,
 * `console_errors`, `failed_requests`, and any embedded DOM/error context without throwing.
 */
export function extractContextFromTraceZip(
  zipBytes: Uint8Array,
): ExtractedContext {
  const extracted: ExtractedContext = {
    console_errors: [],
    failed_requests: [],
  };

  if (zipBytes.byteLength === 0 || zipBytes.byteLength > MAX_TRACE_ZIP_BYTES) {
    return extracted;
  }

  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(zipBytes);
  } catch {
    return extracted;
  }

  for (const [entryName, data] of Object.entries(files)) {
    if (entryName.endsWith(".trace") || entryName.endsWith(".network")) {
      parseTraceNdjson(TEXT_DECODER.decode(data), files, extracted);
    } else if (
      !extracted.dom_snippet &&
      (entryName.endsWith(".html") || entryName.includes("error-context"))
    ) {
      extracted.dom_snippet = TEXT_DECODER.decode(data);
    }
  }

  return extracted;
}

function parseTraceNdjson(
  ndjson: string,
  archiveFiles: Record<string, Uint8Array>,
  out: ExtractedContext,
): void {
  for (const line of ndjson.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = typeof event.type === "string" ? event.type : "";

    // Page URL from navigation / snapshot / context metadata
    if (type === "frame-snapshot") {
      const snap = event.snapshot as Record<string, unknown> | undefined;
      if (typeof snap?.frameUrl === "string" && snap.frameUrl.startsWith("http")) {
        out.page_url = snap.frameUrl;
      }
    } else if (type === "before" && event.method === "goto") {
      const params = event.params as Record<string, unknown> | undefined;
      if (typeof params?.url === "string") {
        out.page_url = params.url;
      }
    }

    // Console errors & uncaught page errors
    if (
      type === "console" &&
      event.messageType === "error" &&
      typeof event.text === "string"
    ) {
      if (out.console_errors.length < MAX_CONSOLE_ERRORS * 2) {
        out.console_errors.push(stripAnsi(event.text).trim());
      }
    } else if (type === "event" && event.method === "pageError") {
      const params = event.params as Record<string, unknown> | undefined;
      const errObj = params?.error as Record<string, unknown> | undefined;
      const msg =
        typeof errObj?.message === "string"
          ? errObj.message
          : typeof errObj?.value === "string"
            ? errObj.value
            : undefined;
      if (msg && out.console_errors.length < MAX_CONSOLE_ERRORS * 2) {
        out.console_errors.push(stripAnsi(msg).trim());
      }
    }

    // Failed HTTP requests (>= 400)
    if (type === "resource-snapshot") {
      const snap = event.snapshot as Record<string, unknown> | undefined;
      const request = snap?.request as Record<string, unknown> | undefined;
      const response = snap?.response as Record<string, unknown> | undefined;
      const status = typeof response?.status === "number" ? response.status : 0;
      const method =
        typeof request?.method === "string" ? request.method : "GET";
      const url = typeof request?.url === "string" ? request.url : "";

      if (
        status >= 400 &&
        url &&
        out.failed_requests.length < MAX_FAILED_REQUESTS * 2
      ) {
        const bodySnippet = extractResponseBodySnippet(response, archiveFiles);
        out.failed_requests.push({
          method: method.toUpperCase(),
          url,
          status,
          ...(bodySnippet ? { body_snippet: bodySnippet } : {}),
        });
      }
    }
  }
}

function extractResponseBodySnippet(
  response: Record<string, unknown> | undefined,
  archiveFiles: Record<string, Uint8Array>,
): string | undefined {
  const content = response?.content as Record<string, unknown> | undefined;
  if (!content) return undefined;

  if (typeof content.text === "string" && content.text.trim().length > 0) {
    return content.text.trim().slice(0, MAX_FAILED_REQUEST_BODY_CHARS);
  }

  const sha1 = typeof content._sha1 === "string" ? content._sha1 : undefined;
  if (!sha1) return undefined;

  const mime =
    typeof content.mimeType === "string" ? content.mimeType.toLowerCase() : "";
  const isTextLike =
    mime === "" ||
    mime.includes("json") ||
    mime.includes("text") ||
    mime.includes("xml") ||
    mime.includes("javascript");
  if (!isTextLike) return undefined;

  const resourceBytes =
    archiveFiles[`resources/${sha1}`] ?? archiveFiles[sha1];
  if (!resourceBytes || resourceBytes.byteLength === 0) return undefined;

  const text = TEXT_DECODER.decode(
    resourceBytes.subarray(0, MAX_FAILED_REQUEST_BODY_CHARS * 4),
  ).trim();
  return text.length > 0
    ? text.slice(0, MAX_FAILED_REQUEST_BODY_CHARS)
    : undefined;
}

function readAttachmentBytes(attachment: {
  path?: string;
  body?: Buffer;
}): Uint8Array | undefined {
  if (attachment.body) {
    return new Uint8Array(
      attachment.body.buffer,
      attachment.body.byteOffset,
      attachment.body.byteLength,
    );
  }
  if (attachment.path) {
    try {
      const buf = readFileSync(attachment.path);
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Extracts runtime context from a Playwright `TestResult`'s attachments (`trace.zip`,
 * `error-context`, custom DOM/JSON attachments) and `stderr`.
 */
export function extractContextFromPlaywrightResult(
  result: Pick<TestResult, "attachments" | "stderr">,
): ExtractedContext {
  const merged: ExtractedContext = {
    console_errors: [],
    failed_requests: [],
  };

  for (const attachment of result.attachments) {
    const nameLower = attachment.name.toLowerCase();
    const contentTypeLower = attachment.contentType.toLowerCase();

    if (
      nameLower === "trace" ||
      contentTypeLower === "application/zip" ||
      attachment.path?.endsWith(".zip")
    ) {
      const bytes = readAttachmentBytes(attachment);
      if (bytes) {
        const fromTrace = extractContextFromTraceZip(bytes);
        if (fromTrace.page_url && !merged.page_url) {
          merged.page_url = fromTrace.page_url;
        }
        merged.console_errors.push(...fromTrace.console_errors);
        merged.failed_requests.push(...fromTrace.failed_requests);
        if (fromTrace.dom_snippet && !merged.dom_snippet) {
          merged.dom_snippet = fromTrace.dom_snippet;
        }
      }
    } else if (
      nameLower.includes("dom") ||
      nameLower === "error-context" ||
      contentTypeLower.includes("text/html")
    ) {
      const bytes = readAttachmentBytes(attachment);
      if (bytes && !merged.dom_snippet) {
        merged.dom_snippet = TEXT_DECODER.decode(bytes);
      }
    }
  }

  // Fallback: collect error lines from test stderr if console_errors is still empty
  if (merged.console_errors.length === 0 && result.stderr.length > 0) {
    for (const chunk of result.stderr) {
      const text = stripAnsi(
        typeof chunk === "string" ? chunk : chunk.toString("utf8"),
      ).trim();
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (
          trimmed.length > 0 &&
          /(?:error|exception|failed|uncaught)/i.test(trimmed)
        ) {
          merged.console_errors.push(trimmed);
          if (merged.console_errors.length >= MAX_CONSOLE_ERRORS) break;
        }
      }
      if (merged.console_errors.length >= MAX_CONSOLE_ERRORS) break;
    }
  }

  return merged;
}
