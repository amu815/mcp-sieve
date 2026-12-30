import { EventEmitter } from 'node:events';
import type { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import {
  LATEST_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  type JsonRpcErrorResponse,
  type JsonRpcId,
  type JsonRpcMessage,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type JsonRpcSuccessResponse,
  type McpProtocolVersion,
} from '../types.js';

export const JSONRPC_ERROR_CODES = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
} as const;

export function negotiateProtocolVersion(
  requested?: unknown,
): McpProtocolVersion {
  if (typeof requested === 'string') {
    for (const version of SUPPORTED_PROTOCOL_VERSIONS) {
      if (version === requested) {
        return version;
      }
    }
  }
  return LATEST_PROTOCOL_VERSION;
}

export function isSupportedProtocolVersion(
  version: unknown,
): version is McpProtocolVersion {
  if (typeof version !== 'string') {
    return false;
  }
  return (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(version);
}

export function createSuccessResponse(
  id: JsonRpcId,
  result: unknown,
): JsonRpcSuccessResponse {
  return {
    jsonrpc: '2.0',
    id,
    result,
  };
}

export function createErrorResponse(
  id: JsonRpcId | null,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcErrorResponse {
  return {
    jsonrpc: '2.0',
    id,
    error: data !== undefined ? { code, message, data } : { code, message },
  };
}

export function isJsonRpcRequest(msg: JsonRpcMessage): msg is JsonRpcRequest {
  return (
    'method' in msg &&
    typeof msg.method === 'string' &&
    'id' in msg &&
    (typeof msg.id === 'string' || typeof msg.id === 'number')
  );
}

export function isJsonRpcNotification(
  msg: JsonRpcMessage,
): msg is JsonRpcNotification {
  return (
    'method' in msg &&
    typeof msg.method === 'string' &&
    !('id' in msg && msg.id !== undefined)
  );
}

export function isJsonRpcResponse(msg: JsonRpcMessage): msg is JsonRpcResponse {
  return !('method' in msg) && ('result' in msg || 'error' in msg);
}

function validateJsonRpcObject(parsed: unknown): JsonRpcMessage {
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('JSON-RPC payload must be an object');
  }
  const obj = parsed as Record<string, unknown>;
  if (obj['jsonrpc'] !== '2.0') {
    throw new Error('Invalid or missing jsonrpc "2.0" field');
  }

  const hasMethod = typeof obj['method'] === 'string';
  const hasId = 'id' in obj && obj['id'] !== undefined;
  const hasResult = 'result' in obj;
  const hasError = 'error' in obj;

  if (hasMethod) {
    if (hasId) {
      const id = obj['id'];
      if (typeof id !== 'string' && typeof id !== 'number') {
        throw new Error('JSON-RPC request id must be string or number');
      }
      return {
        jsonrpc: '2.0',
        id,
        method: obj['method'] as string,
        params:
          typeof obj['params'] === 'object' && obj['params'] !== null
            ? (obj['params'] as Record<string, unknown>)
            : undefined,
      };
    }
    return {
      jsonrpc: '2.0',
      method: obj['method'] as string,
      params:
        typeof obj['params'] === 'object' && obj['params'] !== null
          ? (obj['params'] as Record<string, unknown>)
          : undefined,
    };
  }

  if (hasResult || hasError) {
    const rawId = obj['id'];
    const id =
      typeof rawId === 'string' || typeof rawId === 'number' ? rawId : null;
    if (hasError && typeof obj['error'] === 'object' && obj['error'] !== null) {
      const errObj = obj['error'] as Record<string, unknown>;
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: typeof errObj['code'] === 'number' ? errObj['code'] : -32603,
          message:
            typeof errObj['message'] === 'string'
              ? errObj['message']
              : 'Unknown JSON-RPC error',
          data: errObj['data'],
        },
      };
    }
    if (id === null) {
      throw new Error('JSON-RPC success response requires a valid id');
    }
    return {
      jsonrpc: '2.0',
      id,
      result: obj['result'],
    };
  }

  throw new Error('Malformed JSON-RPC 2.0 message');
}

export interface NdjsonTransportOptions {
  input: Readable;
  output: Writable;
}

/**
 * Spec-compliant MCP stdio NDJSON line reader and writer.
 * Handles multi-byte UTF-8 stream boundaries via StringDecoder and guarantees
 * single-line newline-delimited JSON-RPC 2.0 output.
 */
export class NdjsonTransport extends EventEmitter {
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly decoder = new StringDecoder('utf8');
  private buffer = '';
  private closed = false;

  private readonly onDataBound: (chunk: Buffer | string) => void;
  private readonly onEndBound: () => void;
  private readonly onErrorBound: (err: Error) => void;

  constructor(options: NdjsonTransportOptions) {
    super();
    this.input = options.input;
    this.output = options.output;

    this.onDataBound = (chunk: Buffer | string) => this.handleData(chunk);
    this.onEndBound = () => this.handleEnd();
    this.onErrorBound = (err: Error) => this.emit('error', err);

    this.input.on('data', this.onDataBound);
    this.input.on('end', this.onEndBound);
    this.input.on('close', this.onEndBound);
    this.input.on('error', this.onErrorBound);
  }

  private handleData(chunk: Buffer | string): void {
    if (this.closed) {
      return;
    }
    const text =
      typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    this.buffer += text;

    let newlineIdx = this.buffer.indexOf('\n');
    while (newlineIdx !== -1) {
      const rawLine = this.buffer.slice(0, newlineIdx);
      this.buffer = this.buffer.slice(newlineIdx + 1);
      this.processLine(rawLine);
      newlineIdx = this.buffer.indexOf('\n');
    }
  }

  private handleEnd(): void {
    if (this.closed) {
      return;
    }
    const remaining = this.buffer + this.decoder.end();
    this.buffer = '';
    if (remaining.trim().length > 0) {
      this.processLine(remaining);
    }
    this.closed = true;
    this.emit('close');
  }

  private processLine(rawLine: string): void {
    const trimmed = rawLine.endsWith('\r')
      ? rawLine.slice(0, -1).trim()
      : rawLine.trim();
    if (trimmed.length === 0) {
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      this.emit(
        'parseError',
        err instanceof Error ? err : new Error(String(err)),
        trimmed,
      );
      return;
    }

    try {
      const message = validateJsonRpcObject(parsed);
      this.emit('message', message);
    } catch (err) {
      this.emit(
        'invalidMessage',
        err instanceof Error ? err : new Error(String(err)),
        parsed,
      );
    }
  }

  public send(message: JsonRpcMessage): boolean {
    if (this.closed || this.output.destroyed || !this.output.writable) {
      return false;
    }
    const serialized = JSON.stringify(message);
    return this.output.write(`${serialized}\n`, 'utf8');
  }

  public onMessage(listener: (message: JsonRpcMessage) => void): this {
    return this.on('message', listener);
  }

  public onParseError(listener: (err: Error, rawLine: string) => void): this {
    return this.on('parseError', listener);
  }

  public onInvalidMessage(
    listener: (err: Error, rawPayload: unknown) => void,
  ): this {
    return this.on('invalidMessage', listener);
  }

  public onClose(listener: () => void): this {
    return this.on('close', listener);
  }

  public close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.input.off('data', this.onDataBound);
    this.input.off('end', this.onEndBound);
    this.input.off('close', this.onEndBound);
    this.input.off('error', this.onErrorBound);
    this.emit('close');
  }
}
