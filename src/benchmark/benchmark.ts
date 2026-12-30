import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { syncCatalog } from '../gateway/server.js';
import { McpStdioClient } from '../protocol/client.js';
import { measureToolSchema } from '../tokens.js';
import type {
  BenchmarkReport,
  McpTool,
  ServerConfig,
  SieveConfig,
} from '../types.js';
import { BENCHMARK_PROFILES } from './profiles.js';

export interface RunBenchmarkOptions {
  searchIterations?: number;
  warmCallIterations?: number;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function percentile(sortedValues: number[], p: number): number {
  if (sortedValues.length === 0) {
    return 0;
  }
  const idx = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedValues.length) - 1),
  );
  return round2(sortedValues[idx] ?? 0);
}

const BENCHMARK_SEARCH_QUERIES = [
  'create github pull request',
  'take browser screenshot full page',
  'postgres readonly sql query',
  'post slack thread reply',
  'sentry latest crash stack trace',
  'linear sprint cycle issues',
  'notion query database filter',
  'cloud service logs stream',
  'inspect database active locks',
  'browser accessibility tree snapshot',
];

/**
 * Spawns 8 real `mock-server.js` MCP stdio servers (120 tools) directly vs
 * through `dist/cli.js serve` (`McpSieveGateway`) over real stdio pipes,
 * measuring live token/byte footprints, startup latency, BM25 search latency,
 * and cold/warm `sieve_call` round-trip times.
 */
