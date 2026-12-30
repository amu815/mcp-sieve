import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import {
  LATEST_PROTOCOL_VERSION,
  PACKAGE_VERSION,
  type JsonRpcId,
  type JsonRpcMessage,
  type McpProtocolVersion,
  type McpTool,
  type McpToolCallResult,
  type ServerConfig,
} from '../types.js';
import { NdjsonTransport, isJsonRpcResponse } from './jsonrpc.js';

export class McpRpcError extends Error {
  public readonly code: number;
  public readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'McpRpcError';
    this.code = code;
    this.data = data;
  }
}

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
}

export interface McpStdioClientOptions {
  defaultTimeoutMs?: number;
  protocolVersion?: McpProtocolVersion;
  clientName?: string;
  clientVersion?: string;
  onStderr?: (line: string) => void;
  onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
}

function interpolateEnvVars(
  configEnv?: Record<string, string>,
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...process.env };
  if (!configEnv) {
    return merged;
  }
  for (const [key, rawVal] of Object.entries(configEnv)) {
    const resolved = rawVal.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, v) => {
      const envKey = String(v);
      return process.env[envKey] ?? '';
    });
    merged[key] = resolved;
  }
  return merged;
}

/**
 * Spec-compliant downstream MCP stdio client with paginated `tools/list`,
 * request timeouts, environment placeholder interpolation, idle tracking,
 * and clean child process lifecycle management.
 */
export class McpStdioClient {
  public readonly serverName: string;
  public readonly config: ServerConfig;

  private readonly options: McpStdioClientOptions;
  private child: ChildProcessByStdio<Writable, Readable, Readable> | null =
    null;
  private transport: NdjsonTransport | null = null;
  private connectPromise: Promise<void> | null = null;
  private connected = false;
  private closing = false;
  private nextId = 1;
  private readonly pending = new Map<JsonRpcId, PendingRequest>();
  private recentStderr: string[] = [];

  public startedAt: number | null = null;
  public lastUsedAt = 0;
  public negotiatedProtocolVersion: string | null = null;

  constructor(
    serverName: string,
    config: ServerConfig,
    options: McpStdioClientOptions = {},
  ) {
    this.serverName = serverName;
    this.config = config;
    this.options = options;
  }

  public get pid(): number | undefined {
    return this.child?.pid;
  }

  public isConnected(): boolean {
    return this.connected && this.child !== null && !this.closing;
  }

  public get pendingRequestCount(): number {
    return this.pending.size;
  }

  public isIdle(nowMs = Date.now(), defaultIdleTimeoutSec = 300): boolean {
    if (!this.isConnected() || this.pending.size > 0) {
      return false;
    }
    const timeoutSec = this.config.idleTimeoutSec ?? defaultIdleTimeoutSec;
    if (timeoutSec <= 0) {
      return false;
    }
    return nowMs - this.lastUsedAt >= timeoutSec * 1000;
  }

