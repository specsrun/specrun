# `@specsrun/mcp`

Zero-install MCP stdio bridge for **[Spec.run](https://specs.run)** — gives Claude Code, Cursor, and Antigravity instant access to redacted ~900-token Playwright diagnostic packets, mid-CI failure wakeups, and 30-day flake history.

Works in both **Free Local OSS Mode** (zero account, reads `.specrun/packets/*.json`) and **Cloud Live Streaming Mode** (bridges stdio to hosted `specrun-mcp` over Streamable HTTP).

---

## 2-Minute Setup

### Option A: Cloud Streaming Mode (Mid-CI Wakeup + 30-Day Flake History)

Add to your Cursor (`.cursor/mcp.json`) or Claude Code MCP config:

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

Or register via Claude Code CLI:

```bash
claude mcp add specrun -e SPEC_RUN_API_KEY=tbb_live_... -- npx -y @specsrun/mcp
```

### Option B: Free Local OSS Mode (Zero Account)

Pair with [`@specsrun/reporter`](https://www.npmjs.com/package/@specsrun/reporter) in `playwright.config.ts`, then register:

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

By default, local mode reads `.specrun/` in your workspace (override with `--dir /path/to/.specrun` or `SPEC_RUN_DIR`).

---

## Tools Exposed

| Tool | Description |
| --- | --- |
| `watch_run` | Stream or await the first failure packet mid-run (with immediate replay of earlier failures in the run). |
| `get_failure_packet` | Fetch the ~900-token redacted `DiagnosticPacket v1` (+ presigned R2 trace & screenshot URLs in cloud mode). |
| `check_flake_history` | Check 30-day `main`/`master` pass rate and deterministic verdict (`true_regression`, `known_flake`, `infra_outage`, `new_test`). |
| `list_recent_failures` | List compact recent failing/flaky specs for rapid triage. |

---

## Example Agent Prompt

After a PR fails in CI (or copy straight from the sticky Spec.run PR comment):

```text
Fix the true regression(s) in Spec.run run <run_id> using Spec.run MCP (ignore known/quarantined flakes).
```

---

## Pair with `@specsrun/reporter` + `specrun-shard`

```bash
npm install -D @specsrun/reporter
```

```ts
// playwright.config.ts
import { defineConfig } from "@playwright/test";

export default defineConfig({
  reporter: [["list"], ["@specsrun/reporter"]],
});
```

Run duration-balanced shards in CI with quarantine support:

```bash
npx specrun-shard --shard=1/4 --strategy=risk_first --quarantine-non-blocking -- npx playwright test
```

## License

MIT © [Spec.run](https://specs.run)
