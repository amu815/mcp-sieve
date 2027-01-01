import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { redactSecrets } from '../policy/guard.js';
import type { ServerConfig, SieveConfig } from '../types.js';

export interface DiscoverOptions {
  cwd?: string;
  homeDir?: string;
}

export interface DiscoveryResult {
  servers: Record<string, ServerConfig>;
  sourcesScanned: string[];
  sourcesMatched: string[];
  warnings: string[];
}

export interface MaskedSecretWarning {
  server: string;
  envKey: string;
  placeholder: string;
}

export interface InitGenerationResult {
  config: SieveConfig;
  maskedSecrets: MaskedSecretWarning[];
  warnings: string[];
}

function isSelfSieveServer(name: string, cfg: ServerConfig): boolean {
  if (name.toLowerCase() === 'mcp-sieve') {
    return true;
  }
  const cmdBase = path.basename(cfg.command).toLowerCase();
  if (cmdBase === 'mcp-sieve') {
    return true;
  }
  const args = cfg.args ?? [];
  return args.some((a) => {
    const lower = a.toLowerCase();
    return lower === 'mcp-sieve' || lower.startsWith('mcp-sieve@');
  });
}

function parseServerEntry(
  name: string,
  raw: unknown,
  sourceLabel: string,
  warnings: string[],
): ServerConfig | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;

  if (typeof obj['command'] !== 'string' || obj['command'].trim().length === 0) {
    if (typeof obj['url'] === 'string' || typeof obj['httpUrl'] === 'string') {
      warnings.push(
        `Skipped non-stdio server "${name}" from ${sourceLabel} (HTTP/SSE transport is not proxied in stdio mode)`,
      );
    }
    return null;
  }

  const args = Array.isArray(obj['args'])
    ? obj['args']
        .filter((a): a is string | number | boolean => a !== null && a !== undefined)
        .map((a) => String(a))
    : undefined;

  let env: Record<string, string> | undefined;
  if (
    typeof obj['env'] === 'object' &&
    obj['env'] !== null &&
    !Array.isArray(obj['env'])
  ) {
    env = {};
    for (const [k, v] of Object.entries(obj['env'] as Record<string, unknown>)) {
      if (v !== undefined && v !== null) {
        env[k] = String(v);
      }
    }
    if (Object.keys(env).length === 0) {
      env = undefined;
    }
  }

  const cwd =
    typeof obj['cwd'] === 'string' && obj['cwd'].trim().length > 0
      ? obj['cwd']
      : undefined;

  const enabled =
    typeof obj['enabled'] === 'boolean'
      ? obj['enabled']
      : typeof obj['disabled'] === 'boolean'
        ? !obj['disabled']
        : undefined;

  const cfg: ServerConfig = {
    command: obj['command'].trim(),
    ...(args && args.length > 0 ? { args } : {}),
    ...(env ? { env } : {}),
    ...(cwd ? { cwd } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
    source: sourceLabel,
  };

  if (isSelfSieveServer(name, cfg)) {
    return null;
  }

  return cfg;
}

function extractServersFromJsonObject(
  parsed: unknown,
  sourceLabel: string,
  cwd: string | undefined,
  warnings: string[],
): Record<string, ServerConfig> {
  const found: Record<string, ServerConfig> = {};
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return found;
  }

  const root = parsed as Record<string, unknown>;

  const collectMap = (mapCandidate: unknown) => {
    if (
      typeof mapCandidate !== 'object' ||
      mapCandidate === null ||
      Array.isArray(mapCandidate)
    ) {
      return;
    }
    for (const [name, entry] of Object.entries(
      mapCandidate as Record<string, unknown>,
    )) {
      const parsedEntry = parseServerEntry(name, entry, sourceLabel, warnings);
      if (parsedEntry) {
        found[name] = parsedEntry;
      }
    }
  };

  // Standard `mcpServers` or `servers` container
  if ('mcpServers' in root) {
    collectMap(root['mcpServers']);
  }
  if ('servers' in root) {
    collectMap(root['servers']);
  }

  // Claude `~/.claude.json` per-project `projects[cwd].mcpServers`
  if (
    cwd &&
    typeof root['projects'] === 'object' &&
    root['projects'] !== null &&
    !Array.isArray(root['projects'])
  ) {
    const projects = root['projects'] as Record<string, unknown>;
    const projEntry = projects[cwd];
    if (typeof projEntry === 'object' && projEntry !== null) {
      const projObj = projEntry as Record<string, unknown>;
      if ('mcpServers' in projObj) {
        collectMap(projObj['mcpServers']);
      }
    }
  }

  // Flat `.mcp.json` fallback where top-level keys map directly to `{ command, args }`
  if (!('mcpServers' in root) && !('servers' in root) && !('projects' in root)) {
    collectMap(root);
  }

  return found;
}

function stripTomlComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line.charAt(i);
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inDouble && ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '#' && !inSingle && !inDouble) {
      return line.slice(0, i);
    }
  }
  return line;
}

function unquoteTomlString(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    trimmed.startsWith('"') &&
    trimmed.endsWith('"')
  ) {
    try {
      return JSON.parse(trimmed) as string;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (
    trimmed.length >= 2 &&
    trimmed.startsWith("'") &&
    trimmed.endsWith("'")
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function splitTopLevelComma(inner: string): string[] {
  const items: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let depth = 0;

  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner.charAt(i);
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (inDouble && ch === '\\') {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === '[' || ch === '{') {
        depth += 1;
      } else if (ch === ']' || ch === '}') {
        depth = Math.max(0, depth - 1);
      } else if (ch === ',' && depth === 0) {
        if (current.trim().length > 0) {
          items.push(current.trim());
        }
        current = '';
        continue;
      }
    }
    current += ch;
  }

  if (current.trim().length > 0) {
    items.push(current.trim());
  }
  return items;
}

function parseTomlKeyPath(headerInner: string): string[] {
  const segments: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < headerInner.length; i += 1) {
    const ch = headerInner.charAt(i);
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (inDouble && ch === '\\') {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (ch === '.' && !inSingle && !inDouble) {
      segments.push(unquoteTomlString(current));
      current = '';
      continue;
    }
    current += ch;
  }

  if (current.trim().length > 0) {
    segments.push(unquoteTomlString(current));
  }
  return segments;
}

function parseTomlValue(rawVal: string): unknown {
  const trimmed = rawVal.trim();
  if (trimmed === 'true') {
    return true;
  }
  if (trimmed === 'false') {
    return false;
  }
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return unquoteTomlString(trimmed);
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1).trim();
    if (inner.length === 0) {
      return [];
    }
    return splitTopLevelComma(inner).map((part) => parseTomlValue(part));
  }
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    const inner = trimmed.slice(1, -1).trim();
    const obj: Record<string, unknown> = {};
    if (inner.length === 0) {
      return obj;
    }
    for (const pair of splitTopLevelComma(inner)) {
      const eqIdx = pair.indexOf('=');
      if (eqIdx !== -1) {
        const k = unquoteTomlString(pair.slice(0, eqIdx));
        const v = parseTomlValue(pair.slice(eqIdx + 1));
        obj[k] = v;
      }
    }
    return obj;
  }
  if (/^-?[0-9]+(?:\.[0-9]+)?$/.test(trimmed)) {
    return Number(trimmed);
  }
  return trimmed;
}

function countBracketBalance(text: string): number {
  let balance = 0;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inDouble && ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === '[' || ch === '{') {
        balance += 1;
      } else if (ch === ']' || ch === '}') {
        balance -= 1;
      }
    }
  }
  return balance;
}

/**
 * Zero-dependency TOML parser specifically supporting OpenAI Codex `[mcp_servers.<name>]`
 * and `[mcp_servers.<name>.env]` sections (including multiline arrays & inline tables).
 */
