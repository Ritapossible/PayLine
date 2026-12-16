"use client";

import { useState } from "react";
import { CopyButton, cx } from "../ui";

const SNIPPETS = {
  curl: `curl -X POST $PAYLINE_API/v1/quotes \\
  -H "Authorization: Bearer $PAYLINE_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"amount_ngn":"50000.00","bank_code":"044","account_number":"0099887766"}'

# → account_name, executed_rate, reference_rate, gap_bps, fee_usdc

curl -X POST $PAYLINE_API/v1/payouts \\
  -H "Authorization: Bearer $PAYLINE_KEY" \\
  -d '{"quote_id":"qt_…","reference":"INV-2041"}'`,
  sdk: `import { Payline, verifyWebhook } from "@payline/sdk";

const payline = new Payline({ apiKey: process.env.PAYLINE_KEY });

const quote = await payline.quotes.create({
  amount_ngn: "50000.00",
  bank_code: "044",
  account_number: "0099887766",
});

const payout = await payline.payouts.create({
  quote_id: quote.id,
  reference: "INV-2041", // the same reference returns the same payout
});`,
  webhook: `// POST to your https endpoint, in order for each payout
// Payline-Signature: t=<unix>,v1=<HMAC-SHA256 of "<t>.<body>">
{
  "id": "evt_…",
  "type": "payout.paid",
  "sequence": 42,
  "network": "stellar:testnet",
  "data": { "payout": { "id": "po_…", "status": "paid", "reference": "INV-2041" } }
}

const event = await verifyWebhook({ secret, signature, body: rawBody });`,
} as const;

type Tab = keyof typeof SNIPPETS;
const LABELS: Record<Tab, string> = { curl: "cURL", sdk: "TypeScript SDK", webhook: "Webhook" };

export function CodeTabs() {
  const [tab, setTab] = useState<Tab>("curl");
  return (
    <div className="w-full min-w-0 max-w-full overflow-hidden rounded-[var(--radius-card)] bg-ink text-white shadow-[var(--shadow-float)]">
      <div className="flex items-center justify-between border-b border-white/10 px-3 py-2.5">
        <div className="flex min-w-0 gap-1 overflow-x-auto" role="tablist">
          {(Object.keys(SNIPPETS) as Tab[]).map((t) => (
            <button
              key={t}
              role="tab"
              aria-selected={tab === t}
              onClick={() => setTab(t)}
              className={cx("shrink-0 rounded-full px-3.5 py-1.5 text-xs font-medium transition-colors", tab === t ? "bg-white text-ink" : "text-white/60 hover:text-white")}
            >
              {LABELS[t]}
            </button>
          ))}
        </div>
        <div className="text-white/60 [&_button:hover]:bg-white/10 [&_button:hover]:text-white">
          <CopyButton value={SNIPPETS[tab]} label="Copy code" />
        </div>
      </div>
      <pre className="max-w-full overflow-x-auto p-5 font-mono text-[0.78rem] leading-relaxed text-white/85">
        <code>{SNIPPETS[tab]}</code>
      </pre>
    </div>
  );
}
