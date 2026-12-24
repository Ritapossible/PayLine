// Inbound treasury funding over Circle CCTP V2 (ARCHITECTURE.md, "Treasury funding over CCTP").
//
// PayLine holds no source-chain key and no key that can move the treasury's
// USDC. The employer's own wallet signs the burn; Circle attests it; PayLine's
// relayer (an account with XLM only) calls Circle's CctpForwarder, which mints
// to itself and forwards to the treasury named in the hook data in one atomic
// call. An intent is `received` only once that Stellar transaction is
// confirmed, and only then is its credit counted.
import {
  FINALITY,
  InboundMismatch,
  IrisUnavailable,
  ReceiveRefused,
  ReceiverUnavailable,
  SOURCES,
  STELLAR_TESTNET,
  buildEvmBurnIntent,
  checkInbound,
  decodeBurnMessageV2,
  isSourceChain,
  type AttestationSource,
  type BurnIntent,
  type SourceChain,
  type StellarReceiver,
} from "@payline/chains";
import { formatUnits, newId, parseUnits } from "@payline/shared";
import type { Session } from "./accounts.js";
import { big, type Db } from "./db.js";
import { ApiError } from "./errors.js";

export const FUNDING_STATUSES = ["pending", "attested", "received", "failed"] as const;
export type FundingStatus = (typeof FUNDING_STATUSES)[number];

export const FUNDING_FAILURES = ["ambiguous_burn", "message_mismatch", "nonce_used", "receive_refused", "receive_failed", "attestation_timeout"] as const;
export type FundingFailure = (typeof FUNDING_FAILURES)[number];

export interface FundingIntent {
  readonly id: string;
  readonly organizationId: string;
  readonly reference: string;
  readonly status: FundingStatus;
  readonly sourceChain: SourceChain;
  readonly sourceDomain: number;
  /** 6-decimal units. */
  readonly amount: bigint;
  readonly maxFee: bigint;
  readonly minFinality: number;
  readonly treasury: string;
  readonly forwarder: string;
  readonly burn: BurnIntent;
  readonly burnTxHash: string | null;
  readonly cctpNonce: string | null;
  readonly feeExecuted: bigint | null;
  /** 7-decimal units credited to the treasury; set when attested, counted once received. */
  readonly credit: bigint | null;
  readonly receiveTxHash: string | null;
  readonly receivedLedger: number | null;
  readonly receivedAt: Date | null;
  readonly failure: { readonly code: FundingFailure; readonly message: string } | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface FundingServiceOptions {
  readonly db: Db;
  /** Where the signed-in person's USDC lands (fundingDestination): the employer's treasury, or their own passkey wallet. */
  readonly treasuryFor: (session: Session) => Promise<string>;
  readonly attestations: AttestationSource;
  readonly receiver: StellarReceiver;
  /** Highest fee Circle may take from a burn, in 6-decimal units. */
  readonly maxFeeUnits?: bigint;
  readonly minFinality?: number;
  readonly forwarder?: string;
  /**
   * Whether a Stellar account can receive USDC now (it exists and, for a G account, has the USDC
   * trustline). Circle's forwarder can't mint into one that can't, so a burn toward it is refused
   * up front, and a failed mint is retried only once it can.
   */
  readonly canHoldUsdc?: (account: string) => Promise<boolean>;
  readonly now?: () => Date;
  readonly log?: (message: string) => void;
}

const MAX_AMOUNT_UNITS = 1_000_000n * 1_000_000n; // 1,000,000 USDC per intent on testnet; Circle's own limit is 10 million.
/** Open intents (pending or attested) an organization may have at once. */
export const MAX_OPEN_INTENTS = 10;
/** Circle attests a Standard burn in about 20 minutes; a burn still unattested a day after it was linked never will be. */
export const ATTESTATION_GIVE_UP_MS = 24 * 60 * 60_000;
/** The longest wait between two checks of one intent. */
const MAX_CHECK_DELAY_MS = 120_000;
const TX_HASH = /^0x[0-9a-fA-F]{64}$/;
const isUniqueViolation = (error: unknown) => typeof error === "object" && error !== null && (error as { code?: string }).code === "23505";

/**
 * Where a person's USDC from another chain lands: the employer's treasury if
 * they run payroll, otherwise their own passkey wallet. Never an address the
 * caller names, so a funding intent can't be pointed at someone else.
 */
export function fundingDestination(o: {
  readonly employerTreasury: (session: Session) => Promise<string>;
  readonly passkeyWallet?: (session: Session) => Promise<string | null>;
}): (session: Session) => Promise<string> {
  return async (session) => {
    try {
      return await o.employerTreasury(session);
    } catch (error) {
      if (!(error instanceof ApiError && error.code === "forbidden") || !o.passkeyWallet) throw error;
      const wallet = await o.passkeyWallet(session);
      if (wallet) return wallet;
      throw new ApiError("not_found", "create your passkey wallet first: USDC from another chain arrives in your passkey wallet, or in the treasury if you run payroll");
    }
  };
}

export class FundingService {
  readonly #db: Db;
  readonly #treasuryFor: (session: Session) => Promise<string>;
  readonly #attestations: AttestationSource;
  readonly #receiver: StellarReceiver;
  readonly #maxFee: bigint;
  readonly #minFinality: number;
  readonly #forwarder: string;
  readonly #canHold: (account: string) => Promise<boolean>;
  readonly #now: () => Date;
  readonly #log: (message: string) => void;

