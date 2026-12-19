import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { zipSync } from "fflate";
import type { TestCase, TestResult, TestStep } from "@playwright/test/reporter";
import * as pkgIndex from "./index.js";
import {
  buildDiagnosticPacket,
  buildDiagnosticPacketFromPlaywright,
  categorizeError,
  detectCiEnvironment,
  enforceTokenBudget,
  estimateTokens,
  extractAppStackTop,
  extractCodeFrame,
  extractContextFromPlaywrightResult,
  extractContextFromTraceZip,
  extractExpectedAndReceived,
  extractLocator,
  extractLocatorHints,
  extractPrimaryErrorMessage,
  formatPlaywrightFullTitle,
  mapPlaywrightStatus,
  parseGitHubPrNumber,
  pruneDomSnippet,
  redactDomSnippet,
  redactHeaders,
  redactText,
  REDACTED_PLACEHOLDER,
  toRelativePath,
  type DiagnosticPacketV1,
} from "./index.js";

function makeOversizedPacket(): DiagnosticPacketV1 {
  return {
    v: 1,
    test: {
      uid: "0123456789abcdef",
      file: "e2e/very/deep/path/checkout.spec.ts",
      line: 42,
      title: "Checkout > extreme token pressure test",
      attempt: 1,
      duration_ms: 9000,
      status: "failed",
    },
    error: {
      category: "assertion",
      fingerprint: "fedcba9876543210",
      message: "Assertion failed: ".concat("x".repeat(480)),
      expected: "E".repeat(230),
      received: "R".repeat(230),
      locator: "getByTestId('order-total')",
      code_frame: Array.from(
        { length: 12 },
        (_, i) => `${i === 6 ? ">" : " "}${i + 1}| const line_${i} = "${"a".repeat(120)}";`,
      ).join("\n"),
      stack_top: Array.from(
        { length: 7 },
        (_, i) => `e2e/helpers/layer_${i}/very_long_helper_module_name.ts:${10 + i}:5`,
      ),
    },
    context: {
      page_url: "https://app.example.com/checkout/" + "segment/".repeat(20),
      console_errors: Array.from(
        { length: 8 },
        (_, i) => `Console error #${i}: ${"err ".repeat(60)}`,
      ),
      failed_requests: Array.from({ length: 6 }, (_, i) => ({
        method: "POST",
        url: `https://api.example.com/v1/checkout/step-${i}/validate`,
        status: 500 + (i % 4),
        body_snippet: `{"error":"boom_${i}","detail":"${"d".repeat(280)}"}`,
      })),
      dom_snippet: `<div id="root">${"<span>item</span>".repeat(100)}</div>`,
    },
  };
}

