import {
  JSONRPC_ERROR_CODES,
  NdjsonTransport,
  createErrorResponse,
  createSuccessResponse,
  isJsonRpcNotification,
  isJsonRpcRequest,
  negotiateProtocolVersion,
} from '../protocol/jsonrpc.js';
import { PACKAGE_VERSION, type JsonRpcMessage } from '../types.js';
import {
  BENCHMARK_PROFILES,
  executeMockProfileTool,
  getProfileTools,
  isBenchmarkProfileName,
  type BenchmarkProfileName,
} from './profiles.js';

function parseArgs(argv: string[]): {
  profile: BenchmarkProfileName;
  pageSize: number;
} {
  let profileArg = 'github';
  let pageSize = 0;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--profile' && argv[i + 1]) {
      profileArg = argv[i + 1]!;
      i += 1;
    } else if (arg?.startsWith('--profile=')) {
      profileArg = arg.slice('--profile='.length);
    } else if (arg === '--page-size' && argv[i + 1]) {
      pageSize = Math.max(0, Number.parseInt(argv[i + 1]!, 10) || 0);
      i += 1;
    }
  }

  if (!isBenchmarkProfileName(profileArg)) {
    process.stderr.write(
      `Invalid --profile "${profileArg}". Supported profiles: ${BENCHMARK_PROFILES.join(', ')}\n`,
    );
    process.exit(1);
  }

  return { profile: profileArg, pageSize };
}

export function startMockMcpServer(
  profile: BenchmarkProfileName,
  pageSize = 0,
): void {
  const tools = getProfileTools(profile);
  const transport = new NdjsonTransport({
    input: process.stdin,
    output: process.stdout,
  });

  transport.onMessage((msg: JsonRpcMessage) => {
    if (isJsonRpcNotification(msg)) {
      return;
    }
    if (!isJsonRpcRequest(msg)) {
      return;
    }

    switch (msg.method) {
      case 'initialize': {
        const protocolVersion = negotiateProtocolVersion(
          msg.params?.['protocolVersion'],
        );
        transport.send(
          createSuccessResponse(msg.id, {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: {
              name: `mock-${profile}`,
              version: PACKAGE_VERSION,
            },
          }),
        );
        return;
      }

      case 'ping': {
        transport.send(createSuccessResponse(msg.id, {}));
        return;
      }

      case 'tools/list': {
        if (pageSize > 0) {
          const rawCursor = msg.params?.['cursor'];
          const offset =
            typeof rawCursor === 'string'
              ? Math.max(0, Number.parseInt(rawCursor, 10) || 0)
              : 0;
          const slice = tools.slice(offset, offset + pageSize);
          const nextOffset = offset + pageSize;
          const nextCursor =
            nextOffset < tools.length ? String(nextOffset) : undefined;
          transport.send(
            createSuccessResponse(msg.id, {
              tools: slice,
              ...(nextCursor ? { nextCursor } : {}),
            }),
          );
          return;
        }

        transport.send(createSuccessResponse(msg.id, { tools }));
        return;
      }

      case 'tools/call': {
        const params = msg.params ?? {};
        const name = params['name'];
        if (typeof name !== 'string' || name.length === 0) {
          transport.send(
            createErrorResponse(
              msg.id,
              JSONRPC_ERROR_CODES.INVALID_PARAMS,
              'Missing required tool name',
            ),
          );
          return;
        }
        const args =
          typeof params['arguments'] === 'object' &&
          params['arguments'] !== null &&
          !Array.isArray(params['arguments'])
            ? (params['arguments'] as Record<string, unknown>)
            : {};

        const result = executeMockProfileTool(profile, name, args);
        transport.send(createSuccessResponse(msg.id, result));
        return;
      }

      default: {
        transport.send(
          createErrorResponse(
            msg.id,
            JSONRPC_ERROR_CODES.METHOD_NOT_FOUND,
            `Method not found: ${msg.method}`,
          ),
        );
      }
    }
  });

  transport.onClose(() => {
    process.exit(0);
  });

  process.once('SIGINT', () => process.exit(0));
  process.once('SIGTERM', () => process.exit(0));
}

const isDirectExecution =
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith('mock-server.js') ||
    process.argv[1].endsWith('mock-server.ts'));

if (isDirectExecution) {
  const { profile, pageSize } = parseArgs(process.argv.slice(2));
  startMockMcpServer(profile, pageSize);
}
