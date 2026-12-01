#!/usr/bin/env python3
"""ベンチマーク実行結果の一覧表示・比較 CLI。

使用例:
  python3 bench/compare.py                              # results/ 配下の全実行を一覧
  python3 bench/compare.py --last 3                     # 直近 3 件を表示
  python3 bench/compare.py bench/results/A bench/results/B  # A を基準に B を比較（改善/悪化表示）
  python3 bench/compare.py --filter baseline --category # 絞り込み＋カテゴリ別正答率
"""
from __future__ import annotations

if __package__ in (None, ""):
    import sys
    from pathlib import Path

    _REPO_ROOT = str(Path(__file__).resolve().parent.parent)
    if _REPO_ROOT not in sys.path:
        sys.path.insert(0, _REPO_ROOT)

import argparse
from collections import defaultdict
import json
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence

from bench.common import BENCH_DIR, read_jsonl


def load_run(d: Path) -> Dict[str, Any]:
    """結果ディレクトリから summary.json と results.jsonl を読み込む。"""
    summary_path = d / "summary.json"
    if not summary_path.is_file():
        raise SystemExit(f"summary.json が見つかりません: {d}")
    s = json.loads(summary_path.read_text(encoding="utf-8"))
    results_path = d / "results.jsonl"
    rows = read_jsonl(results_path) if results_path.exists() else []
    per_q: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    for r in rows:
        if not r.get("error") and r.get("judge"):
            per_q[r["id"]].append(r["judge"])
    s["_per_q"] = {
        k: {
            "pass": sum(1 for j in v if j["pass"]) / len(v),
            "score": sum(j["score"] for j in v) / len(v),
        }
        for k, v in per_q.items()
    }
    s["_dir"] = d
    return s


def pct(x: Optional[float]) -> str:
    """比率 (0.0..1.0) をパーセント文字列へ整形する。"""
    return "-" if x is None else f"{x * 100:.1f}%"


def _resolve_run_dir(raw: str, results_dir: Path) -> Path:
    """実行ディレクトリパスをカレント・results_dir・BENCH_DIR の順で解決する。"""
    p = Path(raw)
    if p.exists():
        return p
    if (results_dir / raw).exists():
        return results_dir / raw
    if (BENCH_DIR / raw).exists():
        return BENCH_DIR / raw
    raise SystemExit(f"結果ディレクトリが見つかりません: {raw}")


