/**
 * What PayLine has proven live on Stellar testnet, for the /judge page. Every
 * value is copied from deploy/testnet.json, which the live smoke runs write
 * (pnpm smoke:payroll, smoke:payouts, demo:agent, smoke:treasury-account,
 * smoke:private-receipt, smoke:funding). evidence.test.ts fails if the two
 * drift apart, so a new run means updating this file.
 *
 * It is a copy rather than an import because the site builds from apps/web
 * alone on Vercel, where deploy/ is not part of the bundle.
 */

export const EXPLORER = "https://stellar.expert/explorer/testnet";
export const BASESCAN = "https://sepolia.basescan.org";

export const txUrl = (hash: string) => `${EXPLORER}/tx/${hash}`;
export const contractUrl = (id: string) => `${EXPLORER}/contract/${id}`;

/** The payline_registry contract on testnet, deployed 21 Dec 2026, with the rate guard. */
export const REGISTRY = {
  contractId: "CA6XG37G3RV6QJ64WYXHUSII752MTRTDM2OR4T3FEH5ABZTXULM6LLKL",
  deployTx: "5c0fcd978943ef76bbf43d4f529b9e4adc87cc12704e6f22dd31ef01f8f23898",
  treasury: "GBHT4FUDJDVIQQ4OAWZUWA5MLHAUKL7HOTQXCH7ANG4D5GJU5VFRMYIX",
} as const;

export interface EvidenceLink {
  readonly label: string;
  readonly href: string;
  readonly short: string;
}

const tx = (label: string, hash: string): EvidenceLink => ({ label, href: txUrl(hash), short: `${hash.slice(0, 10)}…` });
const evm = (label: string, hash: string): EvidenceLink => ({ label, href: `${BASESCAN}/tx/${hash}`, short: `${hash.slice(0, 12)}…` });
const id = (label: string, value: string): EvidenceLink => ({ label, href: "", short: value });

export interface Flow {
  readonly key: string;
  readonly title: string;
  readonly body: string;
  readonly command: string;
  readonly links: readonly EvidenceLink[];
}

