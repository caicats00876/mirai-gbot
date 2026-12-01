"""ベンチマーク対象 (target) および検索設定 (search) のアダプタ層。

target.type:
  - "gemini" (既定): Gemini REST API + システムプロンプト + Google 検索グラウンディング
  - "http":          ローカル / デプロイ済み G ボット API (POST /api/chat 等)
"""
from __future__ import annotations

if __package__ in (None, ""):
    import sys
    from pathlib import Path

    _REPO_ROOT = str(Path(__file__).resolve().parent.parent)
    if _REPO_ROOT not in sys.path:
        sys.path.insert(0, _REPO_ROOT)

import json
import os
import re
import time
from pathlib import Path
from typing import Any, Dict, List

from bench.common import BENCH_DIR, DEFAULT_MODEL, gemini_generate, http_raw

# app/api/chat/route.ts がストリーム途中でエラー発生時に末尾へ付与するマーカー（メッセージ内の ] も許容）
_STREAM_ERROR_RE = re.compile(r"(?:^|\n)\[エラー:\s*(.+)\]\s*$", re.S)


def _load_prompt(target: Dict[str, Any]) -> str:
    """system_prompt（直接指定）を優先し、未指定時は system_prompt_file を読み込む。"""
    if "system_prompt" in target and target["system_prompt"] is not None:
        return str(target["system_prompt"])
    prompt_file = target.get("system_prompt_file")
    if prompt_file:
        p = Path(prompt_file)
        if not p.is_absolute():
            candidate = BENCH_DIR / p
            if candidate.exists():
                p = candidate
        return p.read_text(encoding="utf-8")
    return ""


def resolve_search_type(target: Dict[str, Any]) -> str:
    """target 設定から検索種別 ('none' または 'google_search') を正規化して返す。"""
    if "search_tool" in target and target["search_tool"] is not None:
        raw_tool = target["search_tool"]
        if isinstance(raw_tool, bool):
            return "google_search" if raw_tool else "none"
        stype = str(raw_tool).strip()
        if stype not in ("none", "google_search"):
            raise RuntimeError(f"未知の search_tool: {stype}")
        return stype

    search = target.get("search")
    if search is None:
        return "none"
    if isinstance(search, str):
        stype = search.strip()
    elif isinstance(search, dict):
        stype = str(search.get("type", "none")).strip()
    else:
        raise RuntimeError(f"不正な search 設定型: {type(search).__name__}")

    if stype not in ("none", "google_search"):
        raise RuntimeError(f"未知の search.type: {stype}")
    return stype


def _substitute_question(obj: Any, question: str) -> Any:
    """body_template 内の '{{question}}' を再帰的に質問文へ置換する。"""
    if isinstance(obj, str):
        return obj.replace("{{question}}", question)
    if isinstance(obj, list):
        return [_substitute_question(item, question) for item in obj]
    if isinstance(obj, dict):
        return {k: _substitute_question(v, question) for k, v in obj.items()}
    return obj


def _dig(obj: Any, path: str) -> Any:
    """ドット区切りパスで辞書・配列の要素を取得する。"""
    for k in path.split("."):
        if k == "":
            continue
        obj = obj[int(k)] if isinstance(obj, list) else obj[k]
    return obj


def _check_stream_error(text: str) -> None:
    """app/api/chat/route.ts のストリーム途中エラーマーカーが含まれていれば例外を送出する。"""
    m = _STREAM_ERROR_RE.search(text)
    if m:
        raise RuntimeError(f"API ストリーム途中でエラーが発生しました: {m.group(1)}")