  constructor(o: FundingServiceOptions) {
    this.#db = o.db;
    this.#treasuryFor = o.treasuryFor;
    this.#attestations = o.attestations;
    this.#receiver = o.receiver;
    this.#maxFee = o.maxFeeUnits ?? 500n;
    this.#minFinality = o.minFinality ?? FINALITY.standard;
    this.#forwarder = o.forwarder ?? STELLAR_TESTNET.cctpForwarder;
    this.#canHold = o.canHoldUsdc ?? (async () => true);
    this.#now = o.now ?? (() => new Date());
    this.#log = o.log ?? (() => undefined);
  }

  /**
   * Creates a funding intent and the source-chain calls for the employer's
   * wallet. The same reference with the same chain and amount returns the
   * same intent; with anything else it is refused.
   */
  async create(session: Session, input: { sourceChain: string; amountUsdc: string; reference: string }): Promise<{ intent: FundingIntent; created: boolean }> {
    if (!isSourceChain(input.sourceChain)) throw new ApiError("invalid_request", `source_chain must be one of ${Object.keys(SOURCES).join(", ")}`);
    let amount: bigint;
    try {
      amount = parseUnits(input.amountUsdc, 6);
    } catch {
      throw new ApiError("invalid_amount", "amount_usdc must be a USDC amount with at most 6 decimals (CCTP moves 6-decimal units)");
    }
    if (amount <= this.#maxFee) throw new ApiError("invalid_amount", `amount_usdc must be more than the ${formatUnits(this.#maxFee, 6)} USDC max fee`);
    if (amount > MAX_AMOUNT_UNITS) throw new ApiError("invalid_amount", "amount_usdc is over the 1,000,000 USDC limit per funding intent");
    const reference = input.reference.trim();

    const existing = await this.#byReference(session.organizationId, reference);
    if (existing) return { intent: this.#same(existing, input.sourceChain, amount), created: false };

    const treasury = await this.#treasuryFor(session);
    await this.#mustHold(treasury);
    // Each open intent with a burn is polled at Circle until it ends, so an organization may only have a few at once.
    // An intent with no burn linked after a day no longer counts: nothing polls it.
    const open = await this.#db.query<{ n: number }>(
      `select count(*)::int as n from funding_intents
       where organization_id = $1 and status in ('pending', 'attested') and (burn_tx_hash is not null or created_at > $2)`,
      [session.organizationId, new Date(this.#now().getTime() - ATTESTATION_GIVE_UP_MS)],
    );
    if ((open.rows[0]?.n ?? 0) >= MAX_OPEN_INTENTS) {
      throw new ApiError("too_many_funding_intents", `an organization can have at most ${MAX_OPEN_INTENTS} funding intents in progress; wait for one to finish`);
    }
    const id = newId("fi");
    const burn = buildEvmBurnIntent({ sourceChain: input.sourceChain, intentId: id, amount, maxFee: this.#maxFee, treasury, minFinalityThreshold: this.#minFinality, forwarder: this.#forwarder });
    const { rows } = await this.#db.query(
      `insert into funding_intents (id, organization_id, created_by_user, reference, source_chain, source_domain, amount_units, max_fee_units, min_finality, treasury, forwarder, hook_data)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       on conflict (organization_id, reference) do nothing returning *`,
      [id, session.organizationId, session.userId, reference, input.sourceChain, burn.sourceDomain, amount, this.#maxFee, this.#minFinality, treasury, this.#forwarder, burn.hookData],
    );
    if (rows[0]) return { intent: toIntent(rows[0]), created: true };
    // Another request with the same reference won the race.
    const raced = await this.#byReference(session.organizationId, reference);
    if (!raced) throw new Error("funding intent vanished after a reference conflict");
    return { intent: this.#same(raced, input.sourceChain, amount), created: false };
  }

  async #mustHold(account: string): Promise<void> {
    if (await this.#canHold(account)) return;
    throw new ApiError(
      "account_not_ready",
      `${account} can't receive USDC yet, so Circle couldn't mint it there: get test XLM and add the USDC trustline in your wallet first (the Overview page has both)`,
    );
  }

  /**
   * Tries the Stellar mint again for an intent whose mint Circle's forwarder refused, usually because
   * the account had no USDC trustline then. The burn, message and attestation are kept, and Circle
   * mints a message at most once, so a second try can never mint twice.
   */
  async retry(session: Session, id: string): Promise<FundingIntent> {
    const intent = await this.get(session, id);
    const { rows: raw } = await this.#db.query("select message, attestation from funding_intents where id = $1", [id]);
    if (intent.status !== "failed" || intent.failure?.code !== "receive_refused" || !raw[0]?.["message"] || !raw[0]?.["attestation"]) {
      throw new ApiError("funding_not_retryable", "only a transfer whose Stellar mint was refused can be tried again");
    }
    await this.#mustHold(intent.treasury);
    const now = this.#now();
    const { rows } = await this.#db.query(
      `update funding_intents set status = 'attested', failure_code = null, failure_message = null, receive_tx_hash = null,
         receive_envelope = null, receive_valid_until = null, checks = 0, next_check_at = $3, updated_at = $3
       where id = $1 and organization_id = $2 and status = 'failed' and failure_code = 'receive_refused' returning *`,
      [id, session.organizationId, now],
    );
    if (!rows[0]) throw new ApiError("funding_not_retryable", "this transfer changed meanwhile; reload it");
    this.#log(`funding ${id}: retrying the Stellar mint`);
    return toIntent(rows[0]);
  }

  #same(intent: FundingIntent, sourceChain: string, amount: bigint): FundingIntent {
    if (intent.sourceChain !== sourceChain || intent.amount !== amount) throw new ApiError("reference_used", "this reference is already used for a different funding intent");
    return intent;
  }

  async #byReference(organizationId: string, reference: string): Promise<FundingIntent | null> {
    const { rows } = await this.#db.query("select * from funding_intents where organization_id = $1 and reference = $2", [organizationId, reference]);
    return rows[0] ? toIntent(rows[0]) : null;
  }

  /** Another organization's intent answers 404, never 403, so ids reveal nothing. */
  async get(session: Session, id: string): Promise<FundingIntent> {
    const { rows } = await this.#db.query("select * from funding_intents where id = $1 and organization_id = $2", [id, session.organizationId]);
    if (!rows[0]) throw new ApiError("not_found", "no such funding intent");
    return toIntent(rows[0]);
  }

  async list(session: Session): Promise<FundingIntent[]> {
    const { rows } = await this.#db.query("select * from funding_intents where organization_id = $1 order by created_at desc limit 100", [session.organizationId]);
    return rows.map(toIntent);
  }

  /**
   * Links the employer's source-chain burn transaction to the intent. The
   * same hash again is a no-op; another hash, or a hash already linked to
   * another intent, is refused. Nothing is credited from this alone: the
   * worker reads Circle's attested message and checks it against the intent.
   */
  async submitBurn(session: Session, id: string, txHash: string): Promise<FundingIntent> {
    if (!TX_HASH.test(txHash)) throw new ApiError("invalid_request", "tx_hash must be a 0x-prefixed 32-byte transaction hash");
    const hash = txHash.toLowerCase();
    const intent = await this.get(session, id);
    if (intent.burnTxHash === hash) return intent;
    if (intent.burnTxHash !== null) throw new ApiError("burn_already_linked", "this funding intent already has a different burn transaction");
    try {
      const { rows } = await this.#db.query(
        `update funding_intents set burn_tx_hash = $3, burn_submitted_at = $4, next_check_at = $4, updated_at = $4
         where id = $1 and organization_id = $2 and burn_tx_hash is null returning *`,
        [id, session.organizationId, hash, this.#now()],
      );
      if (rows[0]) return toIntent(rows[0]);
    } catch (error) {
      if (isUniqueViolation(error)) throw new ApiError("burn_already_linked", "this burn transaction is already linked to another funding intent");
      throw error;
    }
    const again = await this.get(session, id);
    if (again.burnTxHash === hash) return again;
    throw new ApiError("burn_already_linked", "this funding intent already has a different burn transaction");
  }

  /** One worker pass: wait for attestations, relay attested messages, confirm receipts on Stellar. */
  async syncDue(limit = 20): Promise<void> {
    const { rows } = await this.#db.query(
      `select * from funding_intents where status in ('pending', 'attested') and burn_tx_hash is not null and next_check_at <= $1
       order by next_check_at limit $2`,
      [this.#now(), limit],
    );
    for (const row of rows) {
      const intent = toIntent(row);
      const checks = Number(row["checks"] ?? 0);
      try {
        if (intent.status === "pending") await this.#checkAttestation(intent, checks, row["burn_submitted_at"] as Date | null);
        else await this.#relay(intent, row as Record<string, unknown>);
      } catch (error) {
        if (error instanceof IrisUnavailable || error instanceof ReceiverUnavailable) {
          this.#log(`funding ${intent.id}: ${error.message}; retrying`);
          await this.#later(intent.id, checks);
        } else {
          throw error;
        }
      }
    }
  }

  async #later(id: string, checks: number): Promise<void> {
    // 5 s, doubling with each check to two minutes; Circle's attestation API allows 40 requests a second per caller.
    const delay = Math.min(MAX_CHECK_DELAY_MS, 5_000 * 2 ** Math.min(checks, 5));
    const now = this.#now();
    await this.#db.query("update funding_intents set checks = checks + 1, next_check_at = $2, updated_at = $3 where id = $1", [id, new Date(now.getTime() + delay), now]);
  }

  async #fail(id: string, code: FundingFailure, message: string): Promise<void> {
    this.#log(`funding ${id} failed: ${code}: ${message}`);
    await this.#db.query(
      "update funding_intents set status = 'failed', failure_code = $2, failure_message = $3, updated_at = $4 where id = $1 and status in ('pending', 'attested')",
      [id, code, message.slice(0, 500), this.#now()],
    );
  }

  async #checkAttestation(intent: FundingIntent, checks: number, burnSubmittedAt: Date | null): Promise<void> {
    const found = await this.#attestations.messages(intent.sourceDomain, intent.burnTxHash ?? "");
    if (found.state === "not_found" || found.state === "pending") {
      const since = (burnSubmittedAt ?? intent.createdAt).getTime();
      if (this.#now().getTime() - since > ATTESTATION_GIVE_UP_MS) {
        return this.#fail(
          intent.id,
          "attestation_timeout",
          `Circle has not attested this burn ${ATTESTATION_GIVE_UP_MS / 3_600_000} hours after it was linked; check the burn transaction hash and its chain`,
        );
      }
      return this.#later(intent.id, checks);
    }
    if (found.state === "ambiguous") return this.#fail(intent.id, "ambiguous_burn", `the burn transaction holds ${found.count} CCTP messages; send one burn per funding intent`);

