// Signed webhooks. Events are written with the change they report (outbox),
// together with one pending delivery per endpoint that wants them. The sync
// worker (one at a time, advisory lock) delivers them:
//
// - signed: Payline-Signature: t=<unix>,v1=<hex HMAC-SHA256 of "<t>.<body>">;
// - in order per payout: a delivery waits while an earlier one for the same
//   payout and endpoint is still pending, so payout.settled lands before payout.paid;
// - retried with exponential backoff (30 s doubling, at most an hour apart)
//   for 24 hours, then marked failed;
// - never to a private or local address unless API_WEBHOOK_ALLOW_PRIVATE is
//   set for local development, checked on the address actually connected to,
//   and never following redirects.
import { createHmac, timingSafeEqual } from "node:crypto";
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { newId } from "@payline/shared";
import type { Session } from "./accounts.js";
import type { Db } from "./db.js";
import { ApiError } from "./errors.js";

export const WEBHOOK_EVENTS = ["payout.settled", "payout.paid", "payout.refunded", "payout.expired", "payout.needs_support", "payroll_run.settled"] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

/** Signatures older than this are refused by receivers (API.md). */
export const SIGNATURE_TOLERANCE_SECONDS = 300;
const MAX_ENDPOINTS = 10;
const PER_ENDPOINT_PER_RUN = 10;
/** Endpoints delivered to at once in one pass; each delivery also has a hard deadline (timeoutMs). */
export const DELIVERY_CONCURRENCY = 8;
const RETRY_FOR_MS = 24 * 60 * 60_000;
const FIRST_RETRY_MS = 30_000;
const MAX_RETRY_MS = 60 * 60_000;

/** The wait before attempt `attempts + 1`, after `attempts` failures. */
export function backoffMs(attempts: number): number {
  return Math.min(FIRST_RETRY_MS * 2 ** Math.max(0, attempts - 1), MAX_RETRY_MS);
}

/** The Payline-Signature header value for a body sent at `timestamp` (unix seconds). */
export function signatureHeader(secret: string, timestamp: number, body: string): string {
  return `t=${timestamp},v1=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

/**
 * What a receiver does with a delivery: checks the signature over the raw body
 * and refuses old timestamps. The SDK's verifyWebhook() does the same.
 */
export function verifySignature(secret: string, header: string, body: string, nowSeconds = Math.floor(Date.now() / 1000)): boolean {
  const parts = new Map(header.split(",").map((p) => p.split("=", 2) as [string, string]));
  const t = Number(parts.get("t"));
  const v1 = parts.get("v1") ?? "";
  if (!Number.isInteger(t) || Math.abs(nowSeconds - t) > SIGNATURE_TOLERANCE_SECONDS || !/^[0-9a-f]{64}$/.test(v1)) return false;
  const expected = createHmac("sha256", secret).update(`${t}.${body}`).digest();
  return timingSafeEqual(expected, Buffer.from(v1, "hex"));
}

// ---- where a webhook may go ----

const blockedV4 = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24],
  // Documentation ranges (TEST-NET-1, 2 and 3): never a real receiver.
  ["192.0.2.0", 24], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blockedV4.addSubnet(net, prefix, "ipv4");
// IPv6 only (IPv4-compatible and IPv4-mapped addresses are handled before this list is read).
const blockedV6 = new BlockList();
for (const [net, prefix] of [
  // NAT64 (well-known and local-use prefixes) and 6to4 can reach any IPv4 address, private ones included.
  ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["2002::", 16],
  // Teredo, documentation, unique local, link-local and multicast.
  ["2001::", 32], ["2001:db8::", 32], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8],
] as const) blockedV6.addSubnet(net, prefix, "ipv6");

/** The eight 16-bit groups of an IPv6 address (a dotted IPv4 tail included), or null. */
function ipv6Groups(address: string): number[] | null {
  let text = address.toLowerCase().replace(/%.*$/, "");
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted?.[1]) {
    const bytes = dotted[1].split(".").map(Number);
    if (bytes.some((b) => b > 255)) return null;
    const [a = 0, b = 0, c = 0, d = 0] = bytes;
    text = `${text.slice(0, -dotted[1].length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array.from({ length: halves.length === 2 ? missing : 0 }, () => "0"), ...tail].map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  return groups.length === 8 && groups.every((g) => !Number.isNaN(g)) ? groups : null;
}

/** True for loopback, private, link-local, carrier-grade NAT, multicast, documentation and other non-public addresses. */
export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return blockedV4.check(address, "ipv4");
  if (family !== 6) return true;
  const g = ipv6Groups(address);
  if (!g) return true;
  if (g.slice(0, 5).every((x) => x === 0)) {
    // ::ffff:a.b.c.d (mapped) is that IPv4 address; ::a.b.c.d (compatible, deprecated), :: and ::1 are never public.
    if (g[5] === 0xffff) return isPrivateAddress(`${(g[6] ?? 0) >> 8}.${(g[6] ?? 0) & 255}.${(g[7] ?? 0) >> 8}.${(g[7] ?? 0) & 255}`);
    if (g[5] === 0) return true;
  }
  return blockedV6.check(address, "ipv6");
}

