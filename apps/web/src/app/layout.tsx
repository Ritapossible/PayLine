import type { Metadata, Viewport } from "next";
import { GeistSans } from "geist/font/sans";
import { GeistMono } from "geist/font/mono";
import { SessionProvider } from "@/lib/session";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "Payline · USDC in, naira out", template: "%s · Payline" },
  description:
    "Pay any Nigerian bank account in naira from USDC on Stellar, from a dashboard, an API or an AI agent. Every payout prints its rate against the CBN official rate.",
};

export const viewport: Viewport = { themeColor: "#f3f0eb" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${GeistSans.variable} ${GeistMono.variable}`}>
      <body className="min-h-dvh">
        <SessionProvider>{children}</SessionProvider>
      </body>
    </html>
  );
}
