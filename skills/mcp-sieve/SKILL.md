---
name: mcp-sieve
description: Lazy-loading MCP tool routing workflow (sieve_search -> sieve_describe -> sieve_call), spilled output handling, and MCP token budget auditing for Claude Code, OpenAI Codex, Antigravity, and Cursor.
---

# MCP-Sieve Agent Workflow

When `mcp-sieve` is configured as an MCP gateway, downstream MCP servers are hidden behind three compact meta-tools (`sieve_search`, `sieve_describe`, `sieve_call`) to eliminate 95-99% of upfront schema context bloat and avoid spawning unused MCP servers.

## 1. Three-Step Lazy Tool Execution

Whenever you need an external MCP capability (GitHub, browser automation, databases, Slack, Notion, Linear, Sentry, cloud infrastructure, etc.) and see `sieve_search` in your available tools:

### Step 1 — Search (`sieve_search`)
Search by concise capability keywords instead of guessing tool names:

```json
{
  "query": "create pull request",
  "server": "github",
  "limit": 5
}
```

- Omit `server` when you are unsure which MCP server owns the capability.
- Pass `"query": "*"` (optionally with `"server"`) to list available tools.
- Results return `"tool"` IDs formatted as `"server:tool"`, brief summaries, `requiredArgs`, and `readOnly` hints.

### Step 2 — Inspect Schema (`sieve_describe`)
Before calling an unfamiliar tool, fetch its exact JSON `inputSchema` so argument names, enums, and nested types are never guessed:

```json
{
  "tool": "github:create_pull_request"
}
```

- You may inspect multiple tools in a single round-trip by passing comma-separated IDs: `"github:get_pull_request,github:create_pull_request_review"`.
- Skip `sieve_describe` on subsequent turns once you have already inspected that tool's schema in the current conversation.

### Step 3 — Invoke (`sieve_call`)
Execute the downstream tool using its `"server:tool"` identifier and validated JSON `arguments`:

```json
{
  "tool": "github:create_pull_request",
  "arguments": {
    "owner": "acme",
    "repo": "web-platform",
    "title": "Fix race condition in token refresh",
    "head": "fix/token-refresh",
    "base": "main"
  }
}
```

- `mcp-sieve` lazily spawns the target MCP server on first call, keeps it warm for follow-up calls, and automatically reaps idle servers.

## 2. Handling Capped & Spilled Outputs

When a downstream MCP tool returns more than `maxOutputKb` (default `32 KB`), `mcp-sieve` prevents context-window overflow by returning a clean head preview plus a `[OUTPUT CAPPED BY MCP-SIEVE]` footer pointing to the full file on disk (e.g. `.mcp-sieve-spill/spill-*.json`).

- Do **not** read the entire spilled file into context at once.
- Search or slice targeted sections of the spilled file using targeted file-read line ranges, `rg`/`grep`, or `jq`.

## 3. Handling Policy Blocks & Secret Redaction

- If a call returns `[MCP-SIEVE POLICY BLOCKED]`, respect the active firewall (`deny` pattern or `readOnly` mode) rather than retrying destructive alternatives without user approval.
- Credentials matching API key, token, Bearer, password, or PEM patterns are automatically scrubbed as `[REDACTED:*]` before entering context.

## 4. Auditing & Maintenance Commands

Run these CLI commands when setting up or auditing an MCP workspace:

```bash
# Audit current MCP token & monthly cost overhead (or pass --demo)
npx mcp-sieve audit
npx mcp-sieve audit --html mcp-audit.html

# Import existing Claude Code / Codex / Cursor / Antigravity MCP configs
npx mcp-sieve init

# Refresh the disk-cached tool catalog after adding or updating MCP servers
npx mcp-sieve sync
```
