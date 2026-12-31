import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import {
  capToolResult,
  evaluateToolPolicy,
  matchGlob,
  redactSecrets,
  redactToolResult,
} from '../policy/guard.js';

describe('policy firewall, secret scrubber, and output capper', () => {
  it('matches wildcard * and ? glob patterns case-insensitively', () => {
    assert.equal(matchGlob('*delete*', 'delete_repository'), true);
    assert.equal(matchGlob('*delete*', 'DeleteIssue'), true);
    assert.equal(matchGlob('github:list_*', 'github:list_issues'), true);
    assert.equal(matchGlob('github:list_*', 'slack:list_channels'), false);
    assert.equal(matchGlob('get_issue?', 'get_issues'), true);
    assert.equal(matchGlob('get_issue?', 'get_issue'), false);
  });

  it('enforces global and per-server allow/deny precedence', () => {
    // Deny always overrides allow
    const denied = evaluateToolPolicy({
      server: 'postgres',
      toolName: 'drop_table',
      globalPolicy: {
        allow: ['postgres:*'],
        deny: ['*:drop_*', '*delete*'],
      },
    });
    assert.equal(denied.allowed, false);
    assert.match(denied.reason ?? '', /deny policy/);

    // Server-level deny
    const srvDenied = evaluateToolPolicy({
      server: 'github',
      toolName: 'merge_pull_request',
      serverPolicy: {
        deny: ['merge_*'],
      },
    });
    assert.equal(srvDenied.allowed, false);

    // Allowlist blocks non-matching tools
    const notInAllow = evaluateToolPolicy({
      server: 'slack',
      toolName: 'post_message',
      globalPolicy: {
        allow: ['github:*', 'postgres:query_*'],
      },
    });
    assert.equal(notInAllow.allowed, false);

    const inAllow = evaluateToolPolicy({
      server: 'postgres',
      toolName: 'query_readonly',
      globalPolicy: {
        allow: ['github:*', 'postgres:query_*'],
      },
    });
    assert.equal(inAllow.allowed, true);
  });

  it('enforces readOnly mode while honoring readOnlyHint and explicit allow', () => {
    // Mutating verb blocked in readOnly mode
    const blockedMutate = evaluateToolPolicy({
      server: 'github',
      toolName: 'createPullRequest',
      globalPolicy: { readOnly: true },
    });
    assert.equal(blockedMutate.allowed, false);

    // Non-mutating read tool allowed
    const allowedRead = evaluateToolPolicy({
      server: 'github',
      toolName: 'list_issues',
      globalPolicy: { readOnly: true },
    });
    assert.equal(allowedRead.allowed, true);

    // Tool with mutating-sounding verb ("run_diagnostics") allowed if readOnlyHint === true
    const allowedByHint = evaluateToolPolicy({
      server: 'cloud',
      toolName: 'run_diagnostics',
      annotations: { readOnlyHint: true },
      globalPolicy: { readOnly: true },
    });
    assert.equal(allowedByHint.allowed, true);

    // Mutating tool allowed when explicitly allowlisted
    const allowedExplicit = evaluateToolPolicy({
      server: 'slack',
      toolName: 'post_message',
      globalPolicy: { readOnly: true },
      serverPolicy: { allow: ['post_message'] },
    });
    assert.equal(allowedExplicit.allowed, true);
  });

  it('redacts AWS, OpenAI, Anthropic, GitHub, Stripe, Slack, Bearer, PEM, and password/api_key secrets', () => {
    const aws = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
    const openai = ['sk-proj-', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4'].join('');
    const anthropic = ['sk-ant-api03-', 'Z9y8X7w6V5u4T3s2R1q0P9o8'].join('');
    const ghp = ['ghp_', 'k'.repeat(36)].join('');
    const gho = ['gho_', 'm'.repeat(36)].join('');
    const ghPat = ['github_pat_', 'n'.repeat(30)].join('');
    const stripe = ['sk', 'live', 'q'.repeat(24)].join('_');
    const slackBot = ['xoxb', '123456789012', 'abcdefghijklmno'].join('-');
    const slackUser = ['xoxp', '987654321098', 'zyxwvutsrqponml'].join('-');
    const bearer = 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload123456';
    const pem = [
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIEowIBAAKCAQEA0testKeyMaterialLine1234567890',
      '-----END RSA PRIVATE KEY-----',
    ].join('\n');
    const kvAssign = 'password=UltraSecretPass123! and api_key="my_live_key_998877"';

    const raw = [
      aws,
      openai,
      anthropic,
      ghp,
      gho,
      ghPat,
      stripe,
      slackBot,
      slackUser,
      bearer,
      pem,
      kvAssign,
    ].join('\n');

    const scrubbed = redactSecrets(raw);
    assert.ok(
      scrubbed.redactions >= 13,
      `Expected >= 13 redactions, got ${scrubbed.redactions}`,
    );

    assert.ok(!scrubbed.text.includes(aws));
    assert.ok(!scrubbed.text.includes(openai));
    assert.ok(!scrubbed.text.includes(anthropic));
    assert.ok(!scrubbed.text.includes(ghp));
    assert.ok(!scrubbed.text.includes(gho));
    assert.ok(!scrubbed.text.includes(ghPat));
    assert.ok(!scrubbed.text.includes(stripe));
    assert.ok(!scrubbed.text.includes(slackBot));
    assert.ok(!scrubbed.text.includes(slackUser));
    assert.ok(!scrubbed.text.includes('payload123456'));
    assert.ok(!scrubbed.text.includes('MIIEowIBAAKCAQEA'));
    assert.ok(!scrubbed.text.includes('UltraSecretPass123!'));
    assert.ok(!scrubbed.text.includes('my_live_key_998877'));

    assert.ok(scrubbed.text.includes('[REDACTED:AWS_ACCESS_KEY]'));
    assert.ok(scrubbed.text.includes('[REDACTED:OPENAI_KEY]'));
    assert.ok(scrubbed.text.includes('[REDACTED:ANTHROPIC_KEY]'));
    assert.ok(scrubbed.text.includes('[REDACTED:GITHUB_TOKEN]'));
    assert.ok(scrubbed.text.includes('[REDACTED:STRIPE_KEY]'));
    assert.ok(scrubbed.text.includes('[REDACTED:SLACK_TOKEN]'));
    assert.ok(scrubbed.text.includes('[REDACTED:BEARER_TOKEN]'));
    assert.ok(scrubbed.text.includes('[REDACTED:PRIVATE_KEY]'));
    assert.ok(scrubbed.text.includes('[REDACTED:SECRET]'));

    const toolRes = redactToolResult({
      content: [{ type: 'text', text: `token=${ghp}` }],
    });
    assert.equal(toolRes.redactions, 1);
    assert.ok(!JSON.stringify(toolRes.result).includes(ghp));
  });

  it('redacts GCP, Azure, Supabase, Linear, Twilio, and Datadog secrets', () => {
    const hex32 = '0123456789abcdef'.repeat(2);
    const hex40 = 'a1b2c3d4e5'.repeat(4);
    const gcpApiKey = ['AIza', 'xY9_-'.repeat(7)].join('');
    const azureKey = 'z'.repeat(86) + '==';
    const supabaseSecret = ['sb_secret_', 's'.repeat(32)].join('');
    const supabasePat = ['sbp_', hex40].join('');
    const serviceRoleJwt = [
      'eyJ',
      'a'.repeat(20),
      '.',
      'b'.repeat(20),
      '.',
      'c'.repeat(20),
    ].join('');
    const linearKey = ['lin_api_', 'x'.repeat(40)].join('');
    const twilioAccountSid = ['AC', hex32].join('');
    const twilioApiKeySid = ['SK', 'fedcba9876543210'.repeat(2)].join('');

    const cases: Array<[string, string, string]> = [
      // [input, expected label, secret that must not survive]
      [`key: ${gcpApiKey}`, '[REDACTED:GCP_API_KEY]', gcpApiKey],
      [
        `"private_key_id": "${hex40}"`,
        '[REDACTED:GCP_PRIVATE_KEY_ID]',
        hex40,
      ],
      [
        `DefaultEndpointsProtocol=https;AccountName=demo;AccountKey=${azureKey};EndpointSuffix=core.windows.net`,
        '[REDACTED:AZURE_STORAGE_KEY]',
        azureKey,
      ],
      [supabaseSecret, '[REDACTED:SUPABASE_SECRET_KEY]', supabaseSecret],
      [supabasePat, '[REDACTED:SUPABASE_SECRET_KEY]', supabasePat],
      [
        `SUPABASE_SERVICE_ROLE_KEY=${serviceRoleJwt}`,
        '[REDACTED:SUPABASE_SECRET_KEY]',
        serviceRoleJwt,
      ],
      [linearKey, '[REDACTED:LINEAR_API_KEY]', linearKey],
      [twilioAccountSid, '[REDACTED:TWILIO_SID]', twilioAccountSid],
      [twilioApiKeySid, '[REDACTED:TWILIO_SID]', twilioApiKeySid],
      [
        `TWILIO_AUTH_TOKEN=${hex32}`,
        '[REDACTED:TWILIO_AUTH_TOKEN]',
        hex32,
      ],
      [`DD_API_KEY=${hex32}`, '[REDACTED:DATADOG_KEY]', hex32],
      [`DD_APP_KEY=${hex40}`, '[REDACTED:DATADOG_KEY]', hex40],
      [`DD-API-KEY: ${hex32}`, '[REDACTED:DATADOG_KEY]', hex32],
    ];

    for (const [input, label, secret] of cases) {
      const scrubbed = redactSecrets(input);
      assert.equal(scrubbed.redactions, 1, `input: ${input}`);
      assert.ok(scrubbed.text.includes(label), `input: ${input}`);
      assert.ok(!scrubbed.text.includes(secret), `input: ${input}`);
    }

    // Contextual rules keep the key name so output stays readable.
    assert.ok(
      redactSecrets(`"private_key_id": "${hex40}"`).text.includes(
        '"private_key_id": "[REDACTED:GCP_PRIVATE_KEY_ID]"',
      ),
    );
    assert.ok(
      redactSecrets(`DD_API_KEY=${hex32}`).text.startsWith('DD_API_KEY='),
    );
  });

  it('does not redact lookalikes of GCP, Azure, Supabase, Linear, Twilio, or Datadog secrets', () => {
    const hex32 = '0123456789abcdef'.repeat(2);
    const hex40 = 'a1b2c3d4e5'.repeat(4);
    const nonMatching = [
      // GCP API key prefix with the wrong length either way.
      ['AIza', 'x'.repeat(34)].join(''),
      ['AIza', 'x'.repeat(36)].join(''),
      // Bare hex digests / git SHAs are not private_key_ids or Datadog keys.
      hex40,
      hex32,
      `"private_key_id": "${'a'.repeat(39)}"`,
      // Azure connection string with a too-short AccountKey value.
      `AccountName=demo;AccountKey=${'z'.repeat(20)}==`,
      // Supabase publishable keys are public; short sb_secret_ is not a key.
      ['sb_publishable_', 'p'.repeat(32)].join(''),
      ['sb_secret_', 's'.repeat(10)].join(''),
      ['sbp_', 'a'.repeat(39)].join(''),
      // Linear prefix with the wrong length either way.
      ['lin_api_', 'x'.repeat(39)].join(''),
      ['lin_api_', 'x'.repeat(41)].join(''),
      // Twilio SID shapes with wrong length or non-hex characters.
      ['AC', 'a'.repeat(31)].join(''),
      ['AC', 'g'.repeat(32)].join(''),
      `TWILIO_AUTH_TOKEN=${'a'.repeat(31)}`,
      // Datadog assignments with wrong-length or non-hex values.
      `DD_API_KEY=${'a'.repeat(31)}`,
      `DD_API_KEY=${'g'.repeat(32)}`,
      // Plain prose mentioning the providers and prefixes.
      'Set AIza, lin_api_, AccountKey, and DD_API_KEY in your config.',
    ];

    for (const input of nonMatching) {
      const scrubbed = redactSecrets(input);
      assert.equal(scrubbed.redactions, 0, `input: ${input}`);
      assert.equal(scrubbed.text, input);
    }
  });

  it('caps oversized tool outputs and spills full content to file', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-sieve-cap-'));
    try {
      const small = capToolResult(
        { content: [{ type: 'text', text: 'short output' }] },
        2,
        tempDir,
      );
      assert.equal(small.spilled, false);
      assert.equal(small.spillPath, undefined);

      const largePayload = JSON.stringify({
        records: Array.from({ length: 400 }, (_, i) => ({
          id: i,
          detail: `record-payload-${'x'.repeat(80)}`,
        })),
      });

      const capped = capToolResult(
        { content: [{ type: 'text', text: largePayload }] },
        4, // 4 KB cap
        tempDir,
      );

      assert.equal(capped.spilled, true);
      assert.ok(capped.spillPath);
      assert.ok(fs.existsSync(capped.spillPath));
      assert.equal(fs.readFileSync(capped.spillPath, 'utf8'), largePayload);
      assert.equal(capped.originalBytes, Buffer.byteLength(largePayload, 'utf8'));
      assert.ok(capped.previewBytes <= 4 * 1024 + 128);

      const firstBlock = capped.result.content[0];
      const previewText =
        typeof firstBlock?.text === 'string' ? firstBlock.text : '';
      assert.ok(previewText.includes('[OUTPUT CAPPED BY MCP-SIEVE]'));
      assert.ok(previewText.includes(capped.spillPath));
      assert.ok(previewText.includes(String(capped.originalBytes)));
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
