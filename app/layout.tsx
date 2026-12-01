import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "mirai-gbot",
  description: "シンプルなチャットボット（Gemini API 版）",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="ja">
      <body>{children}</body>
    </html>
  );
}
