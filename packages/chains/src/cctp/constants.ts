/**
 * Circle CCTP V2 values for PayLine's inbound funding path, testnet only.
 *
 * Every value here comes from Circle's own documentation (checked 16 Dec 2026):
 * - Stellar contracts and domain 27:      https://developers.circle.com/cctp/references/stellar-contracts
 * - Stellar forwarder and hook data:      https://developers.circle.com/cctp/references/stellar
 * - EVM TokenMessengerV2 (all testnets):  https://developers.circle.com/cctp/references/contract-addresses
 * - Domain ids:                           https://developers.circle.com/cctp/concepts/supported-chains-and-domains
 * - USDC token addresses:                 https://developers.circle.com/stablecoins/usdc-contract-addresses
 * - Attestation API (Iris) sandbox host:  https://developers.circle.com/cctp/references/technical-guide
 * - Stellar testnet USDC contract:        https://developers.circle.com/cctp/quickstarts/transfer-usdc-stellar-arc
 *
 * PayLine runs on testnet only (AGENTS.md), so no mainnet value is wired into
 * code. The mainnet addresses are listed in DEPLOY.md for reference.
 */

/** CCTP domain ids. */
export const DOMAIN = {
  ethereum: 0,
  solana: 5,
  base: 6,
  stellar: 27,
} as const;

/** Circle's CCTP contracts on Stellar testnet. */
export const STELLAR_TESTNET = {
  domain: DOMAIN.stellar,
  tokenMessengerMinter: "CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP",
  messageTransmitter: "CBJ6MTCKKZG73PMDZCJMSFRD7DQEMI4FKDH7CGDSV4W6FHCRBCQAVVJY",
  /** Every inbound transfer goes through this contract: it is both mintRecipient and destinationCaller. */
  cctpForwarder: "CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ",
  /** Circle's testnet USDC (issuer GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5) as a Soroban contract. */
  usdcContract: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
} as const;

/** Circle's attestation service for testnets. */
export const IRIS_SANDBOX_URL = "https://iris-api-sandbox.circle.com";

/** CCTP V2 finality thresholds (technical guide): 1000 confirmed (Fast), 2000 finalized (Standard). */
export const FINALITY = { fast: 1000, standard: 2000 } as const;

/** Circle's per-burn ceiling: $10 million in one CCTP transaction (contract interfaces page). */
export const MAX_BURN_UNITS = 10_000_000n * 1_000_000n;

/** CCTP amounts are always in 6-decimal units; USDC on Stellar has 7. The Stellar mint multiplies by 10. */
export const CCTP_DECIMALS = 6;
export const STELLAR_SCALE = 10n;

export type EvmSourceChain = "ethereum_sepolia" | "base_sepolia";
/** Source chains this build can create burn intents for. Solana devnet is documented but not built yet. */
export const SOURCE_CHAINS = ["ethereum_sepolia", "base_sepolia"] as const satisfies readonly EvmSourceChain[];
export type SourceChain = (typeof SOURCE_CHAINS)[number];

export interface EvmSource {
  readonly kind: "evm";
  readonly name: string;
  readonly chainId: number;
  readonly domain: number;
  readonly usdc: `0x${string}`;
  readonly tokenMessengerV2: `0x${string}`;
  readonly explorer: string;
}

/** TokenMessengerV2 is at the same address on every EVM testnet. */
const TOKEN_MESSENGER_V2_TESTNET = "0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA";

export const SOURCES: Readonly<Record<SourceChain, EvmSource>> = {
  ethereum_sepolia: {
    kind: "evm",
    name: "Ethereum Sepolia",
    chainId: 11155111,
    domain: DOMAIN.ethereum,
    usdc: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238",
    tokenMessengerV2: TOKEN_MESSENGER_V2_TESTNET,
    explorer: "https://sepolia.etherscan.io/tx/",
  },
  base_sepolia: {
    kind: "evm",
    name: "Base Sepolia",
    chainId: 84532,
    domain: DOMAIN.base,
    usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    tokenMessengerV2: TOKEN_MESSENGER_V2_TESTNET,
    explorer: "https://sepolia.basescan.org/tx/",
  },
};

export function isSourceChain(value: string): value is SourceChain {
  return (SOURCE_CHAINS as readonly string[]).includes(value);
}
