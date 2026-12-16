import { Asset, Keypair, Networks, StrKey } from "@stellar/stellar-sdk";
import { decodeFunctionData, toFunctionSelector } from "viem";
import { describe, expect, it } from "vitest";
import {
  DEPOSIT_FOR_BURN_WITH_HOOK_ABI,
  ERC20_APPROVE_ABI,
  FINALITY,
  InboundMismatch,
  IrisClient,
  IrisUnavailable,
  SOURCES,
  STELLAR_TESTNET,
  attestationState,
  buildEvmBurnIntent,
  buildForwarderHookData,
  checkInbound,
  contractStrkeyToBytes32,
  decodeBurnMessageV2,
  encodeBurnMessageV2,
  evmAddressToBytes32,
  hexToBytes,
  intentIdFromPayload,
  mintAndForwardArgs,
  parseForwarderHookData,
  paylinePayload,
  type BurnMessageV2,
} from "../src/index.js";

const TREASURY = Keypair.random().publicKey();
const INTENT = "fi_01JF6Z3K8M4RABCDEFGHJKMNPQ";
const FORWARDER = contractStrkeyToBytes32(STELLAR_TESTNET.cctpForwarder);

function burnMessage(over: Partial<BurnMessageV2> = {}, body: Partial<BurnMessageV2["body"]> = {}): BurnMessageV2 {
  return {
    version: 1,
    sourceDomain: 6,
    destinationDomain: 27,
    nonce: `0x${"ab".repeat(32)}`,
    sender: evmAddressToBytes32(SOURCES.base_sepolia.tokenMessengerV2),
    recipient: contractStrkeyToBytes32(STELLAR_TESTNET.tokenMessengerMinter),
    destinationCaller: FORWARDER,
    minFinalityThreshold: 2000,
    finalityThresholdExecuted: 2000,
    ...over,
    body: {
      version: 1,
      burnToken: evmAddressToBytes32(SOURCES.base_sepolia.usdc),
      mintRecipient: FORWARDER,
      amount: 25_000_000n,
      messageSender: evmAddressToBytes32("0x1111111111111111111111111111111111111111"),
      maxFee: 500n,
      feeExecuted: 0n,
      expirationBlock: 0n,
      hookData: buildForwarderHookData(TREASURY, paylinePayload(INTENT)),
      ...body,
    },
  };
}

const expectation = {
  intentId: INTENT,
  sourceDomain: 6,
  burnToken: SOURCES.base_sepolia.usdc,
  amount: 25_000_000n,
  maxFee: 500n,
  forwarder: STELLAR_TESTNET.cctpForwarder,
  treasury: TREASURY,
};

describe("Circle values", () => {
  it("names Circle's Stellar testnet USDC contract for the same issuer PayLine's treasury holds", () => {
    expect(new Asset("USDC", "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5").contractId(Networks.TESTNET)).toBe(STELLAR_TESTNET.usdcContract);
  });
  it("uses valid Stellar contract addresses", () => {
    for (const c of [STELLAR_TESTNET.cctpForwarder, STELLAR_TESTNET.messageTransmitter, STELLAR_TESTNET.tokenMessengerMinter]) expect(StrKey.isValidContract(c)).toBe(true);
  });
});

describe("forwarder hook data", () => {
  it("follows Circle's layout: 24 zero bytes, version 0, length, strkey, then PayLine's payload", () => {
    const hook = Buffer.from(buildForwarderHookData(TREASURY, paylinePayload(INTENT)));
    expect(hook.subarray(0, 24).equals(Buffer.alloc(24))).toBe(true);
    expect(hook.readUInt32BE(24)).toBe(0);
    expect(hook.readUInt32BE(28)).toBe(56);
    expect(hook.subarray(32, 88).toString("utf8")).toBe(TREASURY);
    expect(hook.subarray(88).toString("utf8")).toBe(`payline:${INTENT}`);
  });
  it("reads back what it wrote", () => {
    const parsed = parseForwarderHookData(buildForwarderHookData(TREASURY, paylinePayload(INTENT)));
    expect(parsed.forwardRecipient).toBe(TREASURY);
    expect(intentIdFromPayload(parsed.payload)).toBe(INTENT);
  });
  it("refuses a hook that is not the forwarder's", () => {
    const bad = Buffer.from(buildForwarderHookData(TREASURY));
    bad[3] = 1;
    expect(() => parseForwarderHookData(bad)).toThrow(/magic/);
    expect(() => buildForwarderHookData("not-an-address")).toThrow();
    expect(() => parseForwarderHookData(new Uint8Array(10))).toThrow();
  });
  it("turns a contract strkey into its 32 raw bytes", () => {
    expect(StrKey.encodeContract(Buffer.from(hexToBytes(FORWARDER)))).toBe(STELLAR_TESTNET.cctpForwarder);
    expect(() => contractStrkeyToBytes32(TREASURY)).toThrow();
  });
});

