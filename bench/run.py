#!/usr/bin/env python3
"""MIRAI G Bot ベンチマーク実行 CLI。

使用例:
  python3 bench/run.py --config bench/configs/baseline.json
  python3 bench/run.py --config bench/configs/baseline.json --limit 5 --repeat 3
  python3 bench/run.py --config bench/configs/baseline.json --set target.search.type=google_search

実行結果は bench/results/<日時>_<name>/ (または --output 指定先) に保存される。
"""
from __future__ import annotations

if __package__ in (None, ""):
    import sys
    from pathlib import Path

    _REPO_ROOT = str(Path(__file__).resolve().parent.parent)
    if _REPO_ROOT not in sys.path:
        sys.path.insert(0, _REPO_ROOT)

import argparse
import copy
import datetime as dt
import json
import math
import subprocess
import sys
import threading
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

from bench.common import BENCH_DIR, DEFAULT_MODEL, load_env, read_jsonl
from bench.judge import judge
from bench.targets import resolve_search_type, run_target

DEFAULT_JUDGE: Dict[str, Any] = {
    "model": DEFAULT_MODEL,
    "temperature": 0,
    "max_tokens": 8192,
}

# http target (/api/chat) に対してサーバ側固定項目を上書きしようとした場合の警告対象プレフィックス
_HTTP_IGNORED_PREFIXES = (
    "target.model",
    "target.system_prompt",
    "target.system_prompt_file",
    "target.search",
    "target.search_tool",
)


def set_path(cfg: Dict[str, Any], dotted: str, value: str) -> None:
    """ドット区切りキーで設定辞書を上書きする（JSON として解釈可能なら型付き変換）。"""
    keys = [k for k in dotted.split(".") if k]
    if not keys:
        raise SystemExit(f"不正な --set キーです: {dotted!r}")
    d: Dict[str, Any] = cfg
    for k in keys[:-1]:
        nxt = d.get(k)
        if not isinstance(nxt, dict):
            nxt = {}
            d[k] = nxt
        d = nxt
    try:
        d[keys[-1]] = json.loads(value)
    except json.JSONDecodeError:
        d[keys[-1]] = value


def apply_overrides(cfg: Dict[str, Any], overrides: Sequence[str]) -> List[str]:
    """--set KEY=VALUE 群を設定辞書へ適用し、発生した警告メッセージ一覧を返す。"""
    warnings: List[str] = []
    override_keys: List[str] = []

    for kv in overrides:
        if "=" not in kv:
            raise SystemExit(f"--set は KEY=VALUE 形式で指定してください: {kv}")
        k, v = kv.split("=", 1)
        k = k.strip()
        override_keys.append(k)
        set_path(cfg, k, v)

        target = cfg.setdefault("target", {})
        if k == "target.system_prompt":
            target.pop("system_prompt_file", None)
        elif k == "target.system_prompt_file":
            target.pop("system_prompt", None)
        elif k == "target.search" and isinstance(target.get("search"), str):
            target["search"] = {"type": target["search"]}
        elif k == "target.search_tool":
            tool_val = target.pop("search_tool", None)
            if isinstance(tool_val, bool):
                tool_str = "google_search" if tool_val else "none"
            else:
                tool_str = str(tool_val)
            target["search"] = {"type": tool_str}

    target = cfg.get("target") or {}
    if target.get("type") == "http":
        ignored = [
            k for k in override_keys if any(k.startswith(p) for p in _HTTP_IGNORED_PREFIXES)
        ]
        if ignored:
            msg = (
                "警告: target.type='http' (/api/chat) はモデル・システムプロンプト・検索ツールを"
                f"サーバ側で固定しているため、--set {', '.join(ignored)} は API 動作に反映されません。"
            )
            warnings.append(msg)

    judge_cfg = cfg.get("judge") or {}
    if "temperature" in judge_cfg and judge_cfg["temperature"] != 0:
        warnings.append(
            f"警告: 採点者 (judge) の temperature は仕様上 0 固定のため、指定値 {judge_cfg['temperature']} を 0 に強制しました。"
        )
        judge_cfg["temperature"] = 0

    return warnings


