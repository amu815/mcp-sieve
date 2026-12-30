import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import {
  capToolResult,
  evaluateToolPolicy,
  isMutatingToolName,
  redactToolResult,
} from '../policy/guard.js';
import { McpStdioClient } from '../protocol/client.js';
import {
  JSONRPC_ERROR_CODES,
  NdjsonTransport,
  createErrorResponse,
  createSuccessResponse,
  isJsonRpcNotification,
  isJsonRpcRequest,
  negotiateProtocolVersion,
} from '../protocol/jsonrpc.js';
import { ToolSearchIndex, createCatalogEntry } from '../search/bm25.js';
import { estimateJsonTokens, estimateToolTokens } from '../tokens.js';
import {
  PACKAGE_VERSION,
  type CatalogEntry,
  type CatalogSnapshot,
  type GatewayStats,
  type JsonRpcMessage,
  type JsonRpcRequest,
  type McpTool,
  type McpToolCallResult,
  type ServerConfig,
  type SieveConfig,
} from '../types.js';

export function getGatewayMetaTools(): McpTool[] {
  return [
    {
      name: 'sieve_search',
      description:
        'Search available MCP tools by keyword or capability. Returns matching tool IDs (server:tool) and brief summaries.',
      inputSchema: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description:
              'Keywords describing the needed capability (or "*" to browse)',
          },
          server: {
            type: 'string',
            description: 'Optional MCP server name filter',
          },
          limit: {
            type: 'integer',
            description: 'Max tools to return (default 8)',
          },
        },
        required: ['query'],
      },
      annotations: {
        readOnlyHint: true,
      },
    },
    {
      name: 'sieve_describe',
      description:
        'Get full JSON inputSchema and parameter details for one or more tool IDs (server:tool) before calling.',
      inputSchema: {
        type: 'object',
        properties: {
          tool: {
            type: 'string',
            description: 'Tool ID "server:tool" (or comma-separated tool IDs)',
          },
        },
        required: ['tool'],
      },
      annotations: {
        readOnlyHint: true,
      },
    },
    {
      name: 'sieve_call',
      description:
        'Invoke a downstream MCP tool by ID (server:tool) with JSON arguments.',
      inputSchema: {
        type: 'object',
        properties: {
          tool: {
            type: 'string',
            description: 'Tool ID "server:tool"',
          },
          arguments: {
            type: 'object',
            description: 'JSON arguments matching the tool inputSchema',
          },
        },
        required: ['tool'],
      },
    },
  ];
}

export function computeConfigFingerprint(config: SieveConfig): string {
  const normalizedServers = Object.entries(config.servers)
    .filter(([, srv]) => srv.enabled !== false)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, srv]) => ({
      name,
      command: srv.command,
      args: srv.args ?? [],
      cwd: srv.cwd ?? '',
    }));

  return createHash('sha256')
    .update(JSON.stringify(normalizedServers))
    .digest('hex')
    .slice(0, 16);
}

export function resolveCatalogCachePath(
  config: SieveConfig,
  cwd = process.cwd(),
): string {
  return path.resolve(cwd, config.cachePath ?? '.mcp-sieve-cache/catalog.json');
}

