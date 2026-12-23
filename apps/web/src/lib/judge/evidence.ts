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

/** The payline_registry contract on testnet, redeployed 21 Dec 2026 with the audit fixes, the rate guard and the bank-proof gate. */
export const REGISTRY = {
  contractId: "CBQEWOQEK4E25HB2WOOVEVTTP3BLCBWRKCQL5ZV2Z7BELXXPVARWDGR6",
  deployTx: "f558a72e6a77e8fbbbebf7439f2cb98624ba4e86b9d48f9c3923acc5d0b959b8",
  treasury: "GBHT4FUDJDVIQQ4OAWZUWA5MLHAUKL7HOTQXCH7ANG4D5GJU5VFRMYIX",
} as const;

/** The hosted demo's registry (deploy/hosted.json), which the hosted API writes receipts to: every business pays its own team on it (23 Dec). */
export const HOSTED_REGISTRY_ID = "CBDVMNABESLB7NRZQWPFMCND4VM2NBRBZKWSAT7QWHA43QX5MVC7EZUL";

/** The hosted registry before it served every business (22 Dec). Its receipts stay on chain and stay checkable. */
export const PREVIOUS_HOSTED_REGISTRY_ID = "CCSVKSGEU2JJBP5NLHEW2WGCIUMTO7CFLPG5FBXXSJPBHMQEJE4BVYHJ";

