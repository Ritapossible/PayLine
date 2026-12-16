import { CctpFormatError, contractStrkeyToBytes32, evmAddressToBytes32, hexToBytes, readBytes32, readUint256, readUint32 } from "./bytes.js";
import { DOMAIN, STELLAR_SCALE } from "./constants.js";
import { intentIdFromPayload, parseForwarderHookData, type ForwarderHook } from "./hook.js";

/**
 * CCTP V2 message and BurnMessage V2 body, laid out as in Circle's technical guide
 * (https://developers.circle.com/cctp/references/technical-guide).
 *
 * Header: version u32 @0, sourceDomain u32 @4, destinationDomain u32 @8,
 * nonce bytes32 @12, sender bytes32 @44, recipient bytes32 @76,
 * destinationCaller bytes32 @108, minFinalityThreshold u32 @140,
 * finalityThresholdExecuted u32 @144, messageBody @148.
 *
 * Burn body: version u32 @0, burnToken bytes32 @4, mintRecipient bytes32 @36,
 * amount u256 @68, messageSender bytes32 @100, maxFee u256 @132,
 * feeExecuted u256 @164, expirationBlock u256 @196, hookData @228.
 */
export interface BurnMessageV2 {
  readonly version: number;
  readonly sourceDomain: number;
  readonly destinationDomain: number;
  readonly nonce: `0x${string}`;
  readonly sender: `0x${string}`;
  readonly recipient: `0x${string}`;
  readonly destinationCaller: `0x${string}`;
  readonly minFinalityThreshold: number;
  readonly finalityThresholdExecuted: number;
  readonly body: {
    readonly version: number;
    readonly burnToken: `0x${string}`;
    readonly mintRecipient: `0x${string}`;
    /** 6-decimal units. */
    readonly amount: bigint;
    readonly messageSender: `0x${string}`;
    readonly maxFee: bigint;
    readonly feeExecuted: bigint;
    readonly expirationBlock: bigint;
    readonly hookData: Uint8Array;
  };
}

const HEADER_BODY = 148;
const BURN_HOOK = 228;

export function decodeBurnMessageV2(message: string | Uint8Array): BurnMessageV2 {
  const m = typeof message === "string" ? hexToBytes(message) : message;
  if (m.length < HEADER_BODY + BURN_HOOK) throw new CctpFormatError("message is too short for a CCTP V2 burn message");
  const b = m.subarray(HEADER_BODY);
  return {
    version: readUint32(m, 0),
    sourceDomain: readUint32(m, 4),
    destinationDomain: readUint32(m, 8),
    nonce: readBytes32(m, 12),
    sender: readBytes32(m, 44),
    recipient: readBytes32(m, 76),
    destinationCaller: readBytes32(m, 108),
    minFinalityThreshold: readUint32(m, 140),
    finalityThresholdExecuted: readUint32(m, 144),
    body: {
      version: readUint32(b, 0),
      burnToken: readBytes32(b, 4),
      mintRecipient: readBytes32(b, 36),
      amount: readUint256(b, 68),
      messageSender: readBytes32(b, 100),
      maxFee: readUint256(b, 132),
      feeExecuted: readUint256(b, 164),
      expirationBlock: readUint256(b, 196),
      hookData: Uint8Array.from(b.subarray(BURN_HOOK)),
    },
  };
}

/** What PayLine expects an inbound burn for one funding intent to say. */
export interface InboundExpectation {
  readonly intentId: string;
  readonly sourceDomain: number;
  /** The source chain's USDC, an EVM address. */
  readonly burnToken: string;
  /** 6-decimal units the employer agreed to burn. */
  readonly amount: bigint;
  readonly maxFee: bigint;
  /** Circle's CctpForwarder on Stellar. */
  readonly forwarder: string;
  /** The PayLine treasury, a Stellar G address with a USDC trustline. */
  readonly treasury: string;
}

