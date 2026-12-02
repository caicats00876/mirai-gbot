/**
 * /api/chat 向けのセキュリティガード（クロスサイト拒否・Content-Type・ボディサイズ・
 * 入力バリデーション・IP 単位レートリミット）を提供するモジュール。
 */

export type ChatMessage = {
  role: "user" | "assistant";
  content: string;
};

export type GuardError = {
  ok: false;
  response: Response;
};

export type GuardSuccess<T> = {
  ok: true;
  data: T;
};

export type GuardResult<T> = GuardSuccess<T> | GuardError;

// リクエストボディの最大バイト長（64KB）
export const MAX_BODY_BYTES = 64 * 1024;

// 各制限値のデフォルト値
export const DEFAULT_MAX_INPUT_CHARS = 2000;
export const DEFAULT_MAX_HISTORY_MESSAGES = 20;
export const DEFAULT_MAX_HISTORY_CHARS = 12000;
export const DEFAULT_RATE_LIMIT_PER_MINUTE = 10;
export const DEFAULT_RATE_LIMIT_PER_DAY = 100;

// インメモリレートリミットの最大保持キー数（メモリ枯渇対策）
export const RATE_LIMIT_MAX_KEYS = 10_000;

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

type RateLimitBucket = {
  minuteCount: number;
  minuteResetAt: number;
  dayCount: number;
  dayResetAt: number;
};

const rateLimitStore = new Map<string, RateLimitBucket>();

/**
 * 共通セキュリティヘッダー付きのプレーンテキストエラーレスポンスを生成する。
 */
export function createErrorResponse(
  message: string,
  status: number,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(message, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    },
  });
}

/**
 * 環境変数から非負整数の上限値をパースする。
 * 0 は「制限無効化」を意味し、未設定・不正値の場合はデフォルト値を返す。
 */
export function parseLimitEnv(
  raw: string | undefined,
  defaultValue: number,
): number {
  if (raw === undefined || raw.trim() === "") return defaultValue;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return defaultValue;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) return defaultValue;
  return parsed;
}

/**
 * クロスサイトからの不正リクエストを拒否する（403）。
 * - Sec-Fetch-Site: cross-site を拒否する。
 * - Origin ヘッダーが存在する場合は Host / X-Forwarded-Host との一致を検証する。
 * - Origin ヘッダーが無い非ブラウザ通信（curl・ベンチマーク等）は Sec-Fetch-Site が
 *   cross-site でない限り許可する。
 */
export function validateOrigin(req: Request): GuardResult<void> {
  const secFetchSite = req.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (secFetchSite === "cross-site") {
    return {
      ok: false,
      response: createErrorResponse("不正なリクエスト元です。", 403),
    };
  }

  const origin = req.headers.get("origin")?.trim();
  if (!origin) {
    return { ok: true, data: undefined };
  }

  // サンドボックス iframe 等からの "null" オリジンや不正な URL は拒否する
  if (origin.toLowerCase() === "null") {
    return {
      ok: false,
      response: createErrorResponse("不正なリクエスト元です。", 403),
    };
  }

  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(origin);
  } catch {
    return {
      ok: false,
      response: createErrorResponse("不正なリクエスト元です。", 403),
    };
  }

  if (parsedOrigin.protocol !== "http:" && parsedOrigin.protocol !== "https:") {
    return {
      ok: false,
      response: createErrorResponse("不正なリクエスト元です。", 403),
    };
  }

  const forwardedHost = req.headers
    .get("x-forwarded-host")
    ?.split(",")[0]
    ?.trim();
  const hostHeader = req.headers.get("host")?.trim();
  let expectedHost = forwardedHost || hostHeader || "";

  if (!expectedHost) {
    try {
      expectedHost = new URL(req.url).host;
    } catch {
      expectedHost = "";
    }
  }

  if (
    !expectedHost ||
    parsedOrigin.host.toLowerCase() !== expectedHost.toLowerCase()
  ) {
    return {
      ok: false,
      response: createErrorResponse("不正なリクエスト元です。", 403),
    };
  }

  return { ok: true, data: undefined };
}

/**
 * Content-Type が application/json であることを検証する（不一致は 415）。
 */
export function validateContentType(req: Request): GuardResult<void> {
  const rawContentType = req.headers.get("content-type");
  const mediaType = rawContentType?.split(";")[0]?.trim().toLowerCase();
  if (mediaType !== "application/json") {
    return {
      ok: false,
      response: createErrorResponse(
        "Content-Type は application/json を指定してください。",
        415,
      ),
    };
  }
  return { ok: true, data: undefined };
}

/**
 * リクエストボディのサイズ上限（既定 64KB）を Content-Length と実バイト長の両方で検証し、
 * JSON としてパースする。超過時は 413、JSON 不正時は 400 を返す。
 */