    let checked;
    try {
      checked = checkInbound(decodeBurnMessageV2(found.message), {
        intentId: intent.id,
        sourceDomain: intent.sourceDomain,
        burnToken: SOURCES[intent.sourceChain].usdc,
        amount: intent.amount,
        maxFee: intent.maxFee,
        forwarder: intent.forwarder,
        treasury: intent.treasury,
      });
    } catch (error) {
      if (error instanceof InboundMismatch) return this.#fail(intent.id, "message_mismatch", `${error.field}: ${error.message}`);
      return this.#fail(intent.id, "message_mismatch", error instanceof Error ? error.message : String(error));
    }
    try {
      await this.#db.query(
        `update funding_intents set status = 'attested', cctp_nonce = $2, message = $3, attestation = $4, fee_executed_units = $5, credit_units = $6,
           checks = 0, next_check_at = $7, updated_at = $7
         where id = $1 and status = 'pending'`,
        [intent.id, checked.nonce.toLowerCase(), found.message, found.attestation, checked.feeExecuted, checked.mintUnits7, this.#now()],
      );
    } catch (error) {
      if (isUniqueViolation(error)) return this.#fail(intent.id, "nonce_used", "this CCTP message is already linked to another funding intent");
      throw error;
    }
    this.#log(`funding ${intent.id}: attested, nonce ${checked.nonce}`);
  }

