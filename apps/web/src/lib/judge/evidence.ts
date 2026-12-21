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

/** The payline_registry contract on testnet, deployed 18 Dec 2026. */
export const REGISTRY = {
  contractId: "CBLE4GXVGME2EKJHBLEFOWE2WRYNBG7VZ5KXM2RYVS5OCK6B6XFQ23BT",
  deployTx: "e7b361742bda272f1bed463bc489c54c70f15825dba6d086ff3053978c1ce6d3",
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

/** Each flow ran end to end on testnet on 18 Dec 2026. */
export const FLOWS: readonly Flow[] = [
  {
    key: "payroll",
    title: "Payroll through the API",
    body: "The employer invites a payee, the payee picks their own split and bank, one run_payroll call pays the USDC leg and writes the receipt, then the anchor sends the naira leg to the bank.",
    command: "pnpm smoke:payroll",
    links: [
      tx("Invite", "b43d637acbd1630c11e9d51a58ac7d00cf4418d96c443fc0653b1f21be6d74fc"),
      tx("Payee accepts", "bb809879d938ba6bc4f25d2d26e458bf4a19fc7e6f359b370f6977d9e2660bca"),
      tx("run_payroll", "df8fd09f55b826527b28e1ef88fc20b0965c84740752e8adbcfab3c0f029741d"),
      id("Nomba transfer", "API-TRANSFER-613BB-2f019bb6-0422-4903-836a-a3c5ad333457"),
    ],
  },
  {
    key: "agent",
    title: "An AI agent pays a bank over x402",
    body: "The agent asks for a payout, gets 402 Payment Required with the exact USDC, signs, retries, and the x402.org facilitator settles. The contract writes the receipt, then the bank is paid.",
    command: "pnpm demo:agent",
    links: [
      tx("x402 payment", "43c56769fc8e244de9d67783db6d7fb07ae585921204ef3441f20e1505c4947f"),
      tx("Receipt", "60c5d059ee7533abc80ea66b19265a87ca1facbebf8f5cd6c6317150b18b4705"),
      id("Nomba transfer", "API-TRANSFER-613BB-ef67ae5c-f2de-4c7c-824f-a15621087f1a"),
    ],
  },
  {
    key: "api",
    title: "A developer's payout with an API key",
    body: "Quote, payout, deposit to the payout's own muxed address, on-chain receipt and bank transfer. A second payout to a refusing bank account comes back as USDC to the refund wallet.",
    command: "pnpm smoke:payouts",
    links: [
      tx("Deposit", "9384e85bd2f9a35e16e2325549bb15994a262053e67e9b2cc32c1d74afe0e361"),
      tx("Receipt", "44a7e7df4393c95d42f11be94bf75127c860b8f5d50c0f27644ff31b2a4938bb"),
      id("Nomba transfer", "API-TRANSFER-613BB-9d7b2aea-2d92-43e7-93b1-f9ea49d1c169"),
      tx("Refund after the bank refused", "7798c90f783611551db28eb76c0179868320927de6fdf10dd8443102a5e9a3ac"),
    ],
  },
  {
    key: "treasury",
    title: "A treasury with a spending limit on chain",
    body: "An OpenZeppelin smart account holds the treasury. An API key can sign for it only within a daily limit; over the limit the account itself refuses, until the owner raises it.",
    command: "pnpm smoke:treasury-account",
    links: [
      tx("Account deployed", "6a520c6228a72fdadfdf6e9af4db98a23710d79c4fa896b314048097505c5a2b"),
      tx("Key pays within the limit", "ad2acc756aa998bbd81e2897ae645bafa089a10c6f0d84c9ceb60c2263a43a53"),
      tx("Owner raises the limit", "43f1c6ac5a2966efdf1fa2247645432d19fe251b3c99256ad7fbac25ecedce97"),
      tx("Key pays again", "1fe826ede51599c650b90adcd5a085613357204eb0194d7160b209c91b7031da"),
    ],
  },
  {
    key: "zk",
    title: "A private receipt, proved with zero knowledge",
    body: "A paid receipt is committed to the contract's tree. The API proves its rate band, CBN date, gap, fee and naira band without naming the payout, payee or bank, and the contract verifies the proof.",
    command: "pnpm smoke:private-receipt",
    links: [
      tx("Receipt", "8d670c3cf11dd614b9520b3f86a07efa30ce4873fe529580ef5b8222109e5638"),
      tx("Committed to the tree", "96d4d4ff431fbb0e1cc832cf9967d0bd27f4e8cd5c17285d005c900dc4ee4e4a"),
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
  /** "live": the page can run the check now. "run": shown live by the command, on 18 Dec. */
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

/** The proof and claim from the private-receipt run, for the live verify_receipt_proof check. */
export const PRIVATE_RECEIPT = {
  contractId: REGISTRY.contractId,
  proof: {
    a: "0edf7a9cf9dc1016c73d5d2f329b97df311f5d4a4aa865a4fb10dd5be387fbd02c17decd5122b02aa32cd80624f34374cf1d8189785f3a44b4f0788bde9fe992",
    b: "28d90ddae9bc54f389c9a52fd3a66594d2bd6099f60f4e78903e7d44dd76e49c095929c8315a0a58728aee440aa90ad1e956e14f852079d3db916bc575149a191de1f85ee8e8fa93f83d55b909cad53083b0ca4a07062e006edd4e69e6c778fa0da5f12ce8237ea91c77b8c1fd954d4933895c29963d8b1cf3e522d0bcde667a",
    c: "035e093570fed9e5b797a17978e7be216924ee6c2665b12492ffc23117dbbcfe18e4f4d64e06e4aa0e3d197f48e9e03e936a5378c0a7b48cfa826c68e731811c",
  },
  claim: {
    root: "0x166114c258c8b7ce36c734d4f7a019d9966167deca6e2e278892408e9c282bc3",
    rate_min: "13770000000",
    rate_max: "13880000000",
    reference_date: 20261218,
    max_gap_bps: 125,
    max_fee_usdc: "1000000",
    ngn_min: "100000",
    ngn_max: "200000",
    context: "0x00fd181ba4d2dde4cac51afcff6bed6989ef461878d5b6708cb4c4aa82bd3e6c",
    receipt_tag: "0x22b7f3d6d58a34f701e6bc85d040b413c939a5a41336a7926cc3baaa17025f8d",
  },
} as const;

export type ReceiptClaim = { -readonly [K in keyof typeof PRIVATE_RECEIPT.claim]: (typeof PRIVATE_RECEIPT.claim)[K] extends number ? number : string };
