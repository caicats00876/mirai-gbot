# mirai-gbot（Gemini API 版）

Next.js（App Router）+ Google Gemini API（既定モデルは [`config/model.json`](./config/model.json) で一元管理）で構築する行政相談チャットボットです。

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

## ソフトウェアファクトリー

Issue に `ready` ラベルを付けて自動実装・自動レビューを行うワークフローの詳細は [`docs/software-factory.md`](./docs/software-factory.md) を参照してください。
