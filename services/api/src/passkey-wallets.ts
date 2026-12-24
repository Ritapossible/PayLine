// Passkey wallets: a treasury smart account (contracts/treasury_account) for
// a person who signed in with email or Google and has no Stellar wallet. The
// passkey on their device is the wallet's only owner. The API checks a WebAuthn
// assertion from that passkey (signed over a fresh challenge, from an allowed
// origin, with user verification). That proves control of a P-256 key, not
// that the key lives in a device's secure hardware: a script can make one, so
// relayer spending is limited per person (rate limits and a daily fee budget).
// It then deploys the wallet through the relayer
// (which pays the fee and holds no authority over it), and links the wallet to
// the person's account as their Stellar account. From then on the wallet
// approves what a linked Freighter wallet would: accepting an invite and
// choosing where pay goes, each with a passkey signature.
import { randomBytes } from "node:crypto";
import { Asset, Networks, StrKey } from "@stellar/stellar-sdk";
import { formatUsdc, parseUsdc } from "@payline/shared";
import { LEDGERS_PER_DAY, externalSigner, passkeyKeyData, treasuryConstructorArgs, type TreasuryRules } from "@payline/stellar";
import { linkIdentity, type Session } from "./accounts.js";
import type { PasskeyConfig } from "./config.js";
import type { Db } from "./db.js";
import { ApiError } from "./errors.js";
import { NetworkFeeTooHigh } from "./chain-receipts.js";
import type { RelayerBudget } from "./relayer-budget.js";
import type { WalletChain, WalletSettings } from "./registry.js";
import { AssertionError, p256Key, verifyAssertion } from "./webauthn.js";

const CHALLENGE_TTL_MS = 5 * 60_000;
/** A wallet stuck in "creating" this long (a crash mid-deploy) can be started again. */
const STALE_CREATING_MS = 10 * 60_000;
/** The highest daily limit a person can set here, in USDC. */
export const MAX_DAILY_LIMIT_USDC = 1_000_000n * 10_000_000n;
const B64URL = /^[A-Za-z0-9_-]+$/;

export interface PasskeyWallet {
  readonly contractId: string;
  readonly credentialId: string;
  /** 65-byte uncompressed P-256 key, hex. */
  readonly publicKey: string;
  readonly webauthnVerifier: string;
  readonly rules: TreasuryRules;
  /** False when the wallet was made for an earlier PayLine registry and has no rule for the current one yet. */
  readonly registryCurrent: boolean;
  readonly deployTx: string | null;
  readonly createdAt: Date;
}

export interface CreateWalletInput {
  readonly credentialId: string;
  readonly publicKey: string;
  readonly challenge: string;
  readonly authenticatorData: string;
  readonly clientDataJson: string;
  readonly signature: string;
  readonly dailyLimitUsdc: string;
}

function b64url(name: string, value: string, max: number): Buffer {
  if (!B64URL.test(value) || value.length > max) throw new ApiError("invalid_request", `${name} must be base64url`);
  return Buffer.from(value, "base64url");
}

/** A daily limit in USDC, as the wallet keeps it (7-decimal units). */
export function dailyLimit(value: string): bigint {
  let units: bigint;
  try {
    units = parseUsdc(value);
  } catch {
    throw new ApiError("invalid_request", "daily_limit_usdc must be a USDC amount like \"250\" or \"99.50\"");
  }
  if (units <= 0n) throw new ApiError("invalid_request", "daily_limit_usdc must be above zero");
  if (units > MAX_DAILY_LIMIT_USDC) throw new ApiError("invalid_request", `daily_limit_usdc can be at most ${formatUsdc(MAX_DAILY_LIMIT_USDC)}`);
  return units;
}

export class PasskeyWalletService {
  readonly #db: Db;
  readonly #chain: WalletChain;
  readonly #config: PasskeyConfig;
  readonly #registryId: string;
  readonly #usdc: string;
  readonly #allowedOrigin: (origin: string) => boolean;
  readonly #now: () => Date;
  readonly #log: (message: string) => void;
  readonly #budget: RelayerBudget | undefined;