/** Each flow ran end to end on testnet on 21 Dec 2026. */
export const FLOWS: readonly Flow[] = [
  {
    key: "payroll",
    title: "Payroll through the API",
    body: "The employer invites a payee, the payee picks their own split and bank, one run_payroll call pays the USDC leg and writes the receipt, then the anchor sends the naira leg to the bank.",
    command: "pnpm smoke:payroll",
    links: [
      tx("Invite", "4da4fba90b6ba8ee5d860a5c42f8e31f1f1b8e413a3e527a571de9b50cf5f28d"),
      tx("Payee accepts", "f7d8dc3f34a511d0c242b7b3cab85b9540e40be250f9565787519b7cd29e7721"),
      tx("run_payroll", "9538cd3a70600b1f7b4949a2835b15445eed772d7974eaa507e94084ab52c5c6"),
      id("Nomba transfer", "API-TRANSFER-613BB-1a8a16cd-f4af-4dda-a33d-23dc0d008147"),
    ],
  },
  {
    key: "agent",
    title: "An AI agent pays a bank over x402",
    body: "The agent asks for a payout, gets 402 Payment Required with the exact USDC, signs, retries, and the x402.org facilitator settles. The contract writes the receipt, then the bank is paid.",
    command: "pnpm demo:agent",
    links: [
      tx("x402 payment", "7bf772ff705068a7de0242221d5d8804976499e473bdc286c5f1be744cce450f"),
      tx("Receipt", "9d2300965c7176e536c46ad21f73a4fb07d5bfd153fd86330ac9b7eb1bc5afa8"),
      id("Nomba transfer", "API-TRANSFER-613BB-f43a6d91-3205-421a-b9b2-8a89b076fbc4"),
    ],
  },
  {
    key: "api",
    title: "A developer's payout with an API key",
    body: "Quote, payout, deposit to the payout's own muxed address, on-chain receipt and bank transfer. A second payout to a refusing bank account comes back as USDC to the refund wallet.",
    command: "pnpm smoke:payouts",
    links: [
      tx("Deposit", "01aafa2b3aee3eea63b8a97df297c63f2cd8d8f66bead214831dcb214b869c74"),
      tx("Receipt", "ab4560f2b56cf94298108e340c491e6bbdd64ce203b84df0fafd76596231caf5"),
      id("Nomba transfer", "API-TRANSFER-613BB-5287d92a-c9d0-4243-bf0d-983aeb8e931d"),
      tx("Refund after the bank refused", "c1b10427a6bcbf4245cfcb8915ba4e667e3f40f0286c136ceafdea93a9a55e06"),
    ],
  },
  {
    key: "treasury",
    title: "A treasury with a spending limit on chain",
    body: "An OpenZeppelin smart account holds the treasury. An API key can sign for it only within a daily limit; over the limit the account itself refuses, until the owner raises it.",
    command: "pnpm smoke:treasury-account",
    links: [
      tx("Account deployed", "2c9b2fa0f5a683c52da910de20d181df1a367745a564264c20523827659a67df"),
      tx("Key pays within the limit", "f98161b3936add02553d06c03e8c7f89a214cadcb1852ee582167799812e6b62"),
      tx("Owner raises the limit", "90b5144417fe50df8f9b6686cb1ac7e84e82e322a0a569d78d8a777b443c51bb"),
      tx("Key pays again", "34e55fff7c3594a8c04812233b62d44751ecac18597afe4f06a5cdcdc63d4506"),
    ],
  },
  {
    key: "zk",
    title: "A private receipt, proved with zero knowledge",
    body: "A paid receipt is committed to the contract's tree. The API proves its rate band, CBN date, gap, fee and naira band without naming the payout, payee or bank, and the contract verifies the proof.",
    command: "pnpm smoke:private-receipt",
    links: [
      tx("Receipt", "5a53b03a4f111ebb424bcbb254c67b0a866170c65d85f09bc6bf25f9bc92469c"),
      tx("Committed to the tree", "a0e7a8643b94d3d3c1528da7f9248c63dae651d6ac99533cbf10678b48591615"),
    ],
  },
  {
    key: "cctp",
    title: "Funding the treasury from another chain",
    body: "1 USDC burned on Base Sepolia with Circle CCTP V2, attested by Circle, then minted and forwarded to the Stellar treasury. No wrapped asset, no bridge custody.",
    command: "pnpm smoke:funding",
    links: [
      evm("Burn on Base Sepolia", "0x40ee432687cf0b8b137565d93df75c4eaa3b0918d25cc3ba2ceb07a0e0be60a2"),
      tx("Received on Stellar", "938f361bc55de60206518446da5a2fd6513d87807b100e7185c4f9299dcb1a4a"),
    ],
  },
];

export type Refuser = "contract" | "smart account" | "API, in code";

export interface Attack {
  readonly key: string;
  readonly attempt: string;
  readonly refusedBy: Refuser;
  readonly how: string;
  /** "live": the page can run the check now. "run": shown live by the command, on 21 Dec. */
  readonly check: "live" | "run";
  readonly command: string;
}

