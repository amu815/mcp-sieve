<p align="center">
  <img src="assets/social-preview.png" alt="mcp-sieve — Cut MCP token bloat by up to 99%" width="100%" />
</p>

<h1 align="center">mcp-sieve</h1>

<p align="center">
  <strong>Cut MCP tool-schema context bloat by up to 99% — with zero runtime dependencies.</strong><br/>
  Lazy-loading stdio MCP gateway, token budget auditor, output capper, secret scrubber, and tool firewall for <strong>Claude Code</strong>, <strong>OpenAI Codex</strong>, <strong>Cursor</strong>, and <strong>Antigravity</strong>.
</p>

<p align="center">
  <a href="README.ja.md">日本語 README</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#live-benchmark">Live Benchmark</a> ·
  <a href="#agent-setup">Agent Setup</a> ·
  <a href="#security--context-guardrails">Security &amp; Guardrails</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/dependencies-0-10b981?style=flat-square" alt="Zero Dependencies" />
  <img src="https://img.shields.io/badge/node-%3E%3D18.18-38bdf8?style=flat-square" alt="Node.js 18.18+" />
  <img src="https://img.shields.io/badge/MCP-stdio%20JSON--RPC%202.0-6366f1?style=flat-square" alt="MCP stdio JSON-RPC 2.0" />
  <img src="https://img.shields.io/badge/license-MIT-94a3b8?style=flat-square" alt="MIT License" />
</p>

---

## Why `mcp-sieve`?

Connect 8 everyday MCP servers (GitHub, Playwright, Postgres, Slack, Notion, Linear, Sentry, Cloud) and your agent dumps **~45,000 tokens (150+ KB)** of JSON tool schemas into **every single turn** — before you even write a prompt.

- **22%+ of a 200k context window** disappears on turn 0.
- **8 background child processes** spawn eagerly even when you never call them.
- **One massive tool response** (an HTML snapshot or log dump) can blow up your entire session.
- **Accidental secret exposure** in MCP responses flows straight into model context.

`mcp-sieve` sits between your coding agent and your stdio MCP servers. It replaces dozens of eager servers and hundreds of schemas with **3 tiny meta-tools (`342 tokens`)**:

1. **`sieve_search`** — Sub-millisecond offline BM25 search across all indexed downstream tools (zero embedding model downloads).
2. **`sieve_describe`** — Fetch the exact JSON `inputSchema` for *only* the one tool the agent is about to invoke.
3. **`sieve_call`** — Lazily spawn the target MCP server on first call, reuse it while warm, reap idle processes automatically, enforce allow/deny/read-only firewall rules, scrub leaked secrets, and cap oversized outputs with spill-to-file.

---

## Live Benchmark

Reproduce locally with `npx mcp-sieve benchmark` (spawns **8 real MCP stdio child processes / 120 realistic tool schemas** over actual JSON-RPC 2.0 stdio pipes):

<p align="center">
  <img src="assets/benchmark.svg" alt="mcp-sieve Live Stdio Benchmark Chart" width="100%" />
</p>

| Metric | Direct MCP (8 Servers / 120 Tools) | `mcp-sieve` Gateway (3 Meta-Tools) | Impact |
| :--- | ---: | ---: | ---: |
| **Tool Schema Tokens / Turn** | 45,411 tokens | **342 tokens** | **-99.25%** |
| **Wire Schema Payload** | 153.8 KB | **1.2 KB** | **-99.25%** |
| **Downstream Processes at Init** | 8 eager processes | **0 processes** | **Lazy on-demand (1/8 on 1st call)** |
| **`sieve_search` Latency (stdio)** | — | **p50: 0.56 ms** (p95: 1.37 ms) | Offline BM25 (zero ML download) |
| **`sieve_call` Warm Round-Trip** | — | **p50: 0.26 ms** (cold: 24.4 ms) | Keep-warm pool + idle auto-reap |
| **Runtime npm Dependencies** | varies | **0** | Pure Node.js built-ins (`node:*`) |

---

## Quick Start

### 1. Audit your current MCP token footprint (read-only)

See how many tokens your configured MCP servers cost per turn — or try the built-in 8-server reference stack:

