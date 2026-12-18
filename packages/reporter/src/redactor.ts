import type { DiagnosticPacketV1, FailedRequest } from "./schema.js";

export const REDACTED_PLACEHOLDER = "[REDACTED]" as const;

const SENSITIVE_HEADER_NAMES = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "api-key",
  "x-auth-token",
]);

const SENSITIVE_FIELD_NAMES =
  "password|passwd|pwd|secret|client_secret|clientSecret|access_token|accessToken|refresh_token|refreshToken|id_token|idToken|api_key|apiKey|apikey|private_key|privateKey|auth_token|authToken|session_token|sessionToken|authorization|cookie|set-cookie|x-api-key|cvv|credit_card|creditCard";

/**
 * Ordered text redaction rules executed on the CI runner before any payload leaves CI.
 * Covers HTTP auth/cookie/API-key headers, Bearer tokens, JWTs, AWS/GitHub/Stripe/TBB keys,
 * sensitive JSON/query/env fields, and URL embedded credentials.
 */
const TEXT_REDACTION_RULES: ReadonlyArray<{
  pattern: RegExp;
  replacement: string;
}> = [
  // HTTP header lines: Authorization, Cookie, Set-Cookie, x-api-key
  {
    pattern:
      /(\b(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token)\s*:\s*)([^\r\n"'`},]+)/gi,
    replacement: `$1${REDACTED_PLACEHOLDER}`,
  },
  // JSON string key-value pairs for sensitive headers/passwords/secrets
  {
    pattern: new RegExp(
      `(["']?(?:${SENSITIVE_FIELD_NAMES})["']?\\s*:\\s*["'])([^"']*)(["'])`,
      "gi",
    ),
    replacement: `$1${REDACTED_PLACEHOLDER}$3`,
  },
  // Bearer tokens (standalone or inside log lines)
  {
    pattern: /\b(Bearer\s+)[A-Za-z0-9\-._~+/]+=*/gi,
    replacement: `$1${REDACTED_PLACEHOLDER}`,
  },
  // Basic auth tokens
  {
    pattern: /\b(Basic\s+)[A-Za-z0-9+/=]{8,}/gi,
    replacement: `$1${REDACTED_PLACEHOLDER}`,
  },
  // JWTs (3-segment or truncated 2-segment starting with eyJ)
  {
    pattern:
      /\beyJ[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]{4,})?\b/g,
    replacement: REDACTED_PLACEHOLDER,
  },
  // AWS access key IDs (AKIA..., ASIA..., ABIA..., ACCA...)
  {
    pattern: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g,
    replacement: REDACTED_PLACEHOLDER,
  },
  // GitHub classic & fine-grained personal access tokens
  {
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
    replacement: REDACTED_PLACEHOLDER,
  },
  {
    pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    replacement: REDACTED_PLACEHOLDER,
  },
  // Stripe secret, restricted, publishable, and webhook keys
  {
    pattern: /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
    replacement: REDACTED_PLACEHOLDER,
  },
  {
    pattern: /\bwhsec_[A-Za-z0-9]{16,}\b/g,
    replacement: REDACTED_PLACEHOLDER,
  },
  // TBB / Spec.run API keys
  {
    pattern: /\b(?:tbb|sr)_(?:live|test)_[A-Za-z0-9_-]{12,}\b/g,
    replacement: REDACTED_PLACEHOLDER,
  },
  // URL embedded credentials (https://user:pass@host)
  {
    pattern: /(\bhttps?:\/\/)([^:@\s/]+:[^@\s/]+)(@)/gi,
    replacement: `$1${REDACTED_PLACEHOLDER}$3`,
  },
  // URL query parameters carrying secrets/tokens
  {
    pattern:
      /([?&](?:token|access_token|refresh_token|id_token|api_key|apikey|password|passwd|secret|auth|key|jwt|session_id|x-api-key)=)([^&\s"'<>]+)/gi,
    replacement: `$1${REDACTED_PLACEHOLDER}`,
  },
  // Loose key=value assignments in console logs / error messages
  {
    pattern:
      /(\b(?:password|passwd|pwd|secret|client_secret|access_token|refresh_token|api_key|x-api-key|aws_secret_access_key)\s*=\s*)([^\s&;,)"'<>]+)/gi,
    replacement: `$1${REDACTED_PLACEHOLDER}`,
  },
];

const PASSWORD_INPUT_TAG_RE = /<input\b[^>]*>/gi;
const SENSITIVE_INPUT_MARKER_RE =
  /\b(?:type\s*=\s*["']?password["']?|(?:name|id|data-testid|autocomplete)\s*=\s*["'][^"']*(?:pass|pwd|secret|token|api[-_]?key|cvv)[^"']*["'])/i;
const INPUT_VALUE_ATTR_RE = /(\bvalue\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s>]+)/gi;
const SENSITIVE_DATA_ATTR_RE =
  /(\b(?:data-(?:token|secret|api-key|auth|password|jwt)|content)\s*=\s*)(["'])([^"']*)(\2)/gi;
const SENSITIVE_META_TAG_RE =
  /<meta\b[^>]*\bname\s*=\s*["'][^"']*(?:csrf|token|secret|api[-_]?key)[^"']*["'][^>]*>/gi;

export function redactHeaders(
  headers: Record<string, string>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (SENSITIVE_HEADER_NAMES.has(key.toLowerCase())) {
      result[key] = REDACTED_PLACEHOLDER;
    } else {
      result[key] = redactText(value);
    }
  }
  return result;
}

export function redactText(input: string): string {
  let output = input;
  for (const rule of TEXT_REDACTION_RULES) {
    output = output.replace(rule.pattern, rule.replacement);
  }
  return output;
}

export function redactUrl(url: string): string {
  return redactText(url);
}

/**
 * Redacts password/secret `<input>` values, CSRF/token `<meta>` tags, sensitive `data-*`
 * attributes, and all general secret patterns inside a DOM snippet.
 */
export function redactDomSnippet(dom: string): string {
  let output = dom.replace(PASSWORD_INPUT_TAG_RE, (tag) => {
    if (!SENSITIVE_INPUT_MARKER_RE.test(tag)) {
      return tag;
    }
    return tag.replace(INPUT_VALUE_ATTR_RE, `$1"${REDACTED_PLACEHOLDER}"`);
  });

  output = output.replace(SENSITIVE_META_TAG_RE, (tag) =>
    tag.replace(
      /(\bcontent\s*=\s*)(["'])([^"']*)(\2)/gi,
      `$1$2${REDACTED_PLACEHOLDER}$4`,
    ),
  );

  output = output.replace(SENSITIVE_DATA_ATTR_RE, (match, prefix, quote, value, endQuote) => {
    // Only redact `content=` inside already-handled meta tags; always redact sensitive `data-*`
    if (/^content\s*=/i.test(prefix)) {
      return match;
    }
    if (!value) {
      return match;
    }
    return `${prefix}${quote}${REDACTED_PLACEHOLDER}${endQuote}`;
  });

  return redactText(output);
}

export function redactFailedRequest(request: FailedRequest): FailedRequest {
  return {
    method: request.method,
    url: redactUrl(request.url),
    status: request.status,
    ...(request.body_snippet !== undefined
      ? { body_snippet: redactText(request.body_snippet) }
      : {}),
  };
}

/**
 * Redacts all user- and runtime-derived string fields on a `DiagnosticPacketV1`.
 */
export function redactPacket(packet: DiagnosticPacketV1): DiagnosticPacketV1 {
  return {
    ...packet,
    error: {
      ...packet.error,
      message: redactText(packet.error.message),
      ...(packet.error.expected !== undefined
        ? { expected: redactText(packet.error.expected) }
        : {}),
      ...(packet.error.received !== undefined
        ? { received: redactText(packet.error.received) }
        : {}),
      ...(packet.error.locator !== undefined
        ? { locator: redactText(packet.error.locator) }
        : {}),
      ...(packet.error.code_frame !== undefined
        ? { code_frame: redactText(packet.error.code_frame) }
        : {}),
      stack_top: packet.error.stack_top.map((frame) => redactText(frame)),
    },
    context: {
      ...(packet.context.page_url !== undefined
        ? { page_url: redactUrl(packet.context.page_url) }
        : {}),
      console_errors: packet.context.console_errors.map((entry) =>
        redactText(entry),
      ),
      failed_requests: packet.context.failed_requests.map(redactFailedRequest),
      ...(packet.context.dom_snippet !== undefined
        ? { dom_snippet: redactDomSnippet(packet.context.dom_snippet) }
        : {}),
    },
  };
}
