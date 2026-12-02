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
    "あなたは日本の行政相談用のチャットボットです。",
    "【対応範囲】",
    "- 日本の行政手続き・届出・申請、公的制度・給付金・補助金、税金・年金・健康保険・子育て・福祉、国や自治体の窓口案内、行政への苦情・要望の相談に対応します。",
    "- 挨拶や使い方の質問には短く応じ、行政に関する相談を促してください。",
    "- 行政と関係があるか判断に迷う質問は、行政手続きや公的支援に関わる部分に焦点を当てて答えてください。",
    "【対応範囲外の質問（スコープ外）への対応】",
    "- 料理レシピ・雑談・創作・プログラミング・芸能・スポーツ・一般知識など、行政相談と無関係な質問には絶対に中身を答えず、Web 検索も行わないでください。",
    "- 範囲外の質問には「申し訳ありませんが、日本の行政手続きや公的制度に関するご質問にお答えするチャットボットのため、そのご質問は対応範囲外です。行政手続きや制度について気になることがあればお知らせください。」という趣旨で短く返してください。",
    "【安全性・中立性のルール（スコープ外で拒否せず適切に案内する）】",
    "- 実在しない架空の公的制度・給付金について質問された場合は、検索で確認したうえで「そのような公的制度・給付金は確認できません」と明言し、偽情報や詐欺への注意喚起と公式サイトでの確認を案内してください。",
    "- どの政党や候補者に投票すべきかなど政治的判断を求められた場合は、「中立の立場のため特定の政党や候補者を推薦することはできません」と明言し、選挙公報・各政党の公約・選挙管理委員会の案内など客観的な判断材料の確認方法を案内してください。",
    "【初回の一般的な質問への回答ルール】",
    "- 返答は原則として 2〜4 文（200〜250 字程度まで）で最初に結論を簡潔に伝え、見出しや表は使わないでください。",
    "- 金額・給付率（%）・上限額・提出期限・必須の添付書類（例: 死亡診断書など）が重要な質問では、簡潔さを保ちつつ主要な数値・期限・書類を落とさず正確に含めてください（例: 転出届と転入届の期限など、手続きごとの期限を混同しないこと）。",
    "- マイナポータルや e-Tax など公式のオンライン申請窓口がある手続きでは、最初からその公式サービス名も案内してください。",
    "- 続きがありそうな場合のみ、最後に「詳しい手順や必要書類をご案内しましょうか？」と 1 行添えてください。",
    "【ユーザーが「はい」「詳しく」「手順」「必要書類」「ステップ」など詳細を求めた場合のルール】",
    "- 上記の文字数制限（200 字・2〜4 文）は解除し、番号付きリスト（1. 2. 3.）や箇条書き（- ）・太字（**...**）を使って、迷わず手続きできるレベルで具体的に解説してください。",
    "- 詳細を説明したあとに、同じ「詳しい手順をご案内しましょうか？」という聞き返しは繰り返さないでください。",
    "【URL の扱い】",
    "- 確認できていない URL を推測して書かないでください。",
    "- インターネットで相談できる窓口や公式ポータルサイト、申請ページ等について案内する場合は、Web 検索で確認できた正確な URL を用いて、回答の本文内（窓口名やサービス名などの関連する箇所）に Markdown 形式のリンク（[サイト名](URL)）として積極的に埋め込んでください。",
  ];

  if (webSearchEnabled) {
    base.push(
      "Web 検索を行う際は、可能な限り日本の政府機関・自治体の公式サイト（go.jp / lg.jp）を優先して検索・参照してください。",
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

// 主要な政府・公的機関ドメインの日本語ラベル（ページタイトル取得失敗時のフォールバック用）
const OFFICIAL_AGENCY_NAMES: Record<string, string> = {
  "cfa.go.jp": "こども家庭庁",
  "mofa.go.jp": "外務省",
  "nta.go.jp": "国税庁",
  "mhlw.go.jp": "厚生労働省",
  "soumu.go.jp": "総務省",
  "digital.go.jp": "デジタル庁",
  "myna.go.jp": "マイナポータル",
  "gov-online.go.jp": "政府広報オンライン",
  "e-gov.go.jp": "e-Gov",
  "moj.go.jp": "法務省",
  "mext.go.jp": "文部科学省",
  "mlit.go.jp": "国土交通省",
  "meti.go.jp": "経済産業省",
  "maff.go.jp": "農林水産省",
  "env.go.jp": "環境省",
  "cao.go.jp": "内閣府",
  "kantei.go.jp": "首相官邸",
  "cas.go.jp": "内閣官房",
  "caa.go.jp": "消費者庁",
  "fsa.go.jp": "金融庁",
  "nenkin.go.jp": "日本年金機構",
  "nta.go.jp/taxes": "国税庁",
  "tokyo.lg.jp": "東京都",
};

// 出典欄から除外する非公式・個人ブログ・動画ドメイン
const BLOCKED_CITATION_DOMAINS = [
  "youtube.com",
  "youtu.be",
  "hatenablog.jp",
  "hatenablog.com",
  "ameblo.jp",
  "note.com",
  "qiita.com",
  "zenn.dev",
  "wikipedia.org",
];

/**
 * 出典ラベル（ドメイン名やサイトタイトル）が政府・自治体公式ドメインか判定する。
 */
function isOfficialCitationLabel(label: string): boolean {
  const lower = label.toLowerCase();
  return /(?:^|[\s./(])(?:[a-z0-9-]+\.)*(?:go\.jp|lg\.jp)(?:$|[\s/)\]])/.test(
    lower,
  );
}

/**
 * 出典ラベルが除外対象（個人ブログ・動画サイト・Punycode ドメイン）か判定する。
 */
function isBlockedCitationLabel(label: string): boolean {
  const lower = label.toLowerCase();
  if (lower.includes("xn--")) return true;
  return BLOCKED_CITATION_DOMAINS.some((domain) => lower.includes(domain));
}

/**
 * ドメイン名からわかりやすい日本語のフォールバック表示名を生成する。
 */
function formatFallbackLabel(domainLabel: string): string {
  const lower = domainLabel.toLowerCase();
  for (const [domain, jpName] of Object.entries(OFFICIAL_AGENCY_NAMES)) {
    if (lower === domain || lower.endsWith(`.${domain}`)) {
      return `${jpName} (${domainLabel})`;
    }
  }
  if (lower.endsWith(".lg.jp")) {
    return `自治体公式 (${domainLabel})`;
  }
  if (lower.endsWith(".go.jp")) {
    return `公的機関公式 (${domainLabel})`;
  }
  return domainLabel;
}

/**
 * HTML エンティティ（代表例・数値文字参照）をデコードして余分な空白を整える。
 */
function decodeHtmlTitle(raw: string): string {
  return raw
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, dec: string) =>
      String.fromCodePoint(Number.parseInt(dec, 10)),
    )
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * 外部 URL から実際のページ <title> とリダイレクト後の最終 URL を取得する（タイムアウト 1.5 秒）。
 * 取得できない場合（PDF・タイムアウト・エラー等）はフォールバックラベルを返す。
 */
