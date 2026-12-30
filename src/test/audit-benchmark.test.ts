import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import {
  formatAuditMarkdown,
  formatAuditTerminal,
  runAudit,
} from '../audit/audit.js';
import { renderAuditHtml } from '../audit/html.js';
import {
  formatBenchmarkMarkdown,
  renderBenchmarkSvg,
  runBenchmark,
} from '../benchmark/benchmark.js';
import { resolveSkillInstallDestination, runCli } from '../cli.js';

describe('audit report, interactive HTML, live benchmark, SVG, and skill installer', () => {
  it('audits the built-in 8-server 120-tool demo stack and renders terminal, Markdown, and zero-CDN HTML', async () => {
    const report = await runAudit({ demo: true });
    assert.equal(report.serverCount, 8);
    assert.equal(report.toolCount, 120);
    assert.ok(
      report.baselineSchemaTokens > 30_000,
      `Expected >30k baseline tokens, got ${report.baselineSchemaTokens}`,
    );
    assert.ok(
      report.sieveSchemaTokens < 600,
      `Expected <600 sieve meta-tool tokens, got ${report.sieveSchemaTokens}`,
    );
    assert.ok(
      report.reductionPercent > 98,
      `Expected >98% reduction, got ${report.reductionPercent}%`,
    );
    assert.equal(report.heaviestTools.length, 10);

    // NO_COLOR compliance
    const prevNoColor = process.env['NO_COLOR'];
    process.env['NO_COLOR'] = '1';
    try {
      const termNoColor = formatAuditTerminal(report);
      assert.equal(
        termNoColor.includes('\x1b['),
        false,
        'Terminal output must contain zero ANSI escape codes when NO_COLOR is set',
      );
      assert.ok(termNoColor.includes('MCP-SIEVE TOKEN BUDGET AUDIT'));
    } finally {
      if (prevNoColor === undefined) {
        delete process.env['NO_COLOR'];
      } else {
        process.env['NO_COLOR'] = prevNoColor;
      }
    }

    const md = formatAuditMarkdown(report);
    assert.ok(md.includes('## Per-Server Breakdown'));
    assert.ok(md.includes('`github`'));

    const html = renderAuditHtml(report);
    assert.ok(html.startsWith('<!DOCTYPE html>'));
    assert.ok(html.includes('turnsSlider'));
    assert.ok(html.includes('toolSearch'));
    assert.ok(html.includes('serverFilter'));
    // Guarantee zero external CDN URLs
    assert.equal(/https?:\/\//i.test(html), false);
  });

  it('executes real stdio benchmark across 8 servers and renders valid 860x360 dark-theme SVG', async () => {
    const bench = await runBenchmark({
      searchIterations: 12,
      warmCallIterations: 10,
    });

    assert.equal(bench.serverCount, 8);
    assert.equal(bench.toolCount, 120);
    assert.ok(bench.baselineSchemaTokens > 30_000);
    assert.ok(bench.sieveSchemaTokens < 600);
    assert.ok(bench.tokenReductionPercent > 98);
    assert.ok(bench.byteReductionPercent > 98);
    assert.ok(bench.directStartupMs > 0);
    assert.ok(bench.sieveLazyStartupMs > 0);
    assert.ok(bench.searchP50Ms >= 0);
    assert.ok(bench.callE2eWarmP50Ms >= 0);
    assert.equal(bench.downstreamSpawnedBeforeCall, 0);
    assert.equal(bench.downstreamSpawnedAfterSingleCall, 1);

    const md = formatBenchmarkMarkdown(bench);
    assert.ok(md.includes('Live Stdio Benchmark Results'));

    const svg = renderBenchmarkSvg(bench);
    assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'));
    assert.ok(svg.includes('viewBox="0 0 860 360"'));
    assert.ok(svg.includes('width="860" height="360"'));
    assert.ok(svg.endsWith('</svg>'));
    const svgWithoutXmlns = svg.replace(
      'xmlns="http://www.w3.org/2000/svg"',
      '',
    );
    assert.equal(/https?:\/\//i.test(svgWithoutXmlns), false);
  });

  it('installs bundled SKILL.md cleanly for claude, codex, antigravity, and cursor', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-sieve-skill-'));
    try {
      for (const target of ['claude', 'codex', 'antigravity', 'cursor']) {
        await runCli(['skill', '--install', target, '--dir', tempDir]);
        const expectedPath = resolveSkillInstallDestination(target, {
          baseDir: tempDir,
        });
        assert.equal(fs.existsSync(expectedPath), true);
        const content = fs.readFileSync(expectedPath, 'utf8');
        assert.match(content, /^---\nname: mcp-sieve\n/);
        assert.ok(content.includes('sieve_search'));
        assert.ok(content.includes('sieve_describe'));
        assert.ok(content.includes('sieve_call'));
      }
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