  public async connect(): Promise<void> {
    if (this.isConnected()) {
      return;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.connectPromise = this.performConnect();
    try {
      await this.connectPromise;
    } finally {
      this.connectPromise = null;
    }
  }

  private async performConnect(): Promise<void> {
    this.closing = false;
    this.recentStderr = [];

    const child = spawn(this.config.command, this.config.args ?? [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: this.config.cwd,
      env: interpolateEnvVars(this.config.env),
    });

    this.child = child;
    this.startedAt = Date.now();
    this.lastUsedAt = this.startedAt;

    const stderrDecoder = new StringDecoder('utf8');
    let stderrBuf = '';
    child.stderr.on('data', (chunk: Buffer | string) => {
      stderrBuf +=
        typeof chunk === 'string' ? chunk : stderrDecoder.write(chunk);
      let idx = stderrBuf.indexOf('\n');
      while (idx !== -1) {
        const line = stderrBuf.slice(0, idx).replace(/\r$/, '');
        stderrBuf = stderrBuf.slice(idx + 1);
        if (line.length > 0) {
          if (this.recentStderr.length >= 15) {
            this.recentStderr.shift();
          }
          this.recentStderr.push(line);
          this.options.onStderr?.(line);
        }
        idx = stderrBuf.indexOf('\n');
      }
    });

    const transport = new NdjsonTransport({
      input: child.stdout,
      output: child.stdin,
    });
    this.transport = transport;

    transport.onMessage((msg) => this.handleMessage(msg));

    const handleUnexpectedExit = (reason: string) => {
      this.connected = false;
      this.transport?.close();
      this.transport = null;
      this.child = null;

      const stderrTail =
        this.recentStderr.length > 0
          ? ` (stderr: ${this.recentStderr.slice(-3).join(' | ')})`
          : '';
      const err = new Error(
        `Downstream MCP server "${this.serverName}" ${reason}${stderrTail}`,
      );
      this.rejectAllPending(err);
    };

    child.once('error', (spawnErr) => {
      handleUnexpectedExit(`failed to spawn: ${spawnErr.message}`);
    });

    child.once('exit', (code, signal) => {
      this.options.onExit?.(code, signal);
      if (!this.closing) {
        handleUnexpectedExit(
          `exited unexpectedly (code=${String(code)}, signal=${String(signal)})`,
        );
      }
    });

    const requestedVersion =
      this.options.protocolVersion ?? LATEST_PROTOCOL_VERSION;

    try {
      const initResult = await this.sendRawRequest<{
        protocolVersion?: string;
        capabilities?: Record<string, unknown>;
        serverInfo?: Record<string, unknown>;
      }>('initialize', {
        protocolVersion: requestedVersion,
        capabilities: {},
        clientInfo: {
          name: this.options.clientName ?? 'mcp-sieve',
          version: this.options.clientVersion ?? PACKAGE_VERSION,
        },
      });

      this.negotiatedProtocolVersion =
        typeof initResult?.protocolVersion === 'string'
          ? initResult.protocolVersion
          : requestedVersion;

      this.transport?.send({
        jsonrpc: '2.0',
        method: 'notifications/initialized',
      });

      this.connected = true;
      this.lastUsedAt = Date.now();
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  private handleMessage(msg: JsonRpcMessage): void {
    if (!isJsonRpcResponse(msg)) {
      return;
    }
    if (msg.id === null) {
      return;
    }
    const entry = this.pending.get(msg.id);
    if (!entry) {
      return;
    }
    this.pending.delete(msg.id);
    clearTimeout(entry.timer);

    if ('error' in msg) {
      entry.reject(
        new McpRpcError(msg.error.code, msg.error.message, msg.error.data),
      );
    } else {
      entry.resolve(msg.result);
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(err);
    }
  }

  private sendRawRequest<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T> {
    const transport = this.transport;
    if (!transport) {
      return Promise.reject(
        new Error(`MCP client "${this.serverName}" transport is not active`),
      );
    }

    const effectiveTimeout =
      timeoutMs ??
      this.config.timeoutMs ??
      this.options.defaultTimeoutMs ??
      30_000;
    const id = this.nextId;
    this.nextId += 1;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(
            `Request "${method}" to MCP server "${this.serverName}" timed out after ${effectiveTimeout}ms`,
          ),
        );
      }, effectiveTimeout);
      timer.unref?.();

      this.pending.set(id, {
        method,
        resolve: (val) => resolve(val as T),
        reject,
        timer,
      });

      const ok = transport.send({
        jsonrpc: '2.0',
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      });

      if (!ok) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(
          new Error(
            `Failed to write request "${method}" to MCP server "${this.serverName}" stdin`,
          ),
        );
      }
    });
  }

  public async request<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T> {
    await this.connect();
    this.lastUsedAt = Date.now();
    try {
      const result = await this.sendRawRequest<T>(method, params, timeoutMs);
      this.lastUsedAt = Date.now();
      return result;
    } catch (err) {
      this.lastUsedAt = Date.now();
      throw err;
    }
  }

  public async ping(timeoutMs?: number): Promise<void> {
    await this.request('ping', {}, timeoutMs);
  }

  /**
   * Lists all tools exposed by the downstream MCP server, following `nextCursor`
   * pagination automatically until exhausted.
   */
  public async listTools(timeoutMs?: number): Promise<McpTool[]> {
    const allTools: McpTool[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    const maxPages = 100;

    for (let page = 0; page < maxPages; page += 1) {
      const params = cursor !== undefined ? { cursor } : undefined;
      const response = await this.request<{
        tools?: McpTool[];
        nextCursor?: string;
      }>('tools/list', params, timeoutMs);

      if (Array.isArray(response?.tools)) {
        for (const rawTool of response.tools) {
          if (rawTool && typeof rawTool.name === 'string') {
            allTools.push({
              name: rawTool.name,
              title: rawTool.title,
              description: rawTool.description,
              inputSchema: rawTool.inputSchema ?? { type: 'object' },
              outputSchema: rawTool.outputSchema,
              annotations: rawTool.annotations,
            });
          }
        }
      }

      const nextCursor = response?.nextCursor;
      if (
        typeof nextCursor !== 'string' ||
        nextCursor.length === 0 ||
        seenCursors.has(nextCursor)
      ) {
        break;
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }

    return allTools;
  }

  public async callTool(
    name: string,
    args?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<McpToolCallResult> {
    const response = await this.request<McpToolCallResult>(
      'tools/call',
      {
        name,
        arguments: args ?? {},
      },
      timeoutMs,
    );
    if (!response || !Array.isArray(response.content)) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(response ?? null),
          },
        ],
      };
    }
    return response;
  }

  public async close(): Promise<void> {
    this.closing = true;
    this.connected = false;

    this.rejectAllPending(
      new Error(`MCP client "${this.serverName}" was closed`),
    );

    this.transport?.close();
    this.transport = null;

    const child = this.child;
    this.child = null;
    if (!child) {
      return;
    }

    if (child.exitCode !== null || child.signalCode !== null) {
      return;
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(termTimer);
        clearTimeout(killTimer);
        resolve();
      };

      child.once('exit', finish);
      child.once('close', finish);

      try {
        child.stdin.end();
      } catch {
        // Ignore broken pipe during shutdown
      }

      const termTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGTERM');
          } catch {
            finish();
          }
        }
      }, 100);
      termTimer.unref?.();

      const killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGKILL');
          } catch {
            // Ignore if already dead
          }
        }
        finish();
      }, 600);
      killTimer.unref?.();
    });
  }
}