export function parseCodexTomlMcpServers(
  tomlContent: string,
  sourceLabel = '~/.codex/config.toml',
  warnings: string[] = [],
): Record<string, ServerConfig> {
  const rawServers = new Map<string, Record<string, unknown>>();
  const lines = tomlContent.split(/\r?\n/);

  let activeServer: string | null = null;
  let activeSubsection: string | null = null;

  let pendingKey: string | null = null;
  let pendingValueBuffer = '';

  const commitKeyValue = (key: string, valueStr: string) => {
    if (!activeServer) {
      return;
    }
    let serverBag = rawServers.get(activeServer);
    if (!serverBag) {
      serverBag = {};
      rawServers.set(activeServer, serverBag);
    }
    const parsedVal = parseTomlValue(valueStr);
    if (activeSubsection === 'env') {
      const existingEnv =
        (serverBag['env'] as Record<string, unknown> | undefined) ?? {};
      existingEnv[key] = parsedVal;
      serverBag['env'] = existingEnv;
    } else if (!activeSubsection) {
      if (
        key === 'env' &&
        typeof parsedVal === 'object' &&
        parsedVal !== null &&
        !Array.isArray(parsedVal)
      ) {
        const existingEnv =
          (serverBag['env'] as Record<string, unknown> | undefined) ?? {};
        serverBag['env'] = {
          ...existingEnv,
          ...(parsedVal as Record<string, unknown>),
        };
      } else {
        serverBag[key] = parsedVal;
      }
    }
  };

  for (const rawLine of lines) {
    const cleaned = stripTomlComment(rawLine).trim();
    if (cleaned.length === 0) {
      continue;
    }

    if (pendingKey !== null) {
      pendingValueBuffer += ` ${cleaned}`;
      if (countBracketBalance(pendingValueBuffer) <= 0) {
        commitKeyValue(pendingKey, pendingValueBuffer);
        pendingKey = null;
        pendingValueBuffer = '';
      }
      continue;
    }

    if (
      cleaned.startsWith('[') &&
      cleaned.endsWith(']') &&
      !cleaned.startsWith('[[')
    ) {
      const headerInner = cleaned.slice(1, -1).trim();
      const pathParts = parseTomlKeyPath(headerInner);
      if (pathParts[0] === 'mcp_servers' && pathParts[1]) {
        activeServer = pathParts[1];
        activeSubsection = pathParts[2] ?? null;
        if (!rawServers.has(activeServer)) {
          rawServers.set(activeServer, {});
        }
      } else {
        activeServer = null;
        activeSubsection = null;
      }
      continue;
    }

    if (!activeServer) {
      continue;
    }

    const eqIdx = cleaned.indexOf('=');
    if (eqIdx === -1) {
      continue;
    }

    const keyPart = unquoteTomlString(cleaned.slice(0, eqIdx));
    const valPart = cleaned.slice(eqIdx + 1).trim();

    if (countBracketBalance(valPart) > 0) {
      pendingKey = keyPart;
      pendingValueBuffer = valPart;
    } else {
      commitKeyValue(keyPart, valPart);
    }
  }

  const out: Record<string, ServerConfig> = {};
  for (const [name, bag] of rawServers.entries()) {
    const entry = parseServerEntry(name, bag, sourceLabel, warnings);
    if (entry) {
      out[name] = entry;
    }
  }
  return out;
}

/**
 * Loads and validates an `mcp-sieve.json` configuration file.
 */
