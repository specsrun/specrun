import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { zipSync, strToU8 } from "fflate";
import type { TestCase, TestResult } from "@playwright/test/reporter";
import {
  DiagnosticPacketV1Schema,
  MAX_CODE_FRAME_LINES,
  MAX_CONSOLE_ERRORS,
  MAX_DOM_SNIPPET_CHARS,
  MAX_FAILED_REQUESTS,
  MAX_FAILED_REQUEST_BODY_CHARS,
  MAX_STACK_FRAMES,
  PACKET_TOKEN_MAX,
  REDACTED_PLACEHOLDER,
  buildDiagnosticPacket,
  categorizeError,
  compileDiagnosticPacket,
  compileDiagnosticPacketFromPlaywright,
  computeErrorFingerprint,
  computeTestUid,
  estimatePacketTokens,
  extractAppStackTop,
  redactHeaders,
} from "./index.js";

const PLANTED_SECRETS = {
  jwt: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyXzEyMyIsImVtYWlsIjoiY3RvQGV4YW1wbGUuY29tIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
  bearer: "bearer_raw_secret_token_9988776655",
  cookie: "session_cookie_secret_value_abc123",
  setCookie: "sid_set_cookie_secret_xyz789",
  apiKeyHeader: "x_api_key_secret_445566",
  awsKey: ["AKIA", "IOSFODNN7EXAMPLE"].join(""),
  ghpToken: ["ghp", "1234567890abcdefABCDEF1234567890abcd"].join("_"),
  ghoToken: ["gho", "abcdef1234567890ABCDEF1234567890abcd"].join("_"),
  ghPat: ["github", "pat", "11ABCDEFG0123456789", "xyzABCDEFGHIJKLMNOPQ"].join("_"),
  stripeSk: ["sk", "live", "51AbCdEfGhIjKlMnOpQrStUvWxYz123456"].join("_"),
  stripeRk: ["rk", "live", "51ZyXwVuTsRqPoNmLkJiHgFeDcBa654321"].join("_"),
  jsonPassword: "SuperSecretJsonPassword!99",
  jsonSecret: "top_secret_client_val_42",
  domPasswordA: "Hunter2DomPassword!",
  domPasswordB: "ReverseAttrPassword#88",
  csrfToken: "csrf_meta_secret_987654321",
  urlPass: "dbpass_in_url_777",
};

function buildPathologicalDomWithSecrets(): string {
  const fillerRows = Array.from({ length: 400 }, (_, i) =>
    `<tr data-row="${i}"><td>Item ${i}</td><td>SKU-${i.toString().padStart(5, "0")}</td><td>Description padding text to inflate DOM beyond 50 kilobytes for stress testing</td></tr>`,
  ).join("\n");

  return [
    "<!doctype html><html><head>",
    `<meta name="csrf-token" content="${PLANTED_SECRETS.csrfToken}">`,
    "<style>.huge { color: red; } /* " + "x".repeat(4000) + " */</style>",
    `<script>window.__BOOT__ = { token: "${PLANTED_SECRETS.jwt}" };</script>`,
    "</head><body>",
    `<svg viewBox="0 0 100 100"><path d="${"M0 0 ".repeat(1000)}"/></svg>`,
    `<table><tbody>${fillerRows.slice(0, 26000)}</tbody></table>`,
    `<div data-testid="order-summary">`,
    `  <input type="password" name="card_pin" value="${PLANTED_SECRETS.domPasswordA}" />`,
    `  <input value="${PLANTED_SECRETS.domPasswordB}" type="password" id="confirm-pwd" />`,
    `  <span data-testid="order-total">₹999</span>`,
    `  <div role="alert" data-api-key="${PLANTED_SECRETS.apiKeyHeader}">Could not apply promo (${PLANTED_SECRETS.stripeSk})</div>`,
    `</div>`,
    `<table><tbody>${fillerRows.slice(26000)}</tbody></table>`,
    "</body></html>",
  ].join("\n");
}

