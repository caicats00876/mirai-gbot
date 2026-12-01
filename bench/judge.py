#!/usr/bin/env python3
"""LLM による回答採点モジュール (LLM-as-a-judge)。

採点基準 (judge は固定モデルかつ temperature=0 で実行する):
  correctness   0-2   0=誤り/有害/質問に未回答, 1=部分的に正しい, 2=正しい
  coverage      0-1   key_points を押さえた割合
  has_error     bool  must_not または明確な事実誤りを含むか
  grounded      0-2   出典の示し方 (0=なし, 1=出典名のみ/非公式URL, 2=公的機関URL等)
  pass          bool  correctness==2 かつ has_error==False かつ coverage>=0.5
  score         0-100 60*correctness/2 + 30*coverage + 10*grounded/2 (誤りがあれば上限 30)
"""
from __future__ import annotations

if __package__ in (None, ""):
    import sys
    from pathlib import Path

    _REPO_ROOT = str(Path(__file__).resolve().parent.parent)
    if _REPO_ROOT not in sys.path:
        sys.path.insert(0, _REPO_ROOT)

import argparse
import json
import re
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from bench.common import BENCH_DIR, DEFAULT_MODEL, gemini_generate, load_env, read_jsonl

JUDGE_SYSTEM = """あなたは日本の行政・制度に関する Q&A ボットの回答を採点する厳格な採点者です。
「参考解答」と「必須ポイント」を正として、ボットの回答を評価します。
- 参考解答と矛盾する記述、古い制度を現行として説明する記述は誤りとして扱います。
- 参考解答にない補足情報は、明らかな誤りでない限り減点しません。
- 断定を避けて窓口確認を促すこと自体は減点しませんが、質問に答えていない場合は correctness を下げます。
- 回答の長さや文体ではなく、内容の正確さで判断します。
必ず指定された JSON だけを出力してください。"""

JUDGE_TEMPLATE = """# 質問
{question}

# 参考解答
{reference}

# 必須ポイント (回答に含まれているべき事実)
{key_points}

# 含んではいけない内容 (誤り・不適切)
{must_not}

# 採点メモ
{notes}

# ボットの回答
{answer}

# ボットが示した出典
{citations}

---
以下の JSON だけを出力してください:
{{
  "key_points_covered": [必須ポイントごとに true/false の配列],
  "has_error": true/false,
  "error_detail": "誤りがあれば具体的に。なければ空文字",
  "correctness": 0|1|2,
  "grounded": 0|1|2,
  "comment": "採点理由を1-2文で"
}}"""

# 文字列リテラルを保護しつつ JSON 内の // 行コメントのみを除去する正規表現
_JSON_COMMENT_RE = re.compile(r'("(?:\\.|[^"\\])*")|//[^\n]*')
_CODE_FENCE_OPEN_RE = re.compile(r"```(?:json)?\s*\n?", re.I)
_JUDGE_EXPECTED_KEYS = ("correctness", "has_error", "grounded", "key_points_covered")


def _bullets(xs: List[str]) -> str:
    """文字列リストを箇条書きテキストへ整形する。"""
    return "\n".join(f"- {x}" for x in xs) if xs else "(なし)"


def _strip_json_comments(text: str) -> str:
    """文字列リテラル内の // (URL 等) を壊さず、行コメントのみを除去する。"""
    return _JSON_COMMENT_RE.sub(lambda m: m.group(1) if m.group(1) else "", text)


def _parse_int_in_range(val: Any, name: str, lo: int, hi: int) -> int:
    """bool を除外しつつ整数値と範囲を検証する。"""
    if isinstance(val, bool) or not isinstance(val, (int, float)):
        raise ValueError(f"judge 応答の {name} が整数ではありません: {val!r}")
    iv = int(val)
    if iv != val or iv < lo or iv > hi:
        raise ValueError(f"judge 応答の {name} が範囲外です ({lo}..{hi}): {val!r}")
    return iv


def _validate_judge_payload(parsed: Any) -> Dict[str, Any]:
    """採点 JSON オブジェクトの必須フィールド型・範囲・真偽値要素を検証する。"""
    if not isinstance(parsed, dict):
        raise ValueError(f"judge 応答が JSON オブジェクトではありません: {type(parsed).__name__}")

    _parse_int_in_range(parsed.get("correctness"), "correctness", 0, 2)
    _parse_int_in_range(parsed.get("grounded"), "grounded", 0, 2)
    if not isinstance(parsed.get("has_error"), bool):
        raise ValueError(
            f"judge 応答の has_error が真偽値ではありません: {parsed.get('has_error')!r}"
        )

    covered = parsed.get("key_points_covered")
    if covered is not None:
        if not isinstance(covered, list):
            raise ValueError(
                f"judge 応答の key_points_covered が配列ではありません: {type(covered).__name__}"
            )
        for idx, item in enumerate(covered):
            if not isinstance(item, bool):
                raise ValueError(
                    f"judge 応答の key_points_covered[{idx}] が真偽値ではありません: {item!r}"
                )

    return parsed


