import { parseNgnInput } from "@/lib/money";
import { demoQuote } from "@/lib/sample";
import { json, options, problem } from "../shared";

export const dynamic = "force-dynamic";

export function GET(request: Request): Response {
  const q = new URL(request.url).searchParams;
  const amount = parseNgnInput(q.get("amount_ngn") ?? "");
  if (!amount) return problem("amount_ngn must be a naira amount with up to 2 decimals, for example 50000 or 50000.50.");
  try {
    return json(demoQuote({ bank_code: q.get("bank_code") ?? "", account_number: q.get("account_number") ?? "", amount_ngn: amount }));
  } catch (error) {
    return problem(error instanceof Error ? error.message : "Invalid request.");
  }
}

export const OPTIONS = options;
