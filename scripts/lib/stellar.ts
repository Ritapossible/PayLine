import {
  Asset,
  BASE_FEE,
  Horizon,
  Keypair,
  Memo,
  Networks,
  NotFoundError,
  Operation,
  TransactionBuilder,
  type xdr,
} from "@stellar/stellar-sdk";

export const NETWORK_PASSPHRASE = Networks.TESTNET;
export const HORIZON_URL = "https://horizon-testnet.stellar.org";
export const FRIENDBOT_URL = "https://friendbot.stellar.org";

/** Circle's USDC on Stellar testnet. */
export const USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
export const USDC = new Asset("USDC", USDC_ISSUER);

export const horizon = new Horizon.Server(HORIZON_URL);

export async function loadAccount(publicKey: string): Promise<Horizon.AccountResponse | null> {
  try {
    return await horizon.loadAccount(publicKey);
  } catch (error) {
    if (error instanceof NotFoundError) return null;
    throw error;
  }
}

export async function fundWithFriendbot(publicKey: string): Promise<void> {
  const response = await fetch(`${FRIENDBOT_URL}/?addr=${encodeURIComponent(publicKey)}`);
  if (!response.ok) {
    throw new Error(`friendbot refused ${publicKey}: HTTP ${response.status} ${await response.text()}`);
  }
}

export function balanceOf(account: Horizon.AccountResponse, asset: Asset): string | null {
  for (const balance of account.balances) {
    if (asset.isNative() && balance.asset_type === "native") return balance.balance;
    if (
      (balance.asset_type === "credit_alphanum4" || balance.asset_type === "credit_alphanum12") &&
      balance.asset_code === asset.getCode() &&
      balance.asset_issuer === asset.getIssuer()
    ) {
      return balance.balance;
    }
  }
  return null;
}

/** Builds, signs and submits a classic transaction, returning its hash. */
export async function submitClassic(
  signer: Keypair,
  operations: xdr.Operation[],
  memo?: string,
): Promise<string> {
  const account = await horizon.loadAccount(signer.publicKey());
  const builder = new TransactionBuilder(account, {
    fee: (BigInt(BASE_FEE) * 10n).toString(),
    networkPassphrase: NETWORK_PASSPHRASE,
  }).setTimeout(60);
  for (const op of operations) builder.addOperation(op);
  if (memo !== undefined) builder.addMemo(Memo.text(memo));
  const tx = builder.build();
  tx.sign(signer);
  const result = await horizon.submitTransaction(tx);
  return result.hash;
}

export { Asset, Keypair, Operation };
