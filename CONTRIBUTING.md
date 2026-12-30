# Contributing to `mcp-sieve`

Thank you for your interest in contributing! `mcp-sieve` is intentionally **zero-dependency** and **local-first**, and we welcome bug reports, new client config adapters, redaction patterns, policy presets, documentation improvements, and benchmarks.

## Quick Setup

```bash
git clone https://github.com/amu815/mcp-sieve.git
cd mcp-sieve
npm install
npm run typecheck
npm test
```

Requirements:
- Node.js `>= 18.18.0`
- Zero runtime dependencies (keep `dependencies` empty in `package.json`; use `node:*` built-ins only)

## Good First Contributions

Looking for a great first PR? Check issues labeled `good first issue`, or consider:

1. **Client config adapters** (`src/config/discover.ts`) — Add discovery and snippet generation for more MCP hosts (Windsurf, Zed, Cline, Roo Code, OpenCode, VS Code Copilot).
2. **Secret redaction patterns** (`src/policy/guard.ts`) — Add well-tested, low-false-positive patterns for additional providers (GCP, Azure, Datadog, Twilio, Linear, Supabase).
3. **Policy presets** (`src/policy/guard.ts`) — Contribute curated read-only / safe-default policy templates for popular MCP servers (GitHub, Postgres, Playwright, AWS).
4. **Token estimation calibration** (`src/tokens.ts`) — Benchmark against additional real-world MCP schemas and refine accuracy.
5. **Search ranking improvements** (`src/search/bm25.ts`) — Add domain synonyms or improve multi-word intent scoring while keeping search latency under 1 ms.

## Development Guidelines

- **Strict TypeScript**: `npm run typecheck` must pass with zero errors.
- **No stdout pollution in `serve` mode**: MCP stdio transport uses `stdout` exclusively for NDJSON JSON-RPC 2.0 messages. Always log diagnostics to `stderr`.
- **Tests required**: Add unit or end-to-end stdio tests under `src/test/` using Node's built-in `node:test` runner and verify `npm test` passes locally before opening a PR.
- **Keep diffs focused**: Small, well-scoped pull requests are reviewed and merged fastest.

## Submitting a Pull Request

1. Fork the repository and create a topic branch (`git checkout -b feat/your-idea`).
2. Run `npm run typecheck && npm test`.
3. Open a Pull Request describing the motivation, behavior change, and test coverage.