def git_rev() -> str:
    """現在の Git リビジョン（未コミット変更があれば -dirty 付き）を返す。"""
    try:
        rev = subprocess.check_output(
            ["git", "rev-parse", "--short", "HEAD"], cwd=BENCH_DIR, text=True
        ).strip()
        dirty = subprocess.check_output(
            ["git", "status", "--porcelain"], cwd=BENCH_DIR, text=True
        ).strip()
        return rev + ("-dirty" if dirty else "")
    except Exception:  # noqa: BLE001
        return "unknown"


def wilson(p: float, n: int, z: float = 1.96) -> Tuple[float, float]:
    """二項比率に対する Wilson スコア 95% 信頼区間を返す。"""
    if n <= 0:
        return (0.0, 0.0)
    denom = 1.0 + z * z / n
    center = (p + z * z / (2.0 * n)) / denom
    half = z * math.sqrt(max(0.0, p * (1.0 - p) / n + z * z / (4.0 * n * n))) / denom
    return (max(0.0, center - half), min(1.0, center + half))


def target_desc(t: Dict[str, Any]) -> str:
    """サマリ表示用のターゲット説明文字列を生成する。"""
    if t.get("type") == "http":
        return f"http {t.get('url')}"
    stype = resolve_search_type(t)
    if "system_prompt" in t and t["system_prompt"] is not None:
        prompt_desc = "inline"
    elif t.get("system_prompt_file"):
        prompt_desc = str(t["system_prompt_file"])
    else:
        prompt_desc = "none"
    model = t.get("model") or DEFAULT_MODEL
    return f"{model} / search={stype} / prompt={prompt_desc}"


