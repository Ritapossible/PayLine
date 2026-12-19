import type { Metadata, Viewport } from "next";
import { GeistSans } from "geist/font/sans";
import { GeistMono } from "geist/font/mono";
import { PrivyAuthProvider } from "@/lib/privy";
import { SessionProvider } from "@/lib/session";
import { RELOAD_TO_TOP_SCRIPT } from "@/lib/reload-to-top";
import "./globals.css";

export const metadata: Metadata = {
  metadataBase: new URL("https://payline.r3ta.xyz"),
  title: { default: "PayLine · USDC in, naira out", template: "%s · PayLine" },
  description:
    "Pay any Nigerian bank account in naira from USDC on Stellar, from a dashboard, an API or an AI agent. Every payout prints its rate against the CBN official rate.",
};

export const viewport: Viewport = { themeColor: "#f3f0eb" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${GeistSans.variable} ${GeistMono.variable}`}>
      <head>
        <script dangerouslySetInnerHTML={{ __html: RELOAD_TO_TOP_SCRIPT }} />
      </head>
      <body className="min-h-dvh">
        <PrivyAuthProvider>
          <SessionProvider>{children}</SessionProvider>
        </PrivyAuthProvider>
      </body>
    </html>
  );
}