export function loadSieveConfig(configPath: string): SieveConfig {
  const resolved = path.resolve(configPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Configuration file not found: ${resolved}`);
  }
  const rawText = fs.readFileSync(resolved, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(
      `Invalid JSON in ${resolved}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Invalid configuration root in ${resolved}: expected JSON object`);
  }

  const obj = parsed as Record<string, unknown>;
  const warnings: string[] = [];
  const servers: Record<string, ServerConfig> = {};

  const rawServers = obj['servers'] ?? obj['mcpServers'];
  if (
    typeof rawServers === 'object' &&
    rawServers !== null &&
    !Array.isArray(rawServers)
  ) {
    for (const [name, entry] of Object.entries(
      rawServers as Record<string, unknown>,
    )) {
      const serverCfg = parseServerEntry(name, entry, configPath, warnings);
      if (serverCfg && typeof entry === 'object' && entry !== null) {
        const entryObj = entry as Record<string, unknown>;
        if (typeof entryObj['timeoutMs'] === 'number') {
          serverCfg.timeoutMs = entryObj['timeoutMs'];
        }
        if (typeof entryObj['idleTimeoutSec'] === 'number') {
          serverCfg.idleTimeoutSec = entryObj['idleTimeoutSec'];
        }
        if (
          typeof entryObj['policy'] === 'object' &&
          entryObj['policy'] !== null &&
          !Array.isArray(entryObj['policy'])
        ) {
          serverCfg.policy = entryObj['policy'] as ServerConfig['policy'];
        }
        servers[name] = serverCfg;
      }
    }
  }

  const pin = Array.isArray(obj['pin'])
    ? obj['pin'].filter((p): p is string => typeof p === 'string')
    : undefined;

  return {
    version: typeof obj['version'] === 'number' ? obj['version'] : 1,
    servers,
    ...(pin && pin.length > 0 ? { pin } : {}),
    ...(typeof obj['idleTimeoutSec'] === 'number'
      ? { idleTimeoutSec: obj['idleTimeoutSec'] }
      : {}),
    ...(typeof obj['requestTimeoutMs'] === 'number'
      ? { requestTimeoutMs: obj['requestTimeoutMs'] }
      : {}),
    ...(typeof obj['cachePath'] === 'string'
      ? { cachePath: obj['cachePath'] }
      : {}),
    ...(typeof obj['policy'] === 'object' &&
    obj['policy'] !== null &&
    !Array.isArray(obj['policy'])
      ? { policy: obj['policy'] as SieveConfig['policy'] }
      : {}),
  };
}

// Zed settings allow comments and trailing commas. Keep quoted strings intact.
function parseZedSettings(content: string): unknown {
  let json = '';
  let quoted = false;
  let comma = -1;
  let previous = '';
  for (let i = 0; i < content.length; i++) {
    const ch = content[i]!;
    if (quoted) {
      json += ch;
      if (ch === '\\') json += content[++i] ?? '';
      else if (ch === '"') quoted = false;
      continue;
    }
    if (content.startsWith('//', i)) {
      while (i < content.length && !/[\r\n]/.test(content[i]!)) i++;
      json += ' ';
      continue;
    }
    if (content.startsWith('/*', i)) {
      const end = content.indexOf('*/', i + 2);
      if (end < 0) throw new SyntaxError('Unterminated comment');
      i = end + 1;
      json += ' ';
      continue;
    }
    if (ch === '"') quoted = true;
    if ((ch === '}' || ch === ']') && comma >= 0) {
      json = json.slice(0, comma);
    }
    if (!/\s/.test(ch)) {
      comma = ch === ',' && !['[', '{', ','].includes(previous) ? json.length : -1;
      previous = ch;
    }
    json += ch;
  }
  // Other editor settings can also contain commands. Never import those.
  return { mcpServers: JSON.parse(json)?.context_servers };
}

function zedSettings(home: string, useEnvironment: boolean) {
  const windows = process.platform === 'win32';
  const override = useEnvironment
    ? windows ? process.env['APPDATA'] : process.env['XDG_CONFIG_HOME']
    : undefined;
  const base = override || (windows ? path.join(home, 'AppData', 'Roaming') : path.join(home, '.config'));
  return {
    filePath: path.join(base, windows ? 'Zed' : 'zed', 'settings.json'),
    label: windows ? '%APPDATA%/Zed/settings.json'
      : override ? '$XDG_CONFIG_HOME/zed/settings.json' : '~/.config/zed/settings.json',
  };
}

/**
 * Auto-discovers MCP server definitions across Claude Code, Cursor,
 * Gemini / Antigravity, Windsurf, Zed, and OpenAI Codex configuration files.
 * Project-local configs take precedence over user-level configs.
 */
export function discoverMcpServers(
  options: DiscoverOptions = {},
): DiscoveryResult {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const homeDir = path.resolve(options.homeDir ?? os.homedir());

  // Ordered from user-global (lowest precedence) to project-local (highest precedence)
  const candidates: Array<{
    filePath: string;
    label: string;
    format: 'json' | 'toml' | 'zed' | 'windsurf';
  }> = [
    {
      filePath: path.join(homeDir, '.codeium', 'windsurf', 'mcp_config.json'),
      label: '~/.codeium/windsurf/mcp_config.json',
      format: 'windsurf',
    },
    { ...zedSettings(homeDir, options.homeDir === undefined), format: 'zed' },
    {
      filePath: path.join(homeDir, '.codex', 'config.toml'),
      label: '~/.codex/config.toml',
      format: 'toml',
    },
    {
      filePath: path.join(homeDir, '.gemini', 'settings.json'),
      label: '~/.gemini/settings.json',
      format: 'json',
    },
    {
      filePath: path.join(homeDir, '.cursor', 'mcp.json'),
      label: '~/.cursor/mcp.json',
      format: 'json',
    },
    {
      filePath: path.join(homeDir, '.claude', 'settings.json'),
      label: '~/.claude/settings.json',
      format: 'json',
    },
    {
      filePath: path.join(homeDir, '.claude.json'),
      label: '~/.claude.json',
      format: 'json',
    },
    {
      filePath: path.join(cwd, '.codex', 'config.toml'),
      label: '.codex/config.toml',
      format: 'toml',
    },
    {
      filePath: path.join(cwd, '.gemini', 'settings.json'),
      label: '.gemini/settings.json',
      format: 'json',
    },
    {
      filePath: path.join(cwd, '.cursor', 'mcp.json'),
      label: '.cursor/mcp.json',
      format: 'json',
    },
    {
      filePath: path.join(cwd, '.claude', 'settings.json'),
      label: '.claude/settings.json',
      format: 'json',
    },
    {
      filePath: path.join(cwd, '.mcp.json'),
      label: '.mcp.json',
      format: 'json',
    },
  ];

  const servers: Record<string, ServerConfig> = {};
  const sourcesScanned: string[] = [];
  const sourcesMatched: string[] = [];
  const warnings: string[] = [];
  const seenPaths = new Set<string>();

  for (const candidate of candidates) {
    const normalized = path.resolve(candidate.filePath);
    if (seenPaths.has(normalized)) {
      continue;
    }
    seenPaths.add(normalized);
    sourcesScanned.push(candidate.label);

    if (!fs.existsSync(normalized)) {
      continue;
    }

    let content: string;
    try {
      content = fs.readFileSync(normalized, 'utf8');
    } catch (err) {
      warnings.push(
        `Could not read ${candidate.label}: ${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }

    let extracted: Record<string, ServerConfig> = {};
    if (candidate.format === 'toml') {
      extracted = parseCodexTomlMcpServers(content, candidate.label, warnings);
    } else {
      try {
        const parsed = candidate.format === 'zed'
          ? parseZedSettings(content)
          : JSON.parse(content);
        extracted = extractServersFromJsonObject(
          candidate.format === 'windsurf' ? { mcpServers: parsed?.mcpServers } : parsed,
          candidate.label,
          cwd,
          warnings,
        );
      } catch (err) {
        warnings.push(
          `Invalid JSON in ${candidate.label}: ${err instanceof Error ? err.message : String(err)}`,
        );
        continue;
      }
    }

    if (Object.keys(extracted).length > 0) {
      sourcesMatched.push(candidate.label);
      Object.assign(servers, extracted);
    }
  }

  return {
    servers,
    sourcesScanned,
    sourcesMatched,
    warnings,
  };
}

