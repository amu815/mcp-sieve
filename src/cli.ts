#!/usr/bin/env node
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  discoverMcpServers,
  formatSetupSnippets,
  generateInitConfig,
  loadSieveConfig,
} from './config/discover.js';
import { McpSieveGateway, syncCatalog } from './gateway/server.js';
import { PACKAGE_VERSION, type SieveConfig } from './types.js';

const HELP_TEXT = `mcp-sieve v${PACKAGE_VERSION}
Zero-dependency lazy-loading MCP gateway, token budget auditor, output capper, and tool firewall.

USAGE:
  mcp-sieve <command> [options]

COMMANDS:
  audit       Audit MCP tool schema token & cost footprint
  serve       Start the lazy-loading MCP stdio gateway server
  init        Discover existing MCP configs and generate mcp-sieve.json
  sync        Pre-build .mcp-sieve-cache/catalog.json from configured servers
  benchmark   Run live stdio benchmark across 8 servers / 120 tools
  skill       Print or install the cross-agent SKILL.md guide

AUDIT OPTIONS:
  --demo                Audit built-in 8-server / 120-tool reference stack
  --config <path>       Path to mcp-sieve.json
  --live                Spawn stdio servers to fetch live tool schemas
  --json                Output machine-readable JSON report
  --markdown            Output GitHub-Flavored Markdown report
  --html <path>         Write interactive self-contained dark-mode HTML report

SERVE OPTIONS:
  --config <path>       Path to mcp-sieve.json (auto-discovers if omitted)
  --cache <path>        Path to tool catalog cache file
  --idle-timeout <sec>  Auto-reap idle downstream servers after <sec> (default: 300)
  --read-only           Enforce read-only tool firewall policy
  --no-redact           Disable automatic secret scrubbing on tool outputs
  --max-output-kb <n>   Cap tool outputs at <n> KB and spill full text to file

INIT OPTIONS:
  --output <path>       Output config path (default: ./mcp-sieve.json)
  --force               Overwrite existing output file

SYNC OPTIONS:
  --config <path>       Path to mcp-sieve.json (default: ./mcp-sieve.json)

BENCHMARK OPTIONS:
  --json                Output JSON benchmark report
  --markdown            Output Markdown benchmark table
  --svg <path>          Write 860x360 dark-theme SVG benchmark chart
  --iterations <n>      Number of search benchmark iterations (default: 30)

SKILL OPTIONS:
  --print               Print SKILL.md to stdout (default)
  --install <agent>     Install skill for: claude | codex | antigravity | cursor
  --global              Install into user home directory instead of project cwd

GLOBAL OPTIONS:
  -h, --help            Show help
  -v, --version         Show version
`;

interface ParsedFlags {
  positionals: string[];
  flags: Map<string, string | boolean>;
}

function parseCliArgs(argv: string[]): ParsedFlags {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();

  const booleanFlags = new Set([
    '--demo',
    '--live',
    '--json',
    '--markdown',
    '--read-only',
    '--no-redact',
    '--force',
    '--print',
    '--global',
    '--help',
    '-h',
    '--version',
    '-v',
  ]);

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token) {
      continue;
    }

    if (token.startsWith('--') && token.includes('=')) {
      const eqIdx = token.indexOf('=');
      const k = token.slice(0, eqIdx);
      const v = token.slice(eqIdx + 1);
      flags.set(k, v);
      continue;
    }

    if (booleanFlags.has(token)) {
      flags.set(token, true);
      continue;
    }

    if (token.startsWith('-')) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        flags.set(token, next);
        i += 1;
      } else {
        flags.set(token, true);
      }
      continue;
    }

    positionals.push(token);
  }

  return { positionals, flags };
}

function getStringFlag(
  flags: Map<string, string | boolean>,
  key: string,
): string | undefined {
  const val = flags.get(key);
  return typeof val === 'string' ? val : undefined;
}

function getBoolFlag(
  flags: Map<string, string | boolean>,
  key: string,
): boolean {
  return flags.get(key) === true;
}

async function handleAuditCommand(flags: Map<string, string | boolean>): Promise<void> {
  const [
    { formatAuditJson, formatAuditMarkdown, formatAuditTerminal, runAudit },
    { renderAuditHtml },
  ] = await Promise.all([
    import('./audit/audit.js'),
    import('./audit/html.js'),
  ]);

  const report = await runAudit({
    demo: getBoolFlag(flags, '--demo'),
    configPath: getStringFlag(flags, '--config'),
    live: getBoolFlag(flags, '--live'),
  });

  const htmlPath = getStringFlag(flags, '--html');
  if (htmlPath) {
    const resolvedHtml = path.resolve(htmlPath);
    fs.mkdirSync(path.dirname(resolvedHtml), { recursive: true });
    fs.writeFileSync(resolvedHtml, renderAuditHtml(report), 'utf8');
  }

  if (getBoolFlag(flags, '--json')) {
    process.stdout.write(`${formatAuditJson(report)}\n`);
  } else if (getBoolFlag(flags, '--markdown')) {
    process.stdout.write(`${formatAuditMarkdown(report)}\n`);
  } else {
    process.stdout.write(`${formatAuditTerminal(report)}\n`);
    if (htmlPath) {
      process.stdout.write(
        `\nInteractive HTML report written to: ${path.resolve(htmlPath)}\n`,
      );
    }
  }
}

