import type { AuditReport } from '../types.js';

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026');
}

function formatInt(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

/**
 * Generates a self-contained, zero-CDN dark-mode interactive HTML audit report
 * featuring KPI cards, per-server token bar chart, turns-per-day cost slider,
 * and an interactive searchable/filterable tool schema table.
 */
export function renderAuditHtml(report: AuditReport): string {
  const maxServerTokens = Math.max(
    1,
    ...report.servers.map((s) => s.schemaTokens),
  );

  const serverBarsHtml = report.servers
    .map((srv) => {
      const widthPct = Math.max(
        2,
        Math.round((srv.schemaTokens / maxServerTokens) * 100),
      );
      return `
        <div class="bar-row">
          <div class="bar-label">
            <span class="srv-name">${escapeHtml(srv.server)}</span>
            <span class="srv-meta">${srv.toolCount} tools</span>
          </div>
          <div class="bar-track">
            <div class="bar-fill" style="width: ${widthPct}%"></div>
          </div>
          <div class="bar-stats">
            <strong>${formatInt(srv.schemaTokens)} tok</strong>
            <span>${(srv.schemaBytes / 1024).toFixed(1)} KB · ${srv.sharePercent.toFixed(1)}%</span>
          </div>
        </div>`;
    })
    .join('\n');

  const serverOptionsHtml = report.servers
    .map(
      (srv) =>
        `<option value="${escapeHtml(srv.server)}">${escapeHtml(srv.server)} (${srv.toolCount})</option>`,
    )
    .join('');

  const compactToolData = report.tools.map((t, index) => ({
    rank: index + 1,
    id: t.id,
    server: t.server,
    name: t.name,
    summary: t.summary,
    requiredArgs: t.requiredArgs,
    readOnly: t.annotations?.readOnlyHint === true,
    bytes: t.schemaBytes,
    tokens: t.schemaTokens,
  }));

  const defaultDailySave =
    ((report.savedTokensPerTurn * 120 * 22) / 1_000_000) * 3.0;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>mcp-sieve Token Budget Audit</title>
  <style>
    :root {
      --bg: #090d16;
      --surface: #111827;
      --surface-2: #1a2335;
      --border: #25324a;
      --text: #f1f5f9;
      --muted: #94a3b8;
      --emerald: #10b981;
      --emerald-bg: rgba(16, 185, 129, 0.14);
      --sky: #38bdf8;
      --rose: #f43f5e;
      --amber: #f59e0b;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --sans: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 32px 20px 64px;
      background: radial-gradient(circle at top right, #132038 0%, var(--bg) 52%);
      color: var(--text);
      font-family: var(--sans);
      line-height: 1.5;
    }
    .container {
      max-width: 1120px;
      margin: 0 auto;
    }
    header {
      display: flex;
      flex-wrap: wrap;
      align-items: flex-end;
      justify-content: space-between;
      gap: 16px;
      margin-bottom: 28px;
      padding-bottom: 20px;
      border-bottom: 1px solid var(--border);
    }
    .badge {
      display: inline-block;
      padding: 3px 10px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
      letter-spacing: 0.04em;
      background: var(--emerald-bg);
      color: var(--emerald);
      border: 1px solid rgba(16, 185, 129, 0.35);
      margin-bottom: 8px;
    }
    h1 {
      margin: 0;
      font-size: 28px;
      font-weight: 700;
      letter-spacing: -0.02em;
    }
    .subtitle {
      margin: 4px 0 0;
      color: var(--muted);
      font-size: 14px;
    }
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(230px, 1fr));
      gap: 16px;
      margin-bottom: 24px;
    }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 20px;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28);
    }
    .kpi-label {
      font-size: 12px;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--muted);
      margin-bottom: 8px;
    }
    .kpi-value {
      font-size: 30px;
      font-weight: 700;
      font-family: var(--mono);
      letter-spacing: -0.02em;
    }
    .kpi-value.rose { color: var(--rose); }
    .kpi-value.emerald { color: var(--emerald); }
    .kpi-value.sky { color: var(--sky); }
    .kpi-foot {
      margin-top: 6px;
      font-size: 13px;
      color: var(--muted);
    }
    .two-col {
      display: grid;
      grid-template-columns: 1.35fr 1fr;
      gap: 20px;
      margin-bottom: 24px;
    }
    @media (max-width: 880px) {
      .two-col { grid-template-columns: 1fr; }
    }
    h2 {
      margin: 0 0 16px;
      font-size: 17px;
      font-weight: 600;
      display: flex;
      align-items: center;
      justify-content: space-between;
    }
    .bar-row {
      display: grid;
      grid-template-columns: 140px 1fr 150px;
      align-items: center;
      gap: 12px;
      padding: 8px 0;
      border-bottom: 1px solid rgba(37, 50, 74, 0.5);
    }
    .bar-row:last-child { border-bottom: none; }
    .srv-name {
      display: block;
      font-family: var(--mono);
      font-weight: 600;
      font-size: 13px;
    }
    .srv-meta {
      font-size: 12px;
      color: var(--muted);
    }
    .bar-track {
      height: 12px;
      background: var(--surface-2);
      border-radius: 999px;
      overflow: hidden;
    }
    .bar-fill {
      height: 100%;
      background: linear-gradient(90deg, var(--sky), var(--emerald));
      border-radius: 999px;
    }
    .bar-stats {
      text-align: right;
      font-family: var(--mono);
      font-size: 12px;
    }
    .bar-stats strong {
      display: block;
      color: var(--text);
    }
    .bar-stats span {
      color: var(--muted);
      font-size: 11px;
    }
    .slider-group {
      margin-bottom: 18px;
    }
    .slider-header {
      display: flex;
      justify-content: space-between;
      font-size: 13px;
      margin-bottom: 8px;
    }
    input[type="range"] {
      width: 100%;
      accent-color: var(--emerald);
      cursor: pointer;
    }
    select, input[type="search"] {
      background: var(--surface-2);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 8px 12px;
      font-size: 13px;
      font-family: var(--sans);
      outline: none;
    }
    select:focus, input[type="search"]:focus {
      border-color: var(--sky);
    }
    .calc-box {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 16px;
      margin-top: 16px;
    }
    .calc-row {
      display: flex;
      justify-content: space-between;
      padding: 6px 0;
      font-size: 13px;
    }
    .calc-row.highlight {
      margin-top: 8px;
      padding-top: 12px;
      border-top: 1px solid var(--border);
      font-size: 16px;
      font-weight: 700;
      color: var(--emerald);
    }
    .controls {
      display: flex;
      flex-wrap: wrap;
      gap: 12px;
      margin-bottom: 16px;
    }
    .controls input[type="search"] {
      flex: 1;
      min-width: 240px;
    }
    .table-wrap {
      overflow-x: auto;
      max-height: 540px;
      overflow-y: auto;
      border: 1px solid var(--border);
      border-radius: 10px;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 13px;
    }
    thead th {
      position: sticky;
      top: 0;
      background: var(--surface-2);
      color: var(--muted);
      text-align: left;
      padding: 10px 14px;
      font-weight: 600;
      border-bottom: 1px solid var(--border);
    }
    tbody td {
      padding: 10px 14px;
      border-bottom: 1px solid rgba(37, 50, 74, 0.55);
      vertical-align: top;
    }
    tbody tr:hover {
      background: rgba(56, 189, 248, 0.05);
    }
    .mono { font-family: var(--mono); }
    .num { text-align: right; font-family: var(--mono); white-space: nowrap; }
    .pill {
      display: inline-block;
      padding: 2px 7px;
      border-radius: 6px;
      font-size: 11px;
      font-family: var(--mono);
    }
    .pill-ro {
      background: rgba(56, 189, 248, 0.14);
      color: var(--sky);
    }
    .pill-rw {
      background: rgba(245, 158, 11, 0.14);
      color: var(--amber);
    }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <div>
        <span class="badge">MCP-SIEVE AUDIT REPORT</span>
        <h1>MCP Context &amp; Token Budget Audit</h1>
        <p class="subtitle">Source: ${escapeHtml(report.sourceLabel)} · Generated ${escapeHtml(report.generatedAt)}</p>
      </div>
      <div class="mono" style="font-size: 13px; color: var(--muted);">
        ${report.serverCount} servers · ${report.toolCount} tools
      </div>
    </header>

    <section class="kpi-grid">
      <div class="card">
        <div class="kpi-label">Baseline Schema / Turn</div>
        <div class="kpi-value rose">${formatInt(report.baselineSchemaTokens)}</div>
        <div class="kpi-foot">${(report.baselineSchemaBytes / 1024).toFixed(1)} KB (${report.contextWindowPercent200k}% of 200k window)</div>
      </div>
      <div class="card">
        <div class="kpi-label">mcp-sieve Meta-Tools / Turn</div>
        <div class="kpi-value emerald">${formatInt(report.sieveSchemaTokens)}</div>
        <div class="kpi-foot">${(report.sieveSchemaBytes / 1024).toFixed(1)} KB (${report.sieveContextWindowPercent200k}% of 200k window)</div>
      </div>
      <div class="card">
        <div class="kpi-label">Schema Token Reduction</div>
        <div class="kpi-value sky">-${report.reductionPercent.toFixed(1)}%</div>
        <div class="kpi-foot">${formatInt(report.savedTokensPerTurn)} tokens freed every turn</div>
      </div>
      <div class="card">
        <div class="kpi-label">Est. Monthly Savings</div>
        <div class="kpi-value emerald" id="kpiMonthlyUsd">$${defaultDailySave.toFixed(2)}</div>
        <div class="kpi-foot" id="kpiMonthlyFoot">At 120 turns/day · $3.00 / 1M tokens</div>
      </div>
    </section>

    <section class="two-col">
      <div class="card">
        <h2>Per-Server Token Footprint</h2>
        ${serverBarsHtml || '<p class="subtitle">No servers found.</p>'}
      </div>

      <div class="card">
        <h2>Interactive Cost Savings Simulator</h2>
        <div class="slider-group">
          <div class="slider-header">
            <span>Agent Turns per Working Day</span>
            <strong class="mono" id="turnsLabel">120 turns/day</strong>
          </div>
          <input type="range" id="turnsSlider" min="10" max="600" step="10" value="120" />
        </div>

        <div class="slider-group">
          <div class="slider-header">
            <span>Working Days per Month</span>
            <strong class="mono" id="daysLabel">22 days/mo</strong>
          </div>
          <input type="range" id="daysSlider" min="1" max="31" step="1" value="22" />
        </div>

        <div class="slider-group">
          <div class="slider-header">
            <span>Model Input Pricing Tier</span>
          </div>
          <select id="priceSelect" style="width: 100%;">
            <option value="2.0">Fast Frontier ($2.00 / 1M input tokens)</option>
            <option value="3.0" selected>Standard Coding Agent — Sonnet-class ($3.00 / 1M input tokens)</option>
            <option value="5.0">Mid-Tier Reasoning ($5.00 / 1M input tokens)</option>
            <option value="15.0">Heavy Reasoning — Opus-class ($15.00 / 1M input tokens)</option>
          </select>
        </div>

        <div class="calc-box">
          <div class="calc-row">
            <span>Baseline Monthly Schema Tokens</span>
            <strong class="mono" id="calcBaseTokens">-</strong>
          </div>
          <div class="calc-row">
            <span>mcp-sieve Monthly Schema Tokens</span>
            <strong class="mono" id="calcSieveTokens">-</strong>
          </div>
          <div class="calc-row">
            <span>Baseline Monthly Schema Cost</span>
            <strong class="mono" id="calcBaseUsd">-</strong>
          </div>
          <div class="calc-row">
            <span>mcp-sieve Monthly Schema Cost</span>
            <strong class="mono" id="calcSieveUsd">-</strong>
          </div>
          <div class="calc-row highlight">
            <span>Net Monthly Savings</span>
            <span class="mono" id="calcSavedUsd">-</span>
          </div>
        </div>
      </div>
    </section>

    <section class="card">
      <h2>
        <span>Tool Schema Explorer</span>
        <span class="subtitle" id="tableCountLabel">${report.toolCount} tools</span>
      </h2>
      <div class="controls">
        <input type="search" id="toolSearch" placeholder="Search tools by ID, name, argument, or description..." />
        <select id="serverFilter">
          <option value="">All Servers (${report.serverCount})</option>
          ${serverOptionsHtml}
        </select>
        <select id="modeFilter">
          <option value="">All Access Modes</option>
          <option value="ro">Read-Only Hint</option>
          <option value="rw">Mutating / Unmarked</option>
        </select>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>#</th>
              <th>Tool ID</th>
              <th>Mode</th>
              <th>Summary &amp; Required Args</th>
              <th class="num">Bytes</th>
              <th class="num">Tokens</th>
            </tr>
          </thead>
          <tbody id="toolTableBody"></tbody>
        </table>
      </div>
    </section>
  </div>

  <script>
    (function () {
      const BASELINE_PER_TURN = ${report.baselineSchemaTokens};
      const SIEVE_PER_TURN = ${report.sieveSchemaTokens};
      const TOOLS = ${safeInlineJson(compactToolData)};

      const turnsSlider = document.getElementById('turnsSlider');
      const daysSlider = document.getElementById('daysSlider');
      const priceSelect = document.getElementById('priceSelect');

      function fmtInt(n) {
        return Math.round(n).toLocaleString('en-US');
      }

      function fmtMillions(n) {
        if (n >= 1000000) return (n / 1000000).toFixed(2) + 'M';
        if (n >= 1000) return (n / 1000).toFixed(1) + 'k';
        return String(Math.round(n));
      }

      function esc(s) {
        return String(s)
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;');
      }

      function updateCalculator() {
        const turns = Number(turnsSlider.value) || 120;
        const days = Number(daysSlider.value) || 22;
        const price = Number(priceSelect.value) || 3.0;

        document.getElementById('turnsLabel').textContent = turns + ' turns/day';
        document.getElementById('daysLabel').textContent = days + ' days/mo';

        const monthlyTurns = turns * days;
        const baseTok = BASELINE_PER_TURN * monthlyTurns;
        const sieveTok = SIEVE_PER_TURN * monthlyTurns;
        const baseUsd = (baseTok / 1000000) * price;
        const sieveUsd = (sieveTok / 1000000) * price;
        const savedUsd = Math.max(0, baseUsd - sieveUsd);

        document.getElementById('calcBaseTokens').textContent = fmtMillions(baseTok) + ' tok';
        document.getElementById('calcSieveTokens').textContent = fmtMillions(sieveTok) + ' tok';
        document.getElementById('calcBaseUsd').textContent = '$' + baseUsd.toFixed(2);
        document.getElementById('calcSieveUsd').textContent = '$' + sieveUsd.toFixed(2);
        document.getElementById('calcSavedUsd').textContent =
          '$' + savedUsd.toFixed(2) + '/mo ($' + (savedUsd * 12).toFixed(0) + '/yr)';

        document.getElementById('kpiMonthlyUsd').textContent = '$' + savedUsd.toFixed(2);
        document.getElementById('kpiMonthlyFoot').textContent =
          'At ' + turns + ' turns/day · $' + price.toFixed(2) + ' / 1M tokens';
      }

      const searchInput = document.getElementById('toolSearch');
      const serverFilter = document.getElementById('serverFilter');
      const modeFilter = document.getElementById('modeFilter');
      const tbody = document.getElementById('toolTableBody');
      const countLabel = document.getElementById('tableCountLabel');

      function renderTable() {
        const q = searchInput.value.trim().toLowerCase();
        const srv = serverFilter.value;
        const mode = modeFilter.value;

        const filtered = TOOLS.filter(function (t) {
          if (srv && t.server !== srv) return false;
          if (mode === 'ro' && !t.readOnly) return false;
          if (mode === 'rw' && t.readOnly) return false;
          if (!q) return true;
          const hay = (t.id + ' ' + t.summary + ' ' + t.requiredArgs.join(' ')).toLowerCase();
          return hay.indexOf(q) !== -1;
        });

        countLabel.textContent = filtered.length + ' of ' + TOOLS.length + ' tools';

        tbody.innerHTML = filtered
          .map(function (t) {
            const pill = t.readOnly
              ? '<span class="pill pill-ro">read-only</span>'
              : '<span class="pill pill-rw">mutating</span>';
            const req = t.requiredArgs.length > 0
              ? '<div class="mono" style="font-size:11px;color:var(--muted);margin-top:3px;">required: ' +
                esc(t.requiredArgs.join(', ')) + '</div>'
              : '';
            return (
              '<tr>' +
              '<td class="mono" style="color:var(--muted);">' + t.rank + '</td>' +
              '<td class="mono"><strong>' + esc(t.id) + '</strong></td>' +
              '<td>' + pill + '</td>' +
              '<td>' + esc(t.summary) + req + '</td>' +
              '<td class="num">' + fmtInt(t.bytes) + ' B</td>' +
              '<td class="num"><strong>' + fmtInt(t.tokens) + '</strong></td>' +
              '</tr>'
            );
          })
          .join('');
      }

      turnsSlider.addEventListener('input', updateCalculator);
      daysSlider.addEventListener('input', updateCalculator);
      priceSelect.addEventListener('change', updateCalculator);
      searchInput.addEventListener('input', renderTable);
      serverFilter.addEventListener('change', renderTable);
      modeFilter.addEventListener('change', renderTable);

      updateCalculator();
      renderTable();
    })();
  </script>
</body>
</html>`;
}
