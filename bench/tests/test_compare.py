"""compare.py の一覧表示・絞り込み・2実行比較・異常系テスト。"""
from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from bench import compare


def _make_run_dir(
    base: Path,
    dirname: str,
    *,
    name: str,
    target_desc: str,
    judge_model: str = "gemini-4-neon",
    questions_file: str = "questions/gov_basic.jsonl",
    rows: list,
) -> Path:
    """テスト用のダミー結果ディレクトリを作成する。"""
    d = base / dirname
    d.mkdir(parents=True, exist_ok=True)
    n = len(rows)
    pass_rate = sum(1 for r in rows if r["judge"]["pass"]) / n if n else 0.0
    mean_score = sum(r["judge"]["score"] for r in rows) / n if n else 0.0
    by_cat = {}
    for r in rows:
        c = r["category"]
        by_cat.setdefault(c, []).append(r)
    summary = {
        "name": name,
        "started_at": "2026-12-01T12:00:00",
        "target_desc": target_desc,
        "judge_model": judge_model,
        "questions_file": questions_file,
        "overall": {
            "n": n,
            "pass_rate": round(pass_rate, 4),
            "pass_rate_ci95": [0.1, 0.9],
            "mean_score": round(mean_score, 2),
            "error_rate": 0.0,
            "grounded_rate": 0.5,
        },
        "by_category": {
            c: {"n": len(rs), "pass_rate": sum(1 for r in rs if r["judge"]["pass"]) / len(rs)}
            for c, rs in by_cat.items()
        },
        "latency_s": {"p50": 1.2},
        "cost_usd": {"answer": 0.01, "judge": 0.02},
    }
    (d / "summary.json").write_text(json.dumps(summary, ensure_ascii=False), encoding="utf-8")
    (d / "results.jsonl").write_text(
        "\n".join(json.dumps(r, ensure_ascii=False) for r in rows), encoding="utf-8"
    )
    return d


class TestCompare(unittest.TestCase):
    """一覧表示・--last・--filter・--category・2実行比較・異常系を検証する。"""

    def test_compare_two_runs_and_filters(self) -> None:
        """2 実行比較で改善・悪化・変化なし、および一覧/フィルタ/カテゴリ表が正しく出力されること。"""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            run_a = _make_run_dir(
                root,
                "20261201-100000_baseline",
                name="baseline",
                target_desc="gemini-4-neon / search=none",
                rows=[
                    {"id": "q-1", "category": "手続き", "judge": {"pass": False, "score": 50.0}},
                    {"id": "q-2", "category": "税", "judge": {"pass": True, "score": 90.0}},
                    {"id": "q-3", "category": "選挙", "judge": {"pass": True, "score": 95.0}},
                ],
            )
            run_b = _make_run_dir(
                root,
                "20261201-110000_search",
                name="google_search",
                target_desc="gemini-4-neon / search=google_search",
                rows=[
                    {"id": "q-1", "category": "手続き", "judge": {"pass": True, "score": 95.0}},
                    {"id": "q-2", "category": "税", "judge": {"pass": False, "score": 40.0}},
                    {"id": "q-3", "category": "選挙", "judge": {"pass": True, "score": 95.0}},
                ],
            )

            out_two = compare.main([str(run_a), str(run_b), "--category"])
            self.assertIn("改善 1 問 / 悪化 1 問 / 変化なし 1 問 / 共通 3 問", out_two)
            self.assertIn("✅ 改善 q-1", out_two)
            self.assertIn("❌ 悪化 q-2", out_two)
            self.assertIn("| 手続き |", out_two)

            out_filter = compare.main(["--results-dir", str(root), "--filter", "google_search"])
            self.assertIn("20261201-110000_search", out_filter)
            self.assertNotIn("20261201-100000_baseline", out_filter)

            out_last = compare.main(["--results-dir", str(root), "--last", "1"])
            self.assertIn("20261201-110000_search", out_last)
            self.assertNotIn("20261201-100000_baseline", out_last)

    def test_compare_mismatch_warnings_and_errors(self) -> None:
        """judge_model/questions_file 不一致時の警告、および存在しないパス等のエラー処理を検証する。"""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            run_a = _make_run_dir(
                root,
                "run_a",
                name="a",
                target_desc="t1",
                judge_model="gemini-4-neon",
                questions_file="q1.jsonl",
                rows=[{"id": "q-1", "category": "税", "judge": {"pass": True, "score": 90.0}}],
            )
            run_b = _make_run_dir(
                root,
                "run_b",
                name="b",
                target_desc="t2",
                judge_model="other-model",
                questions_file="q2.jsonl",
                rows=[{"id": "q-1", "category": "税", "judge": {"pass": True, "score": 90.0}}],
            )
            out = compare.main([str(run_a), str(run_b)])
            self.assertIn("⚠ judge モデルが混在しています", out)
            self.assertIn("⚠ 質問セットが混在しています", out)

            with self.assertRaises(SystemExit):
                compare.main([str(root / "not_exists")])

            empty_dir = root / "empty"
            empty_dir.mkdir()
            with self.assertRaises(SystemExit):
                compare.main(["--results-dir", str(empty_dir)])


if __name__ == "__main__":
    unittest.main()