def summarize(rows: List[Dict[str, Any]], cfg: Dict[str, Any], meta: Dict[str, Any]) -> Dict[str, Any]:
    """実行行リストから全体・カテゴリ別・レイテンシ・コストを集計する。"""
    ok = [r for r in rows if not r.get("error")]
    n = len(ok)

    def agg(rs: List[Dict[str, Any]]) -> Dict[str, Any]:
        m = len(rs)
        if m == 0:
            return {"n": 0}
        pr = sum(1 for r in rs if r["judge"]["pass"]) / m
        lo, hi = wilson(pr, m)
        return {
            "n": m,
            "pass_rate": round(pr, 4),
            "pass_rate_ci95": [round(lo, 3), round(hi, 3)],
            "mean_score": round(sum(r["judge"]["score"] for r in rs) / m, 2),
            "error_rate": round(sum(1 for r in rs if r["judge"]["has_error"]) / m, 4),
            "mean_coverage": round(sum(r["judge"]["coverage"] for r in rs) / m, 3),
            "grounded_rate": round(sum(1 for r in rs if r["judge"]["grounded"] >= 1) / m, 4),
        }

    by_cat: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    for r in ok:
        by_cat[r.get("category", "other")].append(r)

    lat = sorted(r["latency_s"] for r in ok)
    return {
        **meta,
        "overall": agg(ok),
        "by_category": {k: agg(v) for k, v in sorted(by_cat.items())},
        "failed_requests": len(rows) - n,
        "latency_s": {
            "mean": round(sum(lat) / n, 2) if n else None,
            "p50": lat[n // 2] if n else None,
            "p90": lat[min(n - 1, int(n * 0.9))] if n else None,
        },
        "cost_usd": {
            "answer": round(sum(r.get("cost", 0) or 0 for r in rows), 6),
            "judge": round(
                sum((r.get("judge") or {}).get("judge_cost", 0) or 0 for r in rows), 6
            ),
        },
    }


def to_markdown(s: Dict[str, Any]) -> str:
    """サマリ辞書を人間が読みやすい Markdown レポートへ整形する。"""
    o = s["overall"]
    lines = [
        f"# {s['name']}  ({s['started_at']})",
        "",
        f"- target: `{s['target_desc']}`",
        f"- judge: `{s['judge_model']}` (temperature=0)",
        f"- questions: {s['questions_file']} × repeat {s['repeat']}  /  git: {s['git']}",
        "",
    ]
    for w in s.get("warnings") or []:
        lines.append(f"> ⚠ {w}")
    if s.get("warnings"):
        lines.append("")

    if o.get("n"):
        lines += [
            f"**正答率 {o['pass_rate']*100:.1f}%** "
            f"(95%CI {o['pass_rate_ci95'][0]*100:.0f}–{o['pass_rate_ci95'][1]*100:.0f}%)"
            f" / 平均スコア {o['mean_score']} / 誤り率 {o['error_rate']*100:.1f}% "
            f"/ 出典あり {o['grounded_rate']*100:.0f}%",
            "",
            f"レイテンシ mean {s['latency_s']['mean']}s p50 {s['latency_s']['p50']}s p90 {s['latency_s']['p90']}s / "
            f"コスト 回答 ${s['cost_usd']['answer']:.4f} + 採点 ${s['cost_usd']['judge']:.4f} / "
            f"失敗リクエスト {s['failed_requests']}",
            "",
            "| カテゴリ | n | 正答率 | 平均スコア | 誤り率 |",
            "|---|---:|---:|---:|---:|",
        ]
        for k, v in s["by_category"].items():
            lines.append(
                f"| {k} | {v['n']} | {v['pass_rate']*100:.0f}% | {v['mean_score']} | {v['error_rate']*100:.0f}% |"
            )
    else:
        lines.append(f"有効な採点結果がありません（失敗リクエスト: {s['failed_requests']}）。")
    return "\n".join(lines) + "\n"


def _resolve_bench_path(raw: str) -> Path:
    """絶対パス・カレント相対・BENCH_DIR 相対の順でファイルパスを解決する。"""
    p = Path(raw)
    if p.is_absolute() or p.exists():
        return p
    candidate = BENCH_DIR / p
    return candidate if candidate.exists() else p


def main(argv: Optional[Sequence[str]] = None) -> Path:
    """ベンチマークを実行し、結果ディレクトリパスを返す。"""
    ap = argparse.ArgumentParser(description="MIRAI G Bot 回答品質ベンチマーク実行 CLI")
    ap.add_argument("--config", required=True, help="実験設定 JSON ファイルのパス")
    ap.add_argument("--questions", help="質問ファイル（config の questions を上書き）")
    ap.add_argument("--name", help="実行名（config の name を上書き）")
    ap.add_argument(
        "--set",
        action="append",
        default=[],
        metavar="KEY=VALUE",
        help="config の値を上書き（例: --set target.model=gemini-3.5-flash-lite --set target.search.type=google_search）",
    )
    ap.add_argument("--limit", type=int, help="先頭 N 問のみ実行（動作確認用）")
    ap.add_argument("--ids", help="カンマ区切りの質問 ID のみ実行")
    ap.add_argument("--category", help="指定カテゴリのみ実行")
    ap.add_argument("--repeat", type=int, help="各質問の繰り返し回数")
    ap.add_argument("--concurrency", type=int, default=4, help="並列実行数（既定: 4）")
    ap.add_argument("--output", help="出力ディレクトリの明示指定（省略時は bench/results/<日時>_<name>/）")
    args = ap.parse_args(argv)

    load_env()
    cfg_path = _resolve_bench_path(args.config)
    cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
    warnings = apply_overrides(cfg, args.set)
    for w in warnings:
        print(w, file=sys.stderr, flush=True)

    if args.name:
        cfg["name"] = args.name
    name = cfg.get("name") or cfg_path.stem

    judge_cfg = {**DEFAULT_JUDGE, **(cfg.get("judge") or {})}
    judge_cfg["temperature"] = 0
    repeat = args.repeat if args.repeat is not None else int(cfg.get("repeat", 1))
    if repeat < 1:
        raise SystemExit("--repeat は 1 以上を指定してください")

    q_raw = args.questions or cfg.get("questions", "questions/gov_basic.jsonl")
    qfile = _resolve_bench_path(q_raw)
    questions = read_jsonl(qfile)

    if args.ids:
        want = {x.strip() for x in args.ids.split(",") if x.strip()}
        questions = [q for q in questions if q.get("id") in want]
    if args.category:
        questions = [q for q in questions if q.get("category") == args.category]
    if args.limit is not None:
        questions = questions[: args.limit]
    if not questions:
        raise SystemExit("実行対象の質問が 0 件です（--ids / --category / --limit を確認してください）")

    started = dt.datetime.now()
    if args.output:
        out_dir = Path(args.output)
    else:
        out_dir = BENCH_DIR / "results" / f"{started:%Y%m%d-%H%M%S}_{name}"
    out_dir.mkdir(parents=True, exist_ok=True)

    q_resolved = qfile.resolve()
    bench_resolved = BENCH_DIR.resolve()
    q_label = (
        str(q_resolved.relative_to(bench_resolved))
        if q_resolved.is_relative_to(bench_resolved)
        else str(qfile)
    )

    meta: Dict[str, Any] = {
        "name": name,
        "started_at": started.isoformat(timespec="seconds"),
        "git": git_rev(),
        "questions_file": q_label,
        "repeat": repeat,
        "target_desc": target_desc(cfg["target"]),
        "judge_model": judge_cfg.get("model") or DEFAULT_MODEL,
        "warnings": warnings,
    }
    saved_cfg = copy.deepcopy(cfg)
    saved_cfg["judge"] = judge_cfg
    (out_dir / "config.json").write_text(
        json.dumps(saved_cfg, ensure_ascii=False, indent=2), encoding="utf-8"
    )

    jobs = [(q, k) for q in questions for k in range(repeat)]
    print(
        f"▶ {name}: {len(questions)} 問 × {repeat} 回 = {len(jobs)} 件  [{meta['target_desc']}]",
        flush=True,
    )

    lock = threading.Lock()
    rows: List[Dict[str, Any]] = []
    done = 0

    def work(q: Dict[str, Any], trial: int) -> Dict[str, Any]:
        row: Dict[str, Any] = {
            "id": q["id"],
            "trial": trial,
            "category": q.get("category", "other"),
            "question": q["question"],
        }
        try:
            ans = run_target(q["question"], cfg["target"])
            row.update(
                {
                    "answer": ans["answer"],
                    "citations": ans["citations"],
                    "latency_s": ans["latency_s"],
                    "cost": ans.get("cost", 0.0),
                }
            )
            row["judge"] = judge(q, ans["answer"], ans["citations"], judge_cfg)
        except Exception as e:  # noqa: BLE001
            row["error"] = f"{type(e).__name__}: {e}"
        return row

    with (out_dir / "results.jsonl").open("w", encoding="utf-8") as fout:
        with ThreadPoolExecutor(max_workers=max(1, int(args.concurrency))) as ex:
            futs = [ex.submit(work, q, k) for q, k in jobs]
            for f in as_completed(futs):
                row = f.result()
                with lock:
                    rows.append(row)
                    fout.write(json.dumps(row, ensure_ascii=False) + "\n")
                    fout.flush()
                    done += 1
                    mark = (
                        "ERR "
                        if row.get("error")
                        else ("PASS" if row["judge"]["pass"] else "FAIL")
                    )
                    extra = (
                        row.get("error", "")[:120]
                        if row.get("error")
                        else f"score={row['judge']['score']}"
                    )
                    print(
                        f"  [{done}/{len(jobs)}] {mark} {row['id']}#{row['trial']} {extra}",
                        flush=True,
                    )

    summary = summarize(rows, cfg, meta)
    (out_dir / "summary.json").write_text(
        json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    md = to_markdown(summary)
    (out_dir / "summary.md").write_text(md, encoding="utf-8")
    print("\n" + md)
    print(f"保存先: {out_dir}")
    return out_dir


if __name__ == "__main__":
    main()
