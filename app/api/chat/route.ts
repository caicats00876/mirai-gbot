import { GoogleGenAI } from "@google/genai";
import modelConfig from "@/config/model.json";

// クライアントから受け取るメッセージの型
type ChatMessage = {
  role: "user" | "assistant";
  content: string;
};

// 既定モデルは config/model.json で一元管理（環境変数 GEMINI_MODEL で差し替え可能）
const DEFAULT_MODEL = modelConfig.defaultModel;

/**
 * 会話履歴を受け取り、Gemini API（Interactions API）のストリーミング応答を
 * プレーンテキストのストリームとして返却する POST エンドポイント。
 */
export async function POST(req: Request) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return new Response("GEMINI_API_KEY が設定されていません。", {
      status: 500,
    });
  }

  let body: { messages?: ChatMessage[] };
  try {
    body = await req.json();
  } catch {
    return new Response("リクエストの JSON が不正です。", { status: 400 });
  }

  const messages = Array.isArray(body.messages) ? body.messages : [];
  if (messages.length === 0) {
    return new Response("メッセージが空です。", { status: 400 });
  }

  // 会話履歴を Interactions API（Step スキーマ）の入力形式へ変換
  const steps = messages
    .filter(
      (m): m is ChatMessage =>
        (m.role === "user" || m.role === "assistant") &&
        typeof m.content === "string" &&
        m.content.trim().length > 0,
    )
    .map((m) =>
      m.role === "assistant"
        ? {
            type: "model_output" as const,
            content: [{ type: "text" as const, text: m.content }],
          }
        : {
            type: "user_input" as const,
            content: [{ type: "text" as const, text: m.content }],
          },
    );

  if (steps.length === 0) {
    return new Response("有効なメッセージがありません。", { status: 400 });
  }

  const model = process.env.GEMINI_MODEL?.trim() || DEFAULT_MODEL;
  const ai = new GoogleGenAI({ apiKey });

  try {
    const geminiStream = await ai.interactions.create({
      model,
      input: steps,
      system_instruction:
        "あなたは日本の行政手続きや制度について分かりやすく案内する日本語チャットボットです。丁寧かつ簡潔に回答してください。",
      stream: true,
      store: false,
    });

    const encoder = new TextEncoder();

    const readable = new ReadableStream({
      async start(controller) {
        try {
          for await (const event of geminiStream) {
            // テキストの差分チャンクだけを順次クライアントへ送信する
            if (
              event.event_type === "step.delta" &&
              event.delta?.type === "text" &&
              event.delta.text
            ) {
              controller.enqueue(encoder.encode(event.delta.text));
            }
          }
          controller.close();
        } catch (err) {
          const message =
            err instanceof Error
              ? err.message
              : "回答の生成中にエラーが発生しました。";
          controller.enqueue(encoder.encode(`\n[エラー: ${message}]`));
          controller.close();
        }
      },
    });

    return new Response(readable, {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
      },
    });
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Gemini API の呼び出しに失敗しました。";
    return new Response(message, { status: 502 });
  }
}