export interface CheckedInbound {
  readonly nonce: `0x${string}`;
  readonly hook: ForwarderHook;
  readonly amount: bigint;
  readonly feeExecuted: bigint;
  /** USDC the treasury receives on Stellar, in 7-decimal units: (amount - fee) x 10. */
  readonly mintUnits7: bigint;
}

export class InboundMismatch extends Error {
  override readonly name = "InboundMismatch";
  constructor(readonly field: string, message: string) {
    super(message);
  }
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Checks an attested message against the intent before PayLine relays it.
 * Anything that would send the USDC somewhere other than the treasury, or
 * credit it to another intent, is refused.
 */
export function checkInbound(message: BurnMessageV2, want: InboundExpectation): CheckedInbound {
  const forwarder = contractStrkeyToBytes32(want.forwarder);
  const fail = (field: string, text: string): never => {
    throw new InboundMismatch(field, text);
  };
  if (message.destinationDomain !== DOMAIN.stellar) fail("destination_domain", `message goes to domain ${message.destinationDomain}, not Stellar (27)`);
  if (message.sourceDomain !== want.sourceDomain) fail("source_domain", `message comes from domain ${message.sourceDomain}, not ${want.sourceDomain}`);
  if (!same(message.destinationCaller, forwarder)) fail("destination_caller", "destinationCaller is not Circle's CctpForwarder");
  if (!same(message.body.mintRecipient, forwarder)) fail("mint_recipient", "mintRecipient is not Circle's CctpForwarder");
  if (!same(message.body.burnToken, evmAddressToBytes32(want.burnToken))) fail("burn_token", "burnToken is not the source chain's USDC");
  if (message.body.amount !== want.amount) fail("amount", `message burns ${message.body.amount} units, the intent says ${want.amount}`);
  if (message.body.feeExecuted > want.maxFee || message.body.feeExecuted >= message.body.amount) fail("fee", `fee executed ${message.body.feeExecuted} is over the intent's max fee ${want.maxFee}`);
  let hook: ForwarderHook;
  try {
    hook = parseForwarderHookData(message.body.hookData);
  } catch (error) {
    return fail("hook_data", error instanceof Error ? error.message : String(error));
  }
  if (hook.version !== 0) fail("hook_data", `hook version ${hook.version} is not 0`);
  if (hook.forwardRecipient !== want.treasury) fail("forward_recipient", "hook data does not forward to the PayLine treasury");
  if (intentIdFromPayload(hook.payload) !== want.intentId) fail("intent", "hook data names another funding intent");
  return {
    nonce: message.nonce,
    hook,
    amount: message.body.amount,
    feeExecuted: message.body.feeExecuted,
    mintUnits7: (message.body.amount - message.body.feeExecuted) * STELLAR_SCALE,
  };
}

/** Builds a CCTP V2 burn message. Used by tests and the mocked smoke path; real messages come from Circle. */
export function encodeBurnMessageV2(m: BurnMessageV2): `0x${string}` {
  const u32 = (n: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n);
    return b;
  };
  const b32 = (hex: string) => {
    const b = Buffer.from(hexToBytes(hex));
    if (b.length !== 32) throw new CctpFormatError("expected 32 bytes");
    return b;
  };
  const u256 = (n: bigint) => b32(`0x${n.toString(16).padStart(64, "0")}`);
  const body = Buffer.concat([
    u32(m.body.version),
    b32(m.body.burnToken),
    b32(m.body.mintRecipient),
    u256(m.body.amount),
    b32(m.body.messageSender),
    u256(m.body.maxFee),
    u256(m.body.feeExecuted),
    u256(m.body.expirationBlock),
    Buffer.from(m.body.hookData),
  ]);
  const header = Buffer.concat([
    u32(m.version),
    u32(m.sourceDomain),
    u32(m.destinationDomain),
    b32(m.nonce),
    b32(m.sender),
    b32(m.recipient),
    b32(m.destinationCaller),
    u32(m.minFinalityThreshold),
    u32(m.finalityThresholdExecuted),
  ]);
  return `0x${Buffer.concat([header, body]).toString("hex")}`;
}