describe("ci-env: all CI providers, PR refs, shard env vars, and fallbacks", () => {
  it("detects GitHub Actions with GITHUB_REF_NAME, refs/heads/, invalid SHA, and PR ref", () => {
    assert.equal(parseGitHubPrNumber({ GITHUB_REF: "refs/pull/42/merge" }), 42);
    assert.equal(parseGitHubPrNumber({ GITHUB_REF: "refs/heads/main" }), 0);

    const ghRefName = detectCiEnvironment(undefined, {
      GITHUB_ACTIONS: "true",
      GITHUB_REF_NAME: "release-1",
      GITHUB_SHA: "not-a-valid-sha",
      PLAYWRIGHT_SHARD_INDEX: "2",
      PLAYWRIGHT_SHARD_TOTAL: "4",
    });
    assert.equal(ghRefName.ci_provider, "github_actions");
    assert.equal(ghRefName.branch, "release-1");
    assert.equal(ghRefName.git_sha, "0".repeat(40));
    assert.equal(ghRefName.shard_index, 2);
    assert.equal(ghRefName.shard_total, 4);

    const ghHeads = detectCiEnvironment(undefined, {
      GITHUB_RUN_ID: "999",
      GITHUB_REF: "refs/heads/feat/ci-branch",
    });
    assert.equal(ghHeads.branch, "feat/ci-branch");

    const ghUnknown = detectCiEnvironment(undefined, {
      GITHUB_ACTIONS: "true",
    });
    assert.equal(ghUnknown.branch, "unknown");
    assert.equal(ghUnknown.ci_run_key, "github:unknown/repo:0:1");
  });

  it("detects GitLab CI, CircleCI, Buildkite, generic CI, and local environments", () => {
    const gitlab = detectCiEnvironment(undefined, {
      GITLAB_CI: "true",
      CI_PIPELINE_ID: "777",
      CI_PROJECT_PATH: "acme/web",
      CI_COMMIT_SHA: "A".repeat(40),
      CI_COMMIT_REF_NAME: "feat/mr",
      CI_MERGE_REQUEST_IID: "18",
      CI_PIPELINE_URL: "https://gitlab.example/pipelines/777",
    });
    assert.equal(gitlab.ci_provider, "gitlab_ci");
    assert.equal(gitlab.ci_run_key, "gitlab:acme/web:777");
    assert.equal(gitlab.git_sha, "a".repeat(40));
    assert.equal(gitlab.branch, "feat/mr");
    assert.equal(gitlab.pr_number, 18);
    assert.equal(gitlab.ci_run_url, "https://gitlab.example/pipelines/777");

    const gitlabDefaults = detectCiEnvironment(undefined, { GITLAB_CI: "true" });
    assert.equal(gitlabDefaults.branch, "unknown");
    assert.equal(gitlabDefaults.pr_number, 0);

    const circle = detectCiEnvironment(undefined, {
      CIRCLECI: "true",
      CIRCLE_WORKFLOW_ID: "wf-123",
      CIRCLE_PROJECT_REPONAME: "shop",
      CIRCLE_SHA1: "b".repeat(40),
      CIRCLE_BRANCH: "main",
      CIRCLE_BUILD_URL: "https://circleci.com/gh/acme/shop/1",
    });
    assert.equal(circle.ci_provider, "circleci");
    assert.equal(circle.ci_run_key, "circleci:shop:wf-123");
    assert.equal(circle.branch, "main");

    const circleFallback = detectCiEnvironment(undefined, {
      CIRCLECI: "true",
      CIRCLE_BUILD_NUM: "55",
    });
    assert.equal(circleFallback.ci_run_key, "circleci:unknown:55");

    const bk = detectCiEnvironment(undefined, {
      BUILDKITE: "true",
      BUILDKITE_BUILD_ID: "bk-1",
      BUILDKITE_COMMIT: "c".repeat(40),
      BUILDKITE_BRANCH: "feat/bk",
      BUILDKITE_PULL_REQUEST: "91",
      BUILDKITE_BUILD_URL: "https://buildkite.com/acme/web/builds/1",
    });
    assert.equal(bk.ci_provider, "buildkite");
    assert.equal(bk.ci_run_key, "buildkite:bk-1");
    assert.equal(bk.pr_number, 91);

    const bkDefault = detectCiEnvironment(undefined, {
      BUILDKITE: "true",
      BUILDKITE_PULL_REQUEST: "false",
    });
    assert.equal(bkDefault.pr_number, 0);
    assert.equal(bkDefault.branch, "unknown");

    const generic = detectCiEnvironment(undefined, {
      CI: "true",
      GIT_BRANCH: "ci-custom",
      PLAYWRIGHT_SHARD_INDEX: "bad",
    });
    assert.equal(generic.ci_provider, "generic_ci");
    assert.equal(generic.branch, "ci-custom");
    assert.equal(generic.shard_index, 1);
  });
});