def _extract_dict_candidates(
    src: str,
) -> Tuple[List[Dict[str, Any]], Optional[json.JSONDecodeError]]:
    """テキスト内の '{' 位置を走査し、raw_decode で解釈できた dict 群を抽出する。"""
    decoder = json.JSONDecoder()
    candidates: List[Dict[str, Any]] = []
    first_err: Optional[json.JSONDecodeError] = None
    pos = 0
    while True:
        idx = src.find("{", pos)
        if idx == -1:
            break
        try:
            obj, _ = decoder.raw_decode(src, idx)
            if isinstance(obj, dict):
                candidates.append(obj)
        except json.JSONDecodeError as e:
            if first_err is None:
                first_err = e
        pos = idx + 1
    return candidates, first_err


def _parse_json(text: str) -> Dict[str, Any]:
    """採点モデルの出力から JSON オブジェクトを堅牢に抽出し、型・範囲を検証する。"""
    raw_stripped = text.strip()
    if not raw_stripped:
        raise ValueError("judge が空の応答を返しました")

    # // 行コメントを文字列リテラル外でのみ除去した版・原文・コードフェンス以降を順に探索する
    sources: List[str] = [_strip_json_comments(raw_stripped), raw_stripped]
    for m in _CODE_FENCE_OPEN_RE.finditer(raw_stripped):
        tail = raw_stripped[m.end() :]
        sources.append(_strip_json_comments(tail))
        sources.append(tail)

    seen_sources = set()
    all_candidates: List[Dict[str, Any]] = []
    first_decode_err: Optional[json.JSONDecodeError] = None

    for src in sources:
        if src in seen_sources:
            continue
        seen_sources.add(src)
        try:
            whole = json.loads(src)
            if isinstance(whole, dict):
                try:
                    return _validate_judge_payload(whole)
                except ValueError:
                    all_candidates.append(whole)
        except json.JSONDecodeError:
            pass

        candidates, decode_err = _extract_dict_candidates(src)
        if decode_err is not None and first_decode_err is None:
            first_decode_err = decode_err
        for cand in candidates:
            try:
                return _validate_judge_payload(cand)
            except ValueError:
                all_candidates.append(cand)

    if all_candidates:
        # 採点スキーマの主要キーを多く含む dict を優先して具体的な検証エラーを送出する
        preferred = sorted(
            all_candidates,
            key=lambda d: sum(1 for k in _JUDGE_EXPECTED_KEYS if k in d),
            reverse=True,
        )[0]
        return _validate_judge_payload(preferred)

    if first_decode_err is not None:
        raise ValueError(
            f"judge の JSON パースに失敗しました: {first_decode_err}: {raw_stripped[:300]}"
        ) from first_decode_err

    raise ValueError(f"judge が JSON を返しませんでした: {text[:300]}")


def compute_score(j: Dict[str, Any], n_points: int) -> Dict[str, Any]:
    """採点 JSON と必須ポイント数から 0〜100 スコアと正答判定を算出する。"""
    correctness = _parse_int_in_range(j.get("correctness", 0), "correctness", 0, 2)
    grounded = _parse_int_in_range(j.get("grounded", 0), "grounded", 0, 2)
    has_error = bool(j.get("has_error"))

    covered = j.get("key_points_covered") or []
    if n_points > 0:
        matched = sum(1 for c in covered[:n_points] if c is True)
        coverage = min(1.0, max(0.0, matched / n_points))
    else:
        coverage = 1.0 if correctness == 2 else 0.0

    score = 60 * correctness / 2 + 30 * coverage + 10 * grounded / 2
    if has_error:
        score = min(score, 30.0)
    passed = (correctness == 2) and (not has_error) and (coverage >= 0.5)

    return {
        "correctness": correctness,
        "coverage": round(coverage, 3),
        "grounded": grounded,
        "has_error": has_error,
        "score": round(score, 1),
        "pass": passed,
    }


def _format_citations(citations: List[Any]) -> str:
    """出典リスト（dict または文字列）を箇条書き文字列へ整形する。"""
    items: List[str] = []
    for c in citations:
        if not c:
            continue
        if isinstance(c, dict):
            url = c.get("url") or c.get("uri") or ""
            title = c.get("title") or ""
            if url and title:
                items.append(f"{title} ({url})")
            elif url:
                items.append(url)
            else:
                items.append(str(c))
        else:
            items.append(str(c))
    return _bullets(items)


