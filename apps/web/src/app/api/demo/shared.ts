export const DEMO_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Cache-Control": "no-store",
  "X-Payline-Sample": "true",
} as const;

export function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: DEMO_HEADERS });
}

export function problem(message: string, status = 400): Response {
  return json({ error: { code: "demo_invalid_request", message }, sample: true }, status);
}

export function options(): Response {
  return new Response(null, { status: 204, headers: DEMO_HEADERS });
}
