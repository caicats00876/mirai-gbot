"""共通ユーティリティ: 環境変数読み込み、JSONL 読み込み、HTTP/JSON クライアント、Gemini REST API 呼び出し。

Python 標準ライブラリのみで実装する。
"""
from __future__ import annotations

import json
import os
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

BENCH_DIR = Path(__file__).resolve().parent
REPO_ROOT = BENCH_DIR.parent
MODEL_CONFIG_PATH = REPO_ROOT / "config" / "model.json"


def _load_default_model() -> str:
    """リポジトリ共通の config/model.json から既定モデル名を読み込む。"""
    data = json.loads(MODEL_CONFIG_PATH.read_text(encoding="utf-8"))
    model = str(data.get("defaultModel", "")).strip()
    if not model:
        raise ValueError(f"{MODEL_CONFIG_PATH} に defaultModel が設定されていません")
    return model


DEFAULT_MODEL = _load_default_model()
GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta/models"

# gemini-4-neon の料金単価（USD / 100万トークン、output には thinking tokens を含む）
GEMINI_PRICING_PER_M: Dict[str, Tuple[float, float]] = {
    "gemini-4-neon": (3.0, 15.0),
}

# プロンプト・生成ブロック扱いとする finishReason 一覧
_BLOCKED_FINISH_REASONS = {
    "SAFETY",
    "PROHIBITED_CONTENT",
    "RECITATION",
    "BLOCKLIST",
    "SPII",
}


def load_env() -> None:
    """BENCH_DIR と親ディレクトリを順に辿り、.env.local / .env から未設定の環境変数を読み込む。"""
    seen = set()
    for d in [BENCH_DIR, *BENCH_DIR.parents]:
        for name in (".env.local", ".env"):
            p = d / name
            if p.is_file() and p not in seen:
                seen.add(p)
                for raw_line in p.read_text(encoding="utf-8").splitlines():
                    line = raw_line.strip()
                    if not line or line.startswith("#") or "=" not in line:
                        continue
                    key, val = line.split("=", 1)
                    key = key.strip()
                    val = val.strip()
                    if len(val) >= 2 and (
                        (val[0] == '"' and val[-1] == '"')
                        or (val[0] == "'" and val[-1] == "'")
                    ):
                        val = val[1:-1]
                    if key and val:
                        os.environ.setdefault(key, val)


def read_jsonl(path: Path) -> List[dict]:
    """JSONL ファイルを読み込む。空行と // で始まるコメント行は無視する。"""
    out: List[dict] = []
    for i, raw_line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        line = raw_line.strip()
        if not line or line.startswith("//"):
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError as e:
            raise SystemExit(f"{path}:{i}: JSON エラー: {e}") from e
        if not isinstance(obj, dict):
            raise SystemExit(f"{path}:{i}: JSON オブジェクトではありません")
        out.append(obj)
    return out


def http_raw(
    url: str,
    body: Optional[dict],
    headers: Optional[Dict[str, str]] = None,
    timeout: float = 180,
    retries: int = 3,
    method: str = "POST",
) -> Tuple[str, str]:
    """HTTP リクエストを送信し、(レスポンス本文文字列, Content-Type) を返す。

    HTTP 429・5xx・ネットワークエラー時は指数バックオフでリトライする。
    429 以外の 4xx エラーはリトライせず即座に RuntimeError を送出する。
    """
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    req_headers = {"Content-Type": "application/json", **(headers or {})}
    attempts = max(1, int(retries))
    last_err: Optional[Exception] = None

    for attempt in range(attempts):
        req = urllib.request.Request(url, data=data, method=method, headers=req_headers)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw = resp.read().decode("utf-8")
                content_type = (resp.headers.get("Content-Type") or "").strip().lower()
                return raw, content_type
        except urllib.error.HTTPError as e:
            msg = e.read().decode("utf-8", "replace")[:500]
            last_err = RuntimeError(f"HTTP {e.code} from {url}: {msg}")
            if e.code < 500 and e.code != 429:
                break
        except Exception as e:  # noqa: BLE001 (タイムアウトや接続エラーを含む)
            last_err = e

        if attempt < attempts - 1:
            time.sleep(2 ** attempt * 2)

    assert last_err is not None
    raise last_err


def http_post_text(
    url: str,
    body: Optional[dict],
    headers: Optional[Dict[str, str]] = None,
    timeout: float = 180,
    retries: int = 3,
    method: str = "POST",
) -> str:
    """HTTP リクエストを送信し、UTF-8 の生テキスト文字列をそのまま返す。"""
    raw, _ = http_raw(
        url,
        body,
        headers=headers,
        timeout=timeout,
        retries=retries,
        method=method,
    )
    return raw


def http_json(
    url: str,
    body: Optional[dict],
    headers: Optional[Dict[str, str]] = None,
    timeout: float = 180,
    retries: int = 3,
    method: str = "POST",
) -> Any:
    """HTTP リクエストを送信し、JSON パース結果またはプレーンテキスト文字列を返す。"""
    raw, content_type = http_raw(
        url,
        body,
        headers=headers,
        timeout=timeout,
        retries=retries,
        method=method,
    )
    # text/plain 応答の場合は JSON 解釈を行わず生文字列をそのまま返す（例: "123", "null", '{"a": 1}'）
    media_type = content_type.split(";", 1)[0].strip()
    if media_type == "text/plain":
        return raw
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        return raw


