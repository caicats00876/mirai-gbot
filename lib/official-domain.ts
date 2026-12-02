/**
 * 官公庁・自治体公式ドメイン限定検索および出典 URL 厳格検証ユーティリティ。
 */

// 既定で許可する官公庁・自治体の公式ドメイン一覧
export const DEFAULT_ALLOWED_DOMAINS = ["go.jp", "lg.jp"] as const;

// 出典欄から除外する非公式・個人ブログ・動画ドメイン
export const BLOCKED_CITATION_DOMAINS = [
  "youtube.com",
  "youtu.be",
  "hatenablog.jp",
  "hatenablog.com",
  "ameblo.jp",
  "note.com",
  "qiita.com",
  "zenn.dev",
  "wikipedia.org",
] as const;

// 許可ドメイン設定値の形式チェック（ラベル.ラベル 形式のみ許可）
const DOMAIN_PATTERN = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;

/**
 * 環境変数 SEARCH_OFFICIAL_ONLY を解釈し、公式ドメイン限定モードの有効/無効を返す。
 * 既定は有効（true）で、"false"（大文字小文字不問）が明示された場合のみ無効化する。
 */
export function isOfficialSearchOnly(raw?: string): boolean {
  return raw?.trim().toLowerCase() !== "false";
}

/**
 * 環境変数 SEARCH_ALLOWED_DOMAINS（カンマ区切り）を正規化して許可ドメイン配列を返す。
 * 不正な値や空文字を除外し、有効なドメインが 1 件も残らない場合は既定値へフォールバックする。
 */
export function parseAllowedDomains(raw?: string): string[] {
  if (!raw) return [...DEFAULT_ALLOWED_DOMAINS];

  const normalized = raw
    .split(",")
    .map((entry) =>
      entry
        .trim()
        .toLowerCase()
        .replace(/^\*\./, "")
        .replace(/^\.+|\.+$/g, ""),
    )
    .filter(
      (domain) =>
        domain.length > 0 &&
        !domain.includes("xn--") &&
        DOMAIN_PATTERN.test(domain),
    );

  const unique = Array.from(new Set(normalized));
  return unique.length > 0 ? unique : [...DEFAULT_ALLOWED_DOMAINS];
}

/**
 * 安全な HTTPS URL としてパース可能か検証し、問題なければ URL オブジェクトを返す。
 * HTTP スキーム、認証情報付き URL、非標準ポート、Punycode（xn--）、先頭ドット・連続ドットを拒否する。
 */
export function parseSafeHttpsUrl(rawUrl: string): URL | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    if (parsed.port !== "") return null;

    const rawHost = parsed.hostname.toLowerCase();
    if (
      !rawHost ||
      rawHost.startsWith(".") ||
      rawHost.includes("..") ||
      rawHost.includes("xn--")
    ) {
      return null;
    }

    const host = rawHost.replace(/\.$/, "");
    if (!host || host.startsWith(".") || host.endsWith(".")) {
      return null;
    }

    return parsed;
  } catch {
    return null;
  }
}

/**
 * URL が厳密に許可された公式ドメイン（既定: .go.jp / .lg.jp および完全一致）配下の
 * 安全な HTTPS URL であるか判定する。
 * `go.jp.evil.com` や `notgo.jp`、`https://.go.jp`、`http://` などの偽装・不正・非暗号化 URL はすべて拒否する。
 */
export function isAllowedOfficialUrl(
  rawUrl: string,
  allowedDomains: readonly string[] = DEFAULT_ALLOWED_DOMAINS,
): boolean {
  const parsed = parseSafeHttpsUrl(rawUrl);
  if (!parsed) return false;

  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!DOMAIN_PATTERN.test(host)) return false;

  return allowedDomains.some(
    (domain) => host === domain || host.endsWith(`.${domain}`),
  );
}

/**
 * ホスト名が除外対象（個人ブログ・動画サイト・Punycode ドメイン）に該当するか判定する。
 */
export function isBlockedHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (!host || host.includes("xn--")) return true;
  return BLOCKED_CITATION_DOMAINS.some(
    (domain) => host === domain || host.endsWith(`.${domain}`),
  );
}

/**
 * 出典ラベル文字列が除外対象（個人ブログ・動画サイト・Punycode ドメイン）を含むか判定する。
 */
export function isBlockedCitationLabel(label: string): boolean {
  const lower = label.toLowerCase();
  if (lower.includes("xn--")) return true;
  return BLOCKED_CITATION_DOMAINS.some((domain) => lower.includes(domain));
}

/**
 * 出典ラベル（ドメイン名やサイトタイトル）が公式ドメインらしい表記を含むか判定する。
 * リダイレクト解決前の候補優先ソート補助にのみ使用し、最終的な公式判定には必ず
 * isAllowedOfficialUrl を使用する。
 */
export function isOfficialCitationLabel(
  label: string,
  allowedDomains: readonly string[] = DEFAULT_ALLOWED_DOMAINS,
): boolean {
  if (allowedDomains.length === 0) return false;
  const escaped = allowedDomains.map((d) =>
    d.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
  );
  const pattern = new RegExp(
    `(?:^|[\\s./(])(?:[a-z0-9-]+\\.)*(?:${escaped.join("|")})(?:$|[\\s/)\\]])`,
  );
  return pattern.test(label.toLowerCase());
}

// 画像拡張子のリスト
const IMAGE_EXTENSIONS = [
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".svg",
  ".bmp",
  ".ico",
  ".avif",
] as const;

/**
 * URL のパス末尾が画像拡張子（.png, .jpg 等、クエリパラメータ付きも考慮）であるか判定する。
 */
export function isImageUrl(rawUrl: string): boolean {
  const parsed = parseSafeHttpsUrl(rawUrl);
  if (!parsed) return false;

  const pathname = parsed.pathname.toLowerCase();
  return IMAGE_EXTENSIONS.some((ext) => pathname.endsWith(ext));
}