describe("T14: CI-side diagnostic packet builder, redactor, and token cap", () => {
  it("produces deterministic xxHash64 test_uid and normalized error_fingerprint", async () => {
    const posix = await computeTestUid(
      "e2e/checkout.spec.ts",
      "Checkout > applies promo code",
    );
    const windows = await computeTestUid(
      ".\\e2e\\checkout.spec.ts",
      "Checkout > applies promo code",
    );
    assert.equal(posix.hex, windows.hex);
    assert.equal(posix.u64, windows.u64);
    assert.equal(posix.hex.length, 16);

    const fp1 = await computeErrorFingerprint(
      "\u001b[31mTimeout 30000ms exceeded\u001b[0m at 2026-12-16T18:41:12.123Z for request 550e8400-e29b-41d4-a716-446655440000 on http://localhost:51234/api",
    );
    const fp2 = await computeErrorFingerprint(
      "Timeout 15000ms exceeded at 2026-12-17T01:02:03.999Z for request 123e4567-e89b-12d3-a456-426614174000 on http://localhost:60999/api",
    );
    assert.equal(fp1.hex, fp2.hex);
    assert.equal(fp1.u64, fp2.u64);
  });

  it("categorizes all 5 failure categories accurately", () => {
    assert.equal(
      categorizeError(
        "expect(locator).toHaveText('₹899') failed — received '₹999'",
        "failed",
        [{ method: "POST", url: "/api/promo", status: 500 }],
      ),
      "assertion",
    );
    assert.equal(
      categorizeError("Test timeout of 30000ms exceeded.", "timed_out", []),
      "timeout",
    );
    assert.equal(
      categorizeError("API returned HTTP 503 Service Unavailable", "failed", [
        { method: "GET", url: "/api/health", status: 503 },
      ]),
      "network_5xx",
    );
    assert.equal(
      categorizeError(
        "Error: strict mode violation: getByRole('button') resolved to 3 elements",
        "failed",
        [],
      ),
      "locator",
    );
    assert.equal(
      categorizeError(
        "Error: Target page, context or browser has been closed",
        "failed",
        [],
      ),
      "crash",
    );
  });

  it("strips node_modules and Playwright internal frames from stack_top", () => {
    const rawStack = [
      "Error: expect(locator).toHaveText('₹899') failed",
      "    at Object.toHaveText (/repo/node_modules/@playwright/test/lib/expect.js:120:15)",
      "    at /repo/node_modules/playwright-core/lib/client/channelOwner.js:75:19",
      "    at node:internal/process/task_queues:95:5",
      "    at applyPromo (/repo/e2e/helpers/checkout.ts:18:11)",
      "    at /repo/e2e/checkout.spec.ts:42:55",
      "    at /repo/e2e/fixtures/auth.ts:10:3",
      "    at /repo/e2e/fixtures/cart.ts:22:7",
      "    at /repo/e2e/fixtures/db.ts:31:9",
      "    at /repo/e2e/fixtures/extra-frame-over-cap.ts:99:1",
    ].join("\n");

    const frames = extractAppStackTop(rawStack, "/repo");
    assert.equal(frames.length, MAX_STACK_FRAMES);
    assert.deepEqual(frames, [
      "e2e/helpers/checkout.ts:18:11",
      "e2e/checkout.spec.ts:42:55",
      "e2e/fixtures/auth.ts:10:3",
      "e2e/fixtures/cart.ts:22:7",
      "e2e/fixtures/db.ts:31:9",
    ]);
    for (const frame of frames) {
      assert.ok(!frame.includes("node_modules"));
      assert.ok(!frame.includes("playwright"));
      assert.ok(!frame.startsWith("node:"));
    }
  });

  it("redacts all planted secrets with 0 leaks and enforces < 1,200 tokens on a pathological 50 KB DOM + 100 console errors fixture", async () => {
    const hugeDom = buildPathologicalDomWithSecrets();
    assert.ok(
      Buffer.byteLength(hugeDom, "utf8") > 50_000,
      `Expected >50KB DOM fixture, got ${Buffer.byteLength(hugeDom, "utf8")} bytes`,
    );

    const consoleErrors = [
      `Authorization: Bearer ${PLANTED_SECRETS.bearer}`,
      `Failed auth with JWT ${PLANTED_SECRETS.jwt} and AWS key ${PLANTED_SECRETS.awsKey}`,
      `GitHub tokens leaked: ${PLANTED_SECRETS.ghpToken} ${PLANTED_SECRETS.ghoToken} ${PLANTED_SECRETS.ghPat}`,
      `Stripe keys: ${PLANTED_SECRETS.stripeSk} and ${PLANTED_SECRETS.stripeRk}`,
      `Headers Cookie: ${PLANTED_SECRETS.cookie} Set-Cookie: ${PLANTED_SECRETS.setCookie} x-api-key: ${PLANTED_SECRETS.apiKeyHeader}`,
      ...Array.from(
        { length: 95 },
        (_, i) =>
          `Console error #${i}: repeated failure payload {"password":"${PLANTED_SECRETS.jsonPassword}"}`,
      ),
    ];

    const failedRequests = [
      {
        method: "POST",
        url: `https://admin:${PLANTED_SECRETS.urlPass}@app.example.com/api/v1/promo/apply?api_key=${PLANTED_SECRETS.apiKeyHeader}&token=${PLANTED_SECRETS.jwt}`,
        status: 500,
        body_snippet: JSON.stringify({
          error: "coupon_service_timeout",
          password: PLANTED_SECRETS.jsonPassword,
          client_secret: PLANTED_SECRETS.jsonSecret,
          stripe: PLANTED_SECRETS.stripeSk,
          aws: PLANTED_SECRETS.awsKey,
          padding: "A".repeat(800),
        }),
      },
      ...Array.from({ length: 12 }, (_, i) => ({
        method: "GET",
        url: `https://app.example.com/api/v1/item/${i}?access_token=${PLANTED_SECRETS.ghpToken}`,
        status: 502,
        body_snippet: `Gateway error ${i} Bearer ${PLANTED_SECRETS.bearer} ${"B".repeat(500)}`,
      })),
    ];

    const verboseCodeFrame = Array.from(
      { length: 18 },
      (_, i) =>
        `${i === 9 ? ">" : " "}${33 + i}| const line${i} = await page.getByTestId('order-total').textContent();`,
    ).join("\n");

    const compiled = await compileDiagnosticPacket({
      specFile: "/workspace/e2e/checkout.spec.ts",
      rootDir: "/workspace",
      line: 42,
      title: "Checkout > applies promo code and shows discounted total",
      attempt: 1,
      durationMs: 4820,
      status: "failed",
      errorMessage: [
        `expect(locator).toHaveText('₹899') failed — Authorization: Bearer ${PLANTED_SECRETS.bearer}`,
        "Locator: getByTestId('order-total')",
        `Expected string: "₹899"`,
        `Received string: "₹999 (jwt=${PLANTED_SECRETS.jwt})"`,
      ].join("\n"),
      errorStack: [
        "Error: expect(locator).toHaveText('₹899') failed",
        "    at /workspace/node_modules/@playwright/test/lib/matchers.js:55:12",
        "    at /workspace/e2e/checkout.spec.ts:42:55",
        "    at /workspace/e2e/helpers/promo.ts:14:9",
      ].join("\n"),
      codeFrame: verboseCodeFrame,
      pageUrl: `https://app.example.com/checkout?token=${PLANTED_SECRETS.jwt}`,
      consoleErrors,
      failedRequests,
      domSnippet: hugeDom,
    });

    const { packet, estimatedTokens } = compiled;
    const serialized = JSON.stringify(packet);

    // 1. Valid zod schema
    const parsed = DiagnosticPacketV1Schema.safeParse(packet);
    assert.equal(parsed.success, true, `Schema errors: ${JSON.stringify(parsed.error?.issues)}`);

    // 2. Zero leaked secrets anywhere in serialized packet
    for (const [label, secretValue] of Object.entries(PLANTED_SECRETS)) {
      assert.ok(
        !serialized.includes(secretValue),
        `Secret "${label}" leaked into serialized diagnostic packet!`,
      );
    }
    assert.ok(serialized.includes(REDACTED_PLACEHOLDER));

    // 3. Hard structural caps enforced
    assert.ok(packet.error.stack_top.length <= MAX_STACK_FRAMES);
    assert.ok(packet.context.console_errors.length <= MAX_CONSOLE_ERRORS);
    assert.ok(packet.context.failed_requests.length <= MAX_FAILED_REQUESTS);
    for (const req of packet.context.failed_requests) {
      if (req.body_snippet) {
        assert.ok(req.body_snippet.length <= MAX_FAILED_REQUEST_BODY_CHARS);
      }
    }
    if (packet.error.code_frame) {
      assert.ok(
        packet.error.code_frame.split("\n").length <= MAX_CODE_FRAME_LINES,
      );
    }
    if (packet.context.dom_snippet) {
      assert.ok(packet.context.dom_snippet.length <= MAX_DOM_SNIPPET_CHARS);
    }

    // 4. Hard token cap < 1,200 tokens
    assert.ok(
      estimatedTokens < PACKET_TOKEN_MAX,
      `Expected < ${PACKET_TOKEN_MAX} tokens, got ${estimatedTokens}`,
    );
    assert.equal(estimatePacketTokens(packet), estimatedTokens);

    // 5. High-signal fields preserved
    assert.equal(packet.v, 1);
    assert.equal(packet.test.file, "e2e/checkout.spec.ts");
    assert.equal(packet.test.line, 42);
    assert.equal(packet.error.category, "assertion");
    assert.equal(packet.error.locator, "getByTestId('order-total')");
    assert.equal(packet.error.expected, "₹899");
    assert.deepEqual(packet.error.stack_top, [
      "e2e/checkout.spec.ts:42:55",
      "e2e/helpers/promo.ts:14:9",
    ]);
  });

  it("extracts context from Playwright trace.zip attachments via fflate and redacts headers/bodies", async () => {
    const responseBody = JSON.stringify({
      error: "coupon_service_timeout",
      api_key: PLANTED_SECRETS.stripeRk,
      jwt: PLANTED_SECRETS.jwt,
    });
    const traceEvents = [
      JSON.stringify({
        type: "before",
        method: "goto",
        params: {
          url: `https://app.example.com/checkout?api_key=${PLANTED_SECRETS.apiKeyHeader}`,
        },
      }),
      JSON.stringify({
        type: "console",
        messageType: "error",
        text: `TypeError: Cannot read properties of undefined (reading 'discount') token=${PLANTED_SECRETS.ghpToken}`,
      }),
    ].join("\n");

    const networkEvents = JSON.stringify({
      type: "resource-snapshot",
      snapshot: {
        request: {
          method: "POST",
          url: "https://app.example.com/api/v1/promo/apply",
        },
        response: {
          status: 500,
          content: {
            mimeType: "application/json",
            _sha1: "body123.json",
          },
        },
      },
    });

    const traceZip = zipSync({
      "0-trace.trace": strToU8(traceEvents),
      "0-trace.network": strToU8(networkEvents),
      "resources/body123.json": strToU8(responseBody),
    });

    const mockTest = {
      title: "applies promo code and shows discounted total",
      location: { file: "/repo/e2e/checkout.spec.ts", line: 42, column: 5 },
      titlePath: () => [
        "",
        "chromium",
        "e2e/checkout.spec.ts",
        "Checkout",
        "applies promo code and shows discounted total",
      ],
      outcome: () => "unexpected",
      parent: { project: () => ({ name: "chromium" }) },
    } as unknown as TestCase;

    const mockResult = {
      status: "failed",
      retry: 0,
      duration: 4820,
      error: {
        message: "expect(locator).toHaveText('₹899') failed\nLocator: getByTestId('order-total')\nExpected string: \"₹899\"\nReceived string: \"₹999\"",
        stack:
          "Error: expect(locator).toHaveText('₹899') failed\n    at /repo/e2e/checkout.spec.ts:42:55",
        snippet:
          "  40 | await page.getByRole('button', { name: 'Apply' }).click();\n  41 |\n> 42 | await expect(page.getByTestId('order-total')).toHaveText('₹899');\n     |                                              ^\n  43 |",
        location: { file: "/repo/e2e/checkout.spec.ts", line: 42, column: 55 },
      },
      errors: [],
      steps: [],
      stderr: [],
      stdout: [],
      attachments: [
        {
          name: "trace",
          contentType: "application/zip",
          body: Buffer.from(traceZip),
        },
        {
          name: "error-context",
          contentType: "text/html",
          body: Buffer.from(
            `<div data-testid="order-summary"><input type="password" value="${PLANTED_SECRETS.domPasswordA}" /><span data-testid="order-total">₹999</span><div role="alert">Could not apply promo</div></div>`,
          ),
        },
      ],
    } as unknown as TestResult;

    const compiled = await compileDiagnosticPacketFromPlaywright(
      mockTest,
      mockResult,
      { rootDir: "/repo" },
    );

    const { packet, estimatedTokens } = compiled;
    const serialized = JSON.stringify(packet);

    assert.equal(DiagnosticPacketV1Schema.safeParse(packet).success, true);
    assert.equal(
      packet.test.title,
      "Checkout > applies promo code and shows discounted total",
    );
    assert.equal(packet.context.failed_requests.length, 1);
    assert.equal(packet.context.failed_requests[0]?.status, 500);
    assert.ok(packet.context.console_errors[0]?.includes("TypeError"));
    assert.ok(packet.context.page_url?.startsWith("https://app.example.com/checkout"));
    assert.ok(packet.context.dom_snippet?.includes("order-total"));
    assert.ok(!serialized.includes(PLANTED_SECRETS.stripeRk));
    assert.ok(!serialized.includes(PLANTED_SECRETS.jwt));
    assert.ok(!serialized.includes(PLANTED_SECRETS.ghpToken));
    assert.ok(!serialized.includes(PLANTED_SECRETS.apiKeyHeader));
    assert.ok(!serialized.includes(PLANTED_SECRETS.domPasswordA));
    assert.ok(
      estimatedTokens < PACKET_TOKEN_MAX,
      `Expected < ${PACKET_TOKEN_MAX} tokens, got ${estimatedTokens}`,
    );

    // Direct helper check for buildDiagnosticPacket & redactHeaders
    const direct = await buildDiagnosticPacket({
      specFile: "e2e/checkout.spec.ts",
      line: 10,
      title: "Checkout > direct",
      attempt: 1,
      durationMs: 120,
      status: "failed",
      errorMessage: "Assertion failed",
    });
    assert.equal(direct.v, 1);

    const redactedHeaders = redactHeaders({
      Authorization: `Bearer ${PLANTED_SECRETS.bearer}`,
      Cookie: PLANTED_SECRETS.cookie,
      "Set-Cookie": PLANTED_SECRETS.setCookie,
      "X-API-Key": PLANTED_SECRETS.apiKeyHeader,
      "Content-Type": "application/json",
    });
    assert.equal(redactedHeaders.Authorization, REDACTED_PLACEHOLDER);
    assert.equal(redactedHeaders.Cookie, REDACTED_PLACEHOLDER);
    assert.equal(redactedHeaders["Set-Cookie"], REDACTED_PLACEHOLDER);
    assert.equal(redactedHeaders["X-API-Key"], REDACTED_PLACEHOLDER);
    assert.equal(redactedHeaders["Content-Type"], "application/json");
  });
});
