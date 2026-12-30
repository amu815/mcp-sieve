<p align="center">
  <img src="assets/social-preview.png" alt="mcp-sieve — MCPトークン肥大化を最大99%削減" width="100%" />
</p>

<h1 align="center">mcp-sieve</h1>

<p align="center">
  <strong>MCPのツール定義によるトークン消費を最大 99% 削減する、完全ゼロ依存のローカルMCPゲートウェイ。</strong><br/>
  <strong>Claude Code</strong>・<strong>OpenAI Codex CLI</strong>・<strong>Cursor</strong>・<strong>Antigravity</strong> 横断対応の遅延起動プロキシ・トークン監査CLI・出力上限ガード・秘密情報マスク・ツールファイアウォール。
</p>

<p align="center">
  <a href="README.md">English README</a> ·
  <a href="#クイックスタート">クイックスタート</a> ·
  <a href="#実測ベンチマーク">実測ベンチマーク</a> ·
  <a href="#各エージェントへの組み込み">各エージェント設定</a> ·
  <a href="#セキュリティコンテキスト保護">セキュリティ機能</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

---

## 解決する課題

GitHub・Playwright・Postgres・Slack・Notion・Linear・Sentry・Cloud など定番の MCP サーバーを 8 個ほど接続すると、プロンプトを 1 文字打つ前から **約 45,000 トークン（150 KB 超）** のツール JSON スキーマが**毎ターン自動注入**されます。

- **200k コンテキストの 22% 以上** が開始時点で消費される
- 使わない MCP サーバーまで **8 プロセス同時に常駐起動** してメモリと起動時間を圧迫
- 1 回の巨大なツール応答（HTMLダンプや大量ログ）でコンテキストが一瞬で枯渇
- ツール応答に偶然含まれた API キー等の秘密情報がそのまま LLM へ流出するリスク

`mcp-sieve` はコーディングエージェントと stdio MCP サーバー群の間に挟む軽量ゲートウェイです。大量のツール定義を **たった 3 つのメタツール（合計 342 トークン）** に集約します。

1. **`sieve_search`** — 外部モデル不要・完全オフラインの BM25 検索（中央値 0.56 ms）で必要なツールを瞬時に発見
2. **`sieve_describe`** — 実際に呼ぶ 1 ツールだけの `inputSchema` をオンデマンド取得
3. **`sieve_call`** — 初回呼び出し時だけ対象 MCP サーバーを遅延起動し、アイドル時は自動終了。さらに許可/拒否/読み取り専用ファイアウォール・秘密情報自動マスク・出力上限＆ファイル退避（spill-to-file）をローカルで適用

---

## 実測ベンチマーク

`npx mcp-sieve benchmark` で、実際の stdio JSON-RPC 2.0 子プロセス（**8 サーバー / 120 ツール**）を起動していつでも手元で再現計測できます。

<p align="center">
  <img src="assets/benchmark.svg" alt="mcp-sieve 実測ベンチマーク" width="100%" />
</p>

| 指標 | 直接接続 (8 サーバー / 120 ツール) | `mcp-sieve` 経由 (3 メタツール) | 効果 |
| :--- | ---: | ---: | ---: |
| **毎ターンのスキーマ消費トークン** | 45,411 tokens | **342 tokens** | **-99.25%** |
| **スキーマ転送サイズ** | 153.8 KB | **1.2 KB** | **-99.25%** |
| **起動時の下流プロセス数** | 8 プロセス常駐 | **0 プロセス** | **初回実行時のみ遅延起動** |
| **`sieve_search` 応答速度 (stdio)** | — | **p50: 0.56 ms** (p95: 1.37 ms) | オフライン BM25（DL不要） |
| **`sieve_call` 往復レイテンシ (warm)** | — | **p50: 0.26 ms** (cold: 24.4 ms) | ウォームプール＋自動終了 |
| **ランタイム依存パッケージ数** | サーバー依存 | **0 個** | Node.js 標準モジュールのみ |

---

