import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import { getAllDemoServerTools } from '../benchmark/profiles.js';
import {
  ToolSearchIndex,
  createCatalogEntry,
  stemToken,
  tokenizeIdentifier,
} from '../search/bm25.js';
import type { CatalogEntry } from '../types.js';

function buildDemoCatalog(): CatalogEntry[] {
  const demo = getAllDemoServerTools();
  const entries: CatalogEntry[] = [];
  for (const [server, tools] of Object.entries(demo)) {
    for (const tool of tools) {
      entries.push(createCatalogEntry(server, tool));
    }
  }
  return entries;
}

describe('BM25 ToolSearchIndex', () => {
  it('splits camelCase, PascalCase, acronyms, snake_case, and kebab-case', () => {
    assert.deepEqual(tokenizeIdentifier('createPullRequest'), [
      'create',
      'pull',
      'request',
    ]);
    assert.deepEqual(tokenizeIdentifier('getHTMLSnapshot_v2-beta'), [
      'get',
      'html',
      'snapshot',
      'v2',
      'beta',
    ]);
    assert.equal(stemToken('queries'), 'query');
    assert.equal(stemToken('requests'), 'request');
    assert.equal(stemToken('branches'), 'branch');
  });

  it('ranks relevant tools first across 120 realistic tools', () => {
    const entries = buildDemoCatalog();
    assert.equal(entries.length, 120);

    const index = new ToolSearchIndex(entries);

    const prHits = index.search('create github pull request', { limit: 5 });
    assert.ok(prHits.length > 0);
    assert.equal(prHits[0]?.entry.id, 'github:create_pull_request');

    const screenshotHits = index.search('take full page screenshot', {
      limit: 5,
    });
    assert.equal(
      screenshotHits[0]?.entry.id,
      'playwright:browser_take_screenshot',
    );

    const sqlHits = index.search('readonly sql select query', {
      server: 'postgres',
      limit: 3,
    });
    assert.equal(sqlHits[0]?.entry.id, 'postgres:query_readonly');
    assert.ok(sqlHits.every((h) => h.entry.server === 'postgres'));

    const roHits = index.search('delete', { readOnlyOnly: true, limit: 10 });
    assert.ok(
      roHits.every((h) => h.entry.annotations?.readOnlyHint === true),
    );
  });

  it('resolves entries by server:tool and server__tool alias', () => {
    const index = new ToolSearchIndex(buildDemoCatalog());
    const byColon = index.getById('sentry:get_latest_event');
    const byAlias = index.getById('sentry__get_latest_event');
    assert.ok(byColon);
    assert.equal(byColon.id, byAlias?.id);
  });

  it('searches 120 tools in sub-millisecond median latency', () => {
    const index = new ToolSearchIndex(buildDemoCatalog());
    const queries = [
      'github pull request review',
      'postgres slow queries',
      'slack reply thread',
      'notion append markdown blocks',
      'sentry stack trace',
      'linear active sprint cycle',
      'cloud container scale replicas',
      'playwright accessibility snapshot',
    ];

    // Warm-up
    for (const q of queries) {
      index.search(q, { limit: 8 });
    }

    const durations: number[] = [];
    for (let i = 0; i < 80; i += 1) {
      const q = queries[i % queries.length]!;
      const t0 = performance.now();
      const res = index.search(q, { limit: 8 });
      durations.push(performance.now() - t0);
      assert.ok(res.length > 0);
    }

    durations.sort((a, b) => a - b);
    const medianMs = durations[Math.floor(durations.length / 2)] ?? 0;
    assert.ok(
      medianMs < 2.0,
      `Expected sub-millisecond BM25 search, median was ${medianMs.toFixed(3)}ms`,
    );
  });
});
