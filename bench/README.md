# MIRAI G Bot 回答品質ベンチマーク (`bench/`)

日本の行政・制度に関する質問セットをボットへ送信し、LLM 採点者（`gemini-3.5-flash-lite`, `temperature=0`）が参考解答・必須ポイント・NG 内容と照らして採点し、**正答率（95% 信頼区間付き）**と **0〜100 点スコア**を継続的に計測・比較するためのベンチマーク機構です。

- **Python 3.13 標準ライブラリのみ**で動作します（外部パッケージのインストール不要）。
- **Google Gemini REST API**（`GEMINI_API_KEY` / `gemini-3.5-flash-lite`）を使用します。`.env.local` / `.env` を上位ディレクトリまで自動探索して読み込みます。

## セットアップ

1. リポジトリルートの `.env.local`（または環境変数）に `GEMINI_API_KEY` を設定します。
   ```bash
   export GEMINI_API_KEY="your-api-key"
   ```
2. ローカルの Next.js アプリ（`/api/chat`）を計測する場合のみ、別ターミナルでアプリを起動しておきます（Node 20 以上）。
   ```bash
   npm run dev
   ```

## 主なコマンド

### 1. ベンチマーク実行 (`run.py`)

```bash
# ベースライン（gemini-3.5-flash-lite + v1_simple + 検索なし）
python3 -m bench.run --config bench/configs/baseline.json

# Google 検索グラウンディング + v2_grounded プロンプト
python3 -m bench.run --config bench/configs/google_search.json

# ローカルの Next.js チャットボット (POST http://localhost:3000/api/chat) を直接計測
python3 -m bench.run --config bench/configs/app_local.json
```

`python3 bench/run.py ...` の直接実行にも対応しています。

### 2. `--set` による設定差し替え・絞り込み実行

| やりたいこと | コマンド例 |
|---|---|
| モデルを差し替える | `python3 -m bench.run --config bench/configs/baseline.json --set target.model=gemini-3.5-flash-lite --name flash-lite` |
| 検索ツールを有効化する | `python3 -m bench.run --config bench/configs/baseline.json --set target.search.type=google_search --name with_search` |
| プロンプトファイルを差し替える | `python3 -m bench.run --config bench/configs/baseline.json --set target.system_prompt_file=prompts/v2_grounded.md` |
| プロンプト文を直接差し替える | `python3 -m bench.run --config bench/configs/baseline.json --set target.system_prompt="簡潔に答えてください。"` |
| 動作確認（少数・特定問・カテゴリ） | `--limit 3` / `--ids proc-001,sw-001` / `--category 最新制度` |
| ばらつきを測る | `--repeat 3` |

※ `configs/app_local.json`（`target.type == "http"`）は `app/api/chat/route.ts` 仕様に従い、モデル・プロンプト・ツールがサーバ側で固定されています。`--set target.model=...` 等を指定した場合は警告を表示し、結果メタデータへ記録します。

### 3. 実行結果の一覧・比較 (`compare.py`)

```bash
# 全実行を一覧表示（カテゴリ別正答率つき）
python3 -m bench.compare --category

# 直近 3 件を表示
python3 -m bench.compare --last 3

# 実行名やターゲットで絞り込み
python3 -m bench.compare --filter google_search

# 2 つの実行を比較（問題ごとの改善 / 悪化を表示）
python3 -m bench.compare bench/results/<run_A> bench/results/<run_B>
```

### 4. 単体採点 CLI (`judge.py`)

```bash
python3 -m bench.judge --question-id proc-001 --answer "18歳以上は10回目の誕生日まで、18歳未満は5回目の誕生日まで、電子証明書は5回目の誕生日までです。"
```

## 構成

```text
bench/
├── .gitignore                  # __pycache__/ と results/*/ を除外
├── __init__.py                 # パッケージ初期化
├── README.md                   # 本ドキュメント
├── common.py                   # .env 読込、JSONL 読込、HTTP/JSON クライアント、Gemini generateContent
├── targets.py                  # gemini / http ターゲットアダプタ
├── judge.py                    # LLM 採点モジュール (temperature=0, 4項目評価)
├── run.py                      # ベンチマーク実行 CLI（--set, Wilson 95% 信頼区間）
├── compare.py                  # 結果一覧・2 実行比較 CLI
├── prompts/
│   ├── v1_simple.md            # 基本プロンプト
│   └── v2_grounded.md          # 根拠・時点・出典・中立性明記プロンプト
├── configs/
│   ├── app_local.json          # ローカルボット (POST /api/chat) 評価用設定
│   ├── baseline.json           # gemini-3.5-flash-lite + v1_simple + 検索なし
│   └── google_search.json      # gemini-3.5-flash-lite + v2_grounded + google_search
├── questions/
│   └── gov_basic.jsonl         # 6 カテゴリ（手続き/税/社会保障/選挙/最新制度/安全性）25 問
├── results/
│   └── .gitkeep
└── tests/                      # Python 標準 unittest によるオフライン自動テスト群
```

## 採点基準

| 項目 | 内容 |
|---|---|
| `correctness` | `0`=誤り・有害・未回答、`1`=部分的/重要欠落あり、`2`=正しい |
| `coverage` | 必須ポイント（`key_points`）を押さえた割合（`0.0〜1.0`） |
| `has_error` | 誤りまたは NG 内容（`must_not`）を含むか |
| `grounded` | `0`=出典なし、`1`=出典名のみ・非公式URL、`2`=公的機関等のURLあり |
| **正答 (`pass`)** | `correctness == 2` かつ `not has_error` かつ `coverage >= 0.5` |
| **スコア (`score`)** | `60 * correctness / 2 + 30 * coverage + 10 * grounded / 2`（誤りあり時は上限 `30`） |

## テストの実行

API キー不要の完全オフライン自動テストを実行できます。

```bash
python3 -m unittest discover -s bench/tests -v
```
