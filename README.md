# mirai-gbot（Gemini API 版）

Next.js（App Router）+ Google Gemini API（既定モデルは [`config/model.json`](./config/model.json) で一元管理）で構築する行政相談チャットボットです。

## プロジェクトの背景・趣旨

本リポジトリは、安野貴博さんによるライブコーディング配信と公式リポジトリの開発プロセスを参考に、AI 駆動開発（バイブコーディング）および自動実装ワークフロー（ソフトウェアファクトリー）を独自環境で再現・検証するプロジェクトです。

- **参考配信**: [【緊急実験】安野がバイブコーディングでチャットボットをつくってみる(2026年11月27日20:00頃開始予定) #安野貴博](https://www.youtube.com/watch?v=hT2pg7H5IFA)
- **参考リポジトリ**: [team-mirai/mirai-gbot](https://github.com/team-mirai/mirai-gbot)
- **本リポジトリの趣旨**:
  - 上記の配信および PR の流れに沿って、行政相談チャットボットをステップバイステップで再構築・検証しています。
  - LLM・エージェント基盤を本家の OpenRouter / Claude Code 構成から **Google Gemini API（`@google/genai` SDK + Google 検索グラウンディング）** および **Google 公式 Gemini CLI（`google-github-actions/run-gemini-cli`）** へ置き換えて実装しています。
  - 回答品質ベンチマーク、官公庁・自治体（`.go.jp` / `.lg.jp`）限定検索、デジタル庁デザインシステム（DADS）の適用などを段階的に取り入れています。

## セットアップ（ローカル開発）

1. 依存パッケージをインストール

```bash
npm install
```

2. `.env.example` をコピーして `.env.local` を作成し、`GEMINI_API_KEY` を設定

```bash
cp .env.example .env.local
```

3. 開発サーバーを起動

```bash
npm run dev
```

ブラウザで `http://localhost:3000` を開くとチャット画面が表示されます。

## Vercel へのデプロイ

1. Vercel の **Import Git Repository** からこのリポジトリを選択
2. **Environment Variables** に `GEMINI_API_KEY` を設定（任意で `GEMINI_MODEL`、`GEMINI_WEB_SEARCH=false`、`SEARCH_OFFICIAL_ONLY=false`、`SEARCH_ALLOWED_DOMAINS` も設定可能）
3. **Deploy** を実行

## Web 検索（Google 検索グラウンディング）

- `/api/chat` では既定で Gemini の `google_search` ツールを有効化しており、最新の行政手続きや制度を検索して回答末尾に「出典」を追記します。
- 既定では **官公庁・自治体の公式ドメイン限定モード（`SEARCH_OFFICIAL_ONLY=true`）** が有効になっており、プロンプトによる `site:go.jp OR site:lg.jp` 検索誘導と、サーバー側でのリダイレクト解決後 URL の厳格な公式ドメイン検証（`https://` かつ `.go.jp` / `.lg.jp` のみ許可）の 2 層防御により、非公式ブログや民間サイトが出典欄に表示されないよう制御しています。
- 許可ドメインを変更したい場合は環境変数 `SEARCH_ALLOWED_DOMAINS`（カンマ区切り、既定値 `go.jp,lg.jp`）を設定してください。
- 公式ドメイン限定を解除したい場合は `SEARCH_OFFICIAL_ONLY=false`、Web 検索自体を無効にしたい場合は `GEMINI_WEB_SEARCH=false` を設定してください。

## 不正利用・コスト対策

公開環境での不正利用や API コスト暴走を防ぐため、`/api/chat` およびアプリ全体で以下の多層防御を実装しています。

- **入力・リクエスト制限**: 同一オリジン検証（`Sec-Fetch-Site` / `Origin`）、`Content-Type: application/json` 検証、ボディサイズ上限（64KB）、1 発言文字数上限（`MAX_INPUT_CHARS`、既定 `2000`）、履歴件数上限（`MAX_HISTORY_MESSAGES`、既定 `20`）、総文字数上限（`MAX_HISTORY_CHARS`、既定 `12000`）、出力トークン上限（`max_output_tokens: 4000`）、クライアント切断時の生成キャンセル。
- **IP 単位レートリミット**: `RATE_LIMIT_PER_MINUTE`（既定 `10`）・`RATE_LIMIT_PER_DAY`（既定 `100`）で上限を超えたリクエストに `429` と `Retry-After` ヘッダーを返します（いずれも `0` で無効化可）。
- **セキュリティヘッダー・UI 保護**: `Content-Security-Policy`、`X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff`、`Strict-Transport-Security` 等の付与、Markdown リンクの `http:` / `https:` 限定、個人情報入力の注意表示。

> **運用上の注意**
> - 本アプリのレートリミットはプロセス内のインメモリ実装です。Vercel 等のサーバーレス環境ではインスタンスごとにカウントが独立し、再起動やスケールアウト時にリセットされます。
> - 本番公開時は、**Google Cloud / Google AI Studio 側でのクォータ上限・予算アラート設定**、および **Vercel Firewall（WAF / レート制限ルール）** の併用を強く推奨します。

## ソフトウェアファクトリー

Issue に `ready` ラベルを付けて自動実装・自動レビューを行うワークフローの詳細は [`docs/software-factory.md`](./docs/software-factory.md) を参照してください。

## ライセンス・クレジット

- 本リポジトリは **GNU Affero General Public License v3.0 or later（`AGPL-3.0-or-later`）** の下で公開されています。詳細は [`LICENSE`](./LICENSE) を参照してください。
- 本プロジェクトは [team-mirai/mirai-gbot](https://github.com/team-mirai/mirai-gbot)（`AGPL-3.0-or-later`）を参考および一部ベース（ソフトウェアファクトリーのワークフロー・ドキュメント等）として、Google Gemini API 仕様で再構築・改変したものです。
- UI デザイントークンにはデジタル庁公式の `@digital-go-jp/design-tokens`（MIT ライセンス）を使用しています。