/** A DNS lookup that refuses names resolving to a private address, so the check covers the address actually used. */
const publicOnlyLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (error, addresses: LookupAddress[]) => {
    if (error) return callback(error, "", 0);
    const bad = addresses.find((a) => isPrivateAddress(a.address));
    if (bad || addresses.length === 0) return callback(new Error(`${hostname} resolves to a private address`), "", 0);
    if (options.all) return (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, addresses);
    const first = addresses[0] as LookupAddress;
    return callback(null, first.address, first.family);
  });
};

export interface SendResult {
  readonly status: number | null;
  readonly error: string | null;
}

/**
 * One POST, no redirects followed, response body ignored. `timeoutMs` is a
 * hard deadline for the whole exchange (DNS, connect, TLS, sending, the
 * status line and headers): a receiver that trickles bytes to keep the socket
 * busy is cut off when it passes, not only one that goes silent.
 */
export function postJson(url: string, body: string, headers: Record<string, string>, o: { allowPrivate: boolean; timeoutMs: number }): Promise<SendResult> {
  return new Promise((resolve) => {
    let target: URL;
    try {
      target = new URL(url);
    } catch {
      return resolve({ status: null, error: "invalid URL" });
    }
    const host = target.hostname.replace(/^\[|\]$/g, "");
    if (!o.allowPrivate && isIP(host) && isPrivateAddress(host)) return resolve({ status: null, error: "the URL points to a private address" });
    let settled = false;
    const finish = (result: SendResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolve(result);
    };
    const request = target.protocol === "https:" ? httpsRequest : httpRequest;
    const req = request(
      target,
      {
        method: "POST",
        headers: { ...headers, "content-length": String(Buffer.byteLength(body)) },
        timeout: o.timeoutMs,
        ...(o.allowPrivate ? {} : { lookup: publicOnlyLookup }),
      },
      (res) => {
        // The status is all we need: drop the body and the connection rather than wait for either.
        finish({ status: res.statusCode ?? null, error: null });
        res.destroy();
        req.destroy();
      },
    );
    const deadline = setTimeout(() => {
      finish({ status: null, error: `no answer within ${o.timeoutMs / 1000} seconds` });
      req.destroy();
    }, o.timeoutMs);
    req.on("timeout", () => req.destroy(new Error(`no answer within ${o.timeoutMs / 1000} seconds`)));
    req.on("error", (error) => finish({ status: null, error: error.message }));
    req.end(body);
  });
}

// ---- endpoints and deliveries ----

export interface WebhookEndpoint {
  readonly id: string;
  readonly url: string;
  readonly events: readonly WebhookEvent[];
  readonly createdAt: Date;
  readonly disabledAt: Date | null;
}

export interface WebhookDelivery {
  readonly id: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly status: "pending" | "delivered" | "failed" | "cancelled";
  readonly attempts: number;
  readonly nextAttemptAt: Date | null;
  readonly lastStatus: number | null;
  readonly lastError: string | null;
  readonly deliveredAt: Date | null;
  readonly createdAt: Date;
}

type Row = Record<string, unknown>;
const toEndpoint = (r: Row): WebhookEndpoint => ({
  id: r["id"] as string,
  url: r["url"] as string,
  events: r["events"] as WebhookEvent[],
  createdAt: r["created_at"] as Date,
  disabledAt: (r["disabled_at"] ?? null) as Date | null,
});

export interface WebhookServiceOptions {
  readonly db: Db;
  /** Master key the endpoint secrets are derived from (API_WEBHOOK_SECRET, 32+ bytes). */
  readonly secretKey: string;
  /** Local development only: allow http:// and private addresses. */
  readonly allowPrivate?: boolean;
  readonly timeoutMs?: number;
  /** Endpoints delivered to at once (default DELIVERY_CONCURRENCY). */
  readonly concurrency?: number;
  readonly now?: () => Date;
  /** Replaces the HTTP call, for tests. */
  readonly send?: typeof postJson;
}

