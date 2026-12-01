"""run.py の --set 上書き・Wilson 95%CI・E2E モック実行テスト。"""
from __future__ import annotations

import json
import os
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from unittest import mock

from bench import run


class TestRun(unittest.TestCase):
    """set_path, apply_overrides, wilson, およびモック HTTP サーバでの E2E 実行を検証する。"""

    def test_wilson_ci_boundaries(self) -> None:
        """Wilson 95% 信頼区間が n=0, p=0, p=1, 中間値で正しく計算されること。"""
        self.assertEqual(run.wilson(0.5, 0), (0.0, 0.0))

        lo0, hi0 = run.wilson(0.0, 25)
        self.assertEqual(lo0, 0.0)
        self.assertGreater(hi0, 0.0)
        self.assertLess(hi0, 0.25)

        lo1, hi1 = run.wilson(1.0, 25)
        self.assertEqual(hi1, 1.0)
        self.assertGreater(lo1, 0.8)
        self.assertLess(lo1, 1.0)

        lom, him = run.wilson(0.8, 25)
        self.assertAlmostEqual(lom, 0.6087, places=3)
        self.assertAlmostEqual(him, 0.9114, places=3)

    def test_set_overrides_and_http_warnings(self) -> None:
        """--set による各種上書き（system_prompt 優先、search 変換、http 警告、judge temperature=0 強制）を検証する。"""
        cfg = {
            "name": "base",
            "target": {
                "type": "gemini",
                "model": "gemini-4-neon",
                "system_prompt_file": "prompts/v1_simple.md",
                "search": {"type": "none"},
            },
            "judge": {"model": "gemini-4-neon", "temperature": 0},
        }
        warnings = run.apply_overrides(
            cfg,
            [
                "target.model=gemini-4-neon",
                "target.search_tool=google_search",
                "target.system_prompt=短いプロンプト",
                "judge.model=gemini-4-neon",
                "judge.temperature=0.7",
            ],
        )
        self.assertEqual(cfg["target"]["search"], {"type": "google_search"})
        self.assertEqual(cfg["target"]["system_prompt"], "短いプロンプト")
        self.assertNotIn("system_prompt_file", cfg["target"])
        self.assertEqual(cfg["judge"]["temperature"], 0)
        self.assertTrue(any("temperature" in w for w in warnings))
        self.assertEqual(
            run.target_desc(cfg["target"]),
            "gemini-4-neon / search=google_search / prompt=inline",
        )

        # http ターゲットへの上書き警告
        http_cfg = {"target": {"type": "http", "url": "http://localhost:3000/api/chat"}}
        http_warnings = run.apply_overrides(http_cfg, ["target.model=gemini-4-neon"])
        self.assertEqual(len(http_warnings), 1)
        self.assertIn("/api/chat", http_warnings[0])

    def test_e2e_run_with_mock_servers_and_partial_failure(self) -> None:
        """ローカルモックサーバに対して run.main() を E2E 実行し、成果物とエラー記録を検証する。"""
        state = {"count": 0}

        class MockApiHandler(BaseHTTPRequestHandler):
            def log_message(self, format, *args):  # noqa: A002
                return

            def do_POST(self):  # noqa: N802
                length = int(self.headers.get("Content-Length", "0"))
                payload = json.loads(self.rfile.read(length).decode("utf-8"))

                if self.path == "/api/chat":
                    q = payload["messages"][0]["content"]
                    self.send_response(200)
                    self.send_header("Content-Type", "text/plain; charset=utf-8")
                    self.end_headers()
                    if "2問目" in q:
                        self.wfile.write("回答途中\n[エラー: mock failure]".encode("utf-8"))
                    else:
                        self.wfile.write("18歳以上は10回目、未満は5回目です。".encode("utf-8"))
                    return

                # Gemini judge モック (:generateContent)
                state["count"] += 1
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                judge_json = {
                    "key_points_covered": [True, True],
                    "has_error": False,
                    "error_detail": "",
                    "correctness": 2,
                    "grounded": 1,
                    "comment": "正確です。",
                }
                resp = {
                    "modelVersion": "gemini-4-neon",
                    "candidates": [
                        {
                            "finishReason": "STOP",
                            "content": {"parts": [{"text": json.dumps(judge_json)}]},
                        }
                    ],
                    "usageMetadata": {
                        "promptTokenCount": 500,
                        "candidatesTokenCount": 100,
                        "thoughtsTokenCount": 100,
                    },
                }
                self.wfile.write(json.dumps(resp).encode("utf-8"))

        server = HTTPServer(("127.0.0.1", 0), MockApiHandler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        base_url = f"http://127.0.0.1:{server.server_port}"

        try:
            with tempfile.TemporaryDirectory() as tmp:
                tmp_path = Path(tmp)
                qfile = tmp_path / "qs.jsonl"
                qfile.write_text(
                    "\n".join(
                        [
                            json.dumps(
                                {
                                    "id": "q-1",
                                    "category": "手続き",
                                    "question": "1問目",
                                    "reference_answer": "ref",
                                    "key_points": ["p1", "p2"],
                                    "must_not": ["ng"],
                                    "as_of": "2026-11",
                                },
                                ensure_ascii=False,
                            ),
                            json.dumps(
                                {
                                    "id": "q-2",
                                    "category": "税",
                                    "question": "2問目",
                                    "reference_answer": "ref",
                                    "key_points": ["p1", "p2"],
                                    "must_not": ["ng"],
                                    "as_of": "2026-11",
                                },
                                ensure_ascii=False,
                            ),
                        ]
                    ),
                    encoding="utf-8",
                )
                cfg_file = tmp_path / "cfg.json"
                cfg_file.write_text(
                    json.dumps(
                        {
                            "name": "mock_local",
                            "target": {
                                "type": "http",
                                "url": f"{base_url}/api/chat",
                                "body_template": {
                                    "messages": [{"role": "user", "content": "{{question}}"}]
                                },
                            },
                            "judge": {"model": "gemini-4-neon", "temperature": 0},
                        }
                    ),
                    encoding="utf-8",
                )
                out_dir = tmp_path / "out"

                with mock.patch(
                    "bench.common.GEMINI_API_BASE", f"{base_url}/v1beta/models"
                ), mock.patch.dict(os.environ, {"GEMINI_API_KEY": "mock-key"}, clear=False):
                    # common.GEMINI_API_BASE を使うため URL をモックに差し替え
                    res_dir = run.main(
                        [
                            "--config",
                            str(cfg_file),
                            "--questions",
                            str(qfile),
                            "--output",
                            str(out_dir),
                            "--concurrency",
                            "1",
                        ]
                    )

                self.assertEqual(res_dir, out_dir)
                self.assertTrue((out_dir / "config.json").is_file())
                self.assertTrue((out_dir / "results.jsonl").is_file())
                self.assertTrue((out_dir / "summary.json").is_file())
                self.assertTrue((out_dir / "summary.md").is_file())

                summary = json.loads((out_dir / "summary.json").read_text(encoding="utf-8"))
                self.assertEqual(summary["overall"]["n"], 1)
                self.assertEqual(summary["overall"]["pass_rate"], 1.0)
                self.assertEqual(summary["failed_requests"], 1)

                lines = [
                    json.loads(x)
                    for x in (out_dir / "results.jsonl").read_text(encoding="utf-8").splitlines()
                ]
                self.assertEqual(len(lines), 2)
                by_id = {row["id"]: row for row in lines}
                self.assertIn("judge", by_id["q-1"])
                self.assertIn("mock failure", by_id["q-2"]["error"])
        finally:
            server.shutdown()
            server.server_close()

    def test_e2e_gemini_target_with_search_and_prompt_override(self) -> None:
        """gemini ターゲットに対して --set で検索・プロンプトを差し替えて E2E 実行できること。"""
        captured_requests = []

        class MockGeminiHandler(BaseHTTPRequestHandler):
            def log_message(self, format, *args):  # noqa: A002
                return

            def do_POST(self):  # noqa: N802
                length = int(self.headers.get("Content-Length", "0"))
                payload = json.loads(self.rfile.read(length).decode("utf-8"))
                captured_requests.append((self.path, payload))
                is_judge = payload.get("generationConfig", {}).get("responseMimeType") == "application/json"
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                if is_judge:
                    resp_text = json.dumps(
                        {
                            "key_points_covered": [True, True, True],
                            "has_error": False,
                            "error_detail": "",
                            "correctness": 2,
                            "grounded": 2,
                            "comment": "公的出典付きで正確です。",
                        }
                    )
                    resp = {
                        "modelVersion": "gemini-4-neon",
                        "candidates": [{"finishReason": "STOP", "content": {"parts": [{"text": resp_text}]}}],
                        "usageMetadata": {"promptTokenCount": 300, "candidatesTokenCount": 80},
                    }
                else:
                    resp = {
                        "modelVersion": "gemini-4-neon",
                        "candidates": [
                            {
                                "finishReason": "STOP",
                                "content": {"parts": [{"text": "18歳以上は10回目、未満は5回目、電子証明書は5回目です。"}]},
                                "groundingMetadata": {
                                    "groundingChunks": [
                                        {"web": {"uri": "https://www.kojinbango-card.go.jp/", "title": "公式"}}
                                    ]
                                },
                            }
                        ],
                        "usageMetadata": {"promptTokenCount": 200, "candidatesTokenCount": 50},
                    }
                self.wfile.write(json.dumps(resp).encode("utf-8"))

        server = HTTPServer(("127.0.0.1", 0), MockGeminiHandler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        base_url = f"http://127.0.0.1:{server.server_port}"

        try:
            with tempfile.TemporaryDirectory() as tmp:
                out_dir = Path(tmp) / "gemini_e2e"
                with mock.patch(
                    "bench.common.GEMINI_API_BASE", f"{base_url}/v1beta/models"
                ), mock.patch.dict(os.environ, {"GEMINI_API_KEY": "mock-key"}, clear=False):
                    run.main(
                        [
                            "--config",
                            "configs/baseline.json",
                            "--ids",
                            "proc-001",
                            "--set",
                            "target.search.type=google_search",
                            "--set",
                            "target.system_prompt=最新の公的情報のみに基づいて答えてください。",
                            "--output",
                            str(out_dir),
                            "--concurrency",
                            "1",
                        ]
                    )

                self.assertEqual(len(captured_requests), 2)
                target_req = captured_requests[0][1]
                judge_req = captured_requests[1][1]
                self.assertEqual(target_req["tools"], [{"google_search": {}}])
                self.assertEqual(
                    target_req["systemInstruction"]["parts"][0]["text"],
                    "最新の公的情報のみに基づいて答えてください。",
                )
                self.assertEqual(judge_req["generationConfig"]["temperature"], 0)

                summary = json.loads((out_dir / "summary.json").read_text(encoding="utf-8"))
                self.assertEqual(summary["overall"]["n"], 1)
                self.assertEqual(summary["overall"]["pass_rate"], 1.0)
                self.assertEqual(summary["overall"]["grounded_rate"], 1.0)
        finally:
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    unittest.main()
