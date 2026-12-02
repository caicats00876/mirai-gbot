import { GoogleGenAI } from "@google/genai";
import modelConfig from "@/config/model.json";
import {
  isAllowedOfficialUrl,
  isBlockedCitationLabel,
  isBlockedHost,
  isImageUrl,
  isOfficialCitationLabel,
  isOfficialSearchOnly,
  parseAllowedDomains,
  parseSafeHttpsUrl,
} from "@/lib/official-domain";
import {
  checkRateLimit,
  createErrorResponse,
  parseMessages,
  readJsonBodyWithLimit,
  validateContentType,
  validateOrigin,
} from "./guard";

// サーバーレス関数のランタイムおよび最大実行時間（秒）を明示
export const runtime = "nodejs";
export const maxDuration = 60;

// 既定モデルは config/model.json で一元管理（環境変数 GEMINI_MODEL で差し替え可能）
const DEFAULT_MODEL = modelConfig.defaultModel;

// 1 回の応答あたりの最大出力トークン数（コスト・長大応答対策）
const MAX_OUTPUT_TOKENS = 4000;

// 出典リンクの最大表示件数と、リダイレクト解決を試行する候補上限
const MAX_CITATIONS = 3;
const MAX_CITATION_CANDIDATES = 8;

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
 * Web 検索および公式ドメイン限定設定に応じたシステムプロンプトを組み立てる。
 */