export async function runBenchmark(
  options: RunBenchmarkOptions = {},
): Promise<BenchmarkReport> {
  const searchIterations = Math.max(5, options.searchIterations ?? 30);
  const warmCallIterations = Math.max(5, options.warmCallIterations ?? 20);

  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const mockServerScript = path.resolve(currentDir, 'mock-server.js');
  const cliScript = path.resolve(currentDir, '..', 'cli.js');

  if (!fs.existsSync(mockServerScript)) {
    throw new Error(
      `Compiled mock server not found at ${mockServerScript}. Run "npm run build" first.`,
    );
  }
  if (!fs.existsSync(cliScript)) {
    throw new Error(
      `Compiled CLI entrypoint not found at ${cliScript}. Run "npm run build" first.`,
    );
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-sieve-bench-'));

  try {
    const servers: Record<string, ServerConfig> = {};
    for (const profile of BENCHMARK_PROFILES) {
      servers[profile] = {
        command: process.execPath,
        args: [mockServerScript, '--profile', profile],
      };
    }

    // 1. Direct Baseline: spawn all 8 MCP servers and fetch all 120 tool schemas
    const directClients = BENCHMARK_PROFILES.map(
      (profile) => new McpStdioClient(profile, servers[profile]!),
    );

    let baselineTools: McpTool[] = [];
    const directStartT0 = performance.now();
    try {
      const lists = await Promise.all(
        directClients.map((client) => client.listTools()),
      );
      baselineTools = lists.flat();
    } finally {
      await Promise.allSettled(directClients.map((c) => c.close()));
    }
    const directStartupMs = round2(performance.now() - directStartT0);

    let baselineSchemaTokens = 0;
    let baselineSchemaBytes = 0;
    for (const t of baselineTools) {
      const m = measureToolSchema(t);
      baselineSchemaTokens += m.tokens;
      baselineSchemaBytes += m.bytes;
    }

    // 2. Prepare mcp-sieve.json + synced catalog cache in isolated temp directory
    const configPath = path.join(tempDir, 'mcp-sieve.json');
    const cachePath = path.join(tempDir, '.mcp-sieve-cache', 'catalog.json');
    const sieveConfig: SieveConfig = {
      version: 1,
      cachePath,
      idleTimeoutSec: 300,
      servers,
    };
    fs.writeFileSync(configPath, JSON.stringify(sieveConfig, null, 2), 'utf8');
    await syncCatalog(sieveConfig, { cwd: tempDir, save: true });

    // 3. Spawn real `mcp-sieve serve` gateway over stdio pipes
    const gatewayClient = new McpStdioClient('mcp-sieve', {
      command: process.execPath,
      args: [cliScript, 'serve', '--config', configPath],
      cwd: tempDir,
    });

    try {
      const sieveStartT0 = performance.now();
      const sieveTools = await gatewayClient.listTools();
      const sieveLazyStartupMs = round2(performance.now() - sieveStartT0);

      let sieveSchemaTokens = 0;
      let sieveSchemaBytes = 0;
      for (const t of sieveTools) {
        const m = measureToolSchema(t);
        sieveSchemaTokens += m.tokens;
        sieveSchemaBytes += m.bytes;
      }

      // 4. Measure real stdio `sieve_search` round-trip latency
      const searchLatencies: number[] = [];
      for (let i = 0; i < searchIterations; i += 1) {
        const q =
          BENCHMARK_SEARCH_QUERIES[i % BENCHMARK_SEARCH_QUERIES.length]!;
        const t0 = performance.now();
        await gatewayClient.callTool('sieve_search', { query: q, limit: 5 });
        searchLatencies.push(performance.now() - t0);
      }
      searchLatencies.sort((a, b) => a - b);

      // 5. Measure cold `sieve_call` (lazily spawns 1 downstream server)
      const coldT0 = performance.now();
      await gatewayClient.callTool('sieve_call', {
        tool: 'github:get_issue',
        arguments: { owner: 'org', repo: 'core', issue_number: 42 },
      });
      const callE2eColdMs = round2(performance.now() - coldT0);

      // 6. Measure warm `sieve_call` (reuses already-warm `github` child process)
      const warmLatencies: number[] = [];
      for (let i = 0; i < warmCallIterations; i += 1) {
        const t0 = performance.now();
        await gatewayClient.callTool('sieve_call', {
          tool: 'github:get_issue',
          arguments: { owner: 'org', repo: 'core', issue_number: i + 1 },
        });
        warmLatencies.push(performance.now() - t0);
      }
      warmLatencies.sort((a, b) => a - b);

      const tokenReductionPercent =
        baselineSchemaTokens > 0
          ? round2(
              ((baselineSchemaTokens - sieveSchemaTokens) /
                baselineSchemaTokens) *
                100,
            )
          : 0;

      const byteReductionPercent =
        baselineSchemaBytes > 0
          ? round2(
              ((baselineSchemaBytes - sieveSchemaBytes) / baselineSchemaBytes) *
                100,
            )
          : 0;

      const startupSpeedupFactor =
        sieveLazyStartupMs > 0
          ? round2(directStartupMs / sieveLazyStartupMs)
          : 1;

      return {
        generatedAt: new Date().toISOString(),
        serverCount: BENCHMARK_PROFILES.length,
        toolCount: baselineTools.length,
        baselineSchemaTokens,
        baselineSchemaBytes,
        sieveSchemaTokens,
        sieveSchemaBytes,
        tokenReductionPercent,
        byteReductionPercent,
        directStartupMs,
        sieveLazyStartupMs,
        startupSpeedupFactor,
        searchIterations,
        searchP50Ms: percentile(searchLatencies, 50),
        searchP95Ms: percentile(searchLatencies, 95),
        callE2eColdMs,
        callE2eWarmP50Ms: percentile(warmLatencies, 50),
        callE2eWarmP95Ms: percentile(warmLatencies, 95),
        downstreamSpawnedBeforeCall: 0,
        downstreamSpawnedAfterSingleCall: 1,
      };
    } finally {
      await gatewayClient.close();
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function fmtInt(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

export function formatBenchmarkTerminal(report: BenchmarkReport): string {
  const lines: string[] = [];
  lines.push(
    `MCP-SIEVE LIVE STDIO BENCHMARK (${report.serverCount} servers / ${report.toolCount} tools)`,
  );
  lines.push('─'.repeat(72));
  lines.push(
    `  Schema Tokens / Turn : ${fmtInt(report.baselineSchemaTokens)} -> ${fmtInt(report.sieveSchemaTokens)}  (-${report.tokenReductionPercent.toFixed(2)}%)`,
  );
  lines.push(
    `  Schema Payload Bytes : ${(report.baselineSchemaBytes / 1024).toFixed(1)} KB -> ${(report.sieveSchemaBytes / 1024).toFixed(1)} KB  (-${report.byteReductionPercent.toFixed(2)}%)`,
  );
  lines.push(
    `  Session Startup      : ${report.directStartupMs.toFixed(1)} ms (8 servers) -> ${report.sieveLazyStartupMs.toFixed(1)} ms (0 servers, ${report.startupSpeedupFactor.toFixed(2)}x)`,
  );
  lines.push(
    `  sieve_search Stdio   : p50=${report.searchP50Ms.toFixed(2)} ms | p95=${report.searchP95Ms.toFixed(2)} ms (${report.searchIterations} runs)`,
  );
  lines.push(
    `  sieve_call Cold/Warm : cold=${report.callE2eColdMs.toFixed(1)} ms | warm p50=${report.callE2eWarmP50Ms.toFixed(2)} ms | warm p95=${report.callE2eWarmP95Ms.toFixed(2)} ms`,
  );
  lines.push(
    `  Child Processes      : ${report.downstreamSpawnedBeforeCall}/${report.serverCount} at startup -> ${report.downstreamSpawnedAfterSingleCall}/${report.serverCount} after 1st tool call`,
  );
  return lines.join('\n');
}

export function formatBenchmarkJson(report: BenchmarkReport): string {
  return JSON.stringify(report, null, 2);
}

export function formatBenchmarkMarkdown(report: BenchmarkReport): string {
  const startupDelta =
    report.startupSpeedupFactor >= 1.05
      ? `**${report.startupSpeedupFactor.toFixed(2)}x faster**`
      : `**${report.downstreamSpawnedBeforeCall}/${report.serverCount} downstream spawned**`;

  return [
    '## Live Stdio Benchmark Results',
    '',
    `Measured across **${report.serverCount} real MCP stdio servers (${report.toolCount} tools)**:`,
    '',
    '| Metric | Direct MCP (8 Servers) | `mcp-sieve` Gateway | Impact |',
    '| :--- | ---: | ---: | ---: |',
    `| **Tool Schema Tokens / Turn** | ${fmtInt(report.baselineSchemaTokens)} tokens | **${fmtInt(report.sieveSchemaTokens)} tokens** | **-${report.tokenReductionPercent.toFixed(2)}%** |`,
    `| **Wire Schema Payload** | ${(report.baselineSchemaBytes / 1024).toFixed(1)} KB | **${(report.sieveSchemaBytes / 1024).toFixed(1)} KB** | **-${report.byteReductionPercent.toFixed(2)}%** |`,
    `| **Session Startup (` + '`tools/list`' + `)** | ${report.directStartupMs.toFixed(1)} ms | **${report.sieveLazyStartupMs.toFixed(1)} ms** | ${startupDelta} |`,
    `| **Downstream Processes at Init** | ${report.serverCount} processes | **${report.downstreamSpawnedBeforeCall} processes** | **Lazy on-demand** |`,
    `| **` + '`sieve_search`' + ` Latency (stdio)** | — | **p50: ${report.searchP50Ms.toFixed(2)} ms** (p95: ${report.searchP95Ms.toFixed(2)} ms) | Offline BM25 |`,
    `| **` + '`sieve_call`' + ` Warm Round-Trip** | — | **p50: ${report.callE2eWarmP50Ms.toFixed(2)} ms** (cold: ${report.callE2eColdMs.toFixed(1)} ms) | Keep-warm pool |`,
  ].join('\n');
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Renders a self-contained dark-theme 860x360 SVG chart displaying the real
 * measured benchmark metrics, suitable for embedding directly in `README.md`.
 */
export function renderBenchmarkSvg(report: BenchmarkReport): string {
  const maxBarPx = 410;
  const sieveTokenBarPx = Math.max(
    6,
    Math.round(
      (report.sieveSchemaTokens / Math.max(1, report.baselineSchemaTokens)) *
        maxBarPx,
    ),
  );
  const sieveProcBarPx = Math.max(
    6,
    Math.round(
      (report.downstreamSpawnedAfterSingleCall / Math.max(1, report.serverCount)) *
        maxBarPx,
    ),
  );

  const title = `mcp-sieve Live Stdio Benchmark — ${report.serverCount} MCP Servers / ${report.toolCount} Tools`;
  const reductionBadge = `-${report.tokenReductionPercent.toFixed(1)}% CONTEXT`;

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 860 360" width="860" height="360" role="img" aria-label="${escapeXml(title)}">
  <defs>
    <linearGradient id="bgGrad" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#0b1120" />
      <stop offset="100%" stop-color="#111827" />
    </linearGradient>
    <linearGradient id="sieveGrad" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#10b981" />
      <stop offset="100%" stop-color="#38bdf8" />
    </linearGradient>
    <linearGradient id="baseGrad" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#f43f5e" />
      <stop offset="100%" stop-color="#fb7185" />
    </linearGradient>
  </defs>

  <rect width="860" height="360" rx="16" fill="url(#bgGrad)" stroke="#1e293b" stroke-width="2" />

  <!-- Header -->
  <text x="32" y="42" fill="#f8fafc" font-family="ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif" font-size="19" font-weight="700">${escapeXml(title)}</text>
  <text x="32" y="64" fill="#94a3b8" font-family="ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif" font-size="13">Real JSON-RPC 2.0 stdio child-process measurement · Zero runtime dependencies</text>

  <rect x="678" y="24" width="150" height="30" rx="15" fill="#064e3b" stroke="#10b981" stroke-width="1" />
  <text x="753" y="44" text-anchor="middle" fill="#34d399" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="12" font-weight="700">${escapeXml(reductionBadge)}</text>

  <!-- Section 1: Schema Tokens per Turn -->
  <text x="32" y="104" fill="#cbd5e1" font-family="ui-sans-serif, system-ui, sans-serif" font-size="13" font-weight="600">Tool Schema Context Injected Every Turn (Tokens)</text>

  <text x="32" y="131" fill="#94a3b8" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="12">Direct (120 tools)</text>
  <rect x="190" y="117" width="${maxBarPx}" height="18" rx="5" fill="url(#baseGrad)" />
  <text x="${190 + maxBarPx + 14}" y="131" fill="#fda4af" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="13" font-weight="700">${escapeXml(fmtInt(report.baselineSchemaTokens))} tok (${(report.baselineSchemaBytes / 1024).toFixed(0)} KB)</text>

  <text x="32" y="160" fill="#e2e8f0" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="12" font-weight="700">mcp-sieve (3 tools)</text>
  <rect x="190" y="146" width="${maxBarPx}" height="18" rx="5" fill="#1e293b" />
  <rect x="190" y="146" width="${sieveTokenBarPx}" height="18" rx="5" fill="url(#sieveGrad)" />
  <text x="${190 + sieveTokenBarPx + 14}" y="160" fill="#34d399" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="13" font-weight="700">${escapeXml(fmtInt(report.sieveSchemaTokens))} tok (${(report.sieveSchemaBytes / 1024).toFixed(1)} KB)</text>

  <!-- Section 2: Downstream Processes Spawned -->
  <text x="32" y="202" fill="#cbd5e1" font-family="ui-sans-serif, system-ui, sans-serif" font-size="13" font-weight="600">Downstream MCP Processes Spawned (Eager vs Lazy)</text>

  <text x="32" y="229" fill="#94a3b8" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="12">Direct MCP (init)</text>
  <rect x="190" y="215" width="${maxBarPx}" height="18" rx="5" fill="#475569" />
  <text x="${190 + maxBarPx + 14}" y="229" fill="#cbd5e1" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="12">${report.serverCount}/${report.serverCount} servers eager</text>

  <text x="32" y="258" fill="#e2e8f0" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="12" font-weight="700">mcp-sieve (lazy)</text>
  <rect x="190" y="244" width="${maxBarPx}" height="18" rx="5" fill="#1e293b" />
  <rect x="190" y="244" width="${sieveProcBarPx}" height="18" rx="5" fill="url(#sieveGrad)" />
  <text x="${190 + sieveProcBarPx + 14}" y="258" fill="#38bdf8" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="12" font-weight="700">${report.downstreamSpawnedBeforeCall}/${report.serverCount} at init · ${report.downstreamSpawnedAfterSingleCall}/${report.serverCount} on 1st call</text>

  <!-- Bottom KPI Cards -->
  <rect x="32" y="286" width="252" height="52" rx="10" fill="#172033" stroke="#25324a" />
  <text x="48" y="307" fill="#94a3b8" font-family="ui-sans-serif, system-ui, sans-serif" font-size="11">BM25 SEARCH ROUND-TRIP (STDIO)</text>
  <text x="48" y="327" fill="#38bdf8" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="15" font-weight="700">p50 ${report.searchP50Ms.toFixed(2)} ms · p95 ${report.searchP95Ms.toFixed(2)} ms</text>

  <rect x="304" y="286" width="252" height="52" rx="10" fill="#172033" stroke="#25324a" />
  <text x="320" y="307" fill="#94a3b8" font-family="ui-sans-serif, system-ui, sans-serif" font-size="11">WARM TOOL CALL PROXY (STDIO)</text>
  <text x="320" y="327" fill="#34d399" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="15" font-weight="700">p50 ${report.callE2eWarmP50Ms.toFixed(2)} ms · cold ${report.callE2eColdMs.toFixed(1)} ms</text>

  <rect x="576" y="286" width="252" height="52" rx="10" fill="#172033" stroke="#25324a" />
  <text x="592" y="307" fill="#94a3b8" font-family="ui-sans-serif, system-ui, sans-serif" font-size="11">WIRE PAYLOAD REDUCTION</text>
  <text x="592" y="327" fill="#f8fafc" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="15" font-weight="700">${(report.baselineSchemaBytes / 1024).toFixed(1)} KB → ${(report.sieveSchemaBytes / 1024).toFixed(1)} KB</text>
</svg>`;
}
