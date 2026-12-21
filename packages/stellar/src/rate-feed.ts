/**
 * Payline's naira price feed (contracts/payline_rate_feed): a SEP-40 feed with
 * one fixed publisher, because no public Stellar oracle carries NGN on testnet.
 *
 * The price is the naira's value in US dollars with 14 decimals (as Reflector),
 * taken from CoinGecko's USDC market price in naira and in dollars. It is a
 * market source, not the CBN, so the registry can check the CBN reference
 * rate and every quote against something the anchor does not set.
 */
import { Keypair, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { oracleAsset } from "./registry-scval.js";
import { call, invoke } from "./soroban.js";

export const FEED_DECIMALS = 14;
const ONE = 10n ** BigInt(FEED_DECIMALS);
export const COINGECKO_URL =
  "https://api.coingecko.com/api/v3/simple/price?ids=usd-coin&vs_currencies=ngn,usd&include_last_updated_at=true";

/** Reflector's testnet CEX feed: USDC (and others) in US dollars, 14 decimals, every 5 minutes. */
export const REFLECTOR_TESTNET_CEX = "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63";

export interface NairaPrice {
  /** US dollars per naira, 14 decimals. */
  readonly usdPerNaira: bigint;
  /** Naira per US dollar, for people: 7 decimals. */
  readonly nairaPerUsd: bigint;
  /** When the market price was observed (Unix seconds). */
  readonly observedAt: number;
}

export class RateSourceError extends Error {
  override readonly name = "RateSourceError";
}

/** Reads the naira's dollar value from CoinGecko, refusing anything implausible. */
export async function fetchNairaPrice(fetcher: typeof fetch = fetch, timeoutMs = 10_000): Promise<NairaPrice> {
  let body: unknown;
  try {
    const res = await fetcher(COINGECKO_URL, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new RateSourceError(`CoinGecko answered ${res.status}`);
    body = await res.json();
  } catch (error) {
    if (error instanceof RateSourceError) throw error;
    throw new RateSourceError(`CoinGecko unreachable: ${(error as Error).message}`);
  }
  const coin = (body as { "usd-coin"?: { ngn?: unknown; usd?: unknown; last_updated_at?: unknown } })["usd-coin"];
  const ngn = coin?.ngn;
  const usd = coin?.usd;
  const at = coin?.last_updated_at;
  if (typeof ngn !== "number" || typeof usd !== "number" || typeof at !== "number") {
    throw new RateSourceError("CoinGecko response is missing the USDC price in NGN or USD");
  }
  // Wide bounds: they catch a broken response, not a market move.
  if (!(ngn > 100 && ngn < 100_000) || !(usd > 0.9 && usd < 1.1) || !Number.isInteger(at) || at <= 0) {
    throw new RateSourceError(`implausible CoinGecko price: ${ngn} NGN and ${usd} USD per USDC`);
  }
  const usdPerNaira = BigInt(Math.round((usd / ngn) * Number(ONE)));
  return { usdPerNaira, nairaPerUsd: (ONE * 10_000_000n) / usdPerNaira, observedAt: at };
}

/** `set_price(Other("NGN"), price, timestamp)` on the feed, signed by its publisher. Returns the tx hash. */
export async function publishNairaPrice(publisher: Keypair, feedId: string, price: NairaPrice, nowSeconds: number): Promise<string> {
  // The feed refuses a timestamp ahead of the ledger; ledgers close every few seconds.
  const timestamp = Math.min(price.observedAt, nowSeconds - 10);
  const op: xdr.Operation = call(
    feedId,
    "set_price",
    oracleAsset("NGN"),
    nativeToScVal(price.usdPerNaira, { type: "i128" }),
    nativeToScVal(BigInt(timestamp), { type: "u64" }),
  );
  return (await invoke(publisher, op)).hash;
}