const SENSITIVE_ENV_KEY_REGEX =
  /(TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY|ACCESS_KEY|AUTH|CREDENTIAL|BEARER|CONNECTION_STRING|DATABASE_URL|DSN)/i;

function shouldMaskEnvValue(key: string, value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return false;
  }
  // Already an environment variable placeholder
  if (/^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(trimmed) || /^\$[A-Za-z_]/.test(trimmed)) {
    return false;
  }
  if (SENSITIVE_ENV_KEY_REGEX.test(key)) {
    return true;
  }
  if (/_KEY$/i.test(key) && trimmed.length >= 8) {
    return true;
  }
  return redactSecrets(trimmed).redactions > 0;
}

/**
 * Converts discovered MCP servers into a clean `mcp-sieve.json` configuration,
 * automatically replacing hardcoded secrets in `env` with `${KEY}` placeholders.
 */
export function generateInitConfig(
  discovery: DiscoveryResult,
): InitGenerationResult {
  const maskedSecrets: MaskedSecretWarning[] = [];
  const warnings = [...discovery.warnings];
  const cleanServers: Record<string, ServerConfig> = {};

  for (const [serverName, srv] of Object.entries(discovery.servers)) {
    let cleanEnv: Record<string, string> | undefined;
    if (srv.env) {
      cleanEnv = {};
      for (const [envKey, envVal] of Object.entries(srv.env)) {
        if (shouldMaskEnvValue(envKey, envVal)) {
          const placeholder = `\${${envKey}}`;
          cleanEnv[envKey] = placeholder;
          maskedSecrets.push({
            server: serverName,
            envKey,
            placeholder,
          });
          warnings.push(
            `Masked hardcoded secret in "${serverName}" env.${envKey} -> "${placeholder}"`,
          );
        } else {
          cleanEnv[envKey] = envVal;
        }
      }
    }

    const entry: ServerConfig = {
      command: srv.command,
      ...(srv.args && srv.args.length > 0 ? { args: [...srv.args] } : {}),
      ...(cleanEnv && Object.keys(cleanEnv).length > 0 ? { env: cleanEnv } : {}),
      ...(srv.cwd ? { cwd: srv.cwd } : {}),
      ...(srv.enabled !== undefined ? { enabled: srv.enabled } : {}),
    };
    cleanServers[serverName] = entry;
  }

  const config: SieveConfig = {
    version: 1,
    idleTimeoutSec: 300,
    requestTimeoutMs: 30000,
    policy: {
      readOnly: false,
      redactSecrets: true,
      maxOutputKb: 32,
      deny: [],
    },
    pin: [],
    servers: cleanServers,
  };

  return {
    config,
    maskedSecrets,
    warnings,
  };
}