```bash
# Audit your local Claude Code, Codex, Cursor & Antigravity MCP configs
npx mcp-sieve audit

# Or inspect the built-in 8-server / 120-tool benchmark stack right away
npx mcp-sieve audit --demo

# Export an interactive zero-CDN dark-mode HTML dashboard
npx mcp-sieve audit --demo --html mcp-audit.html
```

Example terminal output (`mcp-sieve audit --demo`):

```text
MCP-SIEVE TOKEN BUDGET AUDIT  [Built-in 8-Server / 120-Tool Developer Reference Stack]
────────────────────────────────────────────────────────────────────────────
  Servers Audited : 8   Total Tools : 120
  Baseline / Turn : 45,411 tokens (153.8 KB, 22.71% of 200k context)
  mcp-sieve / Turn: 342 tokens (1.2 KB, 0.17% of 200k context)
  Net Savings     : -99.3% (45,069 tokens saved every turn)

PER-SERVER SCHEMA BREAKDOWN
  github         ██████████████████████    6,771 tok  (15 tools,  14.9%)
  cloud          ███████████████████░░░    5,703 tok  (15 tools,  12.6%)
  sentry         ██████████████████░░░░    5,624 tok  (15 tools,  12.4%)
  playwright     ██████████████████░░░░    5,605 tok  (15 tools,  12.3%)
  postgres       ██████████████████░░░░    5,550 tok  (15 tools,  12.2%)
  linear         ██████████████████░░░░    5,490 tok  (15 tools,  12.1%)
  notion         ██████████████████░░░░    5,450 tok  (15 tools,  12.0%)
  slack          █████████████████░░░░░    5,218 tok  (15 tools,  11.5%)
```

### 2. Generate `mcp-sieve.json` & cache tool catalog

```bash
# Auto-discovers .mcp.json, ~/.claude.json, ~/.codex/config.toml, Cursor, Gemini, Windsurf & Zed configs
# Automatically masks hardcoded env secrets with ${VAR_NAME} placeholders
npx mcp-sieve init

# Sync downstream tool schemas once into .mcp-sieve-cache/catalog.json for instant startup
npx mcp-sieve sync
```

### 3. Install the bundled cross-agent `SKILL.md` (optional, recommended)

Teaches your coding agent the exact `sieve_search` → `sieve_describe` → `sieve_call` workflow and spilled-file handling:

```bash
npx mcp-sieve skill --install claude       # .claude/skills/mcp-sieve/SKILL.md
npx mcp-sieve skill --install codex        # .agents/skills/mcp-sieve/SKILL.md
npx mcp-sieve skill --install antigravity  # .agent/skills/mcp-sieve/SKILL.md
npx mcp-sieve skill --install cursor       # .cursor/skills/mcp-sieve/SKILL.md
```

*(Pass `--global` to install into your user home directory instead of the current project.)*

---

## Agent Setup

Replace multiple heavy MCP entries with a single `mcp-sieve` gateway entry:

### Claude Code (`.mcp.json`)

```json
{
  "mcpServers": {
    "mcp-sieve": {
      "command": "npx",
      "args": ["-y", "mcp-sieve", "serve", "--config", "./mcp-sieve.json"]
    }
  }
}
```

### OpenAI Codex CLI (`~/.codex/config.toml`)

```toml
[mcp_servers.mcp-sieve]
command = "npx"
args = ["-y", "mcp-sieve", "serve", "--config", "./mcp-sieve.json"]
```

### Windsurf (`~/.codeium/windsurf/mcp_config.json`), Cursor (`.cursor/mcp.json`) & Antigravity / Gemini CLI (`~/.gemini/settings.json`)

```json
{
  "mcpServers": {
    "mcp-sieve": {
      "command": "npx",
      "args": ["-y", "mcp-sieve", "serve", "--config", "./mcp-sieve.json"]
    }
  }
}
```

### Zed (`~/.config/zed/settings.json` or `%APPDATA%/Zed/settings.json` on Windows)

Merge this entry into your existing `context_servers` map. Discovery also respects `XDG_CONFIG_HOME` on Unix.

```json
{
  "context_servers": {
    "mcp-sieve": {
      "command": "npx",
      "args": ["-y", "mcp-sieve", "serve", "--config", "./mcp-sieve.json"]
    }
  }
}
```

---