export async function readJsonBodyWithLimit(
  req: Request,
  maxBytes: number = MAX_BODY_BYTES,
): Promise<GuardResult<unknown>> {
  const contentLengthHeader = req.headers.get("content-length")?.trim();
  if (contentLengthHeader) {
    const declaredLength = Number(contentLengthHeader);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      return {
        ok: false,
        response: createErrorResponse(
          "リクエストサイズが大きすぎます。内容を短くして再度お試しください。",
          413,
        ),
      };
    }
  }

  let bytes: Uint8Array;
  try {
    if (req.body) {
      const reader = req.body.getReader();
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;

        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          void reader.cancel().catch(() => {});
          return {
            ok: false,
            response: createErrorResponse(
              "リクエストサイズが大きすぎます。内容を短くして再度お試しください。",
              413,
            ),
          };
        }
        chunks.push(value);
      }

      bytes = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
    } else {
      const buf = await req.arrayBuffer();
      if (buf.byteLength > maxBytes) {
        return {
          ok: false,
          response: createErrorResponse(
            "リクエストサイズが大きすぎます。内容を短くして再度お試しください。",
            413,
          ),
        };
      }
      bytes = new Uint8Array(buf);
    }
  } catch {
    return {
      ok: false,
      response: createErrorResponse("リクエストの読み込みに失敗しました。", 400),
    };
  }

  try {
    const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    const parsed: unknown = JSON.parse(text);
    return { ok: true, data: parsed };
  } catch {
    return {
      ok: false,
      response: createErrorResponse("リクエストの JSON が不正です。", 400),
    };
  }
}

export type ParseMessagesOptions = {
  maxInputChars?: number;
  maxHistoryMessages?: number;
  maxHistoryChars?: number;
};

/**
 * リクエストボディから会話履歴を厳格に検証・正規化する。
 * - body === null や messages: [null] 等でクラッシュしない。
 * - content は文字列のみ許可し、role は user / assistant のみ許可する。
 * - 末尾のメッセージは user であることを要求する。
 * - 1 発言上限・履歴件数上限・総文字数上限（古い履歴から切り詰め）を適用する（0 で無効化）。
 */
export function parseMessages(
  body: unknown,
  options?: ParseMessagesOptions,
): GuardResult<ChatMessage[]> {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return {
      ok: false,
      response: createErrorResponse("リクエスト形式が不正です。", 400),
    };
  }

  const rawMessages = (body as Record<string, unknown>).messages;
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    return {
      ok: false,
      response: createErrorResponse("メッセージが空です。", 400),
    };
  }

  const maxInputChars =
    options?.maxInputChars ??
    parseLimitEnv(process.env.MAX_INPUT_CHARS, DEFAULT_MAX_INPUT_CHARS);
  const maxHistoryMessages =
    options?.maxHistoryMessages ??
    parseLimitEnv(
      process.env.MAX_HISTORY_MESSAGES,
      DEFAULT_MAX_HISTORY_MESSAGES,
    );
  const maxHistoryChars =
    options?.maxHistoryChars ??
    parseLimitEnv(process.env.MAX_HISTORY_CHARS, DEFAULT_MAX_HISTORY_CHARS);

  const normalized: ChatMessage[] = [];

  for (const item of rawMessages) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      return {
        ok: false,
        response: createErrorResponse("メッセージの形式が不正です。", 400),
      };
    }

    const record = item as Record<string, unknown>;
    const role = record.role;
    const content = record.content;

    if (role !== "user" && role !== "assistant") {
      return {
        ok: false,
        response: createErrorResponse("メッセージの role が不正です。", 400),
      };
    }

    if (typeof content !== "string") {
      return {
        ok: false,
        response: createErrorResponse(
          "メッセージの content は文字列である必要があります。",
          400,
        ),
      };
    }

    if (content.trim().length === 0) {
      continue;
    }

    // ユーザー発言の 1 発言文字数上限を検証する
    if (
      role === "user" &&
      maxInputChars > 0 &&
      content.length > maxInputChars
    ) {
      return {
        ok: false,
        response: createErrorResponse(
          `メッセージは ${maxInputChars} 文字以内で入力してください。`,
          400,
        ),
      };
    }

    normalized.push({ role, content });
  }

  if (normalized.length === 0) {
    return {
      ok: false,
      response: createErrorResponse("有効なメッセージがありません。", 400),
    };
  }

  // 末尾のメッセージが user であることを必須とする
  if (normalized[normalized.length - 1].role !== "user") {
    return {
      ok: false,
      response: createErrorResponse(
        "最後のメッセージはユーザーからの質問である必要があります。",
        400,
      ),
    };
  }

  // 履歴件数上限を適用する（新しい履歴を優先して保持）
  const slicedByCount =
    maxHistoryMessages > 0 && normalized.length > maxHistoryMessages
      ? normalized.slice(-maxHistoryMessages)
      : normalized;

  // 総文字数上限を適用する（古い履歴から切り詰め、末尾の user メッセージは必須保持）
  if (maxHistoryChars > 0) {
    const latest = slicedByCount[slicedByCount.length - 1];
    if (latest.content.length > maxHistoryChars) {
      return {
        ok: false,
        response: createErrorResponse(
          `メッセージの文字数が上限（${maxHistoryChars} 文字）を超えています。`,
          400,
        ),
      };
    }

    const keptReversed: ChatMessage[] = [];
    let totalChars = 0;
    for (let i = slicedByCount.length - 1; i >= 0; i--) {
      const msg = slicedByCount[i];
      if (totalChars + msg.content.length > maxHistoryChars) {
        break;
      }
      keptReversed.push(msg);
      totalChars += msg.content.length;
    }
    keptReversed.reverse();
    return { ok: true, data: keptReversed };
  }

  return { ok: true, data: slicedByCount };
}

