"""common.py および targets.py のオフライン単体・モック HTTP サーバテスト。"""
from __future__ import annotations

import json
import os
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from unittest import mock

from bench import common, targets


class _MockServerMixin:
    """テスト用の軽量ローカル HTTP サーバをバックグラウンドで起動するヘルパー。"""

    @staticmethod
    def start_server(handler_cls):
        server = HTTPServer(("127.0.0.1", 0), handler_cls)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        return server, f"http://127.0.0.1:{server.server_port}"


class TestCommonAndTargets(unittest.TestCase, _MockServerMixin):
    """load_env, read_jsonl, http_json, gemini_generate, targets の動作を検証する。"""

    def test_load_env_precedence_and_non_overwrite(self) -> None:
        """load_env が .env.local -> .env を探索し、既存環境変数を上書きしないこと。"""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            sub = root / "bench_dummy"
            sub.mkdir()
            (root / ".env.local").write_text(
                '# コメント\nTEST_KEY_A="from_local"\nTEST_KEY_EMPTY=\n', encoding="utf-8"
            )
            (root / ".env").write_text(
                "TEST_KEY_A='from_env'\nTEST_KEY_B=from_env_b\n", encoding="utf-8"
            )
            with mock.patch.object(common, "BENCH_DIR", sub), mock.patch.dict(
                os.environ, {"TEST_KEY_B": "already_set"}, clear=False
            ):
                os.environ.pop("TEST_KEY_A", None)
                common.load_env()
                self.assertEqual(os.environ.get("TEST_KEY_A"), "from_local")
                self.assertEqual(os.environ.get("TEST_KEY_B"), "already_set")
                self.assertNotIn("TEST_KEY_EMPTY", os.environ)
                os.environ.pop("TEST_KEY_A", None)

    def test_read_jsonl_comments_and_malformed_error(self) -> None:
        """read_jsonl が空行と // コメントをスキップし、不正 JSON で行番号付き例外を出すこと。"""
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "sample.jsonl"
            p.write_text(
                "// コメント行\n\n{\"id\":\"1\",\"ok\":true}\n// 途中コメント\n{\"id\":\"2\"}\n",
                encoding="utf-8",
            )
            rows = common.read_jsonl(p)
            self.assertEqual(len(rows), 2)
            self.assertEqual(rows[0]["id"], "1")

            bad = Path(tmp) / "bad.jsonl"
            bad.write_text('{"id":"1"}\n{broken\n', encoding="utf-8")
            with self.assertRaises(SystemExit) as ctx:
                common.read_jsonl(bad)
            self.assertIn(":2: JSON エラー", str(ctx.exception))

    def test_http_json_retry_and_plain_text_and_400(self) -> None:
        """http_json が 5xx/429 でリトライし、400 で即失敗し、text/plain '123' を文字列として返すこと。"""
        attempts = {"500": 0, "400": 0}

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format, *args):  # noqa: A002
                return

            def do_POST(self):  # noqa: N802
                length = int(self.headers.get("Content-Length", "0"))
                _ = self.rfile.read(length)
                if self.path == "/retry500":
                    attempts["500"] += 1
                    if attempts["500"] < 3:
                        self.send_response(503 if attempts["500"] == 1 else 429)
                        self.end_headers()
                        self.wfile.write(b"busy")
                        return
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(b'{"ok": true}')
                elif self.path == "/bad400":
                    attempts["400"] += 1
                    self.send_response(400)
                    self.end_headers()
                    self.wfile.write(b"bad request")
                elif self.path == "/plain123":
                    self.send_response(200)
                    self.send_header("Content-Type", "text/plain; charset=utf-8")
                    self.end_headers()
                    self.wfile.write(b"123")
                elif self.path == "/plain_json_obj":
                    self.send_response(200)
                    self.send_header("Content-Type", "text/plain; charset=utf-8")
                    self.end_headers()
                    self.wfile.write(b'{"a": 1}')
                elif self.path == "/plain_null":
                    self.send_response(200)
                    self.send_header("Content-Type", "text/plain; charset=utf-8")
                    self.end_headers()
                    self.wfile.write(b"null")

        server, base_url = self.start_server(Handler)
        try:
            with mock.patch("bench.common.time.sleep", return_value=None):
                res = common.http_json(f"{base_url}/retry500", {"x": 1}, retries=3)
                self.assertEqual(res, {"ok": True})
                self.assertEqual(attempts["500"], 3)

                with self.assertRaises(RuntimeError) as ctx:
                    common.http_json(f"{base_url}/bad400", {"x": 1}, retries=3)
                self.assertIn("HTTP 400", str(ctx.exception))
                self.assertEqual(attempts["400"], 1)

                plain = common.http_json(f"{base_url}/plain123", {"x": 1}, retries=1)
                self.assertIsInstance(plain, str)
                self.assertEqual(plain, "123")

                plain_obj = common.http_json(f"{base_url}/plain_json_obj", {"x": 1}, retries=1)
                self.assertEqual(plain_obj, '{"a": 1}')

                plain_null = common.http_json(f"{base_url}/plain_null", {"x": 1}, retries=1)
                self.assertEqual(plain_null, "null")
        finally:
            server.shutdown()
            server.server_close()

    def test_gemini_generate_payload_thought_citations_and_errors(self) -> None:
        """gemini_generate が思考パート除外・出典抽出・コスト算出・ブロック検知を行うこと。"""
        captured = {}

        def fake_http_json(url, body, headers=None, timeout=180, retries=3, method="POST"):
            captured["url"] = url
            captured["body"] = body
            captured["headers"] = headers
            return {
                "modelVersion": "gemini-4-neon",
                "candidates": [
                    {
                        "finishReason": "STOP",
                        "content": {
                            "parts": [
                                {"thought": True, "text": "内部思考"},
                                {"text": "14日以内"},
                                {"text": "に提出します。"},
                            ]
                        },
                        "groundingMetadata": {
                            "groundingChunks": [
                                {"web": {"uri": "https://www.digital.go.jp/a", "title": "デジタル庁"}},
                                {"web": {"uri": "https://www.digital.go.jp/a", "title": "重複"}},
                                {"web": {"uri": "https://www.soumu.go.jp/b", "title": "総務省"}},
                            ]
                        },
                    }
                ],
                "usageMetadata": {
                    "promptTokenCount": 1000,
                    "candidatesTokenCount": 500,
                    "thoughtsTokenCount": 500,
                },
            }

        with mock.patch("bench.common.http_json", side_effect=fake_http_json), mock.patch.dict(
            os.environ, {"GEMINI_API_KEY": "test-key"}, clear=False
        ):
            res = common.gemini_generate(
                "転入届はいつまで？",
                model="gemini-4-neon",
                system_prompt="日本語で答えてください",
                temperature=0,
                search=True,
                response_mime_type="application/json",
            )
            self.assertEqual(
                captured["url"],
                "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon:generateContent",
            )
            self.assertEqual(captured["headers"]["x-goog-api-key"], "test-key")
            self.assertEqual(captured["body"]["tools"], [{"google_search": {}}])
            self.assertEqual(captured["body"]["generationConfig"]["maxOutputTokens"], 8192)
            self.assertEqual(captured["body"]["generationConfig"]["temperature"], 0)
            self.assertEqual(
                captured["body"]["generationConfig"]["responseMimeType"], "application/json"
            )
            self.assertEqual(res["text"], "14日以内に提出します。")
            self.assertEqual(len(res["citations"]), 2)
            self.assertAlmostEqual(res["cost"], (1000 * 3.0 + 1000 * 15.0) / 1_000_000)

        # temperature 400 非推奨エラー時のフォールバック再試行
        calls = []

        def temp_fallback(url, body, headers=None, timeout=180, retries=3, method="POST"):
            calls.append(json.loads(json.dumps(body)))
            if len(calls) == 1:
                raise RuntimeError("HTTP 400 from gemini: temperature is not supported")
            return {
                "candidates": [{"finishReason": "STOP", "content": {"parts": [{"text": "OK"}]}}],
                "usageMetadata": {},
            }

        with mock.patch("bench.common.http_json", side_effect=temp_fallback), mock.patch.dict(
            os.environ, {"GEMINI_API_KEY": "test-key"}, clear=False
        ):
            out = common.gemini_generate("test", temperature=0)
            self.assertEqual(out["text"], "OK")
            self.assertIn("temperature", calls[0]["generationConfig"])
            self.assertNotIn("temperature", calls[1]["generationConfig"])

        # promptFeedback.blockReason の検出
        with mock.patch(
            "bench.common.http_json",
            return_value={"candidates": [], "promptFeedback": {"blockReason": "SAFETY"}},
        ), mock.patch.dict(os.environ, {"GEMINI_API_KEY": "test-key"}, clear=False):
            with self.assertRaises(RuntimeError) as ctx:
                common.gemini_generate("blocked")
            self.assertIn("SAFETY", str(ctx.exception))

        # API キー未設定エラー
        with mock.patch.dict(os.environ, {}, clear=True):
            with self.assertRaises(RuntimeError) as ctx:
                common.gemini_generate("no key")
            self.assertIn("GEMINI_API_KEY", str(ctx.exception))

    def test_answer_http_against_mock_app_local(self) -> None:
        """answer_http が /api/chat 互換のプレーンテキスト応答および途中エラーを正しく扱うこと。"""
        received_bodies = []

        class ChatHandler(BaseHTTPRequestHandler):
            def log_message(self, format, *args):  # noqa: A002
                return

            def do_POST(self):  # noqa: N802
                length = int(self.headers.get("Content-Length", "0"))
                payload = json.loads(self.rfile.read(length).decode("utf-8"))
                received_bodies.append(payload)
                q = payload["messages"][0]["content"]
                self.send_response(200)
                self.send_header("Content-Type", "text/plain; charset=utf-8")
                self.end_headers()
                if q == "ERR_CASE":
                    self.wfile.write("途中の回答\n[エラー: upstream timeout]".encode("utf-8"))
                elif q == "ERR_BRACKETS_CASE":
                    self.wfile.write(
                        "回答途中\n[エラー: upstream [502] failed]".encode("utf-8")
                    )
                elif q == "NUM_CASE":
                    self.wfile.write(b"123")
                elif q == "PLAIN_JSON_CASE":
                    self.wfile.write(b'{"a": 1}')
                elif q == "PLAIN_NULL_CASE":
                    self.wfile.write(b"null")
                else:
                    self.wfile.write("14日以内です。".encode("utf-8"))

        server, base_url = self.start_server(ChatHandler)
        try:
            target_cfg = {
                "type": "http",
                "url": f"{base_url}/api/chat",
                "body_template": {"messages": [{"role": "user", "content": "{{question}}"}]},
            }
            out = targets.run_target('質問"引用符"\n改行', target_cfg)
            self.assertEqual(out["answer"], "14日以内です。")
            self.assertEqual(
                received_bodies[0],
                {"messages": [{"role": "user", "content": '質問"引用符"\n改行'}]},
            )

            num_out = targets.run_target("NUM_CASE", target_cfg)
            self.assertEqual(num_out["answer"], "123")

            plain_json_out = targets.run_target("PLAIN_JSON_CASE", target_cfg)
            self.assertEqual(plain_json_out["answer"], '{"a": 1}')

            plain_null_out = targets.run_target("PLAIN_NULL_CASE", target_cfg)
            self.assertEqual(plain_null_out["answer"], "null")

            with self.assertRaises(RuntimeError) as ctx:
                targets.run_target("ERR_CASE", target_cfg)
            self.assertIn("upstream timeout", str(ctx.exception))

            with self.assertRaises(RuntimeError) as ctx_b:
                targets.run_target("ERR_BRACKETS_CASE", target_cfg)
            self.assertIn("upstream [502] failed", str(ctx_b.exception))
        finally:
            server.shutdown()
            server.server_close()

    def test_answer_http_json_and_fallback_and_response_format_text(self) -> None:
        """answer_http の明示 answer_path・answer 欠落フォールバック・response_format=text・Content-Type 欠落時を検証する。"""

        class MixedHandler(BaseHTTPRequestHandler):
            def log_message(self, format, *args):  # noqa: A002
                return

            def do_POST(self):  # noqa: N802
                length = int(self.headers.get("Content-Length", "0"))
                _ = self.rfile.read(length)
                if self.path == "/json_explicit":
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(
                        json.dumps(
                            {
                                "data": {"reply": "明示パス回答"},
                                "sources": [{"url": "https://www.digital.go.jp/"}],
                                "meta": {"cost": 0.012},
                            },
                            ensure_ascii=False,
                        ).encode("utf-8")
                    )
                elif self.path == "/json_no_answer_key":
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(b'{"a": 1}')
                elif self.path == "/no_ct_null":
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(b"null")

        server, base_url = self.start_server(MixedHandler)
        try:
            # 明示的な answer_path / citations_path / cost_path の抽出
            out_explicit = targets.run_target(
                "Q",
                {
                    "type": "http",
                    "url": f"{base_url}/json_explicit",
                    "answer_path": "data.reply",
                    "citations_path": "sources",
                    "cost_path": "meta.cost",
                },
            )
            self.assertEqual(out_explicit["answer"], "明示パス回答")
            self.assertEqual(out_explicit["citations"], [{"url": "https://www.digital.go.jp/"}])
            self.assertAlmostEqual(out_explicit["cost"], 0.012)

            # response_format="text" 指定時は application/json でも生テキストのまま返す
            out_forced_text = targets.run_target(
                "Q",
                {
                    "type": "http",
                    "url": f"{base_url}/json_no_answer_key",
                    "response_format": "text",
                },
            )
            self.assertEqual(out_forced_text["answer"], '{"a": 1}')

            # answer_path 未指定かつ "answer" キーが無い dict は KeyError ではなく raw_text へフォールバックする
            out_fallback = targets.run_target(
                "Q",
                {
                    "type": "http",
                    "url": f"{base_url}/json_no_answer_key",
                },
            )
            self.assertEqual(out_fallback["answer"], '{"a": 1}')

            # Content-Type 欠落レスポンスの "null" は "None" にならず "null" のまま返す
            out_null = targets.run_target(
                "Q",
                {
                    "type": "http",
                    "url": f"{base_url}/no_ct_null",
                },
            )
            self.assertEqual(out_null["answer"], "null")
        finally:
            server.shutdown()
            server.server_close()

    def test_targets_prompt_and_search_resolution(self) -> None:
        """system_prompt の優先順位および search / search_tool 解決を検証する。"""
        with mock.patch("bench.targets.gemini_generate") as mg:
            mg.return_value = {"text": "ok", "citations": [], "cost": 0.0, "usage": {}}
            targets.run_target(
                "Q",
                {
                    "type": "gemini",
                    "model": "gemini-4-neon",
                    "system_prompt": "直接プロンプト",
                    "system_prompt_file": "prompts/v1_simple.md",
                    "search": "google_search",
                },
            )
            _, kwargs = mg.call_args
            self.assertEqual(kwargs["system_prompt"], "直接プロンプト")
            self.assertTrue(kwargs["search"])

        with self.assertRaises(RuntimeError):
            targets.run_target("Q", {"type": "unknown_target"})
        with self.assertRaises(RuntimeError):
            targets.resolve_search_type({"search": {"type": "invalid_search"}})


if __name__ == "__main__":
    unittest.main()
