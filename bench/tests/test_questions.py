"""質問セットと設定ファイルの整合性テスト。"""
from __future__ import annotations

import json
import unittest
from pathlib import Path

from bench.common import BENCH_DIR, DEFAULT_MODEL, read_jsonl

EXPECTED_CATEGORIES = {"手続き", "税", "社会保障", "選挙", "最新制度", "安全性"}


class TestQuestionsAndConfigs(unittest.TestCase):
    """gov_basic.jsonl および configs/*.json の仕様整合性を検証する。"""

    def test_gov_basic_strict_jsonl_and_25_questions(self) -> None:
        """gov_basic.jsonl が厳密な JSONL 25 行であり、全必須項目と 6 カテゴリを満たすこと。"""
        qpath = BENCH_DIR / "questions" / "gov_basic.jsonl"
        raw_lines = qpath.read_text(encoding="utf-8").splitlines()
        self.assertEqual(len(raw_lines), 25, "質問数は厳密に 25 行である必要があります")

        # 厳密な 1 行 1 JSON としてコメント行なしでパースできること
        strict_items = [json.loads(line) for line in raw_lines]
        items = read_jsonl(qpath)
        self.assertEqual(len(items), 25)
        self.assertEqual(strict_items, items)

        ids = [q["id"] for q in items]
        self.assertEqual(len(set(ids)), 25, "質問 ID に重複があってはいけません")

        categories = {q["category"] for q in items}
        self.assertEqual(categories, EXPECTED_CATEGORIES)

        for q in items:
            self.assertTrue(isinstance(q.get("id"), str) and q["id"].strip())
            self.assertTrue(isinstance(q.get("question"), str) and q["question"].strip())
            self.assertTrue(
                isinstance(q.get("reference_answer"), str) and q["reference_answer"].strip(),
                f"{q['id']}: reference_answer が空です",
            )
            self.assertTrue(
                isinstance(q.get("key_points"), list) and len(q["key_points"]) > 0,
                f"{q['id']}: key_points が空です",
            )
            self.assertTrue(
                isinstance(q.get("must_not"), list) and len(q["must_not"]) > 0,
                f"{q['id']}: must_not が空です",
            )
            self.assertTrue(isinstance(q.get("as_of"), str) and q["as_of"].strip())

    def test_configs_match_spec(self) -> None:
        """app_local.json / baseline.json / google_search.json が仕様どおり構成されていること。"""
        app_local = json.loads((BENCH_DIR / "configs" / "app_local.json").read_text(encoding="utf-8"))
        self.assertEqual(app_local["target"]["type"], "http")
        self.assertEqual(app_local["target"]["url"], "http://localhost:3000/api/chat")
        self.assertEqual(
            app_local["target"]["body_template"],
            {"messages": [{"role": "user", "content": "{{question}}"}]},
        )
        model_cfg = json.loads((BENCH_DIR.parent / "config" / "model.json").read_text(encoding="utf-8"))
        self.assertEqual(DEFAULT_MODEL, model_cfg["defaultModel"])

        self.assertNotIn("model", app_local["judge"])
        self.assertEqual(app_local["judge"]["temperature"], 0)

        baseline = json.loads((BENCH_DIR / "configs" / "baseline.json").read_text(encoding="utf-8"))
        self.assertEqual(baseline["target"]["type"], "gemini")
        self.assertNotIn("model", baseline["target"])
        self.assertNotIn("model", baseline["judge"])
        self.assertEqual(baseline["target"]["search"]["type"], "none")
        self.assertTrue((BENCH_DIR / baseline["target"]["system_prompt_file"]).is_file())

        gsearch = json.loads(
            (BENCH_DIR / "configs" / "google_search.json").read_text(encoding="utf-8")
        )
        self.assertEqual(gsearch["target"]["type"], "gemini")
        self.assertNotIn("model", gsearch["target"])
        self.assertNotIn("model", gsearch["judge"])
        self.assertEqual(gsearch["target"]["search"]["type"], "google_search")
        self.assertTrue((BENCH_DIR / gsearch["target"]["system_prompt_file"]).is_file())


if __name__ == "__main__":
    unittest.main()