/**
 * リクエストヘッダーからクライアント IP アドレスを抽出する。
 * Vercel 環境の x-vercel-forwarded-for / x-real-ip を優先し、フォールバックで x-forwarded-for 先頭を使用する。
 */
export function getClientIp(req: Request): string {
  const vercelForwarded = req.headers
    .get("x-vercel-forwarded-for")
    ?.split(",")[0]
    ?.trim();
  if (vercelForwarded) return vercelForwarded;

  const realIp = req.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;

  const forwardedFor = req.headers
    .get("x-forwarded-for")
    ?.split(",")[0]
    ?.trim();
  if (forwardedFor) return forwardedFor;

  return "unknown";
}

export type RateLimitOptions = {
  perMinute?: number;
  perDay?: number;
  now?: number;
  maxKeys?: number;
};

/**
 * インメモリレートリミットのストアを初期化する（テスト用）。
 */
export function resetRateLimitStore(): void {
  rateLimitStore.clear();
}

/**
 * IP 単位のレートリミット（分上限・日上限）を検証する。
 * いずれも 0 を指定すると該当制限を無効化する。
 * 超過時は 429 + Retry-After ヘッダー + 日本語エラーメッセージを返す。
 */
export function checkRateLimit(
  req: Request,
  options?: RateLimitOptions,
): GuardResult<void> {
  const perMinute =
    options?.perMinute ??
    parseLimitEnv(
      process.env.RATE_LIMIT_PER_MINUTE,
      DEFAULT_RATE_LIMIT_PER_MINUTE,
    );
  const perDay =
    options?.perDay ??
    parseLimitEnv(process.env.RATE_LIMIT_PER_DAY, DEFAULT_RATE_LIMIT_PER_DAY);

  if (perMinute === 0 && perDay === 0) {
    return { ok: true, data: undefined };
  }

  const now = options?.now ?? Date.now();
  const maxKeys = options?.maxKeys ?? RATE_LIMIT_MAX_KEYS;
  const ip = getClientIp(req);

  let bucket = rateLimitStore.get(ip);

  if (bucket) {
    // ウィンドウ経過時にカウントをリセットする
    if (now >= bucket.minuteResetAt) {
      bucket.minuteCount = 0;
      bucket.minuteResetAt = now + MINUTE_MS;
    }
    if (now >= bucket.dayResetAt) {
      bucket.dayCount = 0;
      bucket.dayResetAt = now + DAY_MS;
    }
  } else {
    // メモリ枯渇対策: キー上限到達時は期限切れを掃除し、なお超過していれば最古キーを削除する
    if (rateLimitStore.size >= maxKeys) {
      for (const [key, entry] of rateLimitStore.entries()) {
        if (now >= entry.minuteResetAt && now >= entry.dayResetAt) {
          rateLimitStore.delete(key);
        }
      }
      while (rateLimitStore.size >= maxKeys) {
        const oldestKey = rateLimitStore.keys().next().value;
        if (oldestKey === undefined) break;
        rateLimitStore.delete(oldestKey);
      }
    }

    bucket = {
      minuteCount: 0,
      minuteResetAt: now + MINUTE_MS,
      dayCount: 0,
      dayResetAt: now + DAY_MS,
    };
    rateLimitStore.set(ip, bucket);
  }

  if (perMinute > 0 && bucket.minuteCount >= perMinute) {
    const retryAfterSec = Math.max(
      1,
      Math.ceil((bucket.minuteResetAt - now) / 1000),
    );
    return {
      ok: false,
      response: createErrorResponse(
        `短時間にリクエストが集中しています。${retryAfterSec} 秒ほど待ってから再度お試しください。`,
        429,
        { "Retry-After": String(retryAfterSec) },
      ),
    };
  }

  if (perDay > 0 && bucket.dayCount >= perDay) {
    const retryAfterSec = Math.max(
      1,
      Math.ceil((bucket.dayResetAt - now) / 1000),
    );
    return {
      ok: false,
      response: createErrorResponse(
        "1日の利用上限に達しました。時間をおいて再度お試しください。",
        429,
        { "Retry-After": String(retryAfterSec) },
      ),
    };
  }

  bucket.minuteCount += 1;
  bucket.dayCount += 1;

  return { ok: true, data: undefined };
}