  constructor(o: {
    db: Db;
    chain: WalletChain;
    /** Counts each deploy's fee against the relayer's daily total and the caller's IP. */
    budget?: RelayerBudget;
    config: PasskeyConfig;
    /** The payline_registry contract: the wallet's payroll rule covers calls on it. */
    registryContractId: string;
    usdcIssuer: string;
    /** Sites the passkey may be used on: the web app's origins. */
    allowedOrigin: (origin: string) => boolean;
    now?: () => Date;
    log?: (message: string) => void;
  }) {
    this.#db = o.db;
    this.#chain = o.chain;
    this.#config = o.config;
    this.#registryId = o.registryContractId;
    this.#usdc = new Asset("USDC", o.usdcIssuer).contractId(Networks.TESTNET);
    this.#allowedOrigin = o.allowedOrigin;
    this.#now = o.now ?? (() => new Date());
    this.#log = o.log ?? (() => undefined);
    this.#budget = o.budget;
  }

  /** A single-use challenge for the passkey to sign, valid five minutes. */
  async challenge(session: Session): Promise<{ challenge: string; expiresAt: Date }> {
    const now = this.#now();
    const challenge = randomBytes(32).toString("base64url");
    const expiresAt = new Date(now.getTime() + CHALLENGE_TTL_MS);
    await this.#db.query("delete from passkey_challenges where expires_at < $1", [now]);
    await this.#db.query("insert into passkey_challenges (challenge, user_id, expires_at) values ($1, $2, $3)", [challenge, session.userId, expiresAt]);
    return { challenge, expiresAt };
  }

  async get(session: Session): Promise<PasskeyWallet | null> {
    const { rows } = await this.#db.query("select * from passkey_wallets where user_id = $1 and status = 'ready'", [session.userId]);
    const row = rows[0] as Record<string, unknown> | undefined;
    if (!row) return null;
    const wallet = this.#toWallet(row);
    return wallet.registryCurrent ? wallet : this.#followRegistry(session, wallet);
  }

  /**
   * A wallet made for an earlier registry: once its owner has added a rule for the current one
   * (POST /v1/passkey-wallet/registry), sign payroll calls against that rule from now on.
   */
  async #followRegistry(session: Session, wallet: PasskeyWallet): Promise<PasskeyWallet> {
    let rule: number | null;
    try {
      rule = await this.#chain.walletRuleFor(wallet.contractId, this.#registryId);
    } catch {
      return wallet; // the chain didn't answer: show it as not connected yet, try again next read
    }
    if (rule === null) return wallet;
    const rules: TreasuryRules = { ...wallet.rules, registry: this.#registryId, payrollRule: rule };
    await this.#db.query("update passkey_wallets set rules = $2, updated_at = now() where user_id = $1 and status = 'ready'", [session.userId, JSON.stringify(rules)]);
    return { ...wallet, rules, registryCurrent: true };
  }

