import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  estimateJsonTokens,
  estimateMonthlyCosts,
  estimateTokens,
  estimateToolTokens,
  measureToolSchema,
} from '../tokens.js';
import type { McpTool } from '../types.js';

describe('tokens estimator', () => {
  it('returns 0 for empty string and undefined JSON', () => {
    assert.equal(estimateTokens(''), 0);
    assert.equal(estimateJsonTokens(undefined), 0);
  });

  it('estimates prose, identifiers, and UTF-8 text accurately', () => {
    const simple = estimateTokens('Hello, world!');
    assert.ok(simple >= 3 && simple <= 6, `unexpected token count: ${simple}`);

    const camel = estimateTokens('createPullRequestReviewComment');
    assert.ok(camel >= 4 && camel <= 8, `unexpected camelCase count: ${camel}`);

    const unicode = estimateTokens('データベースのスキーマ検索');
    assert.ok(unicode >= 8, `expected multi-byte tokens >= 8, got ${unicode}`);
  });

  it('measures MCP tool schema bytes and tokens deterministically', () => {
    const tool: McpTool = {
      name: 'get_issue',
      description: 'Fetch details for a repository issue by numeric ID.',
      inputSchema: {
        type: 'object',
        properties: {
          owner: { type: 'string', description: 'Organization handle' },
          repo: { type: 'string', description: 'Repository slug' },
          issue_number: { type: 'integer', description: 'Issue number' },
        },
        required: ['owner', 'repo', 'issue_number'],
      },
      annotations: {
        readOnlyHint: true,
      },
    };

    const measured = measureToolSchema(tool);
    assert.ok(measured.bytes > 250);
    assert.equal(measured.tokens, estimateToolTokens(tool));
    assert.ok(
      measured.tokens > 50 && measured.tokens < 160,
      `unexpected schema tokens: ${measured.tokens}`,
    );
  });

  it('computes monthly token and USD savings across agent profiles', () => {
    const estimates = estimateMonthlyCosts(50_000, 400);
    assert.equal(estimates.length, 4);

    const daily = estimates.find((e) => e.turnsPerDay === 120 && e.inputPricePerMillionUsd === 3.0);
    assert.ok(daily);
    assert.equal(daily.baselineMonthlyTokens, 50_000 * 120 * 22);
    assert.equal(daily.sieveMonthlyTokens, 400 * 120 * 22);
    assert.equal(
      daily.savedMonthlyTokens,
      daily.baselineMonthlyTokens - daily.sieveMonthlyTokens,
    );
    assert.ok(daily.savedMonthlyUsd > 380);
    assert.ok(daily.sieveMonthlyUsd < 5);
  });
});
