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
 * 日本時間（JST）の現在日付文字列（例: 2026年12月1日）を返す。
 */
function formatTodayJst(): string {
  return new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "long",
    day: "numeric",
  }).format(new Date());
}

/**
 * Web 検索の有無に応じたシステムプロンプトを組み立てる。
 */
function buildSystemInstruction(webSearchEnabled: boolean): string {
  const today = formatTodayJst();
  const base = [
    `今日は ${today}（日本時間）です。`,
    "あなたは日本の行政手続きや制度について分かりやすく案内する日本語チャットボットです。",
    "返答は原則として 2〜4 文（200 字程度まで）に簡潔にまとめ、最初に結論を伝えてください。",
    "見出し・表・長い箇条書きは使わず、必要に応じて最後に「詳しい手順や条件をご案内しましょうか？」と続きを促してください。",
    "ユーザーが詳しい手順・必要書類・条件などを求めた場合のみ、必要な範囲で詳しく説明してください。",
  ];

  if (webSearchEnabled) {
    base.push(
      "最新の制度改正や手続き、金額・期限などは Web 検索結果をもとに正確に回答し、確認できた根拠・公式情報に沿って案内してください。",
      "検索しても確認できない事項や不確実な点がある場合は、断定せず推測や確認が必要な旨を明示してください。",
    );
  } else {
    base.push(
      "最新の制度改正により内容が変わっている可能性がある場合は、必ず公式窓口や公式サイトでの最新確認を促してください。",
    );
  }

  return base.join("\n");
}

/**
 * 会話履歴を受け取り、Gemini API（Interactions API）のストリーミング応答を
 * プレーンテキストのストリームとして返却する POST エンドポイント。
 * 既定で Google 検索ツールを有効化し、取得した出典 URL を末尾へ付与する。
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
  // GEMINI_WEB_SEARCH=false のときのみ検索を無効化（既定は有効）
  const webSearchEnabled =
    process.env.GEMINI_WEB_SEARCH?.trim().toLowerCase() !== "false";
  const ai = new GoogleGenAI({ apiKey });

  try {
    const geminiStream = await ai.interactions.create({
      model,
      input: steps,
      system_instruction: buildSystemInstruction(webSearchEnabled),
      tools: webSearchEnabled ? [{ type: "google_search" }] : undefined,
      stream: true,
      store: false,
    });

    const encoder = new TextEncoder();

    const readable = new ReadableStream({
      async start(controller) {
        // URL をキーにして出典タイトルを重複排除しつつ収集する
        const citations = new Map<string, string>();

        try {
          for await (const event of geminiStream) {
            if (event.event_type !== "step.delta" || !event.delta) continue;

            // テキストの差分チャンクを順次クライアントへ送信する
            if (event.delta.type === "text" && event.delta.text) {
              controller.enqueue(encoder.encode(event.delta.text));
              continue;
            }

            // Google 検索の出典アノテーション（url_citation）を収集する
            if (
              event.delta.type === "text_annotation_delta" &&
              Array.isArray(event.delta.annotations)
            ) {
              for (const ann of event.delta.annotations) {
                if (ann.type === "url_citation" && ann.url) {
                  const title = ann.title?.trim() || ann.url;
                  if (!citations.has(ann.url)) {
                    citations.set(ann.url, title);
                  }
                }
              }
            }
          }

          // 出典が取得できた場合は最大 3 件をコンパクトな Markdown リンク 1 行で追記する
          if (citations.size > 0) {
            const links: string[] = [];
            for (const [url, title] of citations.entries()) {
              if (links.length >= 3) break;
              const safeTitle = title.replace(/[\[\]]/g, "");
              const safeUrl = url.replace(/\)/g, "%29");
              links.push(`[${safeTitle}](${safeUrl})`);
            }
            if (links.length > 0) {
              controller.enqueue(
                encoder.encode(`\n\n---\n出典: ${links.join(" · ")}`),
              );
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