def format_comparison(runs: List[Dict[str, Any]], *, show_category: bool = False) -> str:
    """実行リストから Markdown 比較表および 2 実行間の問題別差分テキストを生成する。"""
    lines: List[str] = []

    judges = {r.get("judge_model") for r in runs}
    qfiles = {r.get("questions_file") for r in runs}
    if len(judges) > 1:
        lines.append(f"⚠ judge モデルが混在しています {sorted(str(x) for x in judges)}: スコアを直接比較できません")
        lines.append("")
    if len(qfiles) > 1:
        lines.append(f"⚠ 質問セットが混在しています {sorted(str(x) for x in qfiles)}")
        lines.append("")

    base = runs[0]
    lines.append("| 実行 | ターゲット | n | 正答率 | 95%CI | Δ正答率 | 平均スコア | 誤り率 | 出典 | p50秒 | コスト$ |")
    lines.append("|---|---|---:|---:|---|---:|---:|---:|---:|---:|---:|")
    for r in runs:
        o = r.get("overall") or {}
        if not o.get("n"):
            lines.append(
                f"| {r['_dir'].name} | {r.get('target_desc', '-')} | 0 | - | - | - | - | - | - | - | - |"
            )
            continue
        base_pr = (base.get("overall") or {}).get("pass_rate")
        if r is base or base_pr is None:
            delta = ""
        else:
            delta = f"{(o['pass_rate'] - base_pr) * 100:+.1f}pt"
        ci = f"{o['pass_rate_ci95'][0] * 100:.0f}–{o['pass_rate_ci95'][1] * 100:.0f}"
        cost = (r.get("cost_usd") or {}).get("answer", 0.0) + (r.get("cost_usd") or {}).get("judge", 0.0)
        p50 = (r.get("latency_s") or {}).get("p50")
        p50_str = "-" if p50 is None else str(p50)
        lines.append(
            f"| {r['_dir'].name} | {r.get('target_desc', '-')} | {o['n']} | {pct(o['pass_rate'])} | {ci} | "
            f"{delta} | {o['mean_score']} | {pct(o['error_rate'])} | {pct(o['grounded_rate'])} | "
            f"{p50_str} | {cost:.3f} |"
        )

    if show_category:
        cats = sorted({c for r in runs for c in (r.get("by_category") or {})})
        if cats:
            lines.append("")
            lines.append("| カテゴリ | " + " | ".join(r["_dir"].name for r in runs) + " |")
            lines.append("|---|" + "---:|" * len(runs))
            for c in cats:
                cells = [pct((r.get("by_category") or {}).get(c, {}).get("pass_rate")) for r in runs]
                lines.append(f"| {c} | " + " | ".join(cells) + " |")

    if len(runs) == 2:
        a, b = runs
        common_ids = sorted(set(a["_per_q"]) & set(b["_per_q"]))
        better = [
            (qid, a["_per_q"][qid], b["_per_q"][qid])
            for qid in common_ids
            if b["_per_q"][qid]["pass"] > a["_per_q"][qid]["pass"]
        ]
        worse = [
            (qid, a["_per_q"][qid], b["_per_q"][qid])
            for qid in common_ids
            if b["_per_q"][qid]["pass"] < a["_per_q"][qid]["pass"]
        ]
        unchanged_count = len(common_ids) - len(better) - len(worse)
        lines.append("")
        lines.append(f"## 問題ごとの変化 ({a['_dir'].name} → {b['_dir'].name})")
        lines.append(
            f"改善 {len(better)} 問 / 悪化 {len(worse)} 問 / 変化なし {unchanged_count} 問 / 共通 {len(common_ids)} 問"
        )
        for label, xs in (("✅ 改善", better), ("❌ 悪化", worse)):
            for qid, x, y in xs:
                lines.append(
                    f"  {label} {qid}: 正答 {pct(x['pass'])}→{pct(y['pass'])}  スコア {x['score']:.0f}→{y['score']:.0f}"
                )

    return "\n".join(lines)


def main(argv: Optional[Sequence[str]] = None) -> str:
    """比較結果を表示し、出力文字列を返す。"""
    ap = argparse.ArgumentParser(description="MIRAI G Bot ベンチマーク実行結果の比較 CLI")
    ap.add_argument("runs", nargs="*", help="比較対象の結果ディレクトリ（省略時は results/ 配下の全て）")
    ap.add_argument("--results-dir", default=str(BENCH_DIR / "results"), help="結果一覧の探索ディレクトリ")
    ap.add_argument("--last", type=int, help="末尾 N 件の結果のみ表示")
    ap.add_argument("--filter", help="実行名またはターゲット説明に含まれる文字列で絞り込む")
    ap.add_argument("--category", action="store_true", help="カテゴリ別の正答率も表示する")
    args = ap.parse_args(argv)

    results_dir = Path(args.results_dir)
    if args.runs:
        dirs = [_resolve_run_dir(r, results_dir) for r in args.runs]
    else:
        if not results_dir.is_dir():
            raise SystemExit(f"結果ディレクトリが存在しません: {results_dir}")
        dirs = sorted(
            p for p in results_dir.iterdir() if p.is_dir() and (p / "summary.json").exists()
        )

    runs = [load_run(d) for d in dirs]
    if args.filter:
        runs = [
            r
            for r in runs
            if args.filter in r.get("name", "") or args.filter in r.get("target_desc", "")
        ]
    if args.last is not None:
        if args.last <= 0:
            raise SystemExit("--last は 1 以上を指定してください")
        runs = runs[-args.last :]
    if not runs:
        raise SystemExit("比較する結果がありません")

    output = format_comparison(runs, show_category=args.category)
    print(output)
    return output


if __name__ == "__main__":
    main()
