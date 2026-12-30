import * as fs from 'node:fs';
import * as path from 'node:path';
import { getAllDemoServerTools } from '../benchmark/profiles.js';
import { discoverMcpServers, loadSieveConfig } from '../config/discover.js';
import {
  computeConfigFingerprint,
  getGatewayMetaTools,
  loadCachedCatalog,
  resolveCatalogCachePath,
  syncCatalog,
} from '../gateway/server.js';
import { evaluateToolPolicy } from '../policy/guard.js';
import { createCatalogEntry } from '../search/bm25.js';
import { estimateMonthlyCosts, measureToolSchema } from '../tokens.js';
import type {
  AuditReport,
  CatalogEntry,
  McpTool,
  ServerAuditSummary,
  SieveConfig,
} from '../types.js';

export interface AuditOptions {
  demo?: boolean;
  configPath?: string;
  live?: boolean;
  cwd?: string;
  homeDir?: string;
}

function round1(val: number): number {
  return Math.round(val * 10) / 10;
}

function round2(val: number): number {
  return Math.round(val * 100) / 100;
}

function computeExposedSieveTools(
  entries: CatalogEntry[],
  config?: SieveConfig,
): McpTool[] {
  const tools = getGatewayMetaTools();
  if (!config?.pin || config.pin.length === 0) {
    return tools;
  }

  const byId = new Map<string, CatalogEntry>();
  for (const e of entries) {
    byId.set(e.id, e);
    byId.set(e.id.toLowerCase(), e);
  }

  for (const pinId of config.pin) {
    const entry = byId.get(pinId) ?? byId.get(pinId.toLowerCase());
    if (!entry) {
      continue;
    }
    const srv = config.servers[entry.server];
    if (!srv || srv.enabled === false) {
      continue;
    }
    const allowed = evaluateToolPolicy({
      server: entry.server,
      toolName: entry.name,
      annotations: entry.annotations,
      globalPolicy: config.policy,
      serverPolicy: srv.policy,
    }).allowed;

    if (!allowed) {
      continue;
    }

    tools.push({
      name: `${entry.server}__${entry.name}`,
      description: entry.description
        ? `[Pinned ${entry.id}] ${entry.description}`
        : `[Pinned ${entry.id}]`,
      inputSchema: entry.inputSchema,
      ...(entry.outputSchema ? { outputSchema: entry.outputSchema } : {}),
      ...(entry.annotations ? { annotations: entry.annotations } : {}),
    });
  }

  return tools;
}

export function buildAuditReportFromEntries(params: {
  mode: AuditReport['mode'];
  sourceLabel: string;
  entries: CatalogEntry[];
  serverSources?: Record<string, string | undefined>;
  config?: SieveConfig;
  warnings?: string[];
}): AuditReport {
  const {
    mode,
    sourceLabel,
    entries,
    serverSources = {},
    config,
    warnings = [],
  } = params;

  const byServer = new Map<
    string,
    { toolCount: number; tokens: number; bytes: number }
  >();

  let baselineSchemaTokens = 0;
  let baselineSchemaBytes = 0;

  for (const entry of entries) {
    baselineSchemaTokens += entry.schemaTokens;
    baselineSchemaBytes += entry.schemaBytes;

    const current = byServer.get(entry.server) ?? {
      toolCount: 0,
      tokens: 0,
      bytes: 0,
    };
    current.toolCount += 1;
    current.tokens += entry.schemaTokens;
    current.bytes += entry.schemaBytes;
    byServer.set(entry.server, current);
  }

  const exposedTools = computeExposedSieveTools(entries, config);
  let sieveSchemaTokens = 0;
  let sieveSchemaBytes = 0;
  for (const t of exposedTools) {
    const measured = measureToolSchema(t);
    sieveSchemaTokens += measured.tokens;
    sieveSchemaBytes += measured.bytes;
  }

  const savedTokensPerTurn = Math.max(
    0,
    baselineSchemaTokens - sieveSchemaTokens,
  );
  const reductionPercent =
    baselineSchemaTokens > 0
      ? round2((savedTokensPerTurn / baselineSchemaTokens) * 100)
      : 0;

  const servers: ServerAuditSummary[] = Array.from(byServer.entries())
    .map(([server, agg]) => ({
      server,
      toolCount: agg.toolCount,
      schemaTokens: agg.tokens,
      schemaBytes: agg.bytes,
      sharePercent:
        baselineSchemaTokens > 0
          ? round1((agg.tokens / baselineSchemaTokens) * 100)
          : 0,
      ...(serverSources[server] ? { source: serverSources[server] } : {}),
    }))
    .sort((a, b) => b.schemaTokens - a.schemaTokens);

  const sortedTools = [...entries].sort(
    (a, b) => b.schemaTokens - a.schemaTokens,
  );
  const heaviestTools = sortedTools.slice(0, 10);

  const costEstimates = estimateMonthlyCosts(
    baselineSchemaTokens,
    sieveSchemaTokens,
  );

  return {
    generatedAt: new Date().toISOString(),
    mode,
    sourceLabel,
    serverCount: servers.length,
    toolCount: entries.length,
    baselineSchemaTokens,
    baselineSchemaBytes,
    sieveSchemaTokens,
    sieveSchemaBytes,
    savedTokensPerTurn,
    reductionPercent,
    contextWindowPercent200k: round2((baselineSchemaTokens / 200_000) * 100),
    sieveContextWindowPercent200k: round2((sieveSchemaTokens / 200_000) * 100),
    servers,
    heaviestTools,
    tools: sortedTools,
    costEstimates,
    warnings,
  };
}

