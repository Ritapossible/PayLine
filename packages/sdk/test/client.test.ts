import { describe, expect, it } from "vitest";
import { Payline, PaylineError } from "../src/index.js";

interface Seen {
  method: string;
  url: string;
  auth: string | null;
  body: unknown;
}

function fakeApi(answer: (url: URL, method: string, body: unknown) => Response) {
  const seen: Seen[] = [];
  const fetch = async (request: Request): Promise<Response> => {
    const text = await request.text();
    const body = text ? (JSON.parse(text) as unknown) : undefined;
    seen.push({ method: request.method, url: request.url, auth: request.headers.get("authorization"), body });
    return answer(new URL(request.url), request.method, body);
  };
  return { fetch, seen };
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("Payline client", () => {
  it("sends the key and unwraps answers", async () => {
    const api = fakeApi((url) => (url.pathname === "/v1/banks" ? json(200, { data: [{ code: "058", name: "GTBank" }] }) : json(201, { id: "q_1" })));
    const payline = new Payline({ apiKey: "pl_test_abc", baseUrl: "https://api.example/", fetch: api.fetch });
    expect(await payline.banks.list()).toEqual([{ code: "058", name: "GTBank" }]);
    const quote = await payline.quotes.create({ amount_ngn: "1500", bank_code: "058", account_number: "0554772814" });
    expect(quote.id).toBe("q_1");
    expect(api.seen[0]).toMatchObject({ method: "GET", url: "https://api.example/v1/banks", auth: "Bearer pl_test_abc" });
    expect(api.seen[1]).toMatchObject({ method: "POST", url: "https://api.example/v1/quotes", body: { amount_ngn: "1500", bank_code: "058" } });
  });

  it("throws PaylineError with the API's code", async () => {
    const api = fakeApi(() => json(410, { code: "quote_expired", message: "the quote has expired" }));
    const payline = new Payline({ apiKey: "pl_test_abc", fetch: api.fetch });
    const error = await payline.payouts.create({ quote_id: "q_1", reference: "inv-1", refund_to: "GABC" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PaylineError);
    expect(error).toMatchObject({ status: 410, code: "quote_expired", message: "the quote has expired" });
  });

  it("reads a public receipt by payout id", async () => {
    const api = fakeApi((url) => (url.pathname === "/v1/public/receipts/po_1" ? json(200, { payout_id: "po_1", status: "paid" }) : json(404, { code: "not_found", message: "x" })));
    const payline = new Payline({ baseUrl: "https://api.example", fetch: api.fetch });
    expect(await payline.receipts.public("po_1")).toMatchObject({ payout_id: "po_1" });
    await expect(payline.receipts.public("po_2")).rejects.toMatchObject({ status: 404, code: "not_found" });
  });

  it("reports a network failure as network_error", async () => {
    const payline = new Payline({ fetch: () => Promise.reject(new Error("connection refused")) });
    await expect(payline.banks.list()).rejects.toMatchObject({ code: "network_error", status: 0 });
  });

  it("reads every page of payouts and the CSV", async () => {
    const api = fakeApi((url) => {
      if (url.pathname === "/v1/payouts.csv") return new Response("id,status\npo_1,paid\n", { status: 200, headers: { "content-type": "text/csv" } });
      const cursor = url.searchParams.get("cursor");
      return cursor === null ? json(200, { data: [{ id: "po_3" }, { id: "po_2" }], next_cursor: "c2" }) : json(200, { data: [{ id: "po_1" }], next_cursor: null });
    });
    const payline = new Payline({ apiKey: "pl_test_abc", fetch: api.fetch });
    const ids: string[] = [];
    for await (const p of payline.payouts.all({ status: "paid" })) ids.push(p.id);
    expect(ids).toEqual(["po_3", "po_2", "po_1"]);
    expect(api.seen[1]?.url).toContain("cursor=c2");
    expect(api.seen[1]?.url).toContain("status=paid");
    expect(await payline.payouts.csv()).toContain("po_1,paid");
  });
});
