import type { Metadata } from "next";
import { Noto_Sans_JP } from "next/font/google";
import "@digital-go-jp/design-tokens/dist/tokens.css";
import "./globals.css";

// デジタル庁デザインシステム（DADS）標準書体 Noto Sans JP
const notoSansJp = Noto_Sans_JP({
  subsets: ["latin"],
  weight: ["400", "700"],
  display: "swap",
  variable: "--font-noto-sans-jp",
});

export const metadata: Metadata = {
  title: "mirai-gbot | 行政相談チャットボット",
  description:
    "日本の行政手続きや公的制度について案内するチャットボット（デジタル庁デザインシステム適用）",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="ja" className={notoSansJp.variable}>
      <body>{children}</body>
    </html>
  );
}