  async #relay(intent: FundingIntent, row: Record<string, unknown>): Promise<void> {
    const now = this.#now();
    const hash = intent.receiveTxHash;
    if (hash) {
      const status = await this.#receiver.status(hash);
      if (status.state === "success") {
        await this.#db.query(
          `update funding_intents set status = 'received', received_ledger = $2, received_at = $3, receive_envelope = null, updated_at = $3
           where id = $1 and status = 'attested' and receive_tx_hash = $4`,
          [intent.id, status.ledger, now, hash],
        );
        this.#log(`funding ${intent.id}: received on Stellar in ledger ${status.ledger} (${hash})`);
        return;
      }
      if (status.state === "failed") return this.#fail(intent.id, "receive_failed", `the Stellar receive transaction ${hash} failed: ${status.detail}`);
      const validUntil = row["receive_valid_until"] instanceof Date ? row["receive_valid_until"] : null;
      // Not seen yet. While the stored transaction can still land, send it again (the network drops duplicates).
      if (validUntil && now.getTime() <= validUntil.getTime() + 30_000) {
        await this.#receiver.send(String(row["receive_envelope"]));
        return this.#later(intent.id, Number(row["checks"] ?? 0));
      }
      // Past its time bounds and never seen, so it can never land: build a new one below.
    }

    let prepared;
    try {
      prepared = await this.#receiver.prepare(String(row["message"]), String(row["attestation"]));
    } catch (error) {
      if (error instanceof ReceiveRefused) {
        return this.#fail(
          intent.id,
          "receive_refused",
          `Circle's forwarder refused mint_and_forward (${error.message}). Usually the account can't hold USDC yet: add test XLM and the USDC trustline (Overview), then try again. If someone else already relayed this message, the USDC is already there; check its balance first.`,
        );
      }
      throw error;
    }
    const { rowCount } = await this.#db.query(
      `update funding_intents set receive_tx_hash = $2, receive_envelope = $3, receive_valid_until = $4, checks = 0, next_check_at = $5, updated_at = $5
       where id = $1 and status = 'attested' and receive_tx_hash is not distinct from $6`,
      [intent.id, prepared.hash, prepared.envelope, prepared.validUntil, new Date(now.getTime() + 5_000), hash],
    );
    if (!rowCount) return;
    try {
      await this.#receiver.send(prepared.envelope);
    } catch (error) {
      // Stored first, so the next pass finds it either way.
      if (error instanceof ReceiveRefused) return this.#fail(intent.id, "receive_refused", error.message);
      throw error;
    }
    this.#log(`funding ${intent.id}: sent mint_and_forward ${prepared.hash}`);
  }
}

