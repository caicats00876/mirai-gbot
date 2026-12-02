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
  const [isRecording, setIsRecording] = useState(false);
  const [speechError, setSpeechError] = useState<string | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const recognitionRef = useRef<any>(null);
  const baseInputRef = useRef<string>("");

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  // 初回表示時に自動で入力欄へフォーカスを当てる
  useEffect(() => {
    textareaRef.current?.focus();
  }, []);

  // アンマウント時に音声認識中であれば停止する
  useEffect(() => {
    return () => {
      if (recognitionRef.current) {
        recognitionRef.current.stop();
      }
    };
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
    if (recognitionRef.current) {
      recognitionRef.current.stop();
      recognitionRef.current = null;
    }
    setMessages([]);
    setLoading(false);
    setInput("");
    setIsRecording(false);
    setSpeechError(null);
    textareaRef.current?.focus();
  }

  // 音声入力の開始・停止を切り替える
  function handleToggleRecord() {
    setSpeechError(null);

    if (isRecording) {
      if (recognitionRef.current) {
        recognitionRef.current.stop();
      }
      setIsRecording(false);
      return;
    }

    const win = window as unknown as {
      SpeechRecognition?: any;
      webkitSpeechRecognition?: any;
    };
    const SpeechRecognitionAPI =
      win.SpeechRecognition || win.webkitSpeechRecognition;

    if (!SpeechRecognitionAPI) {
      setSpeechError(
        "お使いのブラウザは音声入力（Web Speech API）に対応していません。Chrome や Safari などの対応ブラウザをご利用ください。",
      );
      return;
    }

    try {
      const recognition = new SpeechRecognitionAPI();
      recognition.lang = "ja-JP";
      recognition.interimResults = true;
      recognition.continuous = false;

      baseInputRef.current = input;

      recognition.onstart = () => {
        setIsRecording(true);
        setSpeechError(null);
      };

      recognition.onresult = (event: any) => {
        let transcript = "";
        for (let i = 0; i < event.results.length; i++) {
          transcript += event.results[i][0].transcript;
        }

        const base = baseInputRef.current;
        const separator =
          base && !base.endsWith(" ") && !base.endsWith("　") ? " " : "";
        const combined = base ? base + separator + transcript : transcript;

        if (combined.length <= MAX_INPUT_CHARS) {
          setInput(combined);
        } else {
          setInput(combined.slice(0, MAX_INPUT_CHARS));
        }
      };

      recognition.onerror = (event: any) => {
        let errorMsg = "音声認識でエラーが発生しました。";
        if (event.error === "not-allowed") {
          errorMsg =
            "マイクのアクセス権限が拒否されました。ブラウザの設定やアドレスバーからマイクの許可を行ってください。";
        } else if (event.error === "audio-capture") {
          errorMsg = "マイクが見つからないか、利用できません。接続をご確認ください。";
        } else if (event.error === "no-speech") {
          errorMsg = "音声が検出されませんでした。もう一度お話しください。";
        } else if (event.error === "network") {
          errorMsg = "ネットワークエラーが発生しました。接続をご確認ください。";
        } else if (event.error === "aborted") {
          setIsRecording(false);
          return;
        }
        setSpeechError(errorMsg);
        setIsRecording(false);
      };

      recognition.onend = () => {
        setIsRecording(false);
        recognitionRef.current = null;
      };

      recognitionRef.current = recognition;
      recognition.start();
    } catch {
      setSpeechError(
        "音声認識の初期化に失敗しました。お使いの環境をご確認ください。",
      );
      setIsRecording(false);
    }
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

      {speechError && (
        <div className="speech-error" role="alert">
          {speechError}
        </div>
      )}
      {isRecording && !speechError && (
        <div className="speech-status" aria-live="polite">
          🎙️ 音声認識中...（マイクに向かってお話しください。もう一度ボタンを押すと停止します）
        </div>
      )}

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
          type="button"
          className={`mic-button ${isRecording ? "recording" : ""}`}
          onClick={handleToggleRecord}
          aria-label={isRecording ? "音声入力を停止" : "音声入力を開始"}
          aria-pressed={isRecording}
          disabled={loading}
          title={isRecording ? "音声入力を停止" : "音声入力を開始"}
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            viewBox="0 0 24 24"
            width="20"
            height="20"
            fill="currentColor"
            aria-hidden="true"
          >
            <path d="M12 14c1.66 0 3-1.34 3-3V5c0-1.66-1.34-3-3-3S9 3.34 9 5v6c0 1.66 1.34 3 3 3zm5.91-3c-.49 0-.9.39-.9.88 0 2.76-2.24 5-5 5s-5-2.24-5-5c0-.49-.41-.88-.9-.88s-.9.39-.9.88c0 3.19 2.45 5.82 5.5 6.28V20h-2.11c-.49 0-.9.39-.9.88 0 .49.41.88.9.88h6.22c.49 0 .9-.39.9-.88 0-.49-.41-.88-.9-.88H13.4v-1.84c3.05-.46 5.5-3.09 5.5-6.28 0-.49-.41-.88-.9-.88z" />
          </svg>
          <span>{isRecording ? "録音中" : "音声入力"}</span>
        </button>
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