## クイックスタート

### 1. まずは自分の環境の MCP トークン消費量を可視化（読み取り専用）

```bash
# 手元の Claude Code / Codex / Cursor / Antigravity 設定を自動スキャン
npx mcp-sieve audit

# 組み込みの 8サーバー / 120ツール構成で今すぐデモ確認
npx mcp-sieve audit --demo

# 外部CDNゼロのインタラクティブ HTML ダッシュボードを出力
npx mcp-sieve audit --demo --html mcp-audit.html
```

### 2. 設定ファイル `mcp-sieve.json` を自動生成 & カタログ同期

```bash
# 既存設定（.mcp.json / ~/.claude.json / ~/.codex/config.toml / Cursor / Gemini）から自動生成
# 環境変数に直書きされた秘密鍵は自動で ${VAR_NAME} プレースホルダーに置換し警告表示
npx mcp-sieve init

# 初回だけ各サーバーからツール一覧をキャッシュ (.mcp-sieve-cache/catalog.json)
npx mcp-sieve sync
```

### 3. エージェント向けスキル（`SKILL.md`）を 1 コマンド導入

```bash
npx mcp-sieve skill --install claude       # .claude/skills/mcp-sieve/SKILL.md
npx mcp-sieve skill --install codex        # .agents/skills/mcp-sieve/SKILL.md
npx mcp-sieve skill --install antigravity  # .agent/skills/mcp-sieve/SKILL.md
npx mcp-sieve skill --install cursor       # .cursor/skills/mcp-sieve/SKILL.md
```

*（`--global` を付けるとホームディレクトリ配下へインストールします）*

---

## 各エージェントへの組み込み

### Claude Code (`.mcp.json`) / Cursor (`.cursor/mcp.json`) / Antigravity (`~/.gemini/settings.json`)

```json
{
  "mcpServers": {
    "mcp-sieve": {
      "command": "npx",
      "args": ["-y", "mcp-sieve", "serve", "--config", "./mcp-sieve.json"]
    }
  }
}
```

### OpenAI Codex CLI (`~/.codex/config.toml`)

```toml
[mcp_servers.mcp-sieve]
command = "npx"
args = ["-y", "mcp-sieve", "serve", "--config", "./mcp-sieve.json"]
```

---

## セキュリティ・コンテキスト保護

- **Allow / Deny ワイルドカード・ファイアウォール**：グローバルおよびサーバー単位で危険なツール（例: `*:drop_*`, `*:delete_*`）を事前遮断
- **Read-Only モード (`--read-only`)**：書き込み・削除系ツールを自動ブロック（`annotations.readOnlyHint: true` および明示許可ツールは通過）
- **秘密情報の自動マスク（デフォルト有効）**：AWS・OpenAI・Anthropic・GitHub・Stripe・Slack・Bearer トークン・PEM 秘密鍵・インライン `password=`/`api_key=` を LLM へ渡す前にローカルで自動伏字化
- **出力サイズ上限＆ファイル退避 (`--max-output-kb`, 既定 32 KB)**：巨大レスポンスは自動で `0600` 権限のローカルファイルへ退避し、要約プレビューとパスだけを返却
- **よく使うツールのピン留め (`pin`)**：高頻度ツール 1〜3 個だけを直接トップレベル公開し、残りを遅延ロード可能
- **アイドル自動終了 (`--idle-timeout`)**：一定時間使われない下流 MCP プロセスを自動停止しメモリを解放

---

## ソースからの実行・テスト

```bash
git clone https://github.com/amu815/mcp-sieve.git
cd mcp-sieve
npm install
npm run typecheck
npm test
```

## コントリビュート・ライセンス

新しいクライアントアダプタ（Windsurf / Zed / Cline / OpenCode 等）・秘密鍵マスクパターン・安全なポリシーテンプレートの PR を歓迎します。詳細は [CONTRIBUTING.md](CONTRIBUTING.md) をご覧ください。

MIT License © [amu815](https://github.com/amu815)