/**
 * Runs an MCP schema token budget audit across `--demo` (8 servers / 120 tools),
 * an explicit `mcp-sieve.json` config (cached or `--live`), or auto-discovered configs.
 */
export async function runAudit(
  options: AuditOptions = {},
): Promise<AuditReport> {
  const cwd = path.resolve(options.cwd ?? process.cwd());

  if (options.demo) {
    const demoServers = getAllDemoServerTools();
    const entries: CatalogEntry[] = [];
    for (const [serverName, tools] of Object.entries(demoServers)) {
      for (const tool of tools) {
        entries.push(createCatalogEntry(serverName, tool));
      }
    }
    return buildAuditReportFromEntries({
      mode: 'demo',
      sourceLabel: 'Built-in 8-Server / 120-Tool Developer Reference Stack',
      entries,
    });
  }

  const defaultConfigCandidate = path.join(cwd, 'mcp-sieve.json');
  const resolvedConfigPath = options.configPath
    ? path.resolve(cwd, options.configPath)
    : fs.existsSync(defaultConfigCandidate)
      ? defaultConfigCandidate
      : undefined;

  if (resolvedConfigPath) {
    const config = loadSieveConfig(resolvedConfigPath);
    const cachePath = resolveCatalogCachePath(config, cwd);
    const serverSources: Record<string, string | undefined> = {};
    for (const [name, srv] of Object.entries(config.servers)) {
      serverSources[name] = srv.source ?? path.basename(resolvedConfigPath);
    }

    if (!options.live) {
      const cached = loadCachedCatalog(
        cachePath,
        computeConfigFingerprint(config),
      );
      if (cached && cached.entries.length > 0) {
        return buildAuditReportFromEntries({
          mode: 'config',
          sourceLabel: `${path.basename(resolvedConfigPath)} (cached catalog)`,
          entries: cached.entries,
          serverSources,
          config,
        });
      }
    }

    const synced = await syncCatalog(config, {
      cwd,
      save: false,
      timeoutMs: 15_000,
    });
    return buildAuditReportFromEntries({
      mode: 'config',
      sourceLabel: `${path.basename(resolvedConfigPath)} (live stdio inspection)`,
      entries: synced.entries,
      serverSources,
      config,
      warnings: synced.warnings,
    });
  }

  // Auto-discovery path
  const discovered = discoverMcpServers({
    cwd,
    homeDir: options.homeDir,
  });

  const discoveredNames = Object.keys(discovered.servers);
  if (discoveredNames.length === 0) {
    return buildAuditReportFromEntries({
      mode: 'discovered',
      sourceLabel: 'Auto-discovery (no MCP servers found)',
      entries: [],
      warnings: [
        ...discovered.warnings,
        'No local MCP server definitions were discovered. Run `mcp-sieve audit --demo` to inspect a 120-tool developer stack, or pass `--config <path>`.',
      ],
    });
  }

  const serverSources: Record<string, string | undefined> = {};
  for (const [name, srv] of Object.entries(discovered.servers)) {
    serverSources[name] = srv.source;
  }

  const tempConfig: SieveConfig = {
    servers: discovered.servers,
  };
  const synced = await syncCatalog(tempConfig, {
    cwd,
    save: false,
    timeoutMs: options.live ? 20_000 : 8_000,
  });

  return buildAuditReportFromEntries({
    mode: 'discovered',
    sourceLabel: `Auto-discovered (${discovered.sourcesMatched.join(', ')})`,
    entries: synced.entries,
    serverSources,
    warnings: [...discovered.warnings, ...synced.warnings],
  });
}

