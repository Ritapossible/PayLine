import { demoResolve } from "@/lib/sample";
import { json, options, problem } from "../shared";

export const dynamic = "force-dynamic";

export function GET(request: Request): Response {
  const q = new URL(request.url).searchParams;
  try {
    return json(demoResolve({ bank_code: q.get("bank_code") ?? "", account_number: q.get("account_number") ?? "" }));
  } catch (error) {
    return problem(error instanceof Error ? error.message : "Invalid request.");
  }
}

export const OPTIONS = options;