export class WebhookService {
  readonly #o: WebhookServiceOptions;
  readonly #now: () => Date;
  readonly #send: typeof postJson;

  constructor(options: WebhookServiceOptions) {
    if (Buffer.byteLength(options.secretKey) < 32) throw new Error("the webhook secret key must be at least 32 bytes");
    this.#o = options;
    this.#now = options.now ?? (() => new Date());
    this.#send = options.send ?? postJson;
  }

  /** An endpoint's signing secret. Derived, never stored: the database alone cannot forge deliveries. */
  secretFor(endpointId: string): string {
    return `whsec_${createHmac("sha256", this.#o.secretKey).update(`payline-webhook:${endpointId}`).digest("base64url")}`;
  }

  async create(session: Session, url: string, events: readonly WebhookEvent[] = WEBHOOK_EVENTS): Promise<{ endpoint: WebhookEndpoint; secret: string }> {
    this.#checkUrl(url);
    const wanted = [...new Set(events)];
    const id = newId("we");
    const { rows } = await this.#o.db.query(
      `insert into webhook_endpoints (id, organization_id, url, events, created_by_user)
       select $1, $2, $3, $4, $5
       where (select count(*) from webhook_endpoints where organization_id = $2 and disabled_at is null) < $6
       returning *`,
      [id, session.organizationId, url, wanted, session.userId, MAX_ENDPOINTS],
    );
    if (!rows[0]) throw new ApiError("too_many_endpoints", `an organization can have at most ${MAX_ENDPOINTS} webhook endpoints; delete one first`);
    return { endpoint: toEndpoint(rows[0] as Row), secret: this.secretFor(id) };
  }

  async list(organizationId: string): Promise<WebhookEndpoint[]> {
    const { rows } = await this.#o.db.query("select * from webhook_endpoints where organization_id = $1 and disabled_at is null order by id", [organizationId]);
    return rows.map((r) => toEndpoint(r as Row));
  }

  /** Stops an endpoint and cancels what it still had to receive. Its past deliveries stay readable. */
  async disable(organizationId: string, id: string): Promise<WebhookEndpoint> {
    const { rows } = await this.#o.db.query(
      "update webhook_endpoints set disabled_at = coalesce(disabled_at, now()) where id = $1 and organization_id = $2 returning *",
      [id, organizationId],
    );
    if (!rows[0]) throw new ApiError("not_found", "no such webhook endpoint");
    await this.#o.db.query("update webhook_deliveries set status = 'cancelled', next_attempt_at = now() where endpoint_id = $1 and status = 'pending'", [id]);
    return toEndpoint(rows[0] as Row);
  }

  async deliveries(organizationId: string, endpointId: string, limit = 50): Promise<WebhookDelivery[]> {
    const { rows } = await this.#o.db.query(
      `select d.*, e.type from webhook_deliveries d
       join webhook_endpoints w on w.id = d.endpoint_id join events e on e.id = d.event_id
       where d.endpoint_id = $1 and w.organization_id = $2 order by d.id desc limit $3`,
      [endpointId, organizationId, limit],
    );
    if (rows.length === 0) {
      const found = await this.#o.db.query("select 1 from webhook_endpoints where id = $1 and organization_id = $2", [endpointId, organizationId]);
      if (!found.rowCount) throw new ApiError("not_found", "no such webhook endpoint");
    }
    return rows.map((r) => {
      const row = r as Row;
      const status = row["status"] as WebhookDelivery["status"];
      return {
        id: String(row["id"]),
        eventId: row["event_id"] as string,
        eventType: row["type"] as string,
        status,
        attempts: row["attempts"] as number,
        nextAttemptAt: status === "pending" ? (row["next_attempt_at"] as Date) : null,
        lastStatus: (row["last_status"] ?? null) as number | null,
        lastError: (row["last_error"] ?? null) as string | null,
        deliveredAt: (row["delivered_at"] ?? null) as Date | null,
        createdAt: row["created_at"] as Date,
      };
    });
  }

  /**
   * Sends what is due: one request at a time per endpoint, endpoints in
   * parallel, and for each payout only its oldest pending event. Returns how
   * many were attempted. Run by the single sync worker.
   */
  async deliverDue(limit = 50): Promise<number> {
    const { rows } = await this.#o.db.query(
      `select d.id, d.endpoint_id, d.attempts, d.created_at, e.id as event_id, e.seq, e.type, e.data, e.created_at as event_at, w.url
       from webhook_deliveries d
       join events e on e.id = d.event_id
       join webhook_endpoints w on w.id = d.endpoint_id
       where d.status = 'pending' and d.next_attempt_at <= $1 and w.disabled_at is null
         and not exists (
           select 1 from webhook_deliveries p
           where p.endpoint_id = d.endpoint_id and p.payout_id is not distinct from d.payout_id and p.status = 'pending' and p.event_seq < d.event_seq)
       order by d.event_seq limit $2`,
      [this.#now(), limit],
    );
    const byEndpoint = new Map<string, Row[]>();
    for (const r of rows as Row[]) {
      const list = byEndpoint.get(r["endpoint_id"] as string) ?? [];
      if (list.length < PER_ENDPOINT_PER_RUN) list.push(r);
      byEndpoint.set(r["endpoint_id"] as string, list);
    }
    // One request at a time per endpoint, in event order; a failure stops that endpoint for this run.
    // At most `concurrency` endpoints at once, so many slow receivers cannot open unbounded sockets.
    const lists = [...byEndpoint.values()];
    const sent: number[] = [];
    let next = 0;
    const lane = async () => {
      while (next < lists.length) {
        const list = lists[next++] ?? [];
        let n = 0;
        for (const r of list) {
          n++;
          if (!(await this.#attempt(r))) break;
        }
        sent.push(n);
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.#o.concurrency ?? DELIVERY_CONCURRENCY, lists.length) }, lane));
    return sent.reduce((a, b) => a + b, 0);
  }

  /** Returns true when the endpoint acknowledged. */
  async #attempt(r: Row): Promise<boolean> {
    const eventId = r["event_id"] as string;
    const body = JSON.stringify({
      id: eventId,
      type: r["type"],
      created_at: (r["event_at"] as Date).toISOString(),
      sequence: Number(r["seq"]),
      network: "stellar:testnet",
      data: r["data"],
    });
    const timestamp = Math.floor(this.#now().getTime() / 1000);
    const result = await this.#send(
      r["url"] as string,
      body,
      {
        "content-type": "application/json",
        "user-agent": "Payline-Webhooks/1.0 (+https://github.com/Ritapossible/payline)",
        "payline-signature": signatureHeader(this.secretFor(r["endpoint_id"] as string), timestamp, body),
        "payline-event-id": eventId,
        "payline-event-type": r["type"] as string,
      },
      { allowPrivate: this.#o.allowPrivate ?? false, timeoutMs: this.#o.timeoutMs ?? 10_000 },
    );
    const attempts = (r["attempts"] as number) + 1;
    if (result.status !== null && result.status >= 200 && result.status < 300) {
      await this.#o.db.query("update webhook_deliveries set status = 'delivered', attempts = $2, last_status = $3, last_error = null, delivered_at = now() where id = $1", [
        r["id"],
        attempts,
        result.status,
      ]);
      return true;
    }
    const next = new Date(this.#now().getTime() + backoffMs(attempts));
    const giveUp = next.getTime() > (r["created_at"] as Date).getTime() + RETRY_FOR_MS;
    await this.#o.db.query("update webhook_deliveries set status = $2, attempts = $3, next_attempt_at = $4, last_status = $5, last_error = $6 where id = $1", [
      r["id"],
      giveUp ? "failed" : "pending",
      attempts,
      next,
      result.status,
      result.error ?? `answered ${result.status}`,
    ]);
    return false;
  }

  #checkUrl(raw: string): void {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new ApiError("invalid_request", "url must be an absolute URL");
    }
    if (url.username || url.password) throw new ApiError("invalid_request", "url must not contain a user name or password");
    if (url.hash) throw new ApiError("invalid_request", "url must not contain a fragment");
    if (this.#o.allowPrivate) {
      if (url.protocol !== "https:" && url.protocol !== "http:") throw new ApiError("invalid_request", "url must be http or https");
      return;
    }
    if (url.protocol !== "https:") throw new ApiError("invalid_request", "url must use https");
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (host === "localhost" || host.endsWith(".localhost") || (isIP(host) && isPrivateAddress(host))) {
      throw new ApiError("invalid_request", "url must be a public address");
    }
  }
}