async function handleServeCommand(flags: Map<string, string | boolean>): Promise<void> {
  // STRICT: Never emit non-JSON-RPC messages to stdout in `serve` mode.
  const explicitConfigPath = getStringFlag(flags, '--config');
  const defaultPath = path.resolve(process.cwd(), 'mcp-sieve.json');

  let config: SieveConfig;
  let baseCwd = process.cwd();

  if (explicitConfigPath) {
    const resolved = path.resolve(explicitConfigPath);
    config = loadSieveConfig(resolved);
    baseCwd = path.dirname(resolved);
  } else if (fs.existsSync(defaultPath)) {
    config = loadSieveConfig(defaultPath);
    baseCwd = path.dirname(defaultPath);
  } else {
    const discovered = discoverMcpServers({ cwd: process.cwd() });
    config = {
      version: 1,
      servers: discovered.servers,
    };
  }

  if (getBoolFlag(flags, '--read-only')) {
    config.policy = {
      ...config.policy,
      readOnly: true,
    };
  }

  if (getBoolFlag(flags, '--no-redact')) {
    config.policy = {
      ...config.policy,
      redactSecrets: false,
    };
  }

  const cacheOverride = getStringFlag(flags, '--cache');
  if (cacheOverride) {
    config.cachePath = cacheOverride;
  }

  const idleRaw = getStringFlag(flags, '--idle-timeout');
  if (idleRaw !== undefined) {
    const parsedIdle = Number.parseFloat(idleRaw);
    if (Number.isFinite(parsedIdle) && parsedIdle >= 0) {
      config.idleTimeoutSec = parsedIdle;
    }
  }

  const maxOutputRaw = getStringFlag(flags, '--max-output-kb');
  if (maxOutputRaw !== undefined) {
    const parsedKb = Number.parseFloat(maxOutputRaw);
    if (Number.isFinite(parsedKb) && parsedKb >= 0) {
      config.policy = {
        ...config.policy,
        maxOutputKb: parsedKb,
      };
    }
  }

  const gateway = new McpSieveGateway({
    config,
    cwd: baseCwd,
    input: process.stdin,
    output: process.stdout,
    attachSignalHandlers: true,
  });

  gateway.start();

  // Keep process alive until stdin closes
  await new Promise<void>((resolve) => {
    process.stdin.once('end', () => resolve());
    process.stdin.once('close', () => resolve());
  });

  await gateway.close();
}

function handleInitCommand(flags: Map<string, string | boolean>): void {
  const outputPath = path.resolve(
    getStringFlag(flags, '--output') ?? './mcp-sieve.json',
  );
  const force = getBoolFlag(flags, '--force');

  if (fs.existsSync(outputPath) && !force) {
    throw new Error(
      `File already exists: ${outputPath}. Pass --force to overwrite.`,
    );
  }

  const discovered = discoverMcpServers({ cwd: process.cwd() });
  const generated = generateInitConfig(discovered);

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(
    outputPath,
    `${JSON.stringify(generated.config, null, 2)}\n`,
    'utf8',
  );

  const serverCount = Object.keys(generated.config.servers).length;
  const relOut =
    path.relative(process.cwd(), outputPath) || './mcp-sieve.json';
  const displayPath = relOut.startsWith('.') ? relOut : `./${relOut}`;

  process.stdout.write(
    `Generated ${displayPath} with ${serverCount} discovered MCP server(s).\n`,
  );
  if (discovered.sourcesMatched.length > 0) {
    process.stdout.write(
      `Sources imported: ${discovered.sourcesMatched.join(', ')}\n`,
    );
  }

  if (generated.warnings.length > 0) {
    process.stdout.write('\nSecurity & Import Notes:\n');
    for (const w of generated.warnings) {
      process.stdout.write(`  - ${w}\n`);
    }
  }

  process.stdout.write('\nDrop-in Agent Setup Snippets:\n\n');
  process.stdout.write(`${formatSetupSnippets(displayPath)}\n`);
}

async function handleSyncCommand(flags: Map<string, string | boolean>): Promise<void> {
  const configPath = path.resolve(
    getStringFlag(flags, '--config') ?? './mcp-sieve.json',
  );
  const config = loadSieveConfig(configPath);
  const baseCwd = path.dirname(configPath);

  const result = await syncCatalog(config, {
    cwd: baseCwd,
    save: true,
  });

  process.stdout.write(
    `Synced ${result.entries.length} tools across ${Object.keys(config.servers).length} configured server(s).\n`,
  );
  process.stdout.write(`Catalog cached at: ${result.cachePath}\n`);

  if (result.warnings.length > 0) {
    process.stdout.write('\nWarnings:\n');
    for (const w of result.warnings) {
      process.stdout.write(`  - ${w}\n`);
    }
  }
}

