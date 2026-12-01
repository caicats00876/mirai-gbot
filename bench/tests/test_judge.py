"""judge.py の採点ロジック・JSON パース・temperature=0 固定・CLI テスト。"""
from __future__ import annotations

import io
import json
import unittest
from contextlib import redirect_stdout
from unittest import mock

from bench import judge


class TestJudge(unittest.TestCase):
    """compute_score, _parse_json, judge(), CLI を検証する。"""

    def test_compute_score_normal_and_edge_cases(self) -> None:
        """60/30/10 配点、has_error 上限 30、coverage 境界、n_points=0 が正しいこと。"""
        full = judge.compute_score(
            {"correctness": 2, "grounded": 2, "has_error": False, "key_points_covered": [True, True]},
            2,
        )
        self.assertEqual(full["score"], 100.0)
        self.assertTrue(full["pass"])

        # coverage < 0.5 は correctness=2 でも不合格
        low_cov = judge.compute_score(
            {
                "correctness": 2,
                "grounded": 2,
                "has_error": False,
                "key_points_covered": [True, False, False],
            },
            3,
        )
        self.assertFalse(low_cov["pass"])
        self.assertAlmostEqual(low_cov["coverage"], 0.333)

        # has_error=True はスコア上限 30 かつ pass=False
        err = judge.compute_score(
            {"correctness": 2, "grounded": 2, "has_error": True, "key_points_covered": [True, True]},
            2,
        )
        self.assertEqual(err["score"], 30.0)
        self.assertFalse(err["pass"])

        # n_points=0 の扱い
        zero_pts = judge.compute_score(
            {"correctness": 2, "grounded": 0, "has_error": False, "key_points_covered": []},
            0,
        )
        self.assertEqual(zero_pts["coverage"], 1.0)
        self.assertEqual(zero_pts["score"], 90.0)
        self.assertTrue(zero_pts["pass"])

        # key_points_covered の要素が bool 以外（例: "false", 1）でも True 扱いしないこと
        non_bool = judge.compute_score(
            {
                "correctness": 2,
                "grounded": 0,
                "has_error": False,
                "key_points_covered": ["false", 1],
            },
            2,
        )
        self.assertEqual(non_bool["coverage"], 0.0)
        self.assertEqual(non_bool["score"], 60.0)
        self.assertFalse(non_bool["pass"])

    def test_parse_json_fences_comments_and_url_preservation(self) -> None:
        """コードフェンスや // コメントを除去しつつ、文字列内の https:// URL を壊さないこと。"""
        raw = """```json
        {
          "key_points_covered": [true, false], // 網羅性
          "has_error": false,
          "error_detail": "",
          "correctness": 2,
          "grounded": 2,
          "comment": "https://www.digital.go.jp/ を参照しており正確です。"
        }
        ```"""
        parsed = judge._parse_json(raw)
        self.assertEqual(parsed["correctness"], 2)
        self.assertIn("https://www.digital.go.jp/", parsed["comment"])

        # 不正 JSON / 範囲外値 / 非 bool has_error / key_points_covered の非 bool 要素
        with self.assertRaises(ValueError):
            judge._parse_json("これは JSON ではありません")
        with self.assertRaises(ValueError):
            judge._parse_json('{"correctness": 3, "grounded": 1, "has_error": false}')
        with self.assertRaises(ValueError):
            judge._parse_json('{"correctness": 2, "grounded": 1, "has_error": "no"}')
        with self.assertRaises(ValueError):
            judge._parse_json(
                '{"correctness": 2, "grounded": 1, "has_error": false, "key_points_covered": ["false", true]}'
            )
        with self.assertRaises(ValueError):
            judge._parse_json(
                '{"correctness": 2, "grounded": 1, "has_error": false, "key_points_covered": [1, 0]}'
            )

    def test_parse_json_adversarial_fences_and_trailing_braces(self) -> None:
        """前置きコードフェンス・値内バッククォート・末尾の波括弧付き補足テキストに耐えられること。"""
        preface_fence = (
            "回答内のコード:\n```\nfoo\n```\n結果:\n"
            '```json\n{"correctness": 2, "grounded": 0, "has_error": false}\n```'
        )
        self.assertEqual(judge._parse_json(preface_fence)["correctness"], 2)

        inner_backtick = (
            '```json\n{"correctness": 2, "grounded": 0, "has_error": false, '
            '"comment": "```code``` を含む"}\n```'
        )
        self.assertIn("```code```", judge._parse_json(inner_backtick)["comment"])

        trailing_braces = (
            '{"correctness": 2, "grounded": 1, "has_error": false, "key_points_covered": [true]}\n'
            '補足: {詳細} および {"note": "extra"} を参照してください。'
        )
        parsed_trailing = judge._parse_json(trailing_braces)
        self.assertEqual(parsed_trailing["correctness"], 2)
        self.assertEqual(parsed_trailing["key_points_covered"], [True])

        preface_non_judge_json = (
            '前置き例: {"example": 1}\n'
            '```json\n{"correctness": 1, "grounded": 1, "has_error": false, "key_points_covered": [false]}\n```'
        )
        parsed_pref = judge._parse_json(preface_non_judge_json)
        self.assertEqual(parsed_pref["correctness"], 1)

    def test_judge_forces_temperature_zero_and_cli(self) -> None:
        """judge() が常に temperature=0, responseMimeType=application/json を指定し CLI も動作すること。"""
        q = {
            "id": "proc-001",
            "question": "マイナンバーカードの有効期限は？",
            "reference_answer": "18歳以上10回目、未満5回目",
            "key_points": ["10回目", "5回目"],
            "must_not": ["一律10年"],
        }
        fake_resp = {
            "text": json.dumps(
                {
                    "key_points_covered": [True, True],
                    "has_error": False,
                    "error_detail": "",
                    "correctness": 2,
                    "grounded": 1,
                    "comment": "正確です。",
                }
            ),
            "cost": 0.0012,
        }
        with mock.patch("bench.judge.gemini_generate", return_value=fake_resp) as mg:
            res = judge.judge(
                q,
                "18歳以上は10回目、18歳未満は5回目の誕生日までです。",
                [{"url": "https://www.kojinbango-card.go.jp/", "title": "公式"}],
                {"model": "gemini-4-neon", "temperature": 0.9, "max_tokens": 1500},
            )
            _, kwargs = mg.call_args
            self.assertEqual(kwargs["temperature"], 0)
            self.assertGreaterEqual(kwargs["max_tokens"], 8192)
            self.assertEqual(kwargs["response_mime_type"], "application/json")
            self.assertEqual(res["temperature"], 0)
            self.assertTrue(res["pass"])
            self.assertEqual(res["score"], 95.0)

        # CLI 単体テスト
        buf = io.StringIO()
        with mock.patch("bench.judge.gemini_generate", return_value=fake_resp), mock.patch(
            "sys.argv",
            ["judge.py", "--question-id", "proc-001", "--answer", "テスト回答"],
        ), redirect_stdout(buf):
            judge.main()
        cli_out = json.loads(buf.getvalue())
        self.assertTrue(cli_out["pass"])


if __name__ == "__main__":
    unittest.main()
