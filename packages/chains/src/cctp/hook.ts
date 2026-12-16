import { StrKey } from "@stellar/stellar-sdk";
import { CctpFormatError } from "./bytes.js";

/**
 * Hook data for Circle's CctpForwarder on Stellar
 * (https://developers.circle.com/cctp/references/stellar):
 *
 *   0-23     bytes24  magic, Circle-reserved, all zero
 *   24-27    uint32   version, 0
 *   28-31    uint32   L, length of forwardRecipient in bytes
 *   32..     bytes    forwardRecipient as a strkey (UTF-8)
 *   32+L..   bytes    optional integrator payload
 *
 * PayLine puts "payline:<intent id>" in the integrator payload, so an attested
 * message names the funding intent it belongs to and cannot be credited to
 * another one.
 */
const HEADER = 32;
export const PAYLINE_PAYLOAD_PREFIX = "payline:";

export interface ForwarderHook {
  readonly version: number;
  readonly forwardRecipient: string;
  readonly payload: Uint8Array;
}

function isStellarRecipient(strkey: string): boolean {
  return StrKey.isValidEd25519PublicKey(strkey) || StrKey.isValidContract(strkey) || StrKey.isValidMed25519PublicKey(strkey);
}

export function buildForwarderHookData(forwardRecipient: string, payload: Uint8Array = new Uint8Array()): Uint8Array {
  if (!isStellarRecipient(forwardRecipient)) throw new CctpFormatError(`${forwardRecipient} is not a Stellar G, C or M address`);
  const recipient = Buffer.from(forwardRecipient, "utf8");
  const hook = Buffer.alloc(HEADER + recipient.length + payload.length);
  hook.writeUInt32BE(0, 24); // hook version 0
  hook.writeUInt32BE(recipient.length, 28);
  recipient.copy(hook, HEADER);
  Buffer.from(payload).copy(hook, HEADER + recipient.length);
  return Uint8Array.from(hook);
}

export function parseForwarderHookData(hook: Uint8Array): ForwarderHook {
  if (hook.length < HEADER) throw new CctpFormatError("hook data is shorter than its 32-byte header");
  const buf = Buffer.from(hook);
  if (!buf.subarray(0, 24).equals(Buffer.alloc(24))) throw new CctpFormatError("hook data magic is not all zero");
  const version = buf.readUInt32BE(24);
  const length = buf.readUInt32BE(28);
  if (HEADER + length > buf.length) throw new CctpFormatError("hook data recipient runs past its end");
  const forwardRecipient = buf.subarray(HEADER, HEADER + length).toString("utf8");
  if (!isStellarRecipient(forwardRecipient)) throw new CctpFormatError("hook data recipient is not a Stellar address");
  return { version, forwardRecipient, payload: Uint8Array.from(buf.subarray(HEADER + length)) };
}

export function paylinePayload(intentId: string): Uint8Array {
  return Uint8Array.from(Buffer.from(`${PAYLINE_PAYLOAD_PREFIX}${intentId}`, "utf8"));
}

/** The intent id in a PayLine payload, or null when the payload is not PayLine's. */
export function intentIdFromPayload(payload: Uint8Array): string | null {
  const text = Buffer.from(payload).toString("utf8");
  return text.startsWith(PAYLINE_PAYLOAD_PREFIX) ? text.slice(PAYLINE_PAYLOAD_PREFIX.length) : null;
}