/** Five ways to cheat, each refused on testnet. */
export const ATTACKS: readonly Attack[] = [
  {
    key: "redirect",
    attempt: "The employer redirects an employee's pay to their own account",
    refusedBy: "contract",
    how: "Only the payee's owner can sign a destination change (require_auth on the owner). The employer's signature does not count, and no admin function exists that could.",
    check: "run",
    command: "pnpm smoke:payroll",
  },
  {
    key: "over-limit",
    attempt: "A leaked API key spends past the treasury's daily limit",
    refusedBy: "smart account",
    how: "The treasury's spending-limit policy is checked inside the account's own __check_auth, so the chain refuses the transfer whatever our server does.",
    check: "run",
    command: "pnpm smoke:treasury-account",
  },
  {
    key: "zk-tamper",
    attempt: "Someone alters a private receipt proof to claim a better rate or amount",
    refusedBy: "contract",
    how: "verify_receipt_proof accepts the proof as made and refuses it if one bound moves by one kobo or the proof is replayed for another checker.",
    check: "live",
    command: "pnpm smoke:private-receipt",
  },
  {
    key: "agent-cap",
    attempt: "An agent asks for more than ₦50,000 in one payout",
    refusedBy: "API, in code",
    how: "The cap is plain code, checked before any quote exists, so the agent spends nothing. Never a prompt: no AI is in the money path.",
    check: "live",
    command: "pnpm demo:agent",
  },
  {
    key: "replay",
    attempt: "An agent replays the same x402 payment to be paid twice",
    refusedBy: "API, in code",
    how: "Payouts are idempotent by reference: the replay returns the same payout and settles nothing.",
    check: "run",
    command: "pnpm demo:agent",
  },
];

/**
 * The zkTLS bank proof from the anchor's live run (docs/BANK_PROOF.md):
 * Payout(1005)'s Nomba transfer, sent through Reclaim's attestor and checked
 * on chain by payline_bank_proof.
 */
export const BANK_PROOF = {
  contractId: "CCRCOL2E2XGRGFDRSD6UK7FMIZ3EIPCPFTMYKF6HTERY65IAWSQ5WLJN",
  deployTx: "5cd28454c15f94f5d3af9cbe5ca37b1541ecbf96523f95f6d3a391676f91ce56",
  payoutId: 1005n,
  transferRef: "pl-po-1005",
  recordTx: "102458cab4d5256032a9e1c02ff054f7216701a59b303db8e72991e58d754df9",
  proveTx: "215fcd6d403d030da52f40631cf2e50b585dc30faab5f532b2287a90ab08853e",
  attestor: "0x244897572368eadf65bfbc5aec98d8e5443a9072",
} as const;

/** The proof and claim from the private-receipt run, for the live verify_receipt_proof check. */
export const PRIVATE_RECEIPT = {
  contractId: REGISTRY.contractId,
  proof: {
    a: "06d92733fc24e79789e3459a4b4a0cd8b6c89e89f7f03d25d9db69ed44bade942e4acb9572948ca74d6083ffa50025afc3d4249a4043d712f77c402b9a0814a2",
    b: "2ed23c8fb603e06bc11605fce91ae5b2ad9c67cf206a754bc85eb80402f91be90299a0be8547dd866cf8160ae6adf403da570ecc7fa02d6ab6023c836d74588628226acb06049e248c4fc438e5677945df01607ef528b8393c8ec5cc351af6a524beb6cfca67529553dfe2d167ae65a9744442d814f7cf1bebdef2eeb4a014d5",
    c: "1e66853afaf8a1437b7ee431fd298e23eb7b387f1e632b72368e92d72a99df2d2400154d401f20dacd951955e5acf6b1035fb652b955815010fbb761c2ce9413",
  },
  claim: {
    root: "0x14d27d1479e14d6f963fbd08042a1e56d0f5480a2ad4006c4dea391b4121a1f3",
    rate_min: "13770000000",
    rate_max: "13880000000",
    reference_date: 20261218,
    max_gap_bps: 125,
    max_fee_usdc: "1000000",
    ngn_min: "100000",
    ngn_max: "200000",
    context: "0x0048e992974a88e62ac201eccff4a8e7b59fbce412368e00e1756cbc58088c89",
    receipt_tag: "0x148a121b76d703e4dc038dd362347dcf9429ed6640c73bb838ed76c47f3f878e",
  },
} as const;

export type ReceiptClaim = { -readonly [K in keyof typeof PRIVATE_RECEIPT.claim]: (typeof PRIVATE_RECEIPT.claim)[K] extends number ? number : string };
