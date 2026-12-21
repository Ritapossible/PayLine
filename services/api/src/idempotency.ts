// Idempotency-Key for POST routes that create something and have no reference
// of their own (quotes, payroll previews, payee invites and acceptances, bank
// account registration). The first request with a key runs and its answer is
// kept for 24 hours; a repeat with the same key, route and body gets the same
// answer (status and body) without running again; the same key with another
// body is refused (409 idempotency_conflict), and so is a repeat while the
// first is still running. A request that fails keeps nothing, so it can be
// retried with the same key. Routes that answer with a secret (API keys,
// webhook endpoints) do not take a key: their answers are never stored.
import { createHash } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Db } from "./db.js";
import { ApiError } from "./errors.js";

const KEY = /^[\x21-\x7e]{1,255}$/;
const KEEP_MS = 24 * 60 * 60_000;

/** The same JSON whatever order its keys were sent in. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * Runs `work` once per Idempotency-Key (if the request has one) and answers
 * with its status and body; a repeat answers with what was kept, marked with
 * the header `idempotent-replayed: true`.
 */
export async function idempotent(
  db: Db,
  request: FastifyRequest,
  reply: FastifyReply,
  organizationId: string,
  work: () => Promise<{ status: number; body: unknown }>,
): Promise<FastifyReply> {
  const header = request.headers["idempotency-key"];
  if (header === undefined) {
    const done = await work();
    return reply.status(done.status).send(done.body);
  }
  if (Array.isArray(header) || !KEY.test(header)) throw new ApiError("invalid_request", "Idempotency-Key must be 1 to 255 printable characters, sent once");
  const route = `${request.method} ${request.url.split("?")[0] ?? ""}`;
  const hash = createHash("sha256").update(`${route}\n${canonical(request.body ?? null)}`).digest();

  await db.query("delete from idempotency_keys where organization_id = $1 and created_at < $2", [organizationId, new Date(Date.now() - KEEP_MS)]);
  const claimed = await db.query(
    "insert into idempotency_keys (organization_id, key, route, request_hash) values ($1, $2, $3, $4) on conflict do nothing",
    [organizationId, header, route, hash],
  );
  if (!claimed.rowCount) {
    const { rows } = await db.query<{ request_hash: Buffer; status_code: number | null; response: unknown }>(
      "select request_hash, status_code, response from idempotency_keys where organization_id = $1 and key = $2 and route = $3",
      [organizationId, header, route],
    );
    const kept = rows[0];
    if (!kept) throw new ApiError("idempotency_conflict", "a request with this Idempotency-Key just ended; send it again");
    if (!kept.request_hash.equals(hash)) throw new ApiError("idempotency_conflict", "this Idempotency-Key was used for a different request");
    if (kept.status_code === null) throw new ApiError("idempotency_conflict", "a request with this Idempotency-Key is still running; try again shortly");
    return reply.status(kept.status_code).header("idempotent-replayed", "true").send(kept.response);
  }
  let done: { status: number; body: unknown };
  try {
    done = await work();
  } catch (error) {
    await db.query("delete from idempotency_keys where organization_id = $1 and key = $2 and route = $3", [organizationId, header, route]).catch(() => undefined);
    throw error;
  }
  await db.query("update idempotency_keys set status_code = $4, response = $5 where organization_id = $1 and key = $2 and route = $3", [
    organizationId,
    header,
    route,
    done.status,
    JSON.stringify(done.body),
  ]);
  return reply.status(done.status).send(done.body);
}
