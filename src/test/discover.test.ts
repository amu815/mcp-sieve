import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import {
  discoverMcpServers,
  formatSetupSnippets,
  generateInitConfig,
  loadSieveConfig,
  parseCodexTomlMcpServers,
} from '../config/discover.js';

describe('MCP config discovery, Codex TOML parser, and secret-masking init', () => {
  it('parses OpenAI Codex config.toml [mcp_servers.<name>] sections accurately', () => {
    const fakeKey = ['ghp_', 'v'.repeat(36)].join('');
    const toml = `
# Global Codex configuration
model = "gpt-5-codex"

[mcp_servers.github]
command = "npx"
args = [
  "-y",
  "@modelcontextprotocol/server-github" # inline comment
]

[mcp_servers.github.env]
GITHUB_PERSONAL_ACCESS_TOKEN = "${fakeKey}"
LOG_LEVEL = "info"

[mcp_servers."postgres-prod"]
command = 'uvx'
args = ['mcp-server-postgres', 'postgresql://readonly@localhost:5432/app']
env = { PGSSLMODE = "require", DB_PASSWORD = "hardcoded_db_secret_val" }
enabled = true

[mcp_servers.mcp-sieve]
command = "npx"
args = ["-y", "mcp-sieve", "serve"]
`;

    const parsed = parseCodexTomlMcpServers(toml);
    // Self-referential mcp-sieve entry must be excluded automatically
    assert.equal('mcp-sieve' in parsed, false);

    assert.ok(parsed['github']);
    assert.equal(parsed['github']?.command, 'npx');
    assert.deepEqual(parsed['github']?.args, [
      '-y',
      '@modelcontextprotocol/server-github',
    ]);
    assert.equal(
      parsed['github']?.env?.['GITHUB_PERSONAL_ACCESS_TOKEN'],
      fakeKey,
    );
    assert.equal(parsed['github']?.env?.['LOG_LEVEL'], 'info');

    assert.ok(parsed['postgres-prod']);
    assert.equal(parsed['postgres-prod']?.command, 'uvx');
    assert.equal(parsed['postgres-prod']?.env?.['PGSSLMODE'], 'require');
    assert.equal(
      parsed['postgres-prod']?.env?.['DB_PASSWORD'],
      'hardcoded_db_secret_val',
    );
  });

  it('discovers servers across Claude, Cursor, Gemini/Antigravity, and Codex with local precedence', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-sieve-disc-'));
    const fakeHome = path.join(root, 'home');
    const fakeProject = path.join(root, 'project');

    try {
      fs.mkdirSync(path.join(fakeHome, '.codex'), { recursive: true });
      fs.mkdirSync(path.join(fakeHome, '.gemini'), { recursive: true });
      fs.mkdirSync(path.join(fakeProject, '.cursor'), { recursive: true });

      fs.writeFileSync(
        path.join(fakeHome, '.codex', 'config.toml'),
        `
[mcp_servers.linear]
command = "npx"
args = ["-y", "@linear/mcp"]
`,
        'utf8',
      );

      fs.writeFileSync(
        path.join(fakeHome, '.gemini', 'settings.json'),
        JSON.stringify({
          mcpServers: {
            sentry: {
              command: 'npx',
              args: ['-y', '@sentry/mcp-server'],
              env: {
                SENTRY_AUTH_TOKEN: 'sntrys_rawSecretTokenValue12345',
              },
            },
          },
        }),
        'utf8',
      );

      fs.writeFileSync(
        path.join(fakeHome, '.claude.json'),
        JSON.stringify({
          mcpServers: {
            github: {
              command: 'npx',
              args: ['-y', 'old-global-github'],
            },
          },
          projects: {
            [fakeProject]: {
              mcpServers: {
                notion: {
                  command: 'npx',
                  args: ['-y', '@notionhq/notion-mcp-server'],
                },
              },
            },
          },
        }),
        'utf8',
      );

      fs.writeFileSync(
        path.join(fakeProject, '.cursor', 'mcp.json'),
        JSON.stringify({
          mcpServers: {
            playwright: {
              command: 'npx',
              args: ['@playwright/mcp@latest'],
            },
          },
        }),
        'utf8',
      );

      // Project .mcp.json overrides global github server
      const stripeSecret = ['sk', 'live', 'w'.repeat(24)].join('_');
      fs.writeFileSync(
        path.join(fakeProject, '.mcp.json'),
        JSON.stringify({
          mcpServers: {
            github: {
              command: 'npx',
              args: ['-y', '@modelcontextprotocol/server-github'],
              env: {
                GITHUB_TOKEN: '${GITHUB_TOKEN}',
                STRIPE_CUSTOM_VAR: stripeSecret,
                NODE_ENV: 'production',
              },
            },
            remoteHttpOnly: {
              url: 'https://mcp.example.com/sse',
            },
          },
        }),
        'utf8',
      );

      const discovery = discoverMcpServers({
        cwd: fakeProject,
        homeDir: fakeHome,
      });

      assert.deepEqual(Object.keys(discovery.servers).sort(), [
        'github',
        'linear',
        'notion',
        'playwright',
        'sentry',
      ]);
      // Project .mcp.json won precedence over ~/.claude.json
      assert.deepEqual(discovery.servers['github']?.args, [
        '-y',
        '@modelcontextprotocol/server-github',
      ]);
      assert.ok(
        discovery.warnings.some((w) => w.includes('remoteHttpOnly')),
      );

      // Test init secret masking
      const initResult = generateInitConfig(discovery);
      const sentryEnv = initResult.config.servers['sentry']?.env;
      assert.equal(sentryEnv?.['SENTRY_AUTH_TOKEN'], '${SENTRY_AUTH_TOKEN}');

      const githubEnv = initResult.config.servers['github']?.env;
      // Already masked placeholder stays untouched
      assert.equal(githubEnv?.['GITHUB_TOKEN'], '${GITHUB_TOKEN}');
      // Detected Stripe key value masked even though key name was STRIPE_CUSTOM_VAR
      assert.equal(githubEnv?.['STRIPE_CUSTOM_VAR'], '${STRIPE_CUSTOM_VAR}');
      // Non-secret env value preserved
      assert.equal(githubEnv?.['NODE_ENV'], 'production');

      assert.equal(initResult.maskedSecrets.length, 2);

      // Verify round-trip write & loadSieveConfig
      const outConfigPath = path.join(fakeProject, 'mcp-sieve.json');
      fs.writeFileSync(
        outConfigPath,
        JSON.stringify(initResult.config, null, 2),
        'utf8',
      );
      const reloaded = loadSieveConfig(outConfigPath);
      assert.equal(Object.keys(reloaded.servers).length, 5);

      const snippets = formatSetupSnippets('./mcp-sieve.json');
      assert.ok(snippets.includes('claude mcp add mcp-sieve'));
      assert.ok(snippets.includes('[mcp_servers.mcp-sieve]'));
      assert.ok(snippets.includes('"mcpServers"'));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