export function loadCachedCatalog(
  cachePath: string,
  expectedFingerprint?: string,
): CatalogSnapshot | null {
  if (!fs.existsSync(cachePath)) {
    return null;
  }
  try {
    const raw = fs.readFileSync(cachePath, 'utf8');
    const parsed = JSON.parse(raw) as CatalogSnapshot;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      !Array.isArray(parsed.entries)
    ) {
      return null;
    }
    if (
      expectedFingerprint &&
      parsed.configFingerprint &&
      parsed.configFingerprint !== expectedFingerprint
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function saveCachedCatalog(
  cachePath: string,
  entries: CatalogEntry[],
  configFingerprint?: string,
): CatalogSnapshot {
  const dir = path.dirname(cachePath);
  fs.mkdirSync(dir, { recursive: true });

  const snapshot: CatalogSnapshot = {
    version: 1,
    generatedAt: new Date().toISOString(),
    ...(configFingerprint ? { configFingerprint } : {}),
    entries,
  };
  fs.writeFileSync(cachePath, JSON.stringify(snapshot, null, 2), 'utf8');
  return snapshot;
}

export interface SyncCatalogOptions {
  cwd?: string;
  save?: boolean;
  timeoutMs?: number;
  onStderr?: (server: string, line: string) => void;
}

export interface SyncCatalogResult {
  entries: CatalogEntry[];
  warnings: string[];
  cachePath: string;
}

/**
 * Queries all enabled downstream MCP servers in parallel to build a tool catalog,
 * optionally persisting it to `.mcp-sieve-cache/catalog.json`, and cleanly closes
 * every temporary discovery process.
 */
export async function syncCatalog(
  config: SieveConfig,
  options: SyncCatalogOptions = {},
): Promise<SyncCatalogResult> {
  const cwd = options.cwd ?? process.cwd();
  const cachePath = resolveCatalogCachePath(config, cwd);
  const warnings: string[] = [];

  const serverPairs = Object.entries(config.servers).filter(
    ([, srv]) => srv.enabled !== false,
  );

  const perServerEntries = await Promise.all(
    serverPairs.map(async ([serverName, serverCfg]) => {
      const effectiveCfg: ServerConfig = {
        ...serverCfg,
        cwd: serverCfg.cwd ?? cwd,
      };
      const client = new McpStdioClient(serverName, effectiveCfg, {
        defaultTimeoutMs:
          options.timeoutMs ?? config.requestTimeoutMs ?? 30_000,
        onStderr: (line) => options.onStderr?.(serverName, line),
      });

      try {
        const tools = await client.listTools();
        return tools.map((tool) => createCatalogEntry(serverName, tool));
      } catch (err) {
        warnings.push(
          `Failed to discover tools from "${serverName}": ${err instanceof Error ? err.message : String(err)}`,
        );
        return [] as CatalogEntry[];
      } finally {
        await client.close();
      }
    }),
  );

  const entries = perServerEntries.flat();

  if (options.save !== false) {
    saveCachedCatalog(cachePath, entries, computeConfigFingerprint(config));
  }

  return {
    entries,
    warnings,
    cachePath,
  };
}

export interface McpSieveGatewayOptions {
  config: SieveConfig;
  cwd?: string;
  input?: Readable;
  output?: Writable;
  attachSignalHandlers?: boolean;
  onLog?: (message: string) => void;
}

function makeTextResult(text: string, isError = false): McpToolCallResult {
  return {
    content: [{ type: 'text', text }],
    ...(isError ? { isError: true } : {}),
  };
}

/**
 * Production MCP stdio gateway server exposing `sieve_search`, `sieve_describe`,
 * and `sieve_call` (plus optional pinned passthrough tools) with lazy downstream
 * spawning, idle process reaping, policy firewall, secret scrubbing, and output spilling.
 */
export class McpSieveGateway {
  public readonly config: SieveConfig;
  public readonly cwd: string;

  private readonly input: Readable;
  private readonly output: Writable;
  private readonly attachSignalHandlers: boolean;
  private readonly log: (message: string) => void;

  private transport: NdjsonTransport | null = null;
  private searchIndex: ToolSearchIndex | null = null;
  private catalogLoadPromise: Promise<ToolSearchIndex> | null = null;

  private readonly activeClients = new Map<string, McpStdioClient>();
  private readonly pinnedAliasToTarget = new Map<
    string,
    { server: string; toolName: string }
  >();

  private reaperTimer: NodeJS.Timeout | null = null;
  private closed = false;

  private sigintHandler: (() => void) | null = null;
  private sigtermHandler: (() => void) | null = null;

  private stats: GatewayStats = {
    tokensSavedEstimate: 0,
    baselineSchemaTokens: 0,
    gatewaySchemaTokens: 0,
    callsRouted: 0,
    callsBlocked: 0,
    secretsRedacted: 0,
    outputsSpilled: 0,
    searchesExecuted: 0,
    describesExecuted: 0,
    activeDownstreamServers: 0,
    reapedServers: 0,
  };

  constructor(options: McpSieveGatewayOptions) {
    this.config = options.config;
    this.cwd = path.resolve(options.cwd ?? process.cwd());
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    this.attachSignalHandlers = options.attachSignalHandlers ?? true;
    // NEVER write diagnostics to stdout in MCP stdio mode
    this.log =
      options.onLog ??
      ((msg: string) => {
        process.stderr.write(`[mcp-sieve] ${msg}\n`);
      });
  }

  public getStats(): GatewayStats {
    return {
      ...this.stats,
      activeDownstreamServers: this.activeClients.size,
    };
  }

  public start(): void {
    if (this.transport) {
      return;
    }

    // Attempt zero-spawn synchronous disk cache load if present
    const cachePath = resolveCatalogCachePath(this.config, this.cwd);
    const cached = loadCachedCatalog(
      cachePath,
      computeConfigFingerprint(this.config),
    );
    if (cached) {
      this.setCatalogEntries(cached.entries);
    } else {
      const metaTokens = getGatewayMetaTools().reduce(
        (sum, t) => sum + estimateToolTokens(t),
        0,
      );
      this.stats.gatewaySchemaTokens = metaTokens;
    }

    this.transport = new NdjsonTransport({
      input: this.input,
      output: this.output,
    });

    this.transport.onMessage((msg) => {
      void this.handleIncomingMessage(msg);
    });

    this.transport.onParseError((err) => {
      this.transport?.send(
        createErrorResponse(
          null,
          JSONRPC_ERROR_CODES.PARSE_ERROR,
          `Parse error: ${err.message}`,
        ),
      );
    });

    this.transport.onInvalidMessage((err) => {
      this.transport?.send(
        createErrorResponse(
          null,
          JSONRPC_ERROR_CODES.INVALID_REQUEST,
          `Invalid request: ${err.message}`,
        ),
      );
    });

    this.transport.onClose(() => {
      void this.close();
    });

    this.startIdleReaper();

    if (this.attachSignalHandlers) {
      this.sigintHandler = () => {
        void this.close().finally(() => process.exit(0));
      };
      this.sigtermHandler = () => {
        void this.close().finally(() => process.exit(0));
      };
      process.once('SIGINT', this.sigintHandler);
      process.once('SIGTERM', this.sigtermHandler);
    }
  }

  private setCatalogEntries(entries: CatalogEntry[]): ToolSearchIndex {
    const index = new ToolSearchIndex(entries);
    this.searchIndex = index;

    let baseline = 0;
    for (const e of entries) {
      baseline += e.schemaTokens;
    }
    this.stats.baselineSchemaTokens = baseline;
    return index;
  }

  private async ensureCatalog(): Promise<ToolSearchIndex> {
    if (this.searchIndex) {
      return this.searchIndex;
    }
    if (this.catalogLoadPromise) {
      return this.catalogLoadPromise;
    }

    this.catalogLoadPromise = (async () => {
      const cachePath = resolveCatalogCachePath(this.config, this.cwd);
      const cached = loadCachedCatalog(
        cachePath,
        computeConfigFingerprint(this.config),
      );
      if (cached) {
        return this.setCatalogEntries(cached.entries);
      }

      const synced = await syncCatalog(this.config, {
        cwd: this.cwd,
        save: true,
        onStderr: (srv, line) => this.log(`[${srv}] ${line}`),
      });
      for (const w of synced.warnings) {
        this.log(w);
      }
      return this.setCatalogEntries(synced.entries);
    })();

    try {
      return await this.catalogLoadPromise;
    } finally {
      this.catalogLoadPromise = null;
    }
  }

  private getMinIdleTimeoutSec(): number {
    let minSec = this.config.idleTimeoutSec ?? 300;
    for (const srv of Object.values(this.config.servers)) {
      if (
        typeof srv.idleTimeoutSec === 'number' &&
        srv.idleTimeoutSec > 0 &&
        srv.idleTimeoutSec < minSec
      ) {
        minSec = srv.idleTimeoutSec;
      }
    }
    return minSec;
  }

  private startIdleReaper(): void {
    const minSec = this.getMinIdleTimeoutSec();
    if (minSec <= 0) {
      return;
    }
    const intervalMs = Math.min(
      5_000,
      Math.max(40, Math.floor((minSec * 1000) / 2)),
    );
    this.reaperTimer = setInterval(() => {
      void this.reapIdleClients();
    }, intervalMs);
    this.reaperTimer.unref?.();
  }

  public async reapIdleClients(nowMs = Date.now()): Promise<number> {
    const defaultIdleSec = this.config.idleTimeoutSec ?? 300;
    const toReap: Array<[string, McpStdioClient]> = [];

    for (const [name, client] of this.activeClients.entries()) {
      if (client.isIdle(nowMs, defaultIdleSec)) {
        toReap.push([name, client]);
      }
    }

    if (toReap.length === 0) {
      return 0;
    }

    for (const [name] of toReap) {
      this.activeClients.delete(name);
      this.stats.reapedServers += 1;
    }

    await Promise.allSettled(toReap.map(([, client]) => client.close()));
    return toReap.length;
  }

  private async handleIncomingMessage(msg: JsonRpcMessage): Promise<void> {
    if (this.closed) {
      return;
    }

    if (isJsonRpcNotification(msg)) {
      // Notifications (`notifications/initialized`, `notifications/cancelled`, etc.) never receive a response
      return;
    }

    if (!isJsonRpcRequest(msg)) {
      return;
    }

    try {
      await this.dispatchRequest(msg);
    } catch (err) {
      this.transport?.send(
        createErrorResponse(
          msg.id,
          JSONRPC_ERROR_CODES.INTERNAL_ERROR,
          err instanceof Error ? err.message : String(err),
        ),
      );
    }
  }

  private async dispatchRequest(req: JsonRpcRequest): Promise<void> {
    switch (req.method) {
      case 'initialize': {
        const protocolVersion = negotiateProtocolVersion(
          req.params?.['protocolVersion'],
        );
        this.transport?.send(
          createSuccessResponse(req.id, {
            protocolVersion,
            capabilities: {
              tools: {},
            },
            serverInfo: {
              name: 'mcp-sieve',
              version: PACKAGE_VERSION,
            },
          }),
        );
        return;
      }

      case 'ping': {
        this.transport?.send(createSuccessResponse(req.id, {}));
        return;
      }

      case 'tools/list': {
        const tools = await this.buildExposedTools();
        const exposedTokens = tools.reduce(
          (sum, t) => sum + estimateToolTokens(t),
          0,
        );
        this.stats.gatewaySchemaTokens = exposedTokens;
        if (this.stats.baselineSchemaTokens > exposedTokens) {
          this.stats.tokensSavedEstimate +=
            this.stats.baselineSchemaTokens - exposedTokens;
        }
        this.transport?.send(createSuccessResponse(req.id, { tools }));
        return;
      }

      case 'tools/call': {
        const params = req.params ?? {};
        const toolName = params['name'];
        if (typeof toolName !== 'string' || toolName.trim().length === 0) {
          this.transport?.send(
            createErrorResponse(
              req.id,
              JSONRPC_ERROR_CODES.INVALID_PARAMS,
              'Missing required string parameter "name" in tools/call',
            ),
          );
          return;
        }

        const rawArgs = params['arguments'];
        const toolArgs =
          typeof rawArgs === 'object' &&
          rawArgs !== null &&
          !Array.isArray(rawArgs)
            ? (rawArgs as Record<string, unknown>)
            : {};

        const callResult = await this.handleToolCall(toolName, toolArgs);
        this.transport?.send(createSuccessResponse(req.id, callResult));
        return;
      }

      default: {
        this.transport?.send(
          createErrorResponse(
            req.id,
            JSONRPC_ERROR_CODES.METHOD_NOT_FOUND,
            `Method not found: ${req.method}`,
          ),
        );
      }
    }
  }

  private async buildExposedTools(): Promise<McpTool[]> {
    const tools = getGatewayMetaTools();
    this.pinnedAliasToTarget.clear();

    const pins = this.config.pin;
    if (!pins || pins.length === 0) {
      return tools;
    }

    const index = await this.ensureCatalog();
    for (const pinId of pins) {
      const entry = index.getById(pinId);
      if (!entry) {
        continue;
      }
      const serverCfg = this.config.servers[entry.server];
      if (!serverCfg || serverCfg.enabled === false) {
        continue;
      }
      const decision = evaluateToolPolicy({
        server: entry.server,
        toolName: entry.name,
        annotations: entry.annotations,
        globalPolicy: this.config.policy,
        serverPolicy: serverCfg.policy,
      });
      if (!decision.allowed) {
        continue;
      }

      const aliasName = `${entry.server}__${entry.name}`;
      this.pinnedAliasToTarget.set(aliasName, {
        server: entry.server,
        toolName: entry.name,
      });
      this.pinnedAliasToTarget.set(entry.id, {
        server: entry.server,
        toolName: entry.name,
      });

      tools.push({
        name: aliasName,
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

  private isEntryAllowed(entry: CatalogEntry): boolean {
    const srv = this.config.servers[entry.server];
    if (!srv || srv.enabled === false) {
      return false;
    }
    return evaluateToolPolicy({
      server: entry.server,
      toolName: entry.name,
      annotations: entry.annotations,
      globalPolicy: this.config.policy,
      serverPolicy: srv.policy,
    }).allowed;
  }

  private async handleToolCall(
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<McpToolCallResult> {
    if (toolName === 'sieve_search') {
      return this.executeSearch(args);
    }
    if (toolName === 'sieve_describe') {
      return this.executeDescribe(args);
    }
    if (toolName === 'sieve_call') {
      const targetId = args['tool'];
      if (typeof targetId !== 'string' || targetId.trim().length === 0) {
        return makeTextResult(
          'Missing required string argument "tool" (expected format "server:tool").',
          true,
        );
      }
      const nestedArgs =
        typeof args['arguments'] === 'object' &&
        args['arguments'] !== null &&
        !Array.isArray(args['arguments'])
          ? (args['arguments'] as Record<string, unknown>)
          : {};
      return this.executeDownstreamCall(targetId.trim(), nestedArgs);
    }

    // Check pinned passthrough tools
    if (this.config.pin && this.config.pin.length > 0 && this.pinnedAliasToTarget.size === 0) {
      await this.buildExposedTools();
    }
    const pinned = this.pinnedAliasToTarget.get(toolName);
    if (pinned) {
      return this.executeDownstreamCall(
        `${pinned.server}:${pinned.toolName}`,
        args,
      );
    }

    return makeTextResult(
      `Unknown tool "${toolName}". Use "sieve_search" to find tools, "sieve_describe" to view schemas, and "sieve_call" to execute them.`,
      true,
    );
  }

  private async executeSearch(
    args: Record<string, unknown>,
  ): Promise<McpToolCallResult> {
    const query = typeof args['query'] === 'string' ? args['query'] : '';
    const server =
      typeof args['server'] === 'string' && args['server'].trim().length > 0
        ? args['server'].trim()
        : undefined;
    const rawLimit = args['limit'];
    const limit =
      typeof rawLimit === 'number' && Number.isFinite(rawLimit)
        ? Math.max(1, Math.min(25, Math.floor(rawLimit)))
        : 8;

    this.stats.searchesExecuted += 1;
    const index = await this.ensureCatalog();

    // Fetch slightly more candidates so policy-filtered hits still fill `limit`
    const rawHits = index.search(query, { server, limit: limit * 3 });
    const allowedHits = rawHits
      .filter((h) => this.isEntryAllowed(h.entry))
      .slice(0, limit);

    const payload = {
      query,
      totalCatalogTools: index.size,
      matchCount: allowedHits.length,
      matches: allowedHits.map((hit) => ({
        tool: hit.entry.id,
        server: hit.entry.server,
        summary: hit.entry.summary,
        requiredArgs: hit.entry.requiredArgs,
        readOnly: hit.entry.annotations?.readOnlyHint === true,
        score: hit.score,
      })),
      hint:
        allowedHits.length > 0
          ? 'Call sieve_describe with {"tool": "server:tool"} to inspect full parameter schema before sieve_call.'
          : 'No matching tools found. Try broader keywords or query "*" to browse available tools.',
    };

    return makeTextResult(JSON.stringify(payload, null, 2));
  }

  private async executeDescribe(
    args: Record<string, unknown>,
  ): Promise<McpToolCallResult> {
    const rawTool = args['tool'];
    if (typeof rawTool !== 'string' || rawTool.trim().length === 0) {
      return makeTextResult(
        'Missing required string argument "tool" (expected "server:tool" or comma-separated IDs).',
        true,
      );
    }

    this.stats.describesExecuted += 1;
    const index = await this.ensureCatalog();

    const requestedIds = rawTool
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

    const found: Array<Record<string, unknown>> = [];
    const missing: string[] = [];

    for (const id of requestedIds) {
      const entry = index.getById(id);
      if (!entry) {
        missing.push(id);
        continue;
      }
      const srv = this.config.servers[entry.server];
      const policy = evaluateToolPolicy({
        server: entry.server,
        toolName: entry.name,
        annotations: entry.annotations,
        globalPolicy: this.config.policy,
        serverPolicy: srv?.policy,
      });

      found.push({
        tool: entry.id,
        server: entry.server,
        name: entry.name,
        description: entry.description,
        inputSchema: entry.inputSchema,
        ...(entry.annotations ? { annotations: entry.annotations } : {}),
        allowed: policy.allowed,
        ...(policy.reason ? { policyNote: policy.reason } : {}),
      });
    }

    if (found.length === 0) {
      return makeTextResult(
        `Tool not found: ${missing.join(', ')}. Use sieve_search to discover valid "server:tool" IDs.`,
        true,
      );
    }

    const responseObj =
      found.length === 1 && missing.length === 0
        ? found[0]
        : { tools: found, ...(missing.length > 0 ? { notFound: missing } : {}) };

    const text = JSON.stringify(responseObj, null, 2);
    const describedTokens = estimateJsonTokens(responseObj);
    this.stats.tokensSavedEstimate = Math.max(
      0,
      this.stats.tokensSavedEstimate - describedTokens,
    );

    return makeTextResult(text);
  }

  private resolveServerAndTool(
    targetId: string,
  ): { server: string; toolName: string } | null {
    const colonIdx = targetId.indexOf(':');
    if (colonIdx > 0 && colonIdx < targetId.length - 1) {
      return {
        server: targetId.slice(0, colonIdx),
        toolName: targetId.slice(colonIdx + 1),
      };
    }

    const dunderIdx = targetId.indexOf('__');
    if (dunderIdx > 0 && dunderIdx < targetId.length - 2) {
      const candidateServer = targetId.slice(0, dunderIdx);
      if (candidateServer in this.config.servers) {
        return {
          server: candidateServer,
          toolName: targetId.slice(dunderIdx + 2),
        };
      }
    }

    const entry = this.searchIndex?.getById(targetId);
    if (entry) {
      return {
        server: entry.server,
        toolName: entry.name,
      };
    }

    return null;
  }

  private async getOrCreateClient(serverName: string): Promise<McpStdioClient> {
    const existing = this.activeClients.get(serverName);
    if (existing && existing.isConnected()) {
      return existing;
    }
    if (existing) {
      this.activeClients.delete(serverName);
      await existing.close();
    }

    const serverCfg = this.config.servers[serverName];
    if (!serverCfg) {
      throw new Error(`Unknown MCP server "${serverName}"`);
    }

    const client = new McpStdioClient(
      serverName,
      {
        ...serverCfg,
        cwd: serverCfg.cwd ?? this.cwd,
      },
      {
        defaultTimeoutMs: this.config.requestTimeoutMs ?? 30_000,
        onStderr: (line) => this.log(`[${serverName}] ${line}`),
        onExit: () => {
          if (this.activeClients.get(serverName) === client) {
            this.activeClients.delete(serverName);
          }
        },
      },
    );

    this.activeClients.set(serverName, client);
    try {
      await client.connect();
      return client;
    } catch (err) {
      if (this.activeClients.get(serverName) === client) {
        this.activeClients.delete(serverName);
      }
      throw err;
    }
  }

  private async executeDownstreamCall(
    targetId: string,
    toolArgs: Record<string, unknown>,
  ): Promise<McpToolCallResult> {
    let resolved = this.resolveServerAndTool(targetId);
    if (!resolved) {
      await this.ensureCatalog();
      resolved = this.resolveServerAndTool(targetId);
    }

    if (!resolved) {
      return makeTextResult(
        `Invalid or unknown tool ID "${targetId}". Expected "server:tool" format.`,
        true,
      );
    }

    const { server, toolName } = resolved;
    const serverCfg = this.config.servers[server];
    if (!serverCfg) {
      return makeTextResult(
        `Unknown MCP server "${server}" in tool "${server}:${toolName}".`,
        true,
      );
    }
    if (serverCfg.enabled === false) {
      return makeTextResult(
        `MCP server "${server}" is disabled in configuration.`,
        true,
      );
    }

    // Ensure catalog annotations are loaded if readOnly mode might inspect readOnlyHint
    const effectiveReadOnly =
      serverCfg.policy?.readOnly ?? this.config.policy?.readOnly ?? false;
    if (
      effectiveReadOnly &&
      !this.searchIndex &&
      isMutatingToolName(toolName)
    ) {
      await this.ensureCatalog();
    }

    const catalogEntry = this.searchIndex?.getById(`${server}:${toolName}`);
    const decision = evaluateToolPolicy({
      server,
      toolName,
      annotations: catalogEntry?.annotations,
      globalPolicy: this.config.policy,
      serverPolicy: serverCfg.policy,
    });

    if (!decision.allowed) {
      this.stats.callsBlocked += 1;
      return makeTextResult(
        `[MCP-SIEVE POLICY BLOCKED] ${decision.reason ?? 'Tool call denied by policy.'}`,
        true,
      );
    }

    let rawResult: McpToolCallResult;
    try {
      const client = await this.getOrCreateClient(server);
      rawResult = await client.callTool(toolName, toolArgs);
      this.stats.callsRouted += 1;
      if (this.stats.baselineSchemaTokens > this.stats.gatewaySchemaTokens) {
        this.stats.tokensSavedEstimate +=
          this.stats.baselineSchemaTokens - this.stats.gatewaySchemaTokens;
      }
    } catch (err) {
      return makeTextResult(
        `Downstream call to "${server}:${toolName}" failed: ${err instanceof Error ? err.message : String(err)}`,
        true,
      );
    }

    // 1. Scrub secrets BEFORE spilling to disk so secrets never hit disk or context
    let processedResult = rawResult;
    if (this.config.policy?.redactSecrets !== false) {
      const redacted = redactToolResult(processedResult);
      processedResult = redacted.result;
      this.stats.secretsRedacted += redacted.redactions;
    }

    // 2. Enforce output size cap and spill-to-file if oversized
    const maxOutputKb = this.config.policy?.maxOutputKb ?? 32;
    const spillDir = path.resolve(
      this.cwd,
      this.config.policy?.spillDir ?? '.mcp-sieve-spill',
    );
    const capped = capToolResult(processedResult, maxOutputKb, spillDir);
    if (capped.spilled) {
      this.stats.outputsSpilled += 1;
    }

    return capped.result;
  }

  public async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;

    if (this.reaperTimer) {
      clearInterval(this.reaperTimer);
      this.reaperTimer = null;
    }

    if (this.sigintHandler) {
      process.off('SIGINT', this.sigintHandler);
      this.sigintHandler = null;
    }
    if (this.sigtermHandler) {
      process.off('SIGTERM', this.sigtermHandler);
      this.sigtermHandler = null;
    }

    this.transport?.close();
    this.transport = null;

    const clients = Array.from(this.activeClients.values());
    this.activeClients.clear();
    await Promise.allSettled(clients.map((c) => c.close()));
  }
}
