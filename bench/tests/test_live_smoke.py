"""GEMINI_API_KEY 設定時のみ実行される実 API スモークテスト。"""
from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path

from bench import common, run
from bench.common import BENCH_DIR


class TestLiveSmoke(unittest.TestCase):
    """GEMINI_API_KEY が環境または .env.local に設定されている場合のみ実 API スモークテストを実行する。"""

    def test_live_single_question_smoke(self) -> None:
        """gemini-3.5-flash-lite を使って proc-001 の 1 問だけ回答・採点を実行し正常終了すること。"""
        common.load_env()
        if not os.environ.get("GEMINI_API_KEY"):
            self.skipTest("GEMINI_API_KEY が未設定のため実 API スモークテストをスキップします")

        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp) / "live_smoke"
            res_dir = run.main(
                [
                    "--config",
                    str(BENCH_DIR / "configs" / "baseline.json"),
                    "--ids",
                    "proc-001",
                    "--output",
                    str(out_dir),
                    "--concurrency",
                    "1",
                ]
            )
            summary_path = res_dir / "summary.json"
            self.assertTrue(summary_path.is_file())


if __name__ == "__main__":
    unittest.main()
