// The event outbox: an event is written in the same transaction as the change
// it reports, together with one pending webhook delivery per endpoint of the
// organization that wants that type. The worker delivers them (webhooks.ts).
import { newId } from "@payline/shared";
import type { Queryable } from "./db.js";

export async function recordEvent(
  q: Queryable,
  e: { organizationId: string; type: string; payoutId: string | null; data: unknown },
): Promise<string> {
  const id = newId("evt");
  const { rows } = await q.query<{ seq: string }>(
    "insert into events (id, organization_id, type, payout_id, data) values ($1, $2, $3, $4, $5) returning seq",
    [id, e.organizationId, e.type, e.payoutId, JSON.stringify(e.data)],
  );
  await q.query(
    `insert into webhook_deliveries (endpoint_id, event_id, event_seq, payout_id)
     select w.id, $1, $2, $3 from webhook_endpoints w
     where w.organization_id = $4 and w.disabled_at is null and $5 = any (w.events)`,
    [id, rows[0]?.seq, e.payoutId, e.organizationId, e.type],
  );
  return id;
}
