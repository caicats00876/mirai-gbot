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
2. **Environment Variables** に `GEMINI_API_KEY` を設定（任意で `GEMINI_MODEL` も設定可能）
3. **Deploy** を実行

## ソフトウェアファクトリー

Issue に `ready` ラベルを付けて自動実装・自動レビューを行うワークフローの詳細は [`docs/software-factory.md`](./docs/software-factory.md) を参照してください。
