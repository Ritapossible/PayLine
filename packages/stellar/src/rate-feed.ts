/**
 * Payline's naira price feed (contracts/payline_rate_feed): a SEP-40 feed with
 * one fixed publisher, because no public Stellar oracle carries NGN on testnet.
 *
 * The price is the naira's value in US dollars with 14 decimals (as Reflector),
 * taken from USDC's market price in naira and in dollars at two independent
 * sources, CoinGecko and Coinbase. It is published only when the two agree
 * (fetchAgreedNairaPrice), as their average, so neither source alone sets it.
 * It is a market price, not the CBN, so the registry can check the CBN
 * reference rate and every quote against something the anchor does not set.
 * The feed service (services/feed) publishes it with its own key.
 */
import { Keypair, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { oracleAsset } from "./registry-scval.js";
import { call, invoke } from "./soroban.js";

export const FEED_DECIMALS = 14;
const ONE = 10n ** BigInt(FEED_DECIMALS);
export const COINGECKO_URL =
  "https://api.coingecko.com/api/v3/simple/price?ids=usd-coin&vs_currencies=ngn,usd&include_last_updated_at=true";
/** Coinbase's public exchange rates for one USDC (no key needed). */
export const COINBASE_URL = "https://api.coinbase.com/v2/exchange-rates?currency=USDC";
/** How far apart (basis points) the two sources may be before nothing is published, by default. */
export const DEFAULT_MAX_SOURCE_GAP_BPS = 150;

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

/** A price both sources agreed on, with what each one said. */
export interface AgreedNairaPrice extends NairaPrice {
  readonly sources: { readonly coingecko: NairaPrice; readonly coinbase: NairaPrice };
  /** How far apart the two were, in basis points of the lower one. */
  readonly gapBps: number;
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
  return toPrice("CoinGecko", ngn, usd, at);
}

/** Reads the naira's dollar value from Coinbase. Coinbase gives no timestamp, so it is the time of reading. */
export async function fetchCoinbaseNairaPrice(fetcher: typeof fetch = fetch, timeoutMs = 10_000, nowSeconds = Math.floor(Date.now() / 1000)): Promise<NairaPrice> {
  let body: unknown;
  try {
    const res = await fetcher(COINBASE_URL, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new RateSourceError(`Coinbase answered ${res.status}`);
    body = await res.json();
  } catch (error) {
    if (error instanceof RateSourceError) throw error;
    throw new RateSourceError(`Coinbase unreachable: ${(error as Error).message}`);
  }
  const rates = (body as { data?: { currency?: unknown; rates?: { NGN?: unknown; USD?: unknown } } }).data;
  const ngn = typeof rates?.rates?.NGN === "string" ? Number(rates.rates.NGN) : Number.NaN;
  const usd = typeof rates?.rates?.USD === "string" ? Number(rates.rates.USD) : Number.NaN;
  if (rates?.currency !== "USDC" || !Number.isFinite(ngn) || !Number.isFinite(usd)) {
    throw new RateSourceError("Coinbase response is missing the USDC price in NGN or USD");
  }
  return toPrice("Coinbase", ngn, usd, nowSeconds);
}

function toPrice(source: string, ngn: number, usd: number, at: number): NairaPrice {
  // Wide bounds: they catch a broken response, not a market move.
  if (!(ngn > 100 && ngn < 100_000) || !(usd > 0.9 && usd < 1.1) || !Number.isInteger(at) || at <= 0) {
    throw new RateSourceError(`implausible ${source} price: ${ngn} NGN and ${usd} USD per USDC`);
  }
  return fromUsdPerNaira(BigInt(Math.round((usd / ngn) * Number(ONE))), at);
}

function fromUsdPerNaira(usdPerNaira: bigint, observedAt: number): NairaPrice {
  return { usdPerNaira, nairaPerUsd: (ONE * 10_000_000n) / usdPerNaira, observedAt };
}

/**
 * Both sources' prices, if they are within maxGapBps of each other: their
 * average, observed when CoinGecko last updated (Coinbase gives no time).
 * Throws if either source fails or they disagree, so nothing is published.
 */
export function agreeNairaPrice(coingecko: NairaPrice, coinbase: NairaPrice, maxGapBps: number): AgreedNairaPrice {
  if (!Number.isInteger(maxGapBps) || maxGapBps < 1) throw new RangeError("maxGapBps must be a positive integer");
  const [low, high] = coingecko.usdPerNaira <= coinbase.usdPerNaira ? [coingecko, coinbase] : [coinbase, coingecko];
  const gapBps = Number(((high.usdPerNaira - low.usdPerNaira) * 10_000n) / low.usdPerNaira);
  if (gapBps > maxGapBps) {
    const show = (p: NairaPrice) => (Number(p.nairaPerUsd) / 1e7).toFixed(2);
    throw new RateSourceError(`sources disagree: CoinGecko ${show(coingecko)} and Coinbase ${show(coinbase)} NGN per USD are ${gapBps} bps apart (limit ${maxGapBps})`);
  }
  const mean = (coingecko.usdPerNaira + coinbase.usdPerNaira) / 2n;
  return { ...fromUsdPerNaira(mean, coingecko.observedAt), sources: { coingecko, coinbase }, gapBps };
}

/** Reads both sources at once and returns the price they agree on (agreeNairaPrice). */
export async function fetchAgreedNairaPrice(options: { maxGapBps?: number; fetcher?: typeof fetch } = {}): Promise<AgreedNairaPrice> {
  const fetcher = options.fetcher ?? fetch;
  const [coingecko, coinbase] = await Promise.all([fetchNairaPrice(fetcher), fetchCoinbaseNairaPrice(fetcher)]);
  return agreeNairaPrice(coingecko, coinbase, options.maxGapBps ?? DEFAULT_MAX_SOURCE_GAP_BPS);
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