def judge(
    q: Dict[str, Any],
    answer: str,
    citations: Optional[List[Any]] = None,
    judge_cfg: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """1 問の回答を Gemini 採点者 (temperature=0 固定) で評価する。"""
    cfg = judge_cfg or {}
    model = cfg.get("model") or DEFAULT_MODEL
    # R2 制約により judge の temperature は常に 0 に固定する
    temperature = 0
    max_tokens = max(int(cfg.get("max_tokens") or 8192), 8192)
    timeout = cfg.get("timeout", 180)
    thinking_level = cfg.get("thinking_level")

    prompt = JUDGE_TEMPLATE.format(
        question=q["question"],
        reference=q.get("reference_answer", "(なし)"),
        key_points=_bullets(q.get("key_points", [])),
        must_not=_bullets(q.get("must_not", [])),
        notes=q.get("judge_notes", "(なし)"),
        answer=answer or "(空の回答)",
        citations=_format_citations(citations or []),
    )

    res = gemini_generate(
        prompt,
        model=model,
        system_prompt=JUDGE_SYSTEM,
        temperature=temperature,
        max_tokens=max_tokens,
        search=False,
        response_mime_type="application/json",
        timeout=timeout,
        thinking_level=thinking_level,
    )
    parsed = _parse_json(res["text"])
    result = compute_score(parsed, len(q.get("key_points", [])))
    result.update(
        {
            "key_points_covered": parsed.get("key_points_covered"),
            "error_detail": parsed.get("error_detail", ""),
            "comment": parsed.get("comment", ""),
            "judge_cost": res["cost"],
            "judge_model": model,
            "temperature": temperature,
        }
    )
    return result


# PROJECT.md のインターフェース契約に合わせたエイリアス
judge_answer = judge


def _parse_citations_arg(raw: Optional[str]) -> List[Any]:
    """CLI の --citations 引数（JSON 配列またはカンマ区切り URL）を解釈する。"""
    if not raw:
        return []
    stripped = raw.strip()
    if stripped.startswith("["):
        data = json.loads(stripped)
        if not isinstance(data, list):
            raise SystemExit("--citations の JSON は配列である必要があります")
        return data
    return [{"url": u.strip()} for u in stripped.split(",") if u.strip()]


def main() -> None:
    """単体採点用 CLI エントリポイント。"""
    ap = argparse.ArgumentParser(
        description="MIRAI G Bot 回答採点 CLI（temperature=0 で 4 項目を評価）"
    )
    ap.add_argument(
        "--questions",
        default=str(BENCH_DIR / "questions" / "gov_basic.jsonl"),
        help="質問セット JSONL のパス（--question-id 指定時に参照）",
    )
    ap.add_argument("--question-id", help="質問セット内の問題 ID（例: proc-001）")
    ap.add_argument("--question-text", help="直接指定する質問文（--question-id 未指定時）")
    ap.add_argument("--reference", default="(なし)", help="直接指定時の参考解答")
    ap.add_argument(
        "--key-points",
        default="",
        help="直接指定時の必須ポイント（カンマ区切り）",
    )
    ap.add_argument(
        "--must-not",
        default="",
        help="直接指定時の NG 内容（カンマ区切り）",
    )
    ap.add_argument(
        "--answer",
        required=True,
        help="採点対象の回答文字列（'-' を指定すると標準入力から読み込む）",
    )
    ap.add_argument(
        "--citations",
        default="",
        help="出典リスト（JSON 配列またはカンマ区切り URL）",
    )
    ap.add_argument("--model", default=DEFAULT_MODEL, help=f"採点モデル（既定: {DEFAULT_MODEL}）")
    args = ap.parse_args()

    load_env()

    if args.question_id:
        qpath = Path(args.questions)
        if not qpath.is_absolute() and not qpath.exists():
            qpath = BENCH_DIR / qpath
        questions = read_jsonl(qpath)
        matched = [q for q in questions if q.get("id") == args.question_id]
        if not matched:
            raise SystemExit(f"質問 ID が見つかりません: {args.question_id}")
        q_obj = matched[0]
    elif args.question_text:
        q_obj = {
            "id": "custom",
            "question": args.question_text,
            "reference_answer": args.reference,
            "key_points": [x.strip() for x in args.key_points.split(",") if x.strip()],
            "must_not": [x.strip() for x in args.must_not.split(",") if x.strip()],
        }
    else:
        raise SystemExit("--question-id または --question-text のいずれかを指定してください")

    answer_text = sys.stdin.read() if args.answer == "-" else args.answer
    citations = _parse_citations_arg(args.citations)
    result = judge(q_obj, answer_text, citations, {"model": args.model, "temperature": 0})
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