/** The only contracts /api/zk-verify asks: PayLine's own registries, so the route isn't a free simulator for any contract. */
export const VERIFIABLE_REGISTRIES: ReadonlySet<string> = new Set([REGISTRY.contractId, HOSTED_REGISTRY_ID, PREVIOUS_HOSTED_REGISTRY_ID]);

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
      tx("Invite", "a16bd3b22a9728e00b7aa72529b36a1f595fd39f6de0bf56356f4d31ab91038c"),
      tx("Payee accepts", "51b909f29e21c74ccc74b870e74966274de6c587090b7fd2c3ad1ac41363a7c7"),
      tx("run_payroll", "9870cd3b7114fc9c1d8dd1bd72b2bd85f4719af47b6c46360c0b372c26d61c8d"),
      id("Nomba transfer", "API-TRANSFER-613BB-0ce9692d-f0ae-44a3-9594-c9299fb2e67a"),
    ],
  },
  {
    key: "agent",
    title: "An AI agent pays a bank over x402",
    body: "The agent asks for a payout, gets 402 Payment Required with the exact USDC, signs, retries, and the x402.org facilitator settles. The contract writes the receipt, then the bank is paid.",
    command: "pnpm demo:agent",
    links: [
      tx("x402 payment", "329809ac2fb75eee77406248c8548efb83f852c593c0a570b9691f87dc137514"),
      tx("Receipt", "0ab0c6d85eceafe4b029f2a50b065c88477c5de2fb91bcab48ab502f39be2456"),
      id("Nomba transfer", "API-TRANSFER-613BB-b0e70ce8-5e45-4d25-956a-c6a428aa83bc"),
    ],
  },
  {
    key: "api",
    title: "A developer's payout with an API key",
    body: "Quote, payout, deposit to the payout's own muxed address, on-chain receipt and bank transfer. A second payout to a refusing bank account comes back as USDC to the refund wallet.",
    command: "pnpm smoke:payouts",
    links: [
      tx("Deposit", "0d60425c7d5528dad968b28cee35416d538423bd5ebf97ea2bbbeb986e400368"),
      tx("Receipt", "2738431ecd54c996f0ef73f09373b934cd0634b40cf2ae0fab8ea38753d7dcb2"),
      id("Nomba transfer", "API-TRANSFER-613BB-9e76a69d-40b7-48aa-acfd-251f33c4ec34"),
      tx("Refund after the bank refused", "36d59c29e95df546b3a7b964c98184dad67a282721161c3cfc494fc6ec53b1a1"),
    ],
  },
  {
    key: "treasury",
    title: "A treasury with a spending limit on chain",
    body: "An OpenZeppelin smart account holds the treasury. An API key may sign only run_payroll, so a bare USDC transfer it signs is refused by the account itself; the owner's passkey pays within the daily limit, is refused over it, and raises it.",
    command: "pnpm smoke:treasury-account",
    links: [
      tx("Account deployed", "3de26b867ac21b6aaa1eed3b2d604db80c356133a35aec04f4f4e21aa3ddc8e4"),
      tx("API key added", "b3cf2809dd01d3be827afbbb5309299dbee56352868a151a5a28084f6f98f7f6"),
      tx("Owner pays within the limit", "07eaa6e58746b499bd151bdac6717b3d830714baabb09d12fc3aae029234163e"),
      tx("Owner raises the limit", "0bff3b0bbb2485e72baa0435669f552dfde8274fd7aede28a968c49025395a01"),
      tx("Owner pays again", "57b4fb75d9b2b1ea8e7066cd0a99c69eaf642b17036e31f0b9b79e5d80ff775f"),
    ],
  },
  {
    key: "pq",
    title: "A post-quantum treasury account (ML-DSA, Protocol 30)",
    body: "The same smart account, owned by an ML-DSA-65 key instead of a passkey. Every approval is checked on chain by Protocol 30's ML-DSA host function through PayLine's verifier contract; a different ML-DSA key signing as the owner is refused, and the spending limit still holds.",
    command: "pnpm smoke:ml-dsa-account",
    links: [
      tx("ML-DSA verifier deployed", "b955903cf2fb7fc9c75765d4cf4bf08dd8d0a0c030136e0df22158d5258e0884"),
      tx("Account deployed", "96127392d58e0645a72644a4c617c0098faf8988ec259e585d64adc02104101c"),
      tx("Owner pays (ML-DSA signature)", "5f19b79699692255f8c1a4c88e5484056c14367fe55996a07b3f95c5b46f1166"),
      tx("Owner raises the limit", "415e2363833d0e6817ead55340682501cf7c7823b3d448b62d77b0f80de2b30c"),
      tx("Owner pays again", "65e7a16e4095f7f90602307533cb7b1f9ecb4cbcbde9c69e275e3fc6c7d787ea"),
    ],
  },
  {
    key: "zk",
    title: "A private receipt, proved with zero knowledge",
    body: "A paid receipt is committed to the contract's tree. The API proves its rate band, CBN date, gap, fee and naira band without naming the payout, payee or bank, and the contract verifies the proof.",
    command: "pnpm smoke:private-receipt",
    links: [
      tx("Receipt", "67c8ec02d9751e10d8db84b5cd5fb6c702160624e51ba9e865bcaf3307ff8f78"),
      tx("Committed to the tree", "fecd03b767675ea482da5cbd33a18ecf241ed07bb11f0b29daf5b78649b8dba3"),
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
    attempt: "A leaked API key sends the treasury's USDC somewhere, or past the daily limit",
    refusedBy: "smart account",
    how: "The account's own __check_auth lets an API key sign only run_payroll (a bare transfer is refused with PayrollOnly, #4105), and the spending-limit policy caps that payroll per day, so the chain refuses whatever our server does.",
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
 * Payout(1014)'s Nomba transfer, sent through Reclaim's attestor and checked
 * on chain by payline_bank_proof.
 */
export const BANK_PROOF = {
  contractId: "CAX2GBGRDXNQWYV4F5S745KMHKX6THADAIIQHOYMVUEJJIOHPMFTWJ2U",
  deployTx: "6ae4de23ce7090212b3b50ca31bb6c31e04ef6c45ab5e6542deaf9ddaec1b915",
  payoutId: 1014n,
  transferRef: "pl-po-1014",
  recordTx: "3feec414aee9bddb449968b6305baaf92035485e1885dcd50f7d770b0281cf0a",
  proveTx: "0e4084c4b9e4c12f4abc4e4b2e3b74973cbb2160fa966c1354f220a5e54e92ba",
  attestor: "0x244897572368eadf65bfbc5aec98d8e5443a9072",
} as const;

/** The proof and claim from the private-receipt run, for the live verify_receipt_proof check. */
export const PRIVATE_RECEIPT = {
  contractId: REGISTRY.contractId,
  proof: {
    a: "1d851e2f1a05ba093307c14c56ae1ed341062187edd9dbd5f522520fc8c823fd0626caeb8f1ccdb34ff9bf14756abea774504406f621efe40670e01963eefe6b",
    b: "153c0c900c99c174951767e8b81d324a2f910b87da66dd8609acfb4f27e011ac05b17241db6e44428437b29b0e85ad5178358f9e287049d2ea4fff42d606386a25763a0a7eeb1bc1f3e20f87fcfb3deb0196f2921a5c083b222af612f15ff47d22d7810f90b4ef727507f016c44629eaae47f954aee23d1a2f1dd5e5dd20cf2f",
    c: "0995670f2e57cc10607e6e53633ee6ab212780fc936e3be8bf6660c9068ba3c02bf6c7567c8b82ea622d3aa47ec0c504d34295ff587e7bf03959d717d0cc6196",
  },
  claim: {
    root: "0x04df036813c64f4140f93ffdceac16bdbe0ce24246ae943ab047e66365ac0f60",
    rate_min: "13790000000",
    rate_max: "13900000000",
    reference_date: 20261221,
    max_gap_bps: 125,
    max_fee_usdc: "1000000",
    ngn_min: "100000",
    ngn_max: "200000",
    context: "0x00b6c10aa79eb0a49849630e7c10d90672ea07877e5960dc8879beae1203d7fb",
    receipt_tag: "0x0f51e83b54b02a08c7343f470ade14bcb9f34e52cf1caaec89f74a62c78fd815",
  },
} as const;

export type ReceiptClaim = { -readonly [K in keyof typeof PRIVATE_RECEIPT.claim]: (typeof PRIVATE_RECEIPT.claim)[K] extends number ? number : string };