describe("EVM burn intent", () => {
  const intent = buildEvmBurnIntent({ sourceChain: "base_sepolia", intentId: INTENT, amount: 25_000_000n, maxFee: 500n, treasury: TREASURY });

  it("approves TokenMessengerV2 for exactly the amount", () => {
    const [approve] = intent.calls;
    expect(approve.to).toBe(SOURCES.base_sepolia.usdc);
    expect(approve.chainId).toBe(84532);
    const decoded = decodeFunctionData({ abi: ERC20_APPROVE_ABI, data: approve.data });
    expect(decoded.args).toEqual([SOURCES.base_sepolia.tokenMessengerV2, 25_000_000n]);
  });

  it("calls depositForBurnWithHook to Stellar with the forwarder as mintRecipient and destinationCaller", () => {
    const [, burn] = intent.calls;
    expect(burn.to).toBe(SOURCES.base_sepolia.tokenMessengerV2);
    expect(burn.data.slice(0, 10)).toBe(toFunctionSelector("depositForBurnWithHook(uint256,uint32,bytes32,address,bytes32,uint256,uint32,bytes)"));
    const { args } = decodeFunctionData({ abi: DEPOSIT_FOR_BURN_WITH_HOOK_ABI, data: burn.data });
    const [amount, domain, mintRecipient, burnToken, destinationCaller, maxFee, finality, hookData] = args;
    expect(amount).toBe(25_000_000n);
    expect(domain).toBe(27);
    expect(mintRecipient).toBe(FORWARDER);
    expect(destinationCaller).toBe(FORWARDER);
    expect(burnToken).toBe(SOURCES.base_sepolia.usdc);
    expect(maxFee).toBe(500n);
    expect(finality).toBe(FINALITY.standard);
    expect(parseForwarderHookData(hexToBytes(hookData)).forwardRecipient).toBe(TREASURY);
  });

  it("uses Ethereum Sepolia's USDC and domain 0 there", () => {
    const eth = buildEvmBurnIntent({ sourceChain: "ethereum_sepolia", intentId: INTENT, amount: 1_000_000n, maxFee: 0n, treasury: TREASURY });
    expect(eth.sourceDomain).toBe(0);
    expect(eth.calls[0].to).toBe(SOURCES.ethereum_sepolia.usdc);
    expect(eth.calls[1].chainId).toBe(11155111);
  });

  it("refuses a zero amount, a fee at or over the amount and more than Circle's per-burn limit", () => {
    const base = { sourceChain: "base_sepolia", intentId: INTENT, treasury: TREASURY } as const;
    expect(() => buildEvmBurnIntent({ ...base, amount: 0n, maxFee: 0n })).toThrow();
    expect(() => buildEvmBurnIntent({ ...base, amount: 500n, maxFee: 500n })).toThrow();
    expect(() => buildEvmBurnIntent({ ...base, amount: 10_000_000_000_001n, maxFee: 0n })).toThrow();
  });
});