function toIntent(r: Record<string, unknown>): FundingIntent {
  const sourceChain = String(r["source_chain"]);
  if (!isSourceChain(sourceChain)) throw new Error(`unknown source chain ${sourceChain}`);
  const amount = big(r["amount_units"]);
  const maxFee = big(r["max_fee_units"]);
  const minFinality = Number(r["min_finality"]);
  const forwarder = String(r["forwarder"]);
  const treasury = String(r["treasury"]);
  const id = String(r["id"]);
  const code = r["failure_code"] === null ? null : (String(r["failure_code"]) as FundingFailure);
  return {
    id,
    organizationId: String(r["organization_id"]),
    reference: String(r["reference"]),
    status: String(r["status"]) as FundingStatus,
    sourceChain,
    sourceDomain: Number(r["source_domain"]),
    amount,
    maxFee,
    minFinality,
    treasury,
    forwarder,
    burn: buildEvmBurnIntent({ sourceChain, intentId: id, amount, maxFee, treasury, minFinalityThreshold: minFinality, forwarder }),
    burnTxHash: (r["burn_tx_hash"] as string | null) ?? null,
    cctpNonce: (r["cctp_nonce"] as string | null) ?? null,
    feeExecuted: r["fee_executed_units"] === null ? null : big(r["fee_executed_units"]),
    credit: r["credit_units"] === null ? null : big(r["credit_units"]),
    receiveTxHash: (r["receive_tx_hash"] as string | null) ?? null,
    receivedLedger: r["received_ledger"] === null ? null : Number(r["received_ledger"]),
    receivedAt: (r["received_at"] as Date | null) ?? null,
    failure: code ? { code, message: String(r["failure_message"] ?? "") } : null,
    createdAt: r["created_at"] as Date,
    updatedAt: r["updated_at"] as Date,
  };
}