async function handleBenchmarkCommand(
  flags: Map<string, string | boolean>,
): Promise<void> {
  const {
    formatBenchmarkJson,
    formatBenchmarkMarkdown,
    formatBenchmarkTerminal,
    renderBenchmarkSvg,
    runBenchmark,
  } = await import('./benchmark/benchmark.js');

  const iterStr = getStringFlag(flags, '--iterations');
  const searchIterations = iterStr
    ? Math.max(5, Number.parseInt(iterStr, 10) || 30)
    : 30;

  const report = await runBenchmark({ searchIterations });

  const svgPath = getStringFlag(flags, '--svg');
  if (svgPath) {
    const resolvedSvg = path.resolve(svgPath);
    fs.mkdirSync(path.dirname(resolvedSvg), { recursive: true });
    fs.writeFileSync(resolvedSvg, renderBenchmarkSvg(report), 'utf8');
  }

  if (getBoolFlag(flags, '--json')) {
    process.stdout.write(`${formatBenchmarkJson(report)}\n`);
  } else if (getBoolFlag(flags, '--markdown')) {
    process.stdout.write(`${formatBenchmarkMarkdown(report)}\n`);
  } else {
    process.stdout.write(`${formatBenchmarkTerminal(report)}\n`);
    if (svgPath) {
      process.stdout.write(
        `\nSVG benchmark chart written to: ${path.resolve(svgPath)}\n`,
      );
    }
  }
}

function resolveBundledSkillPath(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(currentDir, '..', 'skills', 'mcp-sieve', 'SKILL.md');
}

export function resolveSkillInstallDestination(
  agent: string,
  options: { global?: boolean; baseDir?: string } = {},
): string {
  const isGlobal = options.global === true;
  const root = path.resolve(
    options.baseDir ?? (isGlobal ? os.homedir() : process.cwd()),
  );

  switch (agent.toLowerCase()) {
    case 'claude':
      return path.join(root, '.claude', 'skills', 'mcp-sieve', 'SKILL.md');
    case 'codex':
      return isGlobal
        ? path.join(root, '.codex', 'skills', 'mcp-sieve', 'SKILL.md')
        : path.join(root, '.agents', 'skills', 'mcp-sieve', 'SKILL.md');
    case 'antigravity':
      return isGlobal
        ? path.join(root, '.agents', 'skills', 'mcp-sieve', 'SKILL.md')
        : path.join(root, '.agent', 'skills', 'mcp-sieve', 'SKILL.md');
    case 'cursor':
      return path.join(root, '.cursor', 'skills', 'mcp-sieve', 'SKILL.md');
    default:
      throw new Error(
        `Unsupported --install target "${agent}". Choose one of: claude, codex, antigravity, cursor`,
      );
  }
}

function handleSkillCommand(flags: Map<string, string | boolean>): void {
  const skillSrc = resolveBundledSkillPath();
  if (!fs.existsSync(skillSrc)) {
    throw new Error(`Bundled SKILL.md not found at ${skillSrc}`);
  }
  const content = fs.readFileSync(skillSrc, 'utf8');

  const installTarget = getStringFlag(flags, '--install');
  if (installTarget) {
    const dest = resolveSkillInstallDestination(installTarget, {
      global: getBoolFlag(flags, '--global'),
      baseDir: getStringFlag(flags, '--dir'),
    });
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content, 'utf8');
    process.stdout.write(
      `Installed mcp-sieve SKILL.md for ${installTarget} -> ${dest}\n`,
    );
    return;
  }

  process.stdout.write(content.endsWith('\n') ? content : `${content}\n`);
}

export async function runCli(argv = process.argv.slice(2)): Promise<void> {
  const { positionals, flags } = parseCliArgs(argv);
  const command = positionals[0];

  if (getBoolFlag(flags, '--version') || getBoolFlag(flags, '-v')) {
    process.stdout.write(`${PACKAGE_VERSION}\n`);
    return;
  }

  if (!command || getBoolFlag(flags, '--help') || getBoolFlag(flags, '-h')) {
    process.stdout.write(HELP_TEXT);
    return;
  }

  switch (command) {
    case 'audit':
      await handleAuditCommand(flags);
      return;
    case 'serve':
      await handleServeCommand(flags);
      return;
    case 'init':
      handleInitCommand(flags);
      return;
    case 'sync':
      await handleSyncCommand(flags);
      return;
    case 'benchmark':
      await handleBenchmarkCommand(flags);
      return;
    case 'skill':
      handleSkillCommand(flags);
      return;
    default:
      throw new Error(
        `Unknown command "${command}". Run "mcp-sieve --help" for usage.`,
      );
  }
}

const isMain =
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith('cli.js') ||
    process.argv[1].endsWith('cli.ts') ||
    path.basename(process.argv[1]) === 'mcp-sieve');

if (isMain) {
  runCli().catch((err) => {
    process.stderr.write(
      `[mcp-sieve] Error: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  });
}