def _compute_gemini_cost(model: str, usage: Dict[str, Any]) -> float:
    """usageMetadata から Gemini API の推定コスト（USD）を計算する。"""
    prompt_tokens = int(usage.get("promptTokenCount") or 0)
    candidates_tokens = int(usage.get("candidatesTokenCount") or 0)
    thoughts_tokens = int(usage.get("thoughtsTokenCount") or 0)
    in_price, out_price = GEMINI_PRICING_PER_M.get(model, (3.0, 15.0))
    return (
        prompt_tokens * in_price
        + (candidates_tokens + thoughts_tokens) * out_price
    ) / 1_000_000


def _extract_citations(candidate: Dict[str, Any]) -> List[Dict[str, str]]:
    """groundingMetadata.groundingChunks[].web から重複排除済みの出典一覧を抽出する。"""
    grounding = candidate.get("groundingMetadata") or {}
    chunks = grounding.get("groundingChunks") or []
    citations: List[Dict[str, str]] = []
    seen_uris = set()
    for chunk in chunks:
        if not isinstance(chunk, dict):
            continue
        web = chunk.get("web") or {}
        if not isinstance(web, dict):
            continue
        uri = web.get("uri")
        if uri and uri not in seen_uris:
            seen_uris.add(uri)
            citations.append({"url": uri, "title": web.get("title") or ""})
    return citations


def gemini_generate(
    prompt: str,
    *,
    model: str = DEFAULT_MODEL,
    system_prompt: str = "",
    temperature: Optional[float] = None,
    max_tokens: Optional[int] = 8192,
    search: bool = False,
    response_mime_type: Optional[str] = None,
    api_key: Optional[str] = None,
    timeout: float = 180,
    retries: int = 3,
    thinking_level: Optional[str] = None,
) -> Dict[str, Any]:
    """Google Gemini generateContent REST API を呼び出し、回答・出典・使用量・コストを返す。"""
    key = api_key or os.environ.get("GEMINI_API_KEY")
    if not key:
        raise RuntimeError(
            "GEMINI_API_KEY が未設定です（環境変数または .env.local に設定してください）"
        )

    url = f"{GEMINI_API_BASE}/{model}:generateContent"
    headers = {"x-goog-api-key": key}

    generation_config: Dict[str, Any] = {}
    effective_max_tokens = 8192 if max_tokens is None else int(max_tokens)
    generation_config["maxOutputTokens"] = effective_max_tokens
    if temperature is not None:
        generation_config["temperature"] = temperature
    if response_mime_type:
        generation_config["responseMimeType"] = response_mime_type
    if thinking_level:
        generation_config["thinkingConfig"] = {"thinkingLevel": thinking_level}

    body: Dict[str, Any] = {
        "contents": [{"role": "user", "parts": [{"text": prompt}]}],
        "generationConfig": generation_config,
    }
    if system_prompt:
        body["systemInstruction"] = {"parts": [{"text": system_prompt}]}
    if search:
        body["tools"] = [{"google_search": {}}]

    try:
        res = http_json(url, body, headers=headers, timeout=timeout, retries=retries)
    except RuntimeError as e:
        # Gemini 4 系で temperature 指定により 400 エラーが返った場合のみ 1 回だけ除外して再試行する
        err_msg = str(e)
        if (
            "temperature" in generation_config
            and "HTTP 400" in err_msg
            and "temperature" in err_msg.lower()
        ):
            generation_config.pop("temperature", None)
            res = http_json(url, body, headers=headers, timeout=timeout, retries=retries)
        else:
            raise

    if not isinstance(res, dict):
        raise RuntimeError(f"Gemini API の応答形式が不正です: {str(res)[:500]}")

    prompt_feedback = res.get("promptFeedback") or {}
    candidates = res.get("candidates") or []
    if not candidates:
        block_reason = prompt_feedback.get("blockReason")
        if block_reason:
            raise RuntimeError(
                f"Gemini API によりプロンプトがブロックされました (blockReason={block_reason})"
            )
        raise RuntimeError(f"Gemini API の応答に candidates が含まれていません: {str(res)[:500]}")

    candidate = candidates[0]
    finish_reason = candidate.get("finishReason")
    if finish_reason in _BLOCKED_FINISH_REASONS:
        raise RuntimeError(f"Gemini API の生成がブロックされました (finishReason={finish_reason})")

    content = candidate.get("content") or {}
    parts = content.get("parts") or []
    # 思考パート (thought=True) を除外して本文テキストのみを連結する
    text_parts = [
        p["text"]
        for p in parts
        if isinstance(p, dict) and not p.get("thought") and isinstance(p.get("text"), str)
    ]
    text = "".join(text_parts)

    if not text and finish_reason and finish_reason != "STOP":
        raise RuntimeError(
            f"Gemini API の生成が空の応答で終了しました (finishReason={finish_reason})"
        )

    citations = _extract_citations(candidate)
    usage = res.get("usageMetadata") or {}
    raw_model = res.get("modelVersion") or model
    cost = _compute_gemini_cost(model, usage)

    return {
        "text": text,
        "citations": citations,
        "usage": usage,
        "cost": cost,
        "model": raw_model,
        "finish_reason": finish_reason,
    }
