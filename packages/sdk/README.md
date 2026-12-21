# @payline/sdk

Typed client for the Payline REST API, and `verifyWebhook()` for receivers. Stellar testnet only.

```ts
import { Payline, PaylineError, verifyWebhook } from "@payline/sdk";

const payline = new Payline({ apiKey: process.env.PAYLINE_API_KEY, baseUrl: "http://localhost:8788" });

const name = await payline.bankAccounts.resolve({ bank_code: "058", account_number: "0554772814" });
const quote = await payline.quotes.create({ amount_ngn: "1500", bank_code: "058", account_number: "0554772814" });
const payout = await payline.payouts.create({ quote_id: quote.id, reference: "invoice-1042", refund_to: "G..." });
// Send payout.funding.amount USDC to payout.funding.deposit_address, then follow it:
const now = await payline.payouts.get(payout.id);
const receipt = await payline.receipts.get(payout.id);
// Once the receipt is on-chain, anyone with the payout id can read it, with no key:
const shared = await new Payline().receipts.public(payout.id);

for await (const p of payline.payouts.all({ status: "paid" })) console.log(p.id);
```

Errors throw `PaylineError` with the HTTP `status` and the API's `code` (`quote_expired`, `reference_used`, ...). A request that never reached the API has the code `network_error`.

`payline.raw` reaches every route in `openapi.yaml` with full types, including the ones that take a dashboard session token instead of an API key (payroll, webhook endpoints, API keys):

```ts
const session = new Payline({ apiKey: sessionToken });
const { data } = await session.raw.GET("/v1/payroll-runs/{id}", { params: { path: { id } } });
```

## Webhooks

Verify the raw body, before parsing it:

```ts
app.post("/payline-webhooks", express.raw({ type: "application/json" }), async (req, res) => {
  try {
    const event = await verifyWebhook({ secret: process.env.PAYLINE_WEBHOOK_SECRET!, signature: req.header("payline-signature"), body: req.body });
    // De-duplicate on event.id; events for one payout arrive in order (event.sequence).
    res.sendStatus(200);
  } catch {
    res.sendStatus(400);
  }
});
```

It refuses a missing or wrong signature and anything signed more than 5 minutes away from now. It uses Web Crypto, so it also runs in Deno, Bun, browsers and edge functions.

## Types

`src/schema.ts` is generated from `openapi.yaml`. After changing the API document run `pnpm -F @payline/sdk generate`; a test fails until the two match.
