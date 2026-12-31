import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { tokenizeIdentifier } from '../search/bm25.js';
import type {
  McpContentItem,
  McpToolAnnotations,
  McpToolCallResult,
  PolicyConfig,
  ServerPolicyConfig,
} from '../types.js';

const globRegexCache = new Map<string, RegExp>();

/**
 * Matches a wildcard glob pattern supporting `*` and `?` (case-insensitive).
 */
export function matchGlob(pattern: string, target: string): boolean {
  let compiled = globRegexCache.get(pattern);
  if (!compiled) {
    let regexStr = '^';
    for (let i = 0; i < pattern.length; i += 1) {
      const ch = pattern.charAt(i);
      if (ch === '*') {
        regexStr += '.*';
      } else if (ch === '?') {
        regexStr += '.';
      } else if ('\\^$+?.()|{}[]'.includes(ch)) {
        regexStr += `\\${ch}`;
      } else {
        regexStr += ch;
      }
    }
    regexStr += '$';
    compiled = new RegExp(regexStr, 'i');
    globRegexCache.set(pattern, compiled);
  }
  return compiled.test(target);
}

function matchesPolicyPattern(
  pattern: string,
  server: string,
  toolName: string,
): boolean {
  const fullId = `${server}:${toolName}`;
  if (pattern.includes(':')) {
    return matchGlob(pattern, fullId);
  }
  return matchGlob(pattern, toolName) || matchGlob(pattern, fullId);
}

function matchesAnyPattern(
  patterns: string[] | undefined,
  server: string,
  toolName: string,
): string | undefined {
  if (!patterns || patterns.length === 0) {
    return undefined;
  }
  for (const pat of patterns) {
    if (matchesPolicyPattern(pat, server, toolName)) {
      return pat;
    }
  }
  return undefined;
}

const MUTATING_VERBS = new Set([
  'add',
  'append',
  'apply',
  'approve',
  'archive',
  'assign',
  'attach',
  'cancel',
  'charge',
  'clear',
  'click',
  'close',
  'commit',
  'comment',
  'copy',
  'create',
  'delete',
  'deploy',
  'destroy',
  'detach',
  'disable',
  'dispatch',
  'drop',
  'edit',
  'enable',
  'eval',
  'evaluate',
  'exec',
  'execute',
  'fill',
  'fork',
  'grant',
  'import',
  'insert',
  'install',
  'invite',
  'kill',
  'launch',
  'lock',
  'merge',
  'migrate',
  'mkdir',
  'modify',
  'move',
  'mutate',
  'navigate',
  'overwrite',
  'patch',
  'post',
  'press',
  'provision',
  'publish',
  'purge',
  'push',
  'put',
  'reboot',
  'refund',
  'remove',
  'rename',
  'reopen',
  'replace',
  'reply',
  'reset',
  'resolve',
  'restart',
  'restore',
  'revoke',
  'rm',
  'rollback',
  'rotate',
  'run',
  'save',
  'scale',
  'send',
  'set',
  'start',
  'stop',
  'submit',
  'sync',
  'terminate',
  'transfer',
  'trigger',
  'truncate',
  'type',
  'unarchive',
  'uninstall',
  'unlock',
  'update',
  'upgrade',
  'upload',
  'upsert',
  'write',
]);

/**
 * Returns true if the tool name contains mutating or destructive action tokens
 * (e.g. `delete_issue`, `createPullRequest`, `drop_table`, `execute_sql`).
 */
export function isMutatingToolName(toolName: string): boolean {
  const tokens = tokenizeIdentifier(toolName);
  for (const tok of tokens) {
    if (MUTATING_VERBS.has(tok)) {
      return true;
    }
  }
  return false;
}

export interface EvaluatePolicyInput {
  server: string;
  toolName: string;
  annotations?: McpToolAnnotations;
  globalPolicy?: PolicyConfig;
  serverPolicy?: ServerPolicyConfig;
}

export interface PolicyDecision {
  allowed: boolean;
  reason?: string;
}

/**
 * Evaluates global & per-server allow/deny wildcard globs and `readOnly` mode.
 */