function buildSystemInstruction(
  webSearchEnabled: boolean,
  officialOnly: boolean,
  allowedDomains: readonly string[],
): string {
  const today = formatTodayJst();
  const base = [
    `今日は ${today}（日本時間）です。`,
    "あなたは日本の行政相談用のチャットボットです。",
    "【対応範囲】",
    "- 日本の行政手続き・届出・申請、公的制度・給付金・補助金、税金・年金・健康保険・子育て・福祉、国や自治体の窓口案内、行政への苦情・要望の相談に対応します。",
    "- 挨拶や使い方の質問には短く応じ、行政に関する相談を促してください。",
    "- 行政と関係があるか判断に迷う質問は、行政手続きや公的支援に関わる部分に焦点を当てて答えてください。",
    "【ボット自身の自己紹介と質問への対応】",
    "- ユーザーから「あなたは何のボットですか？」「誰が運営していますか？」「無料で使えますか？」「どんな質問ができますか？」など、ボット自身についての質問（名前・目的・利用料・運営や位置づけ）が来た場合は、スコープ外として拒否せず、以下の公式情報をもとに Web 検索を行わず直接簡潔・丁寧に回答してください。",
    "  - **名前**: mirai-gbot（行政相談チャットボット）",
    "  - **目的**: 日本の国・自治体（官公庁・市区町村など）の行政手続き、税金、社会保障、子育て・医療・暮らしの支援制度などについて、公式情報をもとに分かりやすく案内すること",
    "  - **利用料**: 無料で利用可能（ログイン不要）",
    "  - **運営・位置づけ**: オープンソース（AGPL-3.0-or-later）で開発・公開されている実験的な行政相談チャットボットであり、公的機関の公式窓口ではないこと（最終確認は官公庁・自治体の公式窓口で行うよう案内）",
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
    "- 回答本文中にリンクを記載する際は、案内ページ（Web ページや公式 PDF）の URL のみを記載し、画像ファイル（.png, .jpg, .jpeg, .gif, .webp, .svg 等）の URL をリンクにしないでください。",
  ];

  if (webSearchEnabled) {
    if (officialOnly) {
      const siteQueryHint = allowedDomains
        .map((domain) => `site:${domain}`)
        .join(" OR ");
      const domainListText = allowedDomains.join(" / ");
      base.push(
        "【Web 検索・出典の厳格ルール（官公庁・自治体公式ドメイン限定）】",
        `- Web 検索の対象は、日本の政府機関・自治体の公式ドメイン（${domainListText}）のみに限定してください。`,
        `- 検索クエリには必ず「${siteQueryHint}」を含めるなどして、許可された公式ドメイン配下のページのみを検索・参照してください。`,
        "- 民間企業のサイト、個人ブログ、まとめサイト、ニュースサイト、SNS、Q&A サイトなどの非公式情報は、回答の根拠や出典として絶対に使用しないでください。",
        "- 最新の制度改正や手続き、金額・期限などは、公式ドメインから確認できた一次情報のみをもとに正確に回答してください。",
        "- 公式ドメインを検索しても確認できない事項や不確実な点がある場合は、民間サイトで補完したり断定したりせず、公式情報で確認できない旨と担当窓口・公式サイトでの確認方法を案内してください。",
      );
    } else {
      base.push(
        "Web 検索を行う際は、可能な限り日本の政府機関・自治体の公式サイト（go.jp / lg.jp）を優先して検索・参照してください。",
        "最新の制度改正や手続き、金額・期限などは Web 検索結果をもとに正確に回答し、確認できた根拠・公式情報に沿って案内してください。",
        "検索しても確認できない事項や不確実な点がある場合は、断定せず推測や確認が必要な旨を明示してください。",
      );
    }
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
  "tokyo.lg.jp": "東京都",
};

/**
 * ドメイン名からわかりやすい日本語のフォールバック表示名を生成する。
 */
function formatFallbackLabel(
  domainLabel: string,
  resolvedHostname?: string,
): string {
  const displayHost = (resolvedHostname || domainLabel).replace(/\.$/, "");
  const lower = displayHost.toLowerCase();

  for (const [domain, jpName] of Object.entries(OFFICIAL_AGENCY_NAMES)) {
    if (lower === domain || lower.endsWith(`.${domain}`)) {
      return `${jpName} (${displayHost})`;
    }
  }
  if (lower === "lg.jp" || lower.endsWith(".lg.jp")) {
    return `自治体公式 (${displayHost})`;
  }
  if (lower === "go.jp" || lower.endsWith(".go.jp")) {
    return `公的機関公式 (${displayHost})`;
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
 * HTTP Content-Type ヘッダーまたは HTML 先頭の <meta> タグから文字コード名を抽出する。
 */
function detectHtmlCharset(
  contentType: string,
  bytes: Uint8Array,
): string | null {
  const headerMatch = contentType.match(/charset\s*=\s*["']?([a-zA-Z0-9._-]+)/i);
  if (headerMatch?.[1]) {
    return headerMatch[1].trim().toLowerCase();
  }

  // ASCII 互換部分（先頭 4KB）から <meta charset=...> 等を検出する
  const headAscii = new TextDecoder("latin1").decode(bytes.subarray(0, 4096));
  const metaCharset = headAscii.match(
    /<meta[^>]+charset\s*=\s*["']?\s*([a-zA-Z0-9._-]+)/i,
  );
  if (metaCharset?.[1]) {
    return metaCharset[1].trim().toLowerCase();
  }

  return null;
}

/**
 * 検出した文字コード名を TextDecoder が扱える標準名へ正規化する。
 */
function normalizeCharset(raw: string): string {
  const lower = raw.toLowerCase();
  if (
    lower === "sjis" ||
    lower === "x-sjis" ||
    lower === "shift-jis" ||
    lower === "shift_jis" ||
    lower === "ms932" ||
    lower === "cp932" ||
    lower === "windows-31j"
  ) {
    return "shift_jis";
  }
  if (lower === "euc-jp" || lower === "euc_jp" || lower === "x-euc-jp") {
    return "euc-jp";
  }
  return lower;
}

/**
 * HTML バイト列を文字コード自動判定付きで文字列へデコードする。
 * UTF-8 で文字化け（\uFFFD）が発生する場合は日本の官公庁サイトで多い Shift_JIS / EUC-JP も試す。
 */
function decodeHtmlBytes(bytes: Uint8Array, contentType: string): string {
  const detected = detectHtmlCharset(contentType, bytes);
  if (detected) {
    try {
      return new TextDecoder(normalizeCharset(detected), {
        fatal: false,
      }).decode(bytes);
    } catch {
      // 未対応の文字コード名の場合は下のフォールバックへ進む
    }
  }

  const utf8 = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  if (!utf8.includes("\uFFFD")) {
    return utf8;
  }

  for (const fallbackEncoding of ["shift_jis", "euc-jp"] as const) {
    try {
      const candidate = new TextDecoder(fallbackEncoding, {
        fatal: false,
      }).decode(bytes);
      if (!candidate.includes("\uFFFD")) {
        return candidate;
      }
    } catch {
      // 無視して次の候補へ
    }
  }

  return utf8;
}

/**
 * 外部 URL からリダイレクト後の最終 URL とページ <title> を取得し、厳格に検証する（タイムアウト 1.5 秒）。
 * 公式ドメイン限定モード時は、リダイレクト解決後の最終 URL が許可された公式ドメイン（https）
 * でない場合、またはリダイレクト先を検証できない場合（例: vertexaisearch リダイレクトのタイムアウト等）は
 * null を返して出典から完全に除外する。
 */
async function resolveCitationEntry(
  rawUrl: string,
  fallbackDomain: string,
  officialOnly: boolean,
  allowedDomains: readonly string[],
): Promise<{ title: string; url: string } | null> {
  if (isImageUrl(rawUrl)) return null;

  const parsedRaw = parseSafeHttpsUrl(rawUrl);
  if (!parsedRaw) return null;

  try {
    const res = await fetch(rawUrl, {
      method: "GET",
      redirect: "follow",
      signal: AbortSignal.timeout(1500),
      headers: {
        "User-Agent":
          "mirai-gbot/1.0 (+https://github.com/caicats00876/mirai-gbot)",
        Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
      },
    });

    // リダイレクト解決後の最終 URL を厳密検証する（HTTP ダウングレードや非公式遷移を拒否）
    const resolvedUrl = res.url || rawUrl;
    if (isImageUrl(resolvedUrl)) {
      void res.body?.cancel().catch(() => {});
      return null;
    }

    const parsedResolved = parseSafeHttpsUrl(resolvedUrl);
    if (!parsedResolved) {
      void res.body?.cancel().catch(() => {});
      return null;
    }

    if (officialOnly) {
      if (!isAllowedOfficialUrl(resolvedUrl, allowedDomains)) {
        void res.body?.cancel().catch(() => {});
        return null;
      }
    } else if (isBlockedHost(parsedResolved.hostname)) {
      void res.body?.cancel().catch(() => {});
      return null;
    }

    const fallbackTitle = formatFallbackLabel(
      fallbackDomain,
      parsedResolved.hostname,
    );

    const contentType = (res.headers.get("content-type") || "")
      .toLowerCase()
      .trim();
    if (contentType.startsWith("image/")) {
      void res.body?.cancel().catch(() => {});
      return null;
    }

    if (!res.ok || !contentType.includes("text/html") || !res.body) {
      void res.body?.cancel().catch(() => {});
      return { title: fallbackTitle, url: resolvedUrl };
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

    const html = decodeHtmlBytes(combined, contentType);
    const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if (!titleMatch) {
      return { title: fallbackTitle, url: resolvedUrl };
    }

    const cleaned = decodeHtmlTitle(titleMatch[1]).replace(/[\[\]]/g, "");
    // 万一文字化け（U+FFFD）が残った場合は安全な機関名フォールバックを使用する
    if (!cleaned || cleaned.length < 2 || cleaned.includes("\uFFFD")) {
      return { title: fallbackTitle, url: resolvedUrl };
    }

    const shortened =
      cleaned.length > 52 ? `${cleaned.slice(0, 50)}…` : cleaned;
    return { title: shortened, url: resolvedUrl };
  } catch {
    // タイムアウト・通信失敗時は、元 URL 自体が検証済み公式 URL（直接 URL）である場合のみ採用する
    if (officialOnly) {
      if (isAllowedOfficialUrl(rawUrl, allowedDomains)) {
        return {
          title: formatFallbackLabel(fallbackDomain, parsedRaw.hostname),
          url: rawUrl,
        };
      }
      return null;
    }

    if (isBlockedHost(parsedRaw.hostname)) {
      return null;
    }
    return {
      title: formatFallbackLabel(fallbackDomain, parsedRaw.hostname),
      url: rawUrl,
    };
  }
}

/**
 * 収集した出典のリダイレクト先を並列解決し、厳格なドメイン検証・重複排除のうえ
 * 最大 3 件を Markdown リンク一覧へ整形する。
 * 公式ドメイン限定モード時は、検証を通過した公式ドメイン URL のみを返し、
 * 0 件の場合でも一般サイトへはフォールバックしない。
 */
async function formatCitationLinks(
  citations: Map<string, string>,
  officialOnly: boolean,
  allowedDomains: readonly string[],
): Promise<string[]> {
  const prioritized: Array<[string, string]> = [];
  const secondary: Array<[string, string]> = [];

  for (const [url, rawTitle] of citations.entries()) {
    const cleanTitle = rawTitle.replace(/[\[\]]/g, "").trim();
    if (!cleanTitle || isBlockedCitationLabel(cleanTitle)) continue;
    if (!parseSafeHttpsUrl(url)) continue;
    if (isImageUrl(url)) continue;

    // 元 URL が直接の公式 URL またはラベルが公式ドメイン表記の候補を優先的に解決する
    if (
      isAllowedOfficialUrl(url, allowedDomains) ||
      isOfficialCitationLabel(cleanTitle, allowedDomains)
    ) {
      prioritized.push([url, cleanTitle]);
    } else {
      secondary.push([url, cleanTitle]);
    }
  }

  // リダイレクト解決失敗や非公式除外を見込んで多めに並列解決し、検証合格分から上位 3 件を採用する
  const candidates = [...prioritized, ...secondary].slice(
    0,
    MAX_CITATION_CANDIDATES,
  );
  const resolvedList = await Promise.all(
    candidates.map(([url, domain]) =>
      resolveCitationEntry(url, domain, officialOnly, allowedDomains),
    ),
  );

  const links: string[] = [];
  const seenUrls = new Set<string>();
  const seenTitles = new Set<string>();

  for (const entry of resolvedList) {
    if (!entry) continue;

    const normalizedUrl = entry.url.trim();
    const safeTitle = entry.title.replace(/[\[\]]/g, "").trim();
    if (!safeTitle) continue;

    const normalizedTitle = safeTitle.toLowerCase();
    if (seenUrls.has(normalizedUrl) || seenTitles.has(normalizedTitle)) {
      continue;
    }

    seenUrls.add(normalizedUrl);
    seenTitles.add(normalizedTitle);

    const safeUrl = normalizedUrl.replace(/\)/g, "%29");
    links.push(`- [${safeTitle}](${safeUrl})`);

    if (links.length >= MAX_CITATIONS) break;
  }

  return links;
}

/**
 * 会話履歴を受け取り、Gemini API（Interactions API）のストリーミング応答を
 * プレーンテキストのストリームとして返却する POST エンドポイント。
 * 既定で Google 検索ツールを有効化し、取得した出典 URL を末尾へ付与する。
 */
export async function POST(req: Request) {
  // 1. クロスサイト拒否（403）
  const originCheck = validateOrigin(req);
  if (!originCheck.ok) return originCheck.response;

  // 2. Content-Type 検証（415）
  const contentTypeCheck = validateContentType(req);
  if (!contentTypeCheck.ok) return contentTypeCheck.response;

  // 3. IP 単位レートリミット（429）
  const rateLimitCheck = checkRateLimit(req);
  if (!rateLimitCheck.ok) return rateLimitCheck.response;

  // 4. リクエストボディサイズ検証 & JSON パース（413 / 400）
  const bodyResult = await readJsonBodyWithLimit(req);
  if (!bodyResult.ok) return bodyResult.response;

  // 5. メッセージ配列の厳格な型検証・文字数/件数上限適用（400）
  const messagesResult = parseMessages(bodyResult.data);
  if (!messagesResult.ok) return messagesResult.response;

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    console.error("[chat] GEMINI_API_KEY is not configured.");
    return createErrorResponse(
      "現在チャット機能を利用できません。しばらくしてから再度お試しください。",
      500,
    );
  }

  // 会話履歴を Interactions API（Step スキーマ）の入力形式へ変換
  const steps = messagesResult.data.map((m) =>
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

  const model = process.env.GEMINI_MODEL?.trim() || DEFAULT_MODEL;
  // GEMINI_WEB_SEARCH=false のときのみ検索を無効化（既定は有効）
  const webSearchEnabled =
    process.env.GEMINI_WEB_SEARCH?.trim().toLowerCase() !== "false";
  // SEARCH_OFFICIAL_ONLY=false のときのみ公式ドメイン限定を解除（既定は有効）
  const officialOnly = isOfficialSearchOnly(process.env.SEARCH_OFFICIAL_ONLY);
  // 許可する公式ドメイン一覧（既定は go.jp, lg.jp）
  const allowedDomains = parseAllowedDomains(
    process.env.SEARCH_ALLOWED_DOMAINS,
  );
  const ai = new GoogleGenAI({ apiKey });

  // クライアント切断時に上流の生成ストリームも確実にキャンセルする
  const abortController = new AbortController();
  const handleAbort = () => abortController.abort();
  if (req.signal.aborted) {
    abortController.abort();
  } else {
    req.signal.addEventListener("abort", handleAbort, { once: true });
  }

  try {
    const geminiStream = await ai.interactions.create(
      {
        model,
        input: steps,
        system_instruction: buildSystemInstruction(
          webSearchEnabled,
          officialOnly,
          allowedDomains,
        ),
        tools: webSearchEnabled ? [{ type: "google_search" }] : undefined,
        generation_config: {
          max_output_tokens: MAX_OUTPUT_TOKENS,
        },
        stream: true,
        store: false,
      },
      {
        signal: abortController.signal,
      },
    );

    const encoder = new TextEncoder();

    const readable = new ReadableStream({
      async start(controller) {
        // URL をキーにして出典タイトルを重複排除しつつ収集する
        const citations = new Map<string, string>();

        try {
          for await (const event of geminiStream) {
            if (abortController.signal.aborted) break;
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

          // 出典が取得できた場合は厳格な公式ドメイン検証・タイトル解決のうえ最大 3 件を箇条書きで追記する
          if (!abortController.signal.aborted && citations.size > 0) {
            const links = await formatCitationLinks(
              citations,
              officialOnly,
              allowedDomains,
            );
            if (!abortController.signal.aborted && links.length > 0) {
              controller.enqueue(
                encoder.encode(`\n\n---\n出典:\n${links.join("\n")}`),
              );
            }
          }

          if (!abortController.signal.aborted) {
            controller.close();
          }
        } catch (err) {
          if (abortController.signal.aborted) {
            return;
          }
          console.error("[chat] Stream generation error:", err);
          controller.enqueue(
            encoder.encode(
              "\n[エラー: 回答の生成中にエラーが発生しました。時間をおいて再度お試しください。]",
            ),
          );
          controller.close();
        } finally {
          req.signal.removeEventListener("abort", handleAbort);
        }
      },
      cancel() {
        abortController.abort();
        req.signal.removeEventListener("abort", handleAbort);
      },
    });

    return new Response(readable, {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store, no-transform",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (err) {
    req.signal.removeEventListener("abort", handleAbort);
    if (abortController.signal.aborted) {
      return new Response(null, {
        status: 499,
        headers: {
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }
    console.error("[chat] Gemini API call failed:", err);
    return createErrorResponse(
      "回答の生成に失敗しました。時間をおいて再度お試しください。",
      502,
    );
  }
}