/**
 * Formats drop-in configuration snippets for Claude Code, OpenAI Codex,
 * Cursor, Windsurf, Zed, and Antigravity / Gemini CLI.
 */
export function formatSetupSnippets(configPath = './mcp-sieve.json'): string {
  const servers = {
    'mcp-sieve': {
      command: 'npx',
      args: ['-y', 'mcp-sieve', 'serve', '--config', configPath],
    },
  };
  const jsonBlock = JSON.stringify({ mcpServers: servers }, null, 2);

  return [
    '--- Claude Code (.mcp.json or CLI) ---',
    `claude mcp add mcp-sieve -- npx -y mcp-sieve serve --config ${configPath}`,
    '',
    '--- Cursor (.cursor/mcp.json) & Antigravity (~/.gemini/settings.json) ---',
    jsonBlock,
    '',
    '--- Windsurf (~/.codeium/windsurf/mcp_config.json) ---',
    jsonBlock,
    '',
    `--- Zed (${zedSettings(os.homedir(), true).label}) ---`,
    JSON.stringify({ context_servers: servers }, null, 2),
    '',
    '--- OpenAI Codex (~/.codex/config.toml) ---',
    '[mcp_servers.mcp-sieve]',
    'command = "npx"',
    `args = ["-y", "mcp-sieve", "serve", "--config", "${configPath}"]`,
  ].join('\n');
}