describe("token-budget: progressive multi-stage trimming down to strict caps", () => {
  it("progressively trims DOM, failed_requests, console_errors, code_frame/stack_top, and message under tight budgets", () => {
    assert.equal(estimateTokens(""), 0);

    const huge = makeOversizedPacket();

    // Very tight budget forces Stages 1 -> 2 -> 3 -> 4 -> 5
    const squeezed = enforceTokenBudget(huge, 180);
    assert.equal(squeezed.context.dom_snippet, undefined);
    assert.ok(squeezed.context.failed_requests.length <= 1);
    assert.equal(squeezed.context.failed_requests[0]?.body_snippet, undefined);
    assert.equal(squeezed.context.console_errors.length, 0);
    assert.equal(squeezed.error.code_frame, undefined);
    assert.ok(squeezed.error.stack_top.length <= 1);
    assert.ok(squeezed.error.message.length <= 240);
    assert.ok((squeezed.error.expected?.length ?? 0) <= 100);
    assert.ok((squeezed.error.received?.length ?? 0) <= 100);

    // Medium budget exercises intermediate Stage 1/2/3/4 caps and code frame without `>` focus marker
    const noMarker: DiagnosticPacketV1 = {
      ...huge,
      error: {
        ...huge.error,
        code_frame: Array.from({ length: 10 }, (_, i) => ` ${i + 1}| line ${i}`).join("\n"),
      },
    };
    const medium = enforceTokenBudget(noMarker, 500);
    assert.ok(medium.error.stack_top.length <= 5);
  });
});

describe("error-analyzer: status mapping, categorization, locators, stacks, code frames", () => {
  it("maps all Playwright result statuses and categorizes fallback 5xx & unknown crashes", () => {
    assert.equal(mapPlaywrightStatus("passed", "flaky"), "flaky");
    assert.equal(mapPlaywrightStatus("passed"), "passed");
    assert.equal(mapPlaywrightStatus("timedOut"), "timed_out");
    assert.equal(mapPlaywrightStatus("skipped"), "skipped");
    assert.equal(mapPlaywrightStatus("interrupted"), "failed");
    assert.equal(mapPlaywrightStatus("unknown"), "failed");

    // 5xx via failedRequests when error text is generic
    assert.equal(
      categorizeError("Something went wrong", "failed", [
        { method: "GET", url: "/api", status: 502 },
      ]),
      "network_5xx",
    );
    // 5xx via message text
    assert.equal(categorizeError("503 Service Unavailable", "failed", []), "network_5xx");
    // Unmatched generic error falls back to crash
    assert.equal(categorizeError("Unexpected state", "failed", []), "crash");
  });

  it("extracts expected/received inline, locators from waiting/strict/steps, code frames from disk, and primary messages", async () => {
    const inlineDiff = extractExpectedAndReceived(
      "toHaveText('Paid') failed; got 'Pending'",
    );
    assert.equal(inlineDiff.expected, "Paid");
    assert.equal(inlineDiff.received, "Pending");

    const quotedDiff = extractExpectedAndReceived(
      'Expected: "Hello"\nReceived: \'World\'',
    );
    assert.equal(quotedDiff.expected, "Hello");
    assert.equal(quotedDiff.received, "World");

    assert.equal(
      extractLocator("waiting for getByRole('button', { name: 'Pay' })"),
      "getByRole('button', { name: 'Pay' })",
    );
    assert.equal(
      extractLocator("strict mode violation: locator('.item') resolved to 3 elements"),
      "locator('.item')",
    );

    const stepWithParam = {
      title: "click",
      error: { message: "boom" },
      params: { locator: "getByTestId('pay-btn')" },
      steps: [],
    } as unknown as TestStep;
    assert.equal(extractLocator("generic error", [stepWithParam]), "getByTestId('pay-btn')");

    const stepWithSubtitle = {
      title: "outer",
      steps: [
        {
          title: "inner",
          error: { message: "boom" },
          subtitle: "page.locator('#submit')",
          steps: [],
        },
      ],
    } as unknown as TestStep;
    assert.equal(
      extractLocator("generic error", [stepWithSubtitle]),
      "page.locator('#submit')",
    );
    assert.equal(extractLocator("generic error", []), undefined);

    // Stack extraction: empty, file:// prefix, relative outside rootDir, >5 frames capped
    assert.deepEqual(extractAppStackTop(undefined), []);
    assert.equal(toRelativePath("file:///other/place/a.spec.ts", "/workspace/app"), "/other/place/a.spec.ts");
    const stack = [
      "Error: boom",
      "    at node:internal/process:1:1",
      "    at internal/modules/cjs:2:2",
      "    at /app/node_modules/pkg/index.js:3:3",
      "    at /app/e2e/a.spec.ts:1:1",
      "    at /app/e2e/b.spec.ts:2:2",
      "    at /app/e2e/c.spec.ts:3:3",
      "    at /app/e2e/d.spec.ts:4:4",
      "    at /app/e2e/e.spec.ts:5:5",
      "    at /app/e2e/f.spec.ts:6:6",
    ].join("\n");
    assert.equal(extractAppStackTop(stack, "/app").length, 5);

    // Code frame from real file on disk + snippet without `>` + missing file fallback
    const tmp = await mkdtemp(path.join(os.tmpdir(), "specrun-codeframe-"));
    try {
      const specFile = path.join(tmp, "sample.spec.ts");
      await writeFile(
        specFile,
        Array.from({ length: 12 }, (_, i) => `const x${i + 1} = "${"z".repeat(180)}";`).join("\n"),
        "utf8",
      );
      const fromDisk = extractCodeFrame(undefined, { file: specFile, line: 6, column: 1 });
      assert.ok(fromDisk?.includes(">6|"));
      assert.ok(fromDisk?.includes("…"));

      assert.equal(
        extractCodeFrame(undefined, { file: path.join(tmp, "missing.ts"), line: 1, column: 1 }),
        undefined,
      );
      assert.equal(extractCodeFrame({ snippet: "   | ^^^^\n" }), undefined);
      const noCaretSnippet = extractCodeFrame({
        snippet: "1 | a\n2 | b\n3 | c\n4 | d\n5 | e\n6 | f\n7 | g\n8 | h",
      });
      assert.ok(noCaretSnippet);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }

    // extractPrimaryErrorMessage stops at Call log: and handles empty message
    assert.equal(extractPrimaryErrorMessage({ message: "   " }, "fallback"), "fallback");
    assert.equal(
      extractPrimaryErrorMessage({
        message: "Line 1\nLine 2\nCall log:\n  - waiting forever",
      }),
      "Line 1 — Line 2",
    );
  });
});