describe("CCTP V2 message", () => {
  it("decodes what it encodes", () => {
    const m = burnMessage({}, { feeExecuted: 7n });
    const decoded = decodeBurnMessageV2(encodeBurnMessageV2(m));
    expect(decoded).toEqual(m);
  });

  it("puts fields at the technical guide's offsets", () => {
    const bytes = Buffer.from(hexToBytes(encodeBurnMessageV2(burnMessage())));
    expect(bytes.readUInt32BE(8)).toBe(27);
    expect(`0x${bytes.subarray(108, 140).toString("hex")}`).toBe(FORWARDER);
    expect(`0x${bytes.subarray(148 + 36, 148 + 68).toString("hex")}`).toBe(FORWARDER);
    expect(BigInt(`0x${bytes.subarray(148 + 68, 148 + 100).toString("hex")}`)).toBe(25_000_000n);
  });

  it("accepts the intent's own burn and scales the mint to 7 decimals", () => {
    const checked = checkInbound(decodeBurnMessageV2(encodeBurnMessageV2(burnMessage({}, { feeExecuted: 300n }))), expectation);
    expect(checked.mintUnits7).toBe((25_000_000n - 300n) * 10n);
    expect(checked.nonce).toBe(`0x${"ab".repeat(32)}`);
  });

  it.each([
    ["destination_domain", burnMessage({ destinationDomain: 6 })],
    ["source_domain", burnMessage({ sourceDomain: 0 })],
    ["destination_caller", burnMessage({ destinationCaller: `0x${"00".repeat(32)}` })],
    ["mint_recipient", burnMessage({}, { mintRecipient: contractStrkeyToBytes32(STELLAR_TESTNET.messageTransmitter) })],
    ["burn_token", burnMessage({}, { burnToken: evmAddressToBytes32(SOURCES.ethereum_sepolia.usdc) })],
    ["amount", burnMessage({}, { amount: 24_000_000n })],
    ["fee", burnMessage({}, { feeExecuted: 501n })],
    ["forward_recipient", burnMessage({}, { hookData: buildForwarderHookData(Keypair.random().publicKey(), paylinePayload(INTENT)) })],
    ["intent", burnMessage({}, { hookData: buildForwarderHookData(TREASURY, paylinePayload("fi_other")) })],
    ["hook_data", burnMessage({}, { hookData: new Uint8Array(5) })],
  ])("refuses a message with the wrong %s", (field, m) => {
    try {
      checkInbound(m, expectation);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(InboundMismatch);
      expect((error as InboundMismatch).field).toBe(field);
    }
  });

  it("passes message and attestation to mint_and_forward as Soroban bytes", () => {
    const [m, a] = mintAndForwardArgs("0x0102", "0xff");
    const raw = (v: typeof m) => (v.type === "scvBytes" ? Array.from(v.bytes.value) : null);
    expect(raw(m)).toEqual([1, 2]);
    expect(raw(a)).toEqual([255]);
  });
});

describe("attestation status", () => {
  it("maps Iris answers", () => {
    expect(attestationState(undefined)).toEqual({ state: "not_found" });
    expect(attestationState([{ status: "pending_confirmations", message: "0x", attestation: "PENDING" }])).toEqual({ state: "pending", detail: "pending_confirmations" });
    expect(attestationState([{ status: "complete", message: "0x01", attestation: "0x02" }])).toEqual({ state: "complete", message: "0x01", attestation: "0x02" });
    expect(attestationState([{ status: "complete", message: "0x", attestation: "PENDING" }])).toEqual({ state: "pending", detail: "complete" });
    expect(attestationState([
      { status: "complete", message: "0x01", attestation: "0x02" },
      { status: "complete", message: "0x03", attestation: "0x04" },
    ])).toEqual({ state: "ambiguous", count: 2 });
  });

  it("asks the sandbox host by source domain and transaction hash", async () => {
    const seen: string[] = [];
    const client = new IrisClient({
      fetch: (async (input: string | URL | Request) => {
        seen.push(String(input));
        return new Response(JSON.stringify({ messages: [{ status: "complete", message: "0xaa", attestation: "0xbb" }] }), { status: 200 });
      }) as typeof fetch,
    });
    expect(await client.messages(6, "0xabc")).toEqual({ state: "complete", message: "0xaa", attestation: "0xbb" });
    expect(seen).toEqual(["https://iris-api-sandbox.circle.com/v2/messages/6?transactionHash=0xabc"]);
  });

  it("treats 404 as not indexed yet and other errors as unavailable", async () => {
    const answer = (status: number) => new IrisClient({ fetch: (async () => new Response("{}", { status })) as typeof fetch });
    expect(await answer(404).messages(6, "0x1")).toEqual({ state: "not_found" });
    await expect(answer(429).messages(6, "0x1")).rejects.toBeInstanceOf(IrisUnavailable);
  });
});