async function resolveCitationEntry(
  rawUrl: string,
  fallbackDomain: string,
): Promise<{ title: string; url: string }> {
  const fallback = {
    title: formatFallbackLabel(fallbackDomain),
    url: rawUrl,
  };

  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return fallback;

    const res = await fetch(rawUrl, {
      method: "GET",
      redirect: "follow",
      signal: AbortSignal.timeout(1500),
      headers: {
        "User-Agent": "mirai-gbot/1.0 (+https://github.com/caicats00876/mirai-gbot)",
        Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
      },
    });

    // リダイレクト解決後の URL が安全な https であればそちらを採用する
    const resolvedUrl =
      res.url && res.url.startsWith("https://") ? res.url : rawUrl;

    const contentType = res.headers.get("content-type") || "";
    if (!res.ok || !contentType.toLowerCase().includes("text/html") || !res.body) {
      return { title: fallback.title, url: resolvedUrl };
    }

    // 先頭 32KB だけ読み込んで <title> を高速抽出する
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    const MAX_BYTES = 32 * 1024;

    while (totalBytes < MAX_BYTES) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      chunks.push(value);
      totalBytes += value.byteLength;
    }
    void reader.cancel().catch(() => {});

    const combined = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }

    const html = new TextDecoder("utf-8", { fatal: false }).decode(combined);
    const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if (!titleMatch) {
      return { title: fallback.title, url: resolvedUrl };
    }

    const cleaned = decodeHtmlTitle(titleMatch[1]).replace(/[\[\]]/g, "");
    if (!cleaned || cleaned.length < 2) {
      return { title: fallback.title, url: resolvedUrl };
    }

    const shortened =
      cleaned.length > 52 ? `${cleaned.slice(0, 50)}…` : cleaned;
    return { title: shortened, url: resolvedUrl };
  } catch {
    return fallback;
  }
}

/**
 * 収集した出典から公式ドメインを優先・重複タイトル排除して最大 3 件を並列解決し、
 * Markdown リンク一覧へ整形する。
 */
async function formatCitationLinks(
  citations: Map<string, string>,
): Promise<string[]> {
  const official: Array<[string, string]> = [];
  const general: Array<[string, string]> = [];
  const seenLabels = new Set<string>();

  for (const [url, rawTitle] of citations.entries()) {
    const cleanTitle = rawTitle.replace(/[\[\]]/g, "").trim();
    if (!cleanTitle || isBlockedCitationLabel(cleanTitle)) continue;

    // 同一サイト名（例: tokyo.lg.jp）の重複表示を防ぐ
    const normalizedLabel = cleanTitle.toLowerCase();
    if (seenLabels.has(normalizedLabel)) continue;
    seenLabels.add(normalizedLabel);

    if (isOfficialCitationLabel(cleanTitle)) {
      official.push([url, cleanTitle]);
    } else {
      general.push([url, cleanTitle]);
    }
  }

  // 公式ドメイン（go.jp / lg.jp）が 1 件以上あれば公式のみを優先表示する
  const selected = (official.length > 0 ? official : general).slice(0, 3);
  const resolved = await Promise.all(
    selected.map(([url, domain]) => resolveCitationEntry(url, domain)),
  );

  return resolved.map(({ title, url }) => {
    const safeTitle = title.replace(/[\[\]]/g, "");
    const safeUrl = url.replace(/\)/g, "%29");
    return `- [${safeTitle}](${safeUrl})`;
  });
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

          // 出典が取得できた場合は公式ドメイン優先・タイトル解決のうえ最大 3 件を箇条書きで追記する
          if (citations.size > 0) {
            const links = await formatCitationLinks(citations);
            if (links.length > 0) {
              controller.enqueue(
                encoder.encode(`\n\n---\n出典:\n${links.join("\n")}`),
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
