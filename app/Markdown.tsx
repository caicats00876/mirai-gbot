"use client";

import React from "react";

// インライン記法の再帰解析の最大深さ（ネスト過剰による負荷・スタック枯渇を防止）
export const MAX_INLINE_DEPTH = 3;

/**
 * 許可するリンクスキーム（http / https のみ）かを検証する。
 * javascript: や mailto: などの想定外スキームを拒否するための安全チェック。
 */
export function isSafeUrl(raw: string): boolean {
  const trimmed = raw.trim();
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * 裸の URL を読みやすい短い表示文字列（ドメイン＋短いパス）へ省略する。
 */
function shortenUrlLabel(raw: string): string {
  try {
    const parsed = new URL(raw);
    const path = parsed.pathname === "/" ? "" : parsed.pathname;
    const combined = `${parsed.hostname}${path}`;
    return combined.length > 48 ? `${combined.slice(0, 45)}…` : combined;
  } catch {
    return raw;
  }
}

/**
 * インライン記法（コード・Markdown リンク・裸の URL・太字・斜体）を
 * innerHTML を使わず React ノード配列へ変換する。
 * 再帰深さ上限（MAX_INLINE_DEPTH）を超えた場合はプレーンテキストとして返す。
 */
export function renderInline(
  text: string,
  keyPrefix: string,
  depth: number = 0,
): React.ReactNode[] {
  if (depth >= MAX_INLINE_DEPTH) {
    return [text];
  }
  const nodes: React.ReactNode[] = [];
  // マッチ優先順: 1. インラインコード, 2. [text](url), 3. 裸の http(s) URL, 4. **太字**, 5. *斜体*
  const pattern =
    /`([^`\n]+)`|\[([^\]]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s<>「」『』（）()、。，．！？]+)|\*\*([^*]+)\*\*|\*([^*\n]+)\*/g;

  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let part = 0;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }

    const key = `${keyPrefix}-${part++}`;

    if (match[1] !== undefined) {
      // インラインコード
      nodes.push(
        <code key={key} className="md-inline-code">
          {match[1]}
        </code>,
      );
    } else if (match[2] !== undefined && match[3] !== undefined) {
      // [ラベル](URL) 形式のリンク
      const label = match[2];
      const href = match[3];
      if (isSafeUrl(href)) {
        nodes.push(
          <a
            key={key}
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="md-link"
          >
            {label}
          </a>,
        );
      } else {
        nodes.push(label);
      }
    } else if (match[4] !== undefined) {
      // 裸の URL（末尾の句読点があればリンク外へ戻す）
      const rawUrl = match[4].replace(/[.,;:!?]+$/, "");
      const trailing = match[4].slice(rawUrl.length);
      if (isSafeUrl(rawUrl)) {
        nodes.push(
          <a
            key={key}
            href={rawUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="md-link"
          >
            {shortenUrlLabel(rawUrl)}
          </a>,
        );
        if (trailing) nodes.push(trailing);
      } else {
        nodes.push(match[4]);
      }
    } else if (match[5] !== undefined) {
      // 太字
      nodes.push(
        <strong key={key}>
          {renderInline(match[5], `${key}-b`, depth + 1)}
        </strong>,
      );
    } else if (match[6] !== undefined) {
      // 斜体
      nodes.push(
        <em key={key}>{renderInline(match[6], `${key}-i`, depth + 1)}</em>,
      );
    }

    lastIndex = pattern.lastIndex;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }

  return nodes;
}

/**
 * 外部ライブラリや innerHTML を使用しない軽量・安全な Markdown レンダラー。
 * ストリーミング途中の不完全なテキストでも崩れずに描画する。
 */
export function Markdown({ text }: { text: string }) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const blocks: React.ReactNode[] = [];
  let i = 0;
  let blockKey = 0;

  while (i < lines.length) {
    const line = lines[i];

    // 空行はスキップ
    if (line.trim() === "") {
      i++;
      continue;
    }

    // フェンスコードブロック（```）
    if (line.trimStart().startsWith("```")) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trimStart().startsWith("```")) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++; // 閉じ ``` をスキップ
      blocks.push(
        <pre key={`b-${blockKey++}`} className="md-pre">
          <code>{codeLines.join("\n")}</code>
        </pre>,
      );
      continue;
    }

    // 水平線（---, ***, ___）
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      blocks.push(<hr key={`b-${blockKey++}`} className="md-hr" />);
      i++;
      continue;
    }

    // 見出し（# 〜 ######）はチャット内で見やすい太字行として表示
    const headingMatch = line.match(/^\s*#{1,6}\s+(.+)$/);
    if (headingMatch) {
      const k = `b-${blockKey++}`;
      blocks.push(
        <p key={k} className="md-heading">
          {renderInline(headingMatch[1].trim(), k)}
        </p>,
      );
      i++;
      continue;
    }

    // 引用（> ）
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i++;
      }
      const k = `b-${blockKey++}`;
      blocks.push(
        <blockquote key={k} className="md-quote">
          {quoteLines.map((qLine, idx) => (
            <React.Fragment key={`${k}-q-${idx}`}>
              {idx > 0 && <br />}
              {renderInline(qLine, `${k}-q-${idx}`)}
            </React.Fragment>
          ))}
        </blockquote>,
      );
      continue;
    }

    // 箇条書きリスト（- / * / +）。インデント継続行も同じ項目内にまとめる
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[][] = [];
      while (i < lines.length) {
        if (/^\s*[-*+]\s+/.test(lines[i])) {
          items.push([lines[i].replace(/^\s*[-*+]\s+/, "")]);
          i++;
        } else if (
          items.length > 0 &&
          /^\s{2,}\S/.test(lines[i]) &&
          !/^\s*\d+\.\s+/.test(lines[i])
        ) {
          items[items.length - 1].push(lines[i].trim());
          i++;
        } else {
          break;
        }
      }
      const k = `b-${blockKey++}`;
      blocks.push(
        <ul key={k} className="md-list">
          {items.map((itemLines, idx) => (
            <li key={`${k}-li-${idx}`}>
              {itemLines.map((l, lIdx) => (
                <React.Fragment key={`${k}-li-${idx}-${lIdx}`}>
                  {lIdx > 0 && <br />}
                  {renderInline(l, `${k}-li-${idx}-${lIdx}`)}
                </React.Fragment>
              ))}
            </li>
          ))}
        </ul>,
      );
      continue;
    }

    // 番号付きリスト（1. ）。インデント継続行や項目間の空行で連番が途切れないようにする
    const olStartMatch = line.match(/^\s*(\d+)\.\s+/);
    if (olStartMatch) {
      const startNum = Number.parseInt(olStartMatch[1], 10);
      const items: string[][] = [];
      while (i < lines.length) {
        if (/^\s*\d+\.\s+/.test(lines[i])) {
          items.push([lines[i].replace(/^\s*\d+\.\s+/, "")]);
          i++;
        } else if (
          items.length > 0 &&
          /^\s{2,}\S/.test(lines[i]) &&
          !/^\s*[-*+]\s+/.test(lines[i])
        ) {
          items[items.length - 1].push(lines[i].trim());
          i++;
        } else if (
          lines[i].trim() === "" &&
          i + 1 < lines.length &&
          /^\s*\d+\.\s+/.test(lines[i + 1])
        ) {
          // 次の番号項目との間の空行は同一リストとして継続する
          i++;
        } else {
          break;
        }
      }
      const k = `b-${blockKey++}`;
      blocks.push(
        <ol
          key={k}
          start={startNum > 1 ? startNum : undefined}
          className="md-list md-olist"
        >
          {items.map((itemLines, idx) => (
            <li key={`${k}-li-${idx}`}>
              {itemLines.map((l, lIdx) => (
                <React.Fragment key={`${k}-li-${idx}-${lIdx}`}>
                  {lIdx > 0 && <br />}
                  {renderInline(l, `${k}-li-${idx}-${lIdx}`)}
                </React.Fragment>
              ))}
            </li>
          ))}
        </ol>,
      );
      continue;
    }

    // 通常段落（次のブロック要素または空行までまとめる）
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !lines[i].trimStart().startsWith("```") &&
      !/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(lines[i]) &&
      !/^\s*#{1,6}\s+/.test(lines[i]) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i])
    ) {
      paraLines.push(lines[i]);
      i++;
    }
    const k = `b-${blockKey++}`;
    blocks.push(
      <p key={k} className="md-p">
        {paraLines.map((pLine, idx) => (
          <React.Fragment key={`${k}-p-${idx}`}>
            {idx > 0 && <br />}
            {renderInline(pLine, `${k}-p-${idx}`)}
          </React.Fragment>
        ))}
      </p>,
    );
  }

  return <div className="md">{blocks}</div>;
}