/** The API's view of an intent: amounts as decimal strings, the calls for the employer's wallet, Stellar links. */
export function fundingBody(i: FundingIntent) {
  const source = SOURCES[i.sourceChain];
  const [approve, burn] = i.burn.calls;
  return {
    id: i.id,
    status: i.status,
    reference: i.reference,
    source_chain: i.sourceChain,
    source_domain: i.sourceDomain,
    destination_domain: i.burn.destinationDomain,
    amount_usdc: formatUnits(i.amount, 6, 2),
    max_fee_usdc: formatUnits(i.maxFee, 6, 2),
    treasury: i.treasury,
    burn: {
      chain_id: source.chainId,
      usdc: source.usdc,
      token_messenger: source.tokenMessengerV2,
      mint_recipient: i.burn.mintRecipient,
      destination_caller: i.burn.destinationCaller,
      hook_data: i.burn.hookData,
      min_finality_threshold: i.burn.minFinalityThreshold,
      transactions: [
        { step: "approve", chain_id: approve.chainId, to: approve.to, data: approve.data, value: approve.value },
        { step: "deposit_for_burn_with_hook", chain_id: burn.chainId, to: burn.to, data: burn.data, value: burn.value },
      ],
    },
    burn_tx_hash: i.burnTxHash,
    burn_tx_url: i.burnTxHash ? `${source.explorer}${i.burnTxHash}` : null,
    cctp_nonce: i.cctpNonce,
    fee_executed_usdc: i.feeExecuted === null ? null : formatUnits(i.feeExecuted, 6, 2),
    // Shown once attested; it is in the treasury only when status is received.
    credit_usdc: i.credit === null ? null : formatUnits(i.credit, 7, 2),
    receive_tx_hash: i.receiveTxHash,
    receive_tx_url: i.status === "received" && i.receiveTxHash ? `https://stellar.expert/explorer/testnet/tx/${i.receiveTxHash}` : null,
    received_ledger: i.receivedLedger,
    received_at: i.receivedAt?.toISOString() ?? null,
    failure: i.failure,
    created_at: i.createdAt.toISOString(),
    updated_at: i.updatedAt.toISOString(),
  };
}