function formatInt(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

function formatKb(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

export interface TerminalFormatOptions {
  color?: boolean;
}

/**
 * Renders a crisp ANSI terminal report with horizontal Unicode bar chart.
 * Strictly honors the `NO_COLOR` environment standard.
 */
export function formatAuditTerminal(
  report: AuditReport,
  options: TerminalFormatOptions = {},
): string {
  const noColorEnv = process.env['NO_COLOR'] !== undefined;
  const useColor = noColorEnv ? false : (options.color ?? true);

  const c = {
    bold: (s: string) => (useColor ? `\x1b[1m${s}\x1b[22m` : s),
    dim: (s: string) => (useColor ? `\x1b[2m${s}\x1b[22m` : s),
    cyan: (s: string) => (useColor ? `\x1b[36m${s}\x1b[39m` : s),
    green: (s: string) => (useColor ? `\x1b[32m${s}\x1b[39m` : s),
    yellow: (s: string) => (useColor ? `\x1b[33m${s}\x1b[39m` : s),
    red: (s: string) => (useColor ? `\x1b[31m${s}\x1b[39m` : s),
  };

  const lines: string[] = [];
  lines.push(
    c.bold(c.cyan('MCP-SIEVE TOKEN BUDGET AUDIT')) +
      c.dim(`  [${report.sourceLabel}]`),
  );
  lines.push(c.dim('─'.repeat(76)));

  lines.push(
    `  Servers Audited : ${c.bold(String(report.serverCount))}   ` +
      `Total Tools : ${c.bold(String(report.toolCount))}`,
  );
  lines.push(
    `  Baseline / Turn : ${c.red(c.bold(`${formatInt(report.baselineSchemaTokens)} tokens`))} ` +
      c.dim(
        `(${formatKb(report.baselineSchemaBytes)}, ${report.contextWindowPercent200k}% of 200k context)`,
      ),
  );
  lines.push(
    `  mcp-sieve / Turn: ${c.green(c.bold(`${formatInt(report.sieveSchemaTokens)} tokens`))} ` +
      c.dim(
        `(${formatKb(report.sieveSchemaBytes)}, ${report.sieveContextWindowPercent200k}% of 200k context)`,
      ),
  );
  lines.push(
    `  Net Savings     : ${c.green(c.bold(`-${report.reductionPercent.toFixed(1)}%`))} ` +
      `(${c.green(`${formatInt(report.savedTokensPerTurn)} tokens saved every turn`)})`,
  );

  if (report.servers.length > 0) {
    lines.push('');
    lines.push(c.bold('PER-SERVER SCHEMA BREAKDOWN'));
    const maxServerTokens = Math.max(
      1,
      ...report.servers.map((s) => s.schemaTokens),
    );
    const barWidth = 22;

    for (const srv of report.servers) {
      const filled = Math.max(
        1,
        Math.round((srv.schemaTokens / maxServerTokens) * barWidth),
      );
      const empty = Math.max(0, barWidth - filled);
      const bar = c.cyan('█'.repeat(filled)) + c.dim('░'.repeat(empty));
      const nameCol = srv.server.padEnd(14);
      const toolsCol = `${String(srv.toolCount).padStart(2)} tools`;
      const tokCol = `${formatInt(srv.schemaTokens).padStart(7)} tok`;
      const shareCol = `${srv.sharePercent.toFixed(1).padStart(5)}%`;
      lines.push(
        `  ${nameCol} ${bar}  ${tokCol}  ${c.dim(`(${toolsCol}, ${shareCol})`)}`,
      );
    }
  }

  if (report.heaviestTools.length > 0) {
    lines.push('');
    lines.push(c.bold('TOP 10 HEAVIEST TOOLS'));
    report.heaviestTools.forEach((tool, idx) => {
      const rank = `${String(idx + 1).padStart(2)}.`;
      const idCol = tool.id.padEnd(36);
      const tokCol = `${formatInt(tool.schemaTokens).padStart(6)} tok`;
      const byteCol = formatKb(tool.schemaBytes).padStart(7);
      lines.push(`  ${c.dim(rank)} ${idCol} ${c.yellow(tokCol)}  ${c.dim(byteCol)}`);
    });
  }

  if (report.costEstimates.length > 0 && report.baselineSchemaTokens > 0) {
    lines.push('');
    lines.push(c.bold('ESTIMATED MONTHLY INPUT COST SAVINGS'));
    for (const est of report.costEstimates) {
      const label = est.profile.padEnd(54);
      const baseUsd = `$${est.baselineMonthlyUsd.toFixed(2)}`.padStart(8);
      const sieveUsd = `$${est.sieveMonthlyUsd.toFixed(2)}`.padStart(6);
      const savedUsd = c.green(
        `save $${est.savedMonthlyUsd.toFixed(2)}/mo`,
      );
      lines.push(
        `  ${label} ${c.dim(`${baseUsd} -> ${sieveUsd}`)}  (${savedUsd})`,
      );
    }
  }

  if (report.warnings.length > 0) {
    lines.push('');
    lines.push(c.yellow(c.bold('WARNINGS')));
    for (const w of report.warnings) {
      lines.push(`  - ${w}`);
    }
  }

  return lines.join('\n');
}

export function formatAuditJson(report: AuditReport): string {
  return JSON.stringify(report, null, 2);
}

export function formatAuditMarkdown(report: AuditReport): string {
  const lines: string[] = [];
  lines.push('# MCP-Sieve Token Budget Audit');
  lines.push('');
  lines.push(`- **Source**: ${report.sourceLabel}`);
  lines.push(`- **Servers**: ${report.serverCount} (${report.toolCount} tools)`);
  lines.push(
    `- **Baseline Schema Load**: **${formatInt(report.baselineSchemaTokens)} tokens/turn** (${formatKb(report.baselineSchemaBytes)}, ${report.contextWindowPercent200k}% of 200k context)`,
  );
  lines.push(
    `- **mcp-sieve Meta-Tools**: **${formatInt(report.sieveSchemaTokens)} tokens/turn** (${formatKb(report.sieveSchemaBytes)}, ${report.sieveContextWindowPercent200k}% of 200k context)`,
  );
  lines.push(
    `- **Reduction**: **-${report.reductionPercent.toFixed(2)}%** (**${formatInt(report.savedTokensPerTurn)} tokens saved per turn**)`,
  );

  if (report.servers.length > 0) {
    lines.push('');
    lines.push('## Per-Server Breakdown');
    lines.push('');
    lines.push('| Server | Tools | Schema Bytes | Schema Tokens | Share |');
    lines.push('| :--- | ---: | ---: | ---: | ---: |');
    for (const s of report.servers) {
      lines.push(
        `| \`${s.server}\` | ${s.toolCount} | ${formatKb(s.schemaBytes)} | ${formatInt(s.schemaTokens)} | ${s.sharePercent.toFixed(1)}% |`,
      );
    }
  }

  if (report.heaviestTools.length > 0) {
    lines.push('');
    lines.push('## Top 10 Heaviest Tools');
    lines.push('');
    lines.push('| Rank | Tool ID | Bytes | Tokens | Read-Only |');
    lines.push('| ---: | :--- | ---: | ---: | :---: |');
    report.heaviestTools.forEach((t, i) => {
      lines.push(
        `| ${i + 1} | \`${t.id}\` | ${formatKb(t.schemaBytes)} | ${formatInt(t.schemaTokens)} | ${t.annotations?.readOnlyHint === true ? 'Yes' : 'No'} |`,
      );
    });
  }

  if (report.costEstimates.length > 0 && report.baselineSchemaTokens > 0) {
    lines.push('');
    lines.push('## Monthly Cost Savings');
    lines.push('');
    lines.push('| Usage Profile | Baseline / mo | mcp-sieve / mo | Monthly Savings |');
    lines.push('| :--- | ---: | ---: | ---: |');
    for (const c of report.costEstimates) {
      lines.push(
        `| ${c.profile} | $${c.baselineMonthlyUsd.toFixed(2)} | $${c.sieveMonthlyUsd.toFixed(2)} | **$${c.savedMonthlyUsd.toFixed(2)}** |`,
      );
    }
  }

  return lines.join('\n');
}
