"use client";

import { FormEvent, KeyboardEvent, useEffect, useRef, useState } from "react";
import { Markdown } from "./Markdown";

type Message = {
  role: "user" | "assistant";
  content: string;
  isError?: boolean;
};

// サーバー側の上限設定に合わせた入力文字数・送信履歴件数の上限
const MAX_INPUT_CHARS = 2000;
const MAX_HISTORY_MESSAGES = 20;

/**
 * デジタル庁デザインシステム（DADS）準拠のチャット画面
 * ストリーミング表示・Markdown 描画・快適入力 UX・アクセシビリティ対応
 */
export default function Home() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const bottomRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  // 初回表示時に自動で入力欄へフォーカスを当てる
  useEffect(() => {
    textareaRef.current?.focus();
  }, []);

  // 入力量に応じてテキストエリアの高さを自動調整（最大 120px、超過時のみスクロール表示）
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    const nextHeight = Math.min(el.scrollHeight, 120);
    el.style.height = `${nextHeight}px`;
    el.style.overflowY = el.scrollHeight > 120 ? "auto" : "hidden";
  }, [input]);

  // 画面の別箇所をクリックしたあとでも、文字キーを打ち始めたら自動で入力欄へフォーカスを戻す
  useEffect(() => {
    function handleGlobalKeyDown(e: globalThis.KeyboardEvent) {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key.length !== 1 && e.key !== "Process") return;

      const active = document.activeElement;
      if (
        active instanceof HTMLInputElement ||
        active instanceof HTMLTextAreaElement ||
        (active instanceof HTMLElement && active.isContentEditable)
      ) {
        return;
      }

      textareaRef.current?.focus();
    }

    window.addEventListener("keydown", handleGlobalKeyDown);
    return () => window.removeEventListener("keydown", handleGlobalKeyDown);
  }, []);

  // 会話履歴をリセットし、進行中のストリーミングを中断して初期状態に戻す
  function handleReset() {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    setMessages([]);
    setLoading(false);
    setInput("");
    textareaRef.current?.focus();
  }

  async function submitMessage(overrideText?: string) {
    const text = (overrideText !== undefined ? overrideText : input).trim();
    if (!text || loading) return;

    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    const controller = new AbortController();
    abortControllerRef.current = controller;

    const nextHistory: Message[] = [
      ...messages,
      { role: "user", content: text },
    ];
    // エラー応答は除外し、直近 20 件のみ API へ送信する
    const apiMessages = nextHistory
      .filter((m) => !m.isError)
      .slice(-MAX_HISTORY_MESSAGES)
      .map(({ role, content }) => ({ role, content }));

    setMessages([...nextHistory, { role: "assistant", content: "" }]);
    setInput("");
    setLoading(true);
    // 送信直後もカーソルを入力欄に維持する
    textareaRef.current?.focus();

    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages: apiMessages }),
        signal: controller.signal,
      });

      if (!res.ok || !res.body) {
        const serverMessage = (await res.text().catch(() => "")).trim();
        if (serverMessage) {
          throw new Error(serverMessage);
        }
        if (res.status === 429) {
          throw new Error(
            "リクエストが集中しています。しばらく待ってから再度お試しください。",
          );
        }
        if (res.status === 413) {
          throw new Error(
            "送信内容が大きすぎます。文字数を減らして再度お試しください。",
          );
        }
        if (res.status === 400) {
          throw new Error("入力内容を確認のうえ、再度お試しください。");
        }
        throw new Error(
          "エラーが発生しました。時間をおいて再度お試しください。",
        );
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let reply = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        reply += decoder.decode(value, { stream: true });
        setMessages([...nextHistory, { role: "assistant", content: reply }]);
      }
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        return;
      }
      const msg =
        err instanceof Error && err.message
          ? err.message
          : "エラーが発生しました。時間をおいて再度お試しください。";
      setMessages([
        ...nextHistory,
        { role: "assistant", content: msg, isError: true },
      ]);
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
        setLoading(false);
      }
    }
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    void submitMessage();
  }

  // Enter で送信、Shift+Enter で改行。日本語 IME 変換確定時の Enter は送信しない。
  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key !== "Enter" || e.shiftKey) return;
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    void submitMessage();
  }

  return (
    <div className="container">
      <header className="header">
        <div>
          <h1 className="header-title">mirai-gbot</h1>
          <p className="header-subtitle">行政手続き・公的制度の相談ボット</p>
        </div>
        <button
          type="button"
          className="reset-button"
          onClick={handleReset}
          disabled={messages.length === 0}
        >
          新しい相談
        </button>
      </header>

      <main
        className="messages"
        aria-label="チャット履歴"
        aria-live="polite"
        aria-busy={loading}
      >
        {messages.length === 0 && (
          <div className="welcome-container">
            <h2 className="welcome-title">行政手続き・公的制度の相談ボットへようこそ</h2>
            <p className="welcome-text">
              このボットでは、国・自治体の行政手続き、税金・確定申告、社会保障・給付金、子育て・医療・引っ越し手続きなど、公的制度や行政サービスに関するご質問にお答えします。以下の質問例をクリックするか、下の入力欄からご質問を入力してください。
            </p>
            <div className="example-section">
              <p className="example-label">質問例（クリックして送信）:</p>
              <div className="example-buttons">
                <button
                  type="button"
                  className="example-button"
                  disabled={loading}
                  onClick={() => void submitMessage("確定申告の期限と必要書類を教えて")}
                >
                  確定申告の期限と必要書類を教えて
                </button>
                <button
                  type="button"
                  className="example-button"
                  disabled={loading}
                  onClick={() => void submitMessage("引っ越し時に役所で必要な手続きは？")}
                >
                  引っ越し時に役所で必要な手続きは？
                </button>
                <button
                  type="button"
                  className="example-button"
                  disabled={loading}
                  onClick={() => void submitMessage("児童手当の申請方法と対象条件は？")}
                >
                  児童手当の申請方法と対象条件は？
                </button>
                <button
                  type="button"
                  className="example-button"
                  disabled={loading}
                  onClick={() => void submitMessage("マイナンバーカードの更新手続きは？")}
                >
                  マイナンバーカードの更新手続きは？
                </button>
              </div>
            </div>
          </div>
        )}
        {messages.map((m, i) => (
          <div key={i} className={`message-group ${m.role}`}>
            <span className="speaker">
              {m.role === "user" ? "あなた" : "mirai-gbot"}
            </span>
            <div
              className={`bubble ${m.isError ? "error" : m.role}`}
              role={m.isError ? "alert" : undefined}
            >
              {m.isError ? (
                m.content
              ) : m.role === "assistant" ? (
                m.content ? (
                  <Markdown text={m.content} />
                ) : loading ? (
                  "回答を作成しています…"
                ) : (
                  ""
                )
              ) : (
                m.content
              )}
            </div>
          </div>
        ))}
        <div ref={bottomRef} />
      </main>

      <form className="form" onSubmit={handleSubmit}>
        <label htmlFor="chat-input" className="sr-only">
          質問を入力してください
        </label>
        <textarea
          id="chat-input"
          ref={textareaRef}
          className="input"
          rows={1}
          maxLength={MAX_INPUT_CHARS}
          autoFocus
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="質問を入力...（Enter で送信 / Shift+Enter で改行）"
        />
        <button
          className="button"
          type="submit"
          disabled={loading || !input.trim()}
        >
          {loading ? "生成中…" : "送信"}
        </button>
      </form>
      <p className="privacy-notice">
        ※ 氏名・住所・電話番号・マイナンバーなどの個人情報は入力しないでください。
      </p>
    </div>
  );
}
