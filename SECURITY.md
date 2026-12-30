# Security Policy

## Reporting a Vulnerability

`mcp-sieve` sits in the critical path between AI coding agents and local MCP tool servers. We take security issues — including policy bypasses, secret-redaction misses, command injection, path traversal in spill files, or stdout protocol smuggling — seriously.

If you discover a security vulnerability:

1. **Please do not open a public GitHub issue** with exploit details.
2. Report it privately using GitHub's **Security Advisories** ("Report a vulnerability" under the Security tab of this repository).
3. Include a minimal reproduction, affected version, and suggested fix if you have one.

We aim to acknowledge reports within 48 hours and publish a patched release promptly.

## Security Design Principles

- **100% local execution**: `mcp-sieve` makes zero outbound network calls of its own.
- **Zero runtime dependencies**: Eliminates third-party npm supply-chain risk at runtime.
- **Defense in depth**: Tool allow/deny/read-only policies, secret scrubbing on tool outputs, and spill-file size limits operate locally before responses reach the host model.
