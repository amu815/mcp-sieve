import type { CostProfileEstimate, McpTool, UsageProfile } from './types.js';

const SINGLE_TOKEN_WORDS = new Set([
  'type',
  'string',
  'object',
  'number',
  'integer',
  'boolean',
  'array',
  'properties',
  'required',
  'description',
  'default',
  'enum',
  'items',
  'title',
  'format',
  'additional',
  'additionalproperties',
  'example',
  'examples',
  'nullable',
  'minimum',
  'maximum',
  'pattern',
  'content',
  'result',
  'error',
  'query',
  'search',
  'server',
  'tool',
  'tools',
  'input',
  'output',
  'schema',
  'inputschema',
  'outputschema',
  'annotations',
  'readonlyhint',
  'destructivehint',
  'value',
  'values',
  'name',
  'list',
  'filter',
  'limit',
  'cursor',
  'status',
  'message',
  'params',
  'arguments',
  'options',
  'create',
  'update',
  'delete',
  'return',
  'returns',
  'optional',
  'identifier',
]);

const SEGMENT_REGEX =
  /[A-Z]?[a-z]+|[A-Z]+(?![a-z])|[0-9]+|[\s]+|[^\sA-Za-z0-9]+/g;

/**
 * Calibrated zero-dependency BPE token estimator tuned for JSON tool schemas,
 * source code identifiers, and English/UTF-8 technical descriptions.
 */
export function estimateTokens(text: string): number {
  if (!text || text.length === 0) {
    return 0;
  }

  let tokens = 0;
  const matches = text.match(SEGMENT_REGEX);
  if (!matches) {
    return Math.max(1, Math.ceil(Buffer.byteLength(text, 'utf8') / 4));
  }

  for (let i = 0; i < matches.length; i += 1) {
    const seg = matches[i];
    if (!seg) {
      continue;
    }

    const firstCode = seg.charCodeAt(0);

    // Whitespace: single spaces typically merge with following BPE tokens;
    // multi-space runs contribute roughly 1 token per 4 spaces.
    if (
      firstCode === 32 ||
      firstCode === 9 ||
      firstCode === 10 ||
      firstCode === 13
    ) {
      if (seg.length >= 4) {
        tokens += Math.floor(seg.length / 4);
      }
      continue;
    }

    // ASCII alphabetic subword
    if (
      (firstCode >= 65 && firstCode <= 90) ||
      (firstCode >= 97 && firstCode <= 122)
    ) {
      if (seg.length <= 5 || SINGLE_TOKEN_WORDS.has(seg.toLowerCase())) {
        tokens += 1;
      } else {
        tokens += Math.ceil(seg.length / 4.5);
      }
      continue;
    }

    // ASCII numeric run (BPE splits numbers into 1-3 digit chunks)
    if (firstCode >= 48 && firstCode <= 57) {
      tokens += Math.ceil(seg.length / 3);
      continue;
    }

    // Punctuation or non-ASCII UTF-8 characters
    const byteLen = Buffer.byteLength(seg, 'utf8');
    if (byteLen === seg.length) {
      // Pure ASCII punctuation: JSON sequences like `":"`, `","`, `":{"` merge
      tokens += Math.ceil(seg.length / 2.4);
    } else {
      // Multi-byte UTF-8 (CJK, symbols, emoji)
      tokens += Math.ceil(byteLen / 2.1);
    }
  }

  return Math.max(1, tokens);
}

/**
 * Estimates BPE tokens of an arbitrary JSON-serializable object or value.
 */
export function estimateJsonTokens(value: unknown): number {
  if (value === undefined) {
    return 0;
  }
  if (typeof value === 'string') {
    return estimateTokens(value);
  }
  const serialized = JSON.stringify(value);
  if (!serialized) {
    return 0;
  }
  return estimateTokens(serialized);
}

/**
 * Serializes an MCP tool definition as transmitted over `tools/list`
 * and returns both exact UTF-8 byte count and estimated token count.
 */
export function measureToolSchema(tool: McpTool): {
  bytes: number;
  tokens: number;
} {
  const wirePayload: Record<string, unknown> = {
    name: tool.name,
  };
  if (tool.title !== undefined) {
    wirePayload['title'] = tool.title;
  }
  if (tool.description !== undefined) {
    wirePayload['description'] = tool.description;
  }
  wirePayload['inputSchema'] = tool.inputSchema;
  if (tool.outputSchema !== undefined) {
    wirePayload['outputSchema'] = tool.outputSchema;
  }
  if (tool.annotations !== undefined) {
    wirePayload['annotations'] = tool.annotations;
  }

  const serialized = JSON.stringify(wirePayload);
  return {
    bytes: Buffer.byteLength(serialized, 'utf8'),
    tokens: estimateTokens(serialized),
  };
}

export function estimateToolTokens(tool: McpTool): number {
  return measureToolSchema(tool).tokens;
}

export const DEFAULT_USAGE_PROFILES: UsageProfile[] = [
  {
    profile: 'Light Interactive (40 turns/day, Sonnet-class $3/1M)',
    turnsPerDay: 40,
    workingDaysPerMonth: 22,
    inputPricePerMillionUsd: 3.0,
  },
  {
    profile: 'Daily Engineer (120 turns/day, Sonnet-class $3/1M)',
    turnsPerDay: 120,
    workingDaysPerMonth: 22,
    inputPricePerMillionUsd: 3.0,
  },
  {
    profile: 'Autonomous Agentic Loop (300 turns/day, Sonnet-class $3/1M)',
    turnsPerDay: 300,
    workingDaysPerMonth: 22,
    inputPricePerMillionUsd: 3.0,
  },
  {
    profile: 'Frontier Reasoning (120 turns/day, Opus-class $15/1M)',
    turnsPerDay: 120,
    workingDaysPerMonth: 22,
    inputPricePerMillionUsd: 15.0,
  },
];

function roundUsd(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Estimates monthly token consumption and USD input cost across usage profiles.
 */
export function estimateMonthlyCosts(
  baselineTokensPerTurn: number,
  sieveTokensPerTurn: number,
  profiles: UsageProfile[] = DEFAULT_USAGE_PROFILES,
): CostProfileEstimate[] {
  const safeBaseline = Math.max(0, baselineTokensPerTurn);
  const safeSieve = Math.max(0, sieveTokensPerTurn);

  return profiles.map((p) => {
    const monthlyTurns = p.turnsPerDay * p.workingDaysPerMonth;
    const baselineMonthlyTokens = safeBaseline * monthlyTurns;
    const sieveMonthlyTokens = safeSieve * monthlyTurns;
    const savedMonthlyTokens = Math.max(
      0,
      baselineMonthlyTokens - sieveMonthlyTokens,
    );

    const baselineMonthlyUsd =
      (baselineMonthlyTokens / 1_000_000) * p.inputPricePerMillionUsd;
    const sieveMonthlyUsd =
      (sieveMonthlyTokens / 1_000_000) * p.inputPricePerMillionUsd;
    const savedMonthlyUsd = Math.max(0, baselineMonthlyUsd - sieveMonthlyUsd);

    return {
      profile: p.profile,
      turnsPerDay: p.turnsPerDay,
      workingDaysPerMonth: p.workingDaysPerMonth,
      inputPricePerMillionUsd: p.inputPricePerMillionUsd,
      baselineMonthlyTokens,
      sieveMonthlyTokens,
      savedMonthlyTokens,
      baselineMonthlyUsd: roundUsd(baselineMonthlyUsd),
      sieveMonthlyUsd: roundUsd(sieveMonthlyUsd),
      savedMonthlyUsd: roundUsd(savedMonthlyUsd),
    };
  });
}
