# `@specsrun/reporter`

Zero-bloat Playwright reporter built for **AI coding agents and high-velocity CI**:

- **~900-token redacted diagnostic packets** (`DiagnosticPacket v1`) compiled CI-side with zero secret leaks
- **Free Local OSS Mode** (zero account, writes `.specrun/packets/*.json`)
- **Cloud Live Streaming Mode** (mid-run failure streaming, fail-only R2 trace uploads, 30-day flake classification, 100% fail-open)
- **Sticky GitHub PR Comments & `$GITHUB_STEP_SUMMARY`** with true-regression vs quarantined-flake separation, 1-click Playwright Trace Viewer links, and a copy-paste AI fix prompt
- **Duration-Balanced Smart Sharding CLI (`npx specrun-shard`)** with `--strategy=risk_first|balanced` and `--quarantine-non-blocking`

---

## 2-Minute Drop-In

```bash
npm install -D @specsrun/reporter
```

Add `@specsrun/reporter` to your `playwright.config.ts`:

```ts
import { defineConfig } from "@playwright/test";

export default defineConfig({
  reporter: [
    ["list"],
    ["@specsrun/reporter"],
  ],
  use: {
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
});
```

---

## Modes

### 1. Free Local OSS Mode (No API Key Required)

Run Playwright locally without `SPEC_RUN_API_KEY`:

```bash
npx playwright test
```

- Writes redacted `< 1,200`-token packets to `.specrun/packets/<test_uid>-attempt-<n>.json`
- Writes `.specrun/latest-run.json` and `.specrun/last-finish.json`
- Makes **zero network calls**
- Pair with [`@specsrun/mcp`](https://www.npmjs.com/package/@specsrun/mcp) so Claude Code / Cursor can inspect failures immediately

### 2. Cloud Live Streaming Mode (`SPEC_RUN_API_KEY`)

Set `SPEC_RUN_API_KEY` in CI (create a key at [app.specs.run](https://app.specs.run)):

```yaml
- name: Run Playwright E2E
  env:
    SPEC_RUN_API_KEY: ${{ secrets.SPEC_RUN_API_KEY }}
    GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
  run: npx playwright test
```

- Streams failed/flaky packets **mid-run** to `POST /v1/ingest/events` (gzipped JSON)
- Batches passing test metadata with **zero blob uploads** by default (opt in via `uploadPassingTraces: true` or `SPEC_RUN_UPLOAD_PASSING_TRACES=true`)
- Uploads failed `trace.zip` and `failure.png` directly to presigned R2 URLs asynchronously
- Always **fails open** with a single warning if ingest is unreachable — never crashes or overrides Playwright's exit code

---

## Sticky GitHub PR Comments & `$GITHUB_STEP_SUMMARY`

Give your GitHub Actions job `pull-requests: write` and pass `GITHUB_TOKEN`:

```yaml
permissions:
  contents: read
  pull-requests: write
```

On every PR run, `@specsrun/reporter`:
- Upserts a single sticky PR comment (marked with `<!-- specrun-pr-comment -->`) — no duplicate comment spam
- Appends the same summary to `$GITHUB_STEP_SUMMARY`
- Separates **🚨 True Regressions & Active Failures** from **🔇 Quarantined Flakes** (non-blocking)
- Shows 30-day `main` pass rates (`42/42 (100%)`), failure categories, and 1-click **`View Trace ↗`** links into `trace.playwright.dev`
- Includes a **🤖 Fix in 1 prompt (Claude Code / Cursor)** block referencing the exact Spec.run run ID

Disable via reporter options (`githubComment: false`, `githubStepSummary: false`) or env vars (`SPEC_RUN_GITHUB_COMMENT=false`, `SPEC_RUN_GITHUB_STEP_SUMMARY=false`).

---

## Smart Sharding CLI (`npx specrun-shard`)

Replace naive alphabetical Playwright sharding with duration-balanced, risk-first sharding backed by 30-day spec timings:

```yaml
strategy:
  fail-fast: false
  matrix:
    shard: [1, 2, 3, 4]

steps:
  - name: Run sharded Playwright tests
    env:
      SPEC_RUN_API_KEY: ${{ secrets.SPEC_RUN_API_KEY }}
      GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
    run: |
      npx specrun-shard \
        --shard=${{ matrix.shard }}/4 \
        --strategy=risk_first \
        --quarantine-non-blocking \
        -- npx playwright test
```

What `specrun-shard` does:
- Discovers spec files via `playwright test --list --reporter=json` (or `--specs-dir` fallback)
- Requests an optimal shard plan from `POST /v1/ingest/shard-plan` and prints estimated speedup:
  `[specrun-shard] Shard 2/4 (risk_first): 12 specs (~41.2s est vs 78.0s naive — 47% faster)`
- Injects `PLAYWRIGHT_SHARD_INDEX` and `PLAYWRIGHT_SHARD_TOTAL` so shard metadata stays accurate without passing `--shard` to Playwright
- **Fail-open:** Automatically falls back to native Playwright `--shard=X/Y` if `SPEC_RUN_API_KEY` is unset or the API is unreachable
- **`--quarantine-non-blocking`:** If Playwright exits non-zero but `.specrun/last-finish.json` reports `all_failures_quarantined: true`, exits `0` so known quarantined flakes never block merge

---

## Connect Claude Code / Cursor via `@specsrun/mcp`

```json
{
  "mcpServers": {
    "specrun": {
      "command": "npx",
      "args": ["-y", "@specsrun/mcp"],
      "env": {
        "SPEC_RUN_API_KEY": "tbb_live_..."
      }
    }
  }
}
```

For zero-account local mode, pass `"args": ["-y", "@specsrun/mcp", "--local"]`.

---

## Security & Token Budget

- **CI-Side Secret Redactor:** Strips `Authorization`, `Cookie`, `Set-Cookie`, `x-api-key`, Bearer tokens, JWTs (`eyJ...`), AWS/GitHub/Stripe keys, password JSON fields, and `<input type="password">` values before data leaves CI.
- **Hard Token Cap (`600–1,200` tokens):** Caps `code_frame` (≤ 7 lines), `stack_top` (≤ 5 app-only frames), `console_errors` (≤ 5), `failed_requests` (≤ 5, ≤ 300 chars/body), and locator-pruned `dom_snippet` (≤ 1,200 chars).

## License

MIT © [Spec.run](https://specs.run)
