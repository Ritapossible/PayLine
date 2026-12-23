// A browser EVM wallet (MetaMask, Coinbase Wallet, Rabby...) over EIP-1193,
// used only to sign the two Circle CCTP transactions the API prepares when
// USDC moves from Base or Ethereum to Stellar. Testnets only; no library and
// no RPC of our own: every call goes through the person's wallet.
import type { SourceChain } from "./types";

export interface Eip1193 {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
}

export interface EvmChain {
  readonly name: string;
  readonly chainId: number;
  readonly rpcUrl: string;
  readonly explorer: string;
  readonly usdc: `0x${string}`;
  readonly usdcFaucet: string;
  readonly gasFaucet: string;
}

/** Testnet only. Mainnet chain ids are never offered. */
export const EVM_CHAINS: Record<SourceChain, EvmChain> = {
  base_sepolia: {
    name: "Base Sepolia",
    chainId: 84532,
    rpcUrl: "https://sepolia.base.org",
    explorer: "https://sepolia.basescan.org",
    usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    usdcFaucet: "https://faucet.circle.com",
    gasFaucet: "https://docs.base.org/base-chain/tools/network-faucets",
  },
  ethereum_sepolia: {
    name: "Ethereum Sepolia",
    chainId: 11155111,
    rpcUrl: "https://ethereum-sepolia-rpc.publicnode.com",
    explorer: "https://sepolia.etherscan.io",
    usdc: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238",
    usdcFaucet: "https://faucet.circle.com",
    gasFaucet: "https://cloud.google.com/application/web3/faucet/ethereum/sepolia",
  },
};

export const hexChainId = (id: number) => `0x${id.toString(16)}`;

export function injectedWallet(): Eip1193 | null {
  if (typeof window === "undefined") return null;
  const eth = (window as unknown as { ethereum?: Eip1193 }).ethereum;
  return eth && typeof eth.request === "function" ? eth : null;
}

/** balanceOf(address) calldata for an ERC-20. */
export function balanceOfData(owner: string): `0x${string}` {
  if (!/^0x[0-9a-fA-F]{40}$/.test(owner)) throw new Error(`not an EVM address: ${owner}`);
  return `0x70a08231${owner.slice(2).toLowerCase().padStart(64, "0")}`;
}

/** A 6-decimal USDC amount as text, from the raw units an eth_call returns. */
export function formatUsdc6(hex: string): string {
  const units = BigInt(hex === "0x" ? "0x0" : hex);
  const whole = units / 1_000_000n;
  const cents = (units % 1_000_000n) / 10_000n;
  return `${whole.toLocaleString("en")}.${cents.toString().padStart(2, "0")}`;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function connect(wallet: Eip1193): Promise<string> {
  const accounts = (await wallet.request({ method: "eth_requestAccounts" })) as string[];
  const account = accounts[0];
  if (!account) throw new Error("The wallet shared no account.");
  return account;
}

/** Switches the wallet to the chain, adding it first if the wallet doesn't know it. */
export async function switchChain(wallet: Eip1193, chain: EvmChain): Promise<void> {
  const chainId = hexChainId(chain.chainId);
  try {
    await wallet.request({ method: "wallet_switchEthereumChain", params: [{ chainId }] });
  } catch (error) {
    if ((error as { code?: number }).code !== 4902) throw error;
    await wallet.request({
      method: "wallet_addEthereumChain",
      params: [{ chainId, chainName: chain.name, rpcUrls: [chain.rpcUrl], blockExplorerUrls: [chain.explorer], nativeCurrency: { name: "Sepolia Ether", symbol: "ETH", decimals: 18 } }],
    });
  }
  const now = (await wallet.request({ method: "eth_chainId" })) as string;
  if (Number.parseInt(now, 16) !== chain.chainId) throw new Error(`Switch your wallet to ${chain.name} and try again.`);
}

export async function usdcBalance(wallet: Eip1193, chain: EvmChain, owner: string): Promise<string> {
  const raw = (await wallet.request({ method: "eth_call", params: [{ to: chain.usdc, data: balanceOfData(owner) }, "latest"] })) as string;
  return formatUsdc6(raw);
}

/** Sends one prepared transaction and waits until it is mined; a reverted one throws. */
export async function sendAndWait(wallet: Eip1193, from: string, tx: { to: string; data: string; value?: string | null }, timeoutMs = 180_000): Promise<string> {
  const value = tx.value && tx.value !== "0" ? `0x${BigInt(tx.value).toString(16)}` : "0x0";
  const hash = (await wallet.request({ method: "eth_sendTransaction", params: [{ from, to: tx.to, data: tx.data, value }] })) as string;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const receipt = (await wallet.request({ method: "eth_getTransactionReceipt", params: [hash] })) as { status?: string } | null;
    if (receipt) {
      if (receipt.status !== "0x1") throw new Error(`The transaction failed on chain (${hash}).`);
      return hash;
    }
    await sleep(2_000);
  }
  throw new Error(`Still waiting for ${hash} to be mined. Check your wallet, then try again.`);
}