## Security & Context Guardrails

`mcp-sieve` is not just a token compressor — it is a deterministic **local runtime firewall** in front of every downstream MCP server:

```json
{
  "version": 1,
  "idleTimeoutSec": 300,
  "pin": ["github:get_issue"],
  "policy": {
    "readOnly": false,
    "deny": ["*:drop_*", "*:delete_*"],
    "maxOutputKb": 32,
    "redactSecrets": true
  },
  "servers": {
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "${GITHUB_PERSONAL_ACCESS_TOKEN}" }
    },
    "postgres": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-postgres"],
      "policy": { "readOnly": true }
    }
  }
}
```

| Protection | How it works |
| :--- | :--- |
| **Allow / Deny Glob Firewall** | Global and per-server wildcard patterns (`*`, `?`) evaluated before spawning or invoking downstream tools. |
| **Read-Only Mode (`--read-only`)** | Blocks mutating/destructive tool names (`delete`, `drop`, `write`, `push`, `exec`, `mutate`, etc.) unless marked `annotations.readOnlyHint: true` or explicitly allowed. |
| **Secret Scrubbing (on by default)** | Redacts AWS (`AKIA...`), OpenAI/Anthropic (`sk-...`), GitHub (`ghp_`/`github_pat_`), Stripe (`sk_live_`), Slack (`xoxb-`), Bearer tokens, PEM private keys, and inline `password=`/`api_key=` leaks in tool responses before they enter LLM context. |
| **Output Cap & Spill-to-File** | Caps oversized MCP outputs (`--max-output-kb`, default `32 KB`), saves the full payload locally (`0600` permissions), and returns a clean preview + file path so your context window never explodes. |
| **Pinned Passthrough (`pin`)** | Expose your 1–3 highest-frequency tools directly as top-level MCP tools while keeping the other 100+ lazy-loaded behind `mcp-sieve`. |
| **Idle Auto-Reaping** | Automatically terminates idle downstream child processes after `--idle-timeout` seconds (`SIGTERM` → `SIGKILL`). |

---

## How `mcp-sieve` Compares

| Feature | Direct MCP | Embedding-Based Proxies | Schema-Trim-Only Proxies | **`mcp-sieve`** |
| :--- | :---: | :---: | :---: | :---: |
| Upfront schema reduction (120 tools) | 0% | ~85–95% | ~30–60% | **99.25%** |
| Zero runtime dependencies | — | No (local ML weights) | Sometimes | **Yes (`0` deps)** |
| Lazy server spawning + idle reaping | No | Partial | No | **Yes** |
| Offline sub-ms BM25 search | — | No (slow cold load) | No | **Yes (0.56 ms p50)** |
| Built-in token auditor + HTML dashboard | No | No | No | **Yes** |
| Allow/Deny/Read-Only tool firewall | No | No | Partial | **Yes** |
| Secret scrubbing + output spill-to-file | No | No | Partial | **Yes** |
| Claude + Codex TOML + Cursor + Antigravity | Manual | Partial | Partial | **Built-in** |

---

## CLI Reference

```bash
mcp-sieve audit [--demo] [--config <path>] [--live] [--html <path>] [--markdown] [--json]
mcp-sieve init  [--output ./mcp-sieve.json] [--force]
mcp-sieve sync  [--config ./mcp-sieve.json]
mcp-sieve serve [--config ./mcp-sieve.json] [--cache <path>] [--idle-timeout <sec>] [--read-only] [--no-redact] [--max-output-kb <kb>]
mcp-sieve benchmark [--iterations <n>] [--markdown] [--json] [--svg <path>]
mcp-sieve skill [--print] [--install claude|codex|antigravity|cursor] [--global]
```

### Run from Source

```bash
git clone https://github.com/amu815/mcp-sieve.git
cd mcp-sieve
npm install
npm run typecheck
npm test
node dist/cli.js audit --demo
```

---

## Contributing

Contributions are warmly welcomed — especially new MCP client adapters (Windsurf, Zed, Cline, OpenCode), secret redaction patterns, read-only policy presets, and search ranking improvements! See [CONTRIBUTING.md](CONTRIBUTING.md) and our `good first issue` list to get started.

## License

MIT © [amu815](https://github.com/amu815)
