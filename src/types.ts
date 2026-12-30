export const SUPPORTED_PROTOCOL_VERSIONS = [
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
] as const;

export type McpProtocolVersion = (typeof SUPPORTED_PROTOCOL_VERSIONS)[number];

export const LATEST_PROTOCOL_VERSION: McpProtocolVersion = '2025-11-25';

export const PACKAGE_VERSION = '0.1.0';

export type JsonRpcId = string | number;

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcSuccessResponse {
  jsonrpc: '2.0';
  id: JsonRpcId;
  result: unknown;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcErrorResponse {
  jsonrpc: '2.0';
  id: JsonRpcId | null;
  error: JsonRpcErrorObject;
}

export type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;

export type JsonRpcMessage =
  | JsonRpcRequest
  | JsonRpcNotification
  | JsonRpcResponse;

export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface JsonSchema {
  type?: string;
  properties?: Record<string, unknown>;
  required?: string[];
  description?: string;
  additionalProperties?: boolean | Record<string, unknown>;
  [key: string]: unknown;
}

export interface McpTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema: JsonSchema;
  outputSchema?: JsonSchema;
  annotations?: McpToolAnnotations;
}

export interface McpTextContent {
  type: 'text';
  text: string;
}

export interface McpGenericContent {
  type: string;
  text?: string;
  [key: string]: unknown;
}

export type McpContentItem = McpTextContent | McpGenericContent;

export interface McpToolCallResult {
  content: McpContentItem[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  [key: string]: unknown;
}

export interface ServerPolicyConfig {
  allow?: string[];
  deny?: string[];
  readOnly?: boolean;
}

export interface PolicyConfig {
  allow?: string[];
  deny?: string[];
  readOnly?: boolean;
  redactSecrets?: boolean;
  maxOutputKb?: number;
  spillDir?: string;
}

export interface ServerConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  enabled?: boolean;
  timeoutMs?: number;
  idleTimeoutSec?: number;
  policy?: ServerPolicyConfig;
  source?: string;
}

export interface SieveConfig {
  version?: number;
  servers: Record<string, ServerConfig>;
  pin?: string[];
  idleTimeoutSec?: number;
  requestTimeoutMs?: number;
  cachePath?: string;
  policy?: PolicyConfig;
}

export interface CatalogEntry {
  id: string;
  server: string;
  name: string;
  description: string;
  inputSchema: JsonSchema;
  outputSchema?: JsonSchema;
  annotations?: McpToolAnnotations;
  schemaTokens: number;
  schemaBytes: number;
  summary: string;
  requiredArgs: string[];
}

export interface CatalogSnapshot {
  version: number;
  generatedAt: string;
  configFingerprint?: string;
  entries: CatalogEntry[];
}

export interface GatewayStats {
  tokensSavedEstimate: number;
  baselineSchemaTokens: number;
  gatewaySchemaTokens: number;
  callsRouted: number;
  callsBlocked: number;
  secretsRedacted: number;
  outputsSpilled: number;
  searchesExecuted: number;
  describesExecuted: number;
  activeDownstreamServers: number;
  reapedServers: number;
}

export interface ServerAuditSummary {
  server: string;
  toolCount: number;
  schemaTokens: number;
  schemaBytes: number;
  sharePercent: number;
  source?: string;
}

export interface UsageProfile {
  profile: string;
  turnsPerDay: number;
  workingDaysPerMonth: number;
  inputPricePerMillionUsd: number;
}

export interface CostProfileEstimate {
  profile: string;
  turnsPerDay: number;
  workingDaysPerMonth: number;
  inputPricePerMillionUsd: number;
  baselineMonthlyTokens: number;
  sieveMonthlyTokens: number;
  savedMonthlyTokens: number;
  baselineMonthlyUsd: number;
  sieveMonthlyUsd: number;
  savedMonthlyUsd: number;
}

export interface AuditReport {
  generatedAt: string;
  mode: 'demo' | 'config' | 'discovered';
  sourceLabel: string;
  serverCount: number;
  toolCount: number;
  baselineSchemaTokens: number;
  baselineSchemaBytes: number;
  sieveSchemaTokens: number;
  sieveSchemaBytes: number;
  savedTokensPerTurn: number;
  reductionPercent: number;
  contextWindowPercent200k: number;
  sieveContextWindowPercent200k: number;
  servers: ServerAuditSummary[];
  heaviestTools: CatalogEntry[];
  tools: CatalogEntry[];
  costEstimates: CostProfileEstimate[];
  warnings: string[];
}

export interface BenchmarkReport {
  generatedAt: string;
  serverCount: number;
  toolCount: number;
  baselineSchemaTokens: number;
  baselineSchemaBytes: number;
  sieveSchemaTokens: number;
  sieveSchemaBytes: number;
  tokenReductionPercent: number;
  byteReductionPercent: number;
  directStartupMs: number;
  sieveLazyStartupMs: number;
  startupSpeedupFactor: number;
  searchIterations: number;
  searchP50Ms: number;
  searchP95Ms: number;
  callE2eColdMs: number;
  callE2eWarmP50Ms: number;
  callE2eWarmP95Ms: number;
  downstreamSpawnedBeforeCall: number;
  downstreamSpawnedAfterSingleCall: number;
}