describe("context-extractor, redactor, and packet-builder edge cases", () => {
  it("extracts all locator hint types and prunes DOM with fallback markers and ellipsis", () => {
    assert.deepEqual(extractLocatorHints(undefined), []);
    const hints = extractLocatorHints(
      `[data-id="abc"] #submit getByRole('button', { name: 'Save' }) .primary-btn`,
    );
    assert.ok(hints.includes('data-id="abc"'));
    assert.ok(hints.includes('id="submit"'));
    assert.ok(hints.includes('role="button"'));
    assert.ok(hints.includes("Save"));
    assert.ok(hints.includes("primary-btn"));

    assert.equal(pruneDomSnippet("   "), undefined);
    // Fallback marker `<main` when locator has no match
    const bigWithMain = `${"<div>pad</div>".repeat(30)}<main><p>Error here</p></main>${"<div>tail</div>".repeat(30)}`;
    const prunedMain = pruneDomSnippet(bigWithMain, "getByTestId('missing')", 120);
    assert.ok(prunedMain && prunedMain.length <= 120);
    assert.ok(prunedMain.includes("<main"));

    // No marker at all -> head truncation with trailing ellipsis
    const plain = "x".repeat(200);
    const prunedPlain = pruneDomSnippet(plain, undefined, 50);
    assert.equal(prunedPlain?.length, 50);
    assert.ok(prunedPlain?.endsWith("…"));
  });

  it("extracts trace.zip edge cases: empty/corrupt zip, goto URL, pageError, sha1 resource bodies, HTML attachments, stderr fallback", async () => {
    assert.deepEqual(extractContextFromTraceZip(new Uint8Array(0)), {
      console_errors: [],
      failed_requests: [],
    });
    assert.deepEqual(extractContextFromTraceZip(Buffer.from("not-a-zip")), {
      console_errors: [],
      failed_requests: [],
    });

    const traceNdjson = [
      "not-json",
      "{invalid-json",
      JSON.stringify({ type: "before", method: "goto", params: { url: "https://app.test/cart" } }),
      JSON.stringify({ type: "event", method: "pageError", params: { error: { value: "Uncaught Boom" } } }),
      JSON.stringify({
        type: "resource-snapshot",
        snapshot: {
          request: { method: "post", url: "https://api.test/pay" },
          response: {
            status: 500,
            content: { _sha1: "body123", mimeType: "application/json" },
          },
        },
      }),
      JSON.stringify({
        type: "resource-snapshot",
        snapshot: {
          request: { method: "GET", url: "https://api.test/img" },
          response: {
            status: 404,
            content: { _sha1: "bin123", mimeType: "image/png" },
          },
        },
      }),
    ].join("\n");

    const zipBytes = zipSync({
      "test.trace": Buffer.from(traceNdjson, "utf8"),
      "resources/body123": Buffer.from('{"error":"declined"}', "utf8"),
      "resources/bin123": Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      "snapshot.html": Buffer.from("<main>Cart empty</main>", "utf8"),
    });

    const extracted = extractContextFromTraceZip(zipBytes);
    assert.equal(extracted.page_url, "https://app.test/cart");
    assert.deepEqual(extracted.console_errors, ["Uncaught Boom"]);
    assert.equal(extracted.failed_requests.length, 2);
    assert.equal(extracted.failed_requests[0]?.body_snippet, '{"error":"declined"}');
    assert.equal(extracted.failed_requests[1]?.body_snippet, undefined);
    assert.equal(extracted.dom_snippet, "<main>Cart empty</main>");

    // Result with missing attachment file path + HTML buffer attachment + stderr fallback
    const ctx = extractContextFromPlaywrightResult({
      attachments: [
        { name: "trace", contentType: "application/zip", path: "/nonexistent/trace.zip" },
        { name: "dom-snapshot", contentType: "text/html", body: Buffer.from("<div>DOM</div>") },
      ],
      stderr: [Buffer.from("normal log\nUnhandled exception: crash\nError: failed to connect\n")],
    });
    assert.equal(ctx.dom_snippet, "<div>DOM</div>");
    assert.equal(ctx.console_errors.length, 2);
  });

  it("redacts headers, sensitive DOM meta/data attrs, and covers barrel exports + packet-builder helpers", async () => {
    assert.equal(typeof pkgIndex.SpecRunReporter, "function");
    assert.equal(typeof pkgIndex.runShardCli, "function");

    const headers = redactHeaders({
      Authorization: "Bearer supersecret",
      "X-Custom": "token=abc1234567890",
      "Content-Type": "application/json",
    });
    assert.equal(headers.Authorization, REDACTED_PLACEHOLDER);
    assert.equal(headers["Content-Type"], "application/json");
    assert.ok(redactText("Basic dXNlcjpwYXNzMTIzNA==").includes(REDACTED_PLACEHOLDER));

    const dom = redactDomSnippet(
      '<meta name="csrf-token" content="secret-csrf" /><div data-token="tok123" data-secret="" content="keep">ok</div><input type="text" value="visible" />',
    );
    assert.ok(!dom.includes("secret-csrf"));
    assert.ok(!dom.includes("tok123"));
    assert.ok(dom.includes('value="visible"'));
    assert.ok(dom.includes('content="keep"'));

    // formatPlaywrightFullTitle with single-element titlePath & empty titlePath
    const singleTest = {
      title: "standalone",
      titlePath: () => ["standalone"],
      location: { file: "e2e/a.spec.ts", line: 1, column: 1 },
      parent: { project: () => ({ name: "chromium" }) },
      outcome: () => "unexpected",
    } as unknown as TestCase;
    assert.equal(formatPlaywrightFullTitle(singleTest), "standalone");
    assert.equal(
      formatPlaywrightFullTitle(singleTest, { includeProjectName: true }),
      "[chromium] standalone",
    );

    const direct = await buildDiagnosticPacket({
      specFile: "e2e/a.spec.ts",
      line: 10,
      title: "   ",
      attempt: 1,
      durationMs: 100,
      status: "failed",
      errorMessage: "boom",
    });
    assert.equal(direct.test.title, "unnamed test");

    const fromPw = await buildDiagnosticPacketFromPlaywright(
      singleTest,
      {
        status: "failed",
        duration: 50,
        retry: 0,
        errors: [],
        attachments: [],
        stderr: [],
        stdout: [],
        steps: [],
      } as unknown as TestResult,
    );
    assert.equal(fromPw.test.title, "standalone");
  });
});
