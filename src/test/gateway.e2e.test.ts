import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { syncCatalog } from '../gateway/server.js';
import { McpStdioClient } from '../protocol/client.js';
import type { McpToolCallResult, SieveConfig } from '../types.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const cliPath = path.resolve(testDir, '..', 'cli.js');
const mockServerPath = path.resolve(testDir, '..', 'benchmark', 'mock-server.js');

function extractText(res: McpToolCallResult): string {
  const first = res.content[0];
  if (first && first.type === 'text' && typeof first.text === 'string') {
    return first.text;
  }
  return '';
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('McpSieveGateway real stdio E2E integration', () => {
  it('supports paginated tools/list (nextCursor) against real mock-server.js', async () => {
    const client = new McpStdioClient('github-paged', {
      command: process.execPath,
      args: [mockServerPath, '--profile', 'github', '--page-size', '4'],
    });
    try {
      const tools = await client.listTools();
      assert.equal(tools.length, 15);
      assert.equal(tools[0]?.name, 'list_issues');
      assert.equal(tools[14]?.name, 'delete_repository');
    } finally {
      await client.close();
    }
  });

  it('exposes 3 meta-tools, searches, describes, lazily calls, scrubs secrets, caps outputs, blocks denied tools, and reaps idle children', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-sieve-e2e-'));
    const spillDir = path.join(tempDir, 'spills');
    const cachePath = path.join(tempDir, '.mcp-sieve-cache', 'catalog.json');
    const configPath = path.join(tempDir, 'mcp-sieve.json');

    const config: SieveConfig = {
      version: 1,
      cachePath,
      idleTimeoutSec: 0.25,
      policy: {
        deny: ['github:delete_*', 'postgres:drop_*'],
        redactSecrets: true,
        maxOutputKb: 4,
        spillDir,
      },
      servers: {
        github: {
          command: process.execPath,
          args: [mockServerPath, '--profile', 'github'],
        },
        postgres: {
          command: process.execPath,
          args: [mockServerPath, '--profile', 'postgres'],
        },
        cloud: {
          command: process.execPath,
          args: [mockServerPath, '--profile', 'cloud'],
        },
      },
    };

    fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
    await syncCatalog(config, { cwd: tempDir, save: true });

    const stderrLines: string[] = [];
    const gateway = new McpStdioClient(
      'mcp-sieve-e2e',
      {
        command: process.execPath,
        args: [cliPath, 'serve', '--config', configPath],
        cwd: tempDir,
      },
      {
        protocolVersion: '2025-06-18',
        onStderr: (line) => stderrLines.push(line),
      },
    );

    try {
      // 1. initialize & protocol version negotiation + ping
      await gateway.connect();
      assert.equal(gateway.negotiatedProtocolVersion, '2025-06-18');
      await gateway.ping();

      // 2. tools/list returns EXACTLY 3 meta-tools by default
      const listedTools = await gateway.listTools();
      assert.deepEqual(
        listedTools.map((t) => t.name),
        ['sieve_search', 'sieve_describe', 'sieve_call'],
      );

      // 3. sieve_search finds tools and excludes denied tools
      const searchRes = await gateway.callTool('sieve_search', {
        query: 'pull request',
        limit: 5,
      });
      const searchJson = JSON.parse(extractText(searchRes)) as {
        totalCatalogTools: number;
        matches: Array<{ tool: string }>;
      };
      assert.equal(searchJson.totalCatalogTools, 45);
      assert.ok(
        searchJson.matches.some((m) => m.tool === 'github:create_pull_request'),
      );

      const deleteSearch = await gateway.callTool('sieve_search', {
        query: 'delete_repository',
        server: 'github',
      });
      const deleteSearchJson = JSON.parse(extractText(deleteSearch)) as {
        matches: Array<{ tool: string }>;
      };
      assert.equal(
        deleteSearchJson.matches.some(
          (m) => m.tool === 'github:delete_repository',
        ),
        false,
      );

      // 4. sieve_describe returns full inputSchema
      const descRes = await gateway.callTool('sieve_describe', {
        tool: 'github:get_issue',
      });
      const descJson = JSON.parse(extractText(descRes)) as {
        tool: string;
        inputSchema: { required?: string[] };
      };
      assert.equal(descJson.tool, 'github:get_issue');
      assert.deepEqual(descJson.inputSchema.required, [
        'owner',
        'repo',
        'issue_number',
      ]);

      // 5. sieve_call lazily spawns downstream server and keeps it warm across consecutive calls
      const call1 = await gateway.callTool('sieve_call', {
        tool: 'github:get_issue',
        arguments: { owner: 'acme', repo: 'sdk', issue_number: 7 },
      });
      assert.notEqual(call1.isError, true);
      const call1Data = JSON.parse(extractText(call1)) as {
        ok: boolean;
        pid: number;
        arguments: { issue_number: number };
      };
      assert.equal(call1Data.ok, true);
      assert.equal(call1Data.arguments.issue_number, 7);
      assert.ok(call1Data.pid > 0);
      assert.equal(isProcessAlive(call1Data.pid), true);

      const call2 = await gateway.callTool('sieve_call', {
        tool: 'github:get_issue',
        arguments: { owner: 'acme', repo: 'sdk', issue_number: 8 },
      });
      const call2Data = JSON.parse(extractText(call2)) as { pid: number };
      assert.equal(
        call2Data.pid,
        call1Data.pid,
        'Warm downstream process PID should be reused',
      );

      // 6. Policy deny blocks forbidden call immediately
      const blockedRes = await gateway.callTool('sieve_call', {
        tool: 'github:delete_repository',
        arguments: {
          owner: 'acme',
          repo: 'sdk',
          confirmRepoFullName: 'acme/sdk',
        },
      });
      assert.equal(blockedRes.isError, true);
      assert.match(extractText(blockedRes), /POLICY BLOCKED/);

      // 7. Secret scrubbing redacts credentials returned by downstream server
      const secretRes = await gateway.callTool('sieve_call', {
        tool: 'cloud:get_service_credentials',
        arguments: {
          serviceName: 'billing-worker',
          includeRawTestFixture: true,
        },
      });
      const secretText = extractText(secretRes);
      const syntheticAwsKey = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
      assert.ok(!secretText.includes(syntheticAwsKey));
      assert.ok(!secretText.includes('ghp_'));
      assert.ok(!secretText.includes('sk_live_'));
      assert.ok(!secretText.includes('sk-ant-'));
      assert.ok(secretText.includes('[REDACTED:AWS_ACCESS_KEY]'));
      assert.ok(secretText.includes('[REDACTED:GITHUB_TOKEN]'));
      assert.ok(secretText.includes('[REDACTED:STRIPE_KEY]'));
      assert.ok(secretText.includes('[REDACTED:ANTHROPIC_KEY]'));

      // 8. Oversized output caps at 4KB and spills full payload to file
      const bigRes = await gateway.callTool('sieve_call', {
        tool: 'postgres:export_table_dump',
        arguments: { table: 'events', oversizeKb: 24 },
      });
      const bigText = extractText(bigRes);
      assert.ok(bigText.includes('[OUTPUT CAPPED BY MCP-SIEVE]'));
      const pathMatch = bigText.match(/Full output saved to:\s*(.+)$/m);
      assert.ok(pathMatch?.[1], 'Expected spill file path in capped response');
      const spilledFilePath = pathMatch[1].trim();
      assert.equal(fs.existsSync(spilledFilePath), true);
      const spilledSize = fs.statSync(spilledFilePath).size;
      assert.ok(
        spilledSize >= 24 * 1024,
        `Expected spilled file >= 24KB, got ${spilledSize}`,
      );

      // 9. Idle timeout reaping: wait past idleTimeoutSec (250ms) and confirm child OS PID was terminated
      const firstGithubPid = call1Data.pid;
      let reaped = false;
      for (let attempt = 0; attempt < 15; attempt += 1) {
        await sleep(100);
        if (!isProcessAlive(firstGithubPid)) {
          reaped = true;
          break;
        }
      }
      assert.equal(
        reaped,
        true,
        `Expected idle downstream server PID ${firstGithubPid} to be reaped`,
      );

      // Subsequent call transparently respawns a fresh downstream server PID
      const callAfterReap = await gateway.callTool('sieve_call', {
        tool: 'github:get_issue',
        arguments: { owner: 'acme', repo: 'sdk', issue_number: 99 },
      });
      const afterReapData = JSON.parse(extractText(callAfterReap)) as {
        ok: boolean;
        pid: number;
      };
      assert.equal(afterReapData.ok, true);
      assert.notEqual(afterReapData.pid, firstGithubPid);
    } finally {
      await gateway.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('supports pinned passthrough tools and live catalog discovery without pre-existing cache', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-sieve-pin-'));
    const configPath = path.join(tempDir, 'mcp-sieve.json');

    const config: SieveConfig = {
      version: 1,
      pin: ['github:get_issue'],
      policy: {
        readOnly: true,
      },
      servers: {
        github: {
          command: process.execPath,
          args: [mockServerPath, '--profile', 'github'],
        },
      },
    };
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');

    const gateway = new McpStdioClient('mcp-sieve-pin', {
      command: process.execPath,
      args: [cliPath, 'serve', '--config', configPath],
      cwd: tempDir,
    });

    try {
      const tools = await gateway.listTools();
      assert.deepEqual(
        tools.map((t) => t.name),
        ['sieve_search', 'sieve_describe', 'sieve_call', 'github__get_issue'],
      );

      // Direct passthrough call to pinned tool
      const pinnedRes = await gateway.callTool('github__get_issue', {
        owner: 'acme',
        repo: 'web',
        issue_number: 12,
      });
      const pinnedData = JSON.parse(extractText(pinnedRes)) as {
        ok: boolean;
        tool: string;
      };
      assert.equal(pinnedData.ok, true);
      assert.equal(pinnedData.tool, 'get_issue');

      // Mutating tool blocked by readOnly mode
      const mutatingBlocked = await gateway.callTool('sieve_call', {
        tool: 'github:create_issue',
        arguments: { owner: 'acme', repo: 'web', title: 'Should block' },
      });
      assert.equal(mutatingBlocked.isError, true);
      assert.match(extractText(mutatingBlocked), /readOnly policy/);
    } finally {
      await gateway.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