export function evaluateToolPolicy(input: EvaluatePolicyInput): PolicyDecision {
  const { server, toolName, annotations, globalPolicy, serverPolicy } = input;
  const fullId = `${server}:${toolName}`;

  // 1. Deny rules always take highest precedence
  const globalDenied = matchesAnyPattern(globalPolicy?.deny, server, toolName);
  if (globalDenied) {
    return {
      allowed: false,
      reason: `Blocked by global deny policy pattern "${globalDenied}" (${fullId})`,
    };
  }

  const serverDenied = matchesAnyPattern(serverPolicy?.deny, server, toolName);
  if (serverDenied) {
    return {
      allowed: false,
      reason: `Blocked by server "${server}" deny policy pattern "${serverDenied}" (${fullId})`,
    };
  }

  // 2. Allowlist rules (if configured, must match)
  let explicitlyAllowed = false;

  if (globalPolicy?.allow && globalPolicy.allow.length > 0) {
    const matched = matchesAnyPattern(globalPolicy.allow, server, toolName);
    if (!matched) {
      return {
        allowed: false,
        reason: `Tool "${fullId}" does not match global allow policy`,
      };
    }
    explicitlyAllowed = true;
  }

  if (serverPolicy?.allow && serverPolicy.allow.length > 0) {
    const matched = matchesAnyPattern(serverPolicy.allow, server, toolName);
    if (!matched) {
      return {
        allowed: false,
        reason: `Tool "${fullId}" does not match server "${server}" allow policy`,
      };
    }
    explicitlyAllowed = true;
  }

  // 3. Read-only mode enforcement
  const readOnly = serverPolicy?.readOnly ?? globalPolicy?.readOnly ?? false;
  if (readOnly) {
    if (annotations?.readOnlyHint === true) {
      return { allowed: true };
    }
    if (explicitlyAllowed) {
      return { allowed: true };
    }
    if (annotations?.destructiveHint === true) {
      return {
        allowed: false,
        reason: `Blocked by readOnly policy: "${fullId}" is marked destructiveHint=true`,
      };
    }
    if (isMutatingToolName(toolName)) {
      return {
        allowed: false,
        reason: `Blocked by readOnly policy: "${fullId}" appears mutating/destructive and lacks annotations.readOnlyHint=true`,
      };
    }
  }

  return { allowed: true };
}

export interface SecretRedactionResult {
  text: string;
  redactions: number;
}

interface SecretRule {
  regex: RegExp;
  replace: (match: string, ...groups: string[]) => {
    replacement: string;
    redacted: boolean;
  };
}

