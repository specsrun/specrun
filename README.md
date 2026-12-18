# Spec.run Open-Source SDKs

Open-source Playwright reporter, duration-balanced smart sharding CLI, and Model Context Protocol (MCP) server for **[Spec.run](https://specs.run)** — built for AI coding agents and high-velocity CI.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

- **Website:** [https://specs.run](https://specs.run)
- **Cloud Dashboard:** [https://app.specs.run](https://app.specs.run)

---

## Packages

| Package | Version | Description |
| --- | --- | --- |
| [`@specsrun/reporter`](./packages/reporter) | `0.1.1` | Playwright reporter with CI-side redacted ~900-token diagnostic packets, sticky GitHub PR comments, `$GITHUB_STEP_SUMMARY`, free local OSS mode, cloud live streaming, and the `specrun-shard` CLI. |
| [`@specsrun/mcp`](./packages/mcp-cli) | `0.1.1` | Zero-install `npx @specsrun/mcp` stdio bridge for Claude Code, Cursor, and MCP-compatible agents (Free Local OSS mode + Cloud Live Streaming mode). |

---

## Quick Start

### 1. Install the Playwright Reporter

```bash
npm install -D @specsrun/reporter
```

Add `@specsrun/reporter` to `playwright.config.ts`:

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

### 2. Choose Your Mode

#### Free Local OSS Mode (Zero Account, Zero Network Calls)

Run Playwright locally without `SPEC_RUN_API_KEY`:

```bash
npx playwright test
```

- Compiles redacted, token-budgeted (`< 1,200` tokens) diagnostic packets to `.specrun/packets/<test_uid>-attempt-<n>.json`
- Writes `.specrun/latest-run.json` and `.specrun/last-finish.json`
- Strips secrets (`Authorization`, `Cookie`, JWTs, API keys, password fields) locally before writing

Connect your AI coding agent via `@specsrun/mcp` in local mode:

```json
{
  "mcpServers": {
    "specrun": {
      "command": "npx",
      "args": ["-y", "@specsrun/mcp", "--local"]
    }
  }
}
```

#### Cloud Live Streaming Mode (`SPEC_RUN_API_KEY`)

Create an API key at **[app.specs.run](https://app.specs.run)** and pass it in CI:

```yaml
- name: Run Playwright E2E
  env:
    SPEC_RUN_API_KEY: ${{ secrets.SPEC_RUN_API_KEY }}
    GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
  run: npx playwright test
```

- Streams failed and flaky diagnostic packets **mid-run** with automatic fail-open resilience
- Uploads failure traces & screenshots asynchronously with 1-click Playwright Trace Viewer links
- Posts a single sticky GitHub PR comment separating **True Regressions** from **Quarantined Flakes**, complete with 30-day `main` pass rates and a copy-paste agent fix prompt

Connect Claude Code / Cursor to Cloud mode:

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

Or via the Claude Code CLI:

```bash
claude mcp add specrun -e SPEC_RUN_API_KEY=tbb_live_... -- npx -y @specsrun/mcp
```

---

## Duration-Balanced Smart Sharding (`npx specrun-shard`)

Included with `@specsrun/reporter`, `specrun-shard` replaces naive alphabetical sharding with duration-balanced, risk-first sharding backed by historical spec timings:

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

- `--strategy=risk_first|balanced`: Schedules recently failing or flaky specs first so regressions surface fast
- `--quarantine-non-blocking`: Exits `0` when every failure in the run is an already-quarantined flake
- **Fail-open:** Automatically falls back to native Playwright `--shard=X/Y` if `SPEC_RUN_API_KEY` is unset or unreachable

---

## MCP Tools (`@specsrun/mcp`)

| Tool | Description |
| --- | --- |
| `watch_run` | Stream or await the first failure packet mid-run (with immediate replay of earlier failures). |
| `get_failure_packet` | Fetch the ~900-token redacted `DiagnosticPacket v1` (plus presigned trace & screenshot URLs in cloud mode). |
| `check_flake_history` | Inspect 30-day `main`/`master` pass rate and deterministic verdict (`true_regression`, `known_flake`, `infra_outage`, `new_test`). |
| `list_recent_failures` | List compact recent failing and flaky specs for rapid triage. |

---

## Development

```bash
pnpm install
pnpm -r build
pnpm -r typecheck
pnpm -r test
```

## License

MIT © [Spec.run](https://specs.run) — see [LICENSE](./LICENSE).