  /** The wallet with its limit as the chain has it now. */
  async settings(session: Session): Promise<{ wallet: PasskeyWallet; settings: WalletSettings }> {
    const wallet = await this.get(session);
    if (!wallet) throw new ApiError("not_found", "this account has no passkey wallet");
    return { wallet, settings: await this.#chain.walletSettings(wallet.contractId) };
  }

  /**
   * Checks the passkey's signature over a challenge from `challenge()`, then
   * deploys a wallet owned by that passkey and links it to this account.
   */
  /** `ip` is the caller's address: new wallets per IP per day are limited, since each costs the relayer a deploy. */
  async create(session: Session, input: CreateWalletInput, ip: string): Promise<PasskeyWallet> {
    const limit = dailyLimit(input.dailyLimitUsdc);
    const publicKey = b64url("public_key", input.publicKey, 200);
    const credentialId = b64url("credential_id", input.credentialId, 1400);
    if (credentialId.length < 16) throw new ApiError("invalid_request", "credential_id is too short");
    let keyData: Uint8Array;
    try {
      p256Key(publicKey);
      keyData = passkeyKeyData(publicKey, credentialId);
    } catch {
      throw new ApiError("invalid_request", "public_key must be a 65-byte uncompressed P-256 key (base64url)");
    }

    // The challenge is used up whether or not the rest succeeds.
    const used = await this.#db.query<{ challenge: string }>(
      "delete from passkey_challenges where challenge = $1 and user_id = $2 and expires_at >= $3 returning challenge",
      [input.challenge, session.userId, this.#now()],
    );
    if (!used.rowCount) throw new ApiError("invalid_request", "this challenge is unknown, used or expired; ask for a new one");
    try {
      verifyAssertion(
        {
          publicKey,
          authenticatorData: b64url("authenticator_data", input.authenticatorData, 2000),
          clientDataJSON: b64url("client_data_json", input.clientDataJson, 4000),
          signature: b64url("signature", input.signature, 200),
        },
        Buffer.from(input.challenge, "base64url"),
        this.#allowedOrigin,
      );
    } catch (error) {
      if (error instanceof AssertionError) throw new ApiError("invalid_request", `passkey check failed: ${error.message}`);
      throw error;
    }

    await this.#reserve(session, credentialId.toString("base64url"), publicKey.toString("hex"));
    // The deploy's fee is counted before it is spent, at most walletDeployMaxFeeStroops.
    const maxFee = this.#config.walletDeployMaxFeeStroops;
    let charge: string | null = null;
    try {
      charge = this.#budget ? await this.#budget.charge({ purpose: "wallet_deploy", userId: session.userId, ip, stroops: maxFee }) : null;
    } catch (error) {
      await this.#db.query("delete from passkey_wallets where user_id = $1 and status = 'creating'", [session.userId]);
      throw error;
    }
    let deployed: { contractId: string; hash: string };
    try {
      deployed = await this.#chain.deployWallet(
        this.#config.accountWasmHash,
        treasuryConstructorArgs({
          owner: externalSigner(this.#config.webauthnVerifier, keyData),
          registry: this.#registryId,
          usdc: this.#usdc,
          thresholdPolicy: this.#config.thresholdPolicy,
          spendingPolicy: this.#config.spendingPolicy,
          spendingLimit: limit,
          periodLedgers: LEDGERS_PER_DAY,
        }),
        maxFee,
      );
    } catch (error) {
      await this.#db.query("delete from passkey_wallets where user_id = $1 and status = 'creating'", [session.userId]);
      if (charge) await this.#budget?.release(charge);
      this.#log(`passkey wallet for ${session.userId}: deploy failed: ${String(error)}`);
      if (error instanceof NetworkFeeTooHigh) {
        throw new ApiError("network_fee_too_high", `Stellar testnet's fee to create a wallet (${error.feeStroops / 10_000_000n} XLM) is above what PayLine pays right now. Nothing was sent; try again later.`);
      }
      throw new ApiError("chain_unavailable", "the wallet could not be created on Stellar testnet just now; try again");
    }
    const rules = await this.#chain.walletRules(deployed.contractId);
    await this.#db.query("update passkey_wallets set contract_id = $2, deploy_tx = $3, rules = $4, updated_at = now() where user_id = $1", [
      session.userId,
      deployed.contractId,
      deployed.hash,
      JSON.stringify(rules),
    ]);
    await linkIdentity(this.#db, session.userId, { provider: "stellar", subject: deployed.contractId });
    await this.#db.query("update passkey_wallets set status = 'ready', updated_at = now() where user_id = $1", [session.userId]);
    const wallet = await this.get(session);
    if (!wallet) throw new Error("the passkey wallet vanished after it was created");
    return wallet;
  }

  /** One wallet per person, and none for an account that already has a Stellar wallet. */
  async #reserve(session: Session, credentialId: string, publicKey: string): Promise<void> {
    const linked = await this.#db.query("select 1 from identities where user_id = $1 and provider = 'stellar'", [session.userId]);
    if (linked.rowCount) throw new ApiError("identity_conflict", "this account already has a Stellar wallet");
    const stale = new Date(this.#now().getTime() - STALE_CREATING_MS);
    const { rowCount } = await this.#db.query(
      `insert into passkey_wallets (user_id, credential_id, public_key) values ($1, $2, $3)
       on conflict (user_id) do update set credential_id = excluded.credential_id, public_key = excluded.public_key,
         contract_id = null, deploy_tx = null, rules = null, updated_at = now()
       where passkey_wallets.status = 'creating' and passkey_wallets.updated_at < $4`,
      [session.userId, credentialId, publicKey, stale],
    );
    if (!rowCount) throw new ApiError("identity_conflict", "a passkey wallet for this account is already being created or exists");
  }

  #toWallet(r: Record<string, unknown>): PasskeyWallet {
    const contractId = String(r["contract_id"]);
    if (!StrKey.isValidContract(contractId)) throw new Error("a ready passkey wallet has no contract address");
    return {
      contractId,
      credentialId: String(r["credential_id"]),
      publicKey: String(r["public_key"]),
      webauthnVerifier: this.#config.webauthnVerifier,
      rules: r["rules"] as TreasuryRules,
      // No rules read yet: nothing to compare, so nothing to connect.
      registryCurrent: !r["rules"] || (r["rules"] as TreasuryRules).registry === this.#registryId,
      deployTx: (r["deploy_tx"] as string | null) ?? null,
      createdAt: r["created_at"] as Date,
    };
  }
}