const SECRET_RULES: SecretRule[] = [
  // 1. PEM Private Key blocks
  {
    regex:
      /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g,
    replace: () => ({
      replacement: '[REDACTED:PRIVATE_KEY]',
      redacted: true,
    }),
  },
  // 2. Anthropic API keys (sk-ant-...)
  {
    regex: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g,
    replace: () => ({
      replacement: '[REDACTED:ANTHROPIC_KEY]',
      redacted: true,
    }),
  },
  // 3. Stripe live / restricted secret keys (sk_live_..., rk_live_...)
  {
    regex: /\b(?:sk|rk)_live_[A-Za-z0-9]{16,}\b/g,
    replace: () => ({
      replacement: '[REDACTED:STRIPE_KEY]',
      redacted: true,
    }),
  },
  // 4. OpenAI API keys (sk-proj-..., sk-svcacct-..., sk-...)
  {
    regex: /\bsk-(?:proj-|svcacct-|None-)?[A-Za-z0-9_-]{20,}\b/g,
    replace: () => ({
      replacement: '[REDACTED:OPENAI_KEY]',
      redacted: true,
    }),
  },
  // 5. AWS Access Key IDs (AKIA..., ASIA...)
  {
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replace: () => ({
      replacement: '[REDACTED:AWS_ACCESS_KEY]',
      redacted: true,
    }),
  },
  // 6. GitHub Personal Access / OAuth / App / Fine-grained tokens
  {
    regex:
      /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    replace: () => ({
      replacement: '[REDACTED:GITHUB_TOKEN]',
      redacted: true,
    }),
  },
  // 7. Slack Bot / User / App tokens
  {
    regex: /\b(?:xox[bpars]|xapp)-[A-Za-z0-9-]{16,}\b/g,
    replace: () => ({
      replacement: '[REDACTED:SLACK_TOKEN]',
      redacted: true,
    }),
  },
  // 8. GCP API keys (AIza followed by exactly 35 chars, 39 total)
  {
    regex: /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g,
    replace: () => ({
      replacement: '[REDACTED:GCP_API_KEY]',
      redacted: true,
    }),
  },
  // 9. GCP service-account private_key_id (contextual: bare 40-hex is too
  // common to redact on its own, e.g. git SHAs)
  {
    regex:
      /\b(private_key_id)(\s*["']?\s*[:=]\s*)(["']?)([0-9a-fA-F]{40})\3(?![0-9a-fA-F])/g,
    replace: (_full, key, sep, quote) => ({
      replacement: `${key}${sep}${quote}[REDACTED:GCP_PRIVATE_KEY_ID]${quote}`,
      redacted: true,
    }),
  },
  // 10. Azure Storage / Service Bus connection-string keys
  // (AccountKey=<86 base64 chars>==, SharedAccessKey=<43 base64 chars>=)
  {
    regex:
      /\b((?:AccountKey|SharedAccessKey)\s*=\s*)(?:[A-Za-z0-9+/]{86}==|[A-Za-z0-9+/]{43}=)(?![A-Za-z0-9+/=])/g,
    replace: (_full, prefix) => ({
      replacement: `${prefix}[REDACTED:AZURE_STORAGE_KEY]`,
      redacted: true,
    }),
  },
  // 11. Supabase service-role key assignments (legacy JWTs have no
  // distinctive prefix, so match them in context only)
  {
    regex:
      /\b(SUPABASE_SERVICE_ROLE_KEY|service_role_key)(\s*["']?\s*[:=]\s*)(["']?)([A-Za-z0-9._~+/=-]{20,})\3/gi,
    replace: (_full, key, sep, quote) => ({
      replacement: `${key}${sep}${quote}[REDACTED:SUPABASE_SECRET_KEY]${quote}`,
      redacted: true,
    }),
  },
  // 12. Supabase secret keys (sb_secret_...) and personal access tokens
  // (sbp_ + 40 hex). sb_publishable_ keys are public and left alone.
  {
    regex: /\b(?:sb_secret_[A-Za-z0-9_-]{20,}|sbp_[0-9a-f]{40}(?![0-9a-f]))\b/g,
    replace: () => ({
      replacement: '[REDACTED:SUPABASE_SECRET_KEY]',
      redacted: true,
    }),
  },
  // 13. Linear API keys (lin_api_ followed by exactly 40 chars)
  {
    regex: /\blin_api_[A-Za-z0-9]{40}(?![A-Za-z0-9])/g,
    replace: () => ({
      replacement: '[REDACTED:LINEAR_API_KEY]',
      redacted: true,
    }),
  },
  // 14. Twilio Account / API Key SIDs (AC / SK followed by 32 hex chars)
  {
    regex: /\b(?:AC|SK)[0-9a-f]{32}(?![0-9a-f])/g,
    replace: () => ({
      replacement: '[REDACTED:TWILIO_SID]',
      redacted: true,
    }),
  },
  // 15. Twilio auth token assignments (contextual: the bare 32-hex token
  // is indistinguishable from other hex digests)
  {
    regex:
      /\b(TWILIO_AUTH_TOKEN)(\s*["']?\s*[:=]\s*)(["']?)([0-9a-f]{32})\3(?![0-9a-f])/gi,
    replace: (_full, key, sep, quote) => ({
      replacement: `${key}${sep}${quote}[REDACTED:TWILIO_AUTH_TOKEN]${quote}`,
      redacted: true,
    }),
  },
  // 16. Datadog API / app keys in context (DD_API_KEY=..., DD-API-KEY: ...).
  // Bare 32/40-hex values are deliberately not matched.
  {
    regex:
      /\b(DD_API_KEY|DD_APP_KEY|DATADOG_API_KEY|DATADOG_APP_KEY|DD-APPLICATION-KEY|DD-API-KEY)(\s*["']?\s*[:=]\s*)(["']?)([0-9a-f]{32}|[0-9a-f]{40})\3(?![0-9a-f])/gi,
    replace: (_full, key, sep, quote) => ({
      replacement: `${key}${sep}${quote}[REDACTED:DATADOG_KEY]${quote}`,
      redacted: true,
    }),
  },
  // 17. Authorization Bearer tokens
  {
    regex: /\b(Bearer\s+)([A-Za-z0-9._~+/=-]{16,})(?![A-Za-z0-9._~+/=-])/gi,
    replace: (full, prefix, token) => {
      if (!token || token.startsWith('[REDACTED')) {
        return { replacement: full, redacted: false };
      }
      return {
        replacement: `${prefix}[REDACTED:BEARER_TOKEN]`,
        redacted: true,
      };
    },
  },
  // 18. High-confidence password= / api_key= / client_secret= assignments (key=val, key: val, JSON "key": "val")
  {
    regex:
      /\b(password|passwd|pwd|api[_-]?key|apikey|client[_-]?secret|access[_-]?token|auth[_-]?token|secret[_-]?key)(\s*["']?\s*[:=]\s*)(["']?)([^\s"',;}\]]{6,})\3/gi,
    replace: (full, key, sep, quote, val) => {
      if (
        !val ||
        val.includes('[REDACTED:') ||
        val.startsWith('${') ||
        val.startsWith('<') ||
        /^\*+$/.test(val)
      ) {
        return { replacement: full, redacted: false };
      }
      return {
        replacement: `${key}${sep}${quote}[REDACTED:SECRET]${quote}`,
        redacted: true,
      };
    },
  },
];

/**
 * Scrubs high-confidence credentials, API keys, Bearer tokens, and PEM blocks from text.
 */
export function redactSecrets(text: string): SecretRedactionResult {
  if (!text || text.length === 0) {
    return { text, redactions: 0 };
  }

  let current = text;
  let redactions = 0;

  for (const rule of SECRET_RULES) {
    current = current.replace(rule.regex, (match: string, ...args: unknown[]) => {
      const strGroups = args
        .slice(0, -2)
        .map((g) => (typeof g === 'string' ? g : ''));
      const outcome = rule.replace(match, ...strGroups);
      if (outcome.redacted) {
        redactions += 1;
      }
      return outcome.replacement;
    });
  }

  return { text: current, redactions };
}

function scrubUnknownValue(value: unknown): {
  value: unknown;
  redactions: number;
} {
  if (typeof value === 'string') {
    const res = redactSecrets(value);
    return { value: res.text, redactions: res.redactions };
  }
  if (Array.isArray(value)) {
    let total = 0;
    const mapped = value.map((item) => {
      const sub = scrubUnknownValue(item);
      total += sub.redactions;
      return sub.value;
    });
    return { value: mapped, redactions: total };
  }
  if (typeof value === 'object' && value !== null) {
    let total = 0;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      // If object key itself is a secret key name and value is a non-placeholder string
      if (
        typeof v === 'string' &&
        /^(password|passwd|pwd|api[_-]?key|apikey|client[_-]?secret|access[_-]?token|auth[_-]?token|secret[_-]?key)$/i.test(
          k,
        ) &&
        v.length >= 6 &&
        !v.includes('[REDACTED:') &&
        !v.startsWith('${')
      ) {
        out[k] = '[REDACTED:SECRET]';
        total += 1;
      } else {
        const sub = scrubUnknownValue(v);
        out[k] = sub.value;
        total += sub.redactions;
      }
    }
    return { value: out, redactions: total };
  }
  return { value, redactions: 0 };
}

/**
 * Applies `redactSecrets` across all content blocks and structuredContent of an MCP tool result.
 */
export function redactToolResult(result: McpToolCallResult): {
  result: McpToolCallResult;
  redactions: number;
} {
  let totalRedactions = 0;

  const newContent: McpContentItem[] = result.content.map((item) => {
    if (item.type === 'text' && typeof item.text === 'string') {
      const scrubbed = redactSecrets(item.text);
      totalRedactions += scrubbed.redactions;
      return {
        ...item,
        text: scrubbed.text,
      };
    }
    const sub = scrubUnknownValue(item);
    totalRedactions += sub.redactions;
    return sub.value as McpContentItem;
  });

  let newStructured = result.structuredContent;
  if (result.structuredContent !== undefined) {
    const sub = scrubUnknownValue(result.structuredContent);
    totalRedactions += sub.redactions;
    newStructured = sub.value as Record<string, unknown>;
  }

  return {
    result: {
      ...result,
      content: newContent,
      ...(newStructured !== undefined
        ? { structuredContent: newStructured }
        : {}),
    },
    redactions: totalRedactions,
  };
}

export interface CapToolResultOutput {
  result: McpToolCallResult;
  spilled: boolean;
  spillPath?: string;
  originalBytes: number;
  previewBytes: number;
}

function serializeResultText(result: McpToolCallResult): string {
  const parts: string[] = [];
  for (const item of result.content) {
    if (item.type === 'text' && typeof item.text === 'string') {
      parts.push(item.text);
    } else {
      parts.push(JSON.stringify(item));
    }
  }
  if (parts.length === 0 && result.structuredContent !== undefined) {
    return JSON.stringify(result.structuredContent, null, 2);
  }
  return parts.join('\n');
}

function truncateUtf8Clean(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) {
    return text;
  }
  // Walk back from maxBytes if splitting inside a UTF-8 continuation byte (10xxxxxx)
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString('utf8');
}

/**
 * Caps tool result size at `maxOutputKb` (default 32KB). When exceeded, writes the full
 * payload to `spillDir` with owner-only permissions (0600) and returns a clean preview
 * with exact spill file path and byte count.
 */
export function capToolResult(
  result: McpToolCallResult,
  maxOutputKb = 32,
  spillDir = '.mcp-sieve-spill',
): CapToolResultOutput {
  const serialized = serializeResultText(result);
  const originalBytes = Buffer.byteLength(serialized, 'utf8');

  if (maxOutputKb <= 0) {
    return {
      result,
      spilled: false,
      originalBytes,
      previewBytes: originalBytes,
    };
  }

  const maxBytes = Math.max(512, Math.floor(maxOutputKb * 1024));
  if (originalBytes <= maxBytes) {
    return {
      result,
      spilled: false,
      originalBytes,
      previewBytes: originalBytes,
    };
  }

  const resolvedDir = path.resolve(spillDir);
  fs.mkdirSync(resolvedDir, { recursive: true });

  const trimmed = serialized.trimStart();
  const ext =
    trimmed.startsWith('{') || trimmed.startsWith('[') ? 'json' : 'txt';
  const filename = `spill-${Date.now()}-${randomBytes(4).toString('hex')}.${ext}`;
  const spillPath = path.join(resolvedDir, filename);

  fs.writeFileSync(spillPath, serialized, { encoding: 'utf8', mode: 0o600 });

  const footerReserve = 320;
  const previewBudget = Math.max(256, maxBytes - footerReserve);
  const previewHead = truncateUtf8Clean(serialized, previewBudget);
  const footer =
    `\n\n... [OUTPUT CAPPED BY MCP-SIEVE]\n` +
    `Total size: ${originalBytes} bytes (limit: ${maxBytes} bytes / ${maxOutputKb} KB).\n` +
    `Full output saved to: ${spillPath}`;

  const combinedText = `${previewHead}${footer}`;
  const previewBytes = Buffer.byteLength(combinedText, 'utf8');

  return {
    result: {
      content: [
        {
          type: 'text',
          text: combinedText,
        },
      ],
      ...(result.isError ? { isError: true } : {}),
    },
    spilled: true,
    spillPath,
    originalBytes,
    previewBytes,
  };
}