def answer_gemini(question: str, target: Dict[str, Any]) -> Dict[str, Any]:
    """Google Gemini REST API (generateContent) で質問に回答する。"""
    stype = resolve_search_type(target)
    use_search = stype == "google_search"
    system_prompt = _load_prompt(target)
    model = target.get("model") or DEFAULT_MODEL
    max_tokens = target.get("max_tokens", 8192)
    temperature = target.get("temperature")
    timeout = target.get("timeout", 180)
    thinking_level = target.get("thinking_level")

    res = gemini_generate(
        question,
        model=model,
        system_prompt=system_prompt,
        temperature=temperature,
        max_tokens=max_tokens,
        search=use_search,
        timeout=timeout,
        thinking_level=thinking_level,
    )
    return {
        "answer": res["text"],
        "citations": res["citations"],
        "cost": res["cost"],
        "usage": res["usage"],
    }


def answer_http(question: str, target: Dict[str, Any]) -> Dict[str, Any]:
    """ローカル / デプロイ済み G ボット API を HTTP POST で呼び出して回答を取得する。"""
    url = target.get("url")
    if not url:
        raise RuntimeError("http target には target.url が必要です")

    tmpl = target.get("body_template") or {
        "messages": [{"role": "user", "content": "{{question}}"}]
    }
    body = _substitute_question(tmpl, question)

    headers = dict(target.get("headers") or {})
    for k, env_name in (target.get("headers_from_env") or {}).items():
        headers[k] = os.environ.get(env_name, "")

    method = target.get("method", "POST")
    timeout = target.get("timeout", 180)
    raw_text, content_type = http_raw(url, body, headers=headers, timeout=timeout, method=method)

    media_type = content_type.split(";", 1)[0].strip().lower()
    explicit_answer_path = target.get("answer_path")
    has_answer_path = isinstance(explicit_answer_path, str) and bool(explicit_answer_path.strip())

    # response_format == "text"、または answer_path 未指定かつ text/plain 応答はプレーンテキストとして扱う
    if target.get("response_format") == "text" or (not has_answer_path and media_type == "text/plain"):
        _check_stream_error(raw_text)
        return {"answer": raw_text, "citations": [], "cost": 0.0, "usage": {}}

    try:
        res = json.loads(raw_text)
    except json.JSONDecodeError:
        _check_stream_error(raw_text)
        return {"answer": raw_text, "citations": [], "cost": 0.0, "usage": {}}

    # 非 dict JSON（"null", "123", "true", 配列等）は JSON 文字列のみ展開し、その他は生テキストを保持する
    if not isinstance(res, dict):
        text_res = res if isinstance(res, str) else raw_text
        _check_stream_error(text_res)
        return {"answer": text_res, "citations": [], "cost": 0.0, "usage": {}}

    if has_answer_path:
        answer_val = _dig(res, explicit_answer_path)
        answer = answer_val if isinstance(answer_val, str) else str(answer_val)
    elif "answer" in res:
        answer_val = res["answer"]
        answer = answer_val if isinstance(answer_val, str) else str(answer_val)
    else:
        # answer_path 未指定かつ "answer" キーも存在しない場合は生テキストへ安全にフォールバックする
        answer = raw_text

    _check_stream_error(answer)

    citations: List[Any] = []
    if target.get("citations_path"):
        try:
            citations = _dig(res, target["citations_path"]) or []
        except (KeyError, IndexError, TypeError, ValueError):
            citations = []

    cost = 0.0
    if target.get("cost_path"):
        try:
            cost = float(_dig(res, target["cost_path"]) or 0.0)
        except (KeyError, IndexError, TypeError, ValueError):
            cost = 0.0

    return {"answer": answer, "citations": citations, "cost": cost, "usage": {}}


TARGETS = {
    "gemini": answer_gemini,
    "http": answer_http,
}


def run_target(question: str, target: Dict[str, Any]) -> Dict[str, Any]:
    """target 設定に応じて回答生成を実行し、所要時間 (latency_s) を付与して返す。"""
    ttype = target.get("type", "gemini")
    fn = TARGETS.get(ttype)
    if not fn:
        raise RuntimeError(f"未知の target.type: {ttype}")
    t0 = time.time()
    out = fn(question, target)
    out["latency_s"] = round(time.time() - t0, 2)
    return out


# PROJECT.md のインターフェース契約に合わせたエイリアス
answer_question = run_target
