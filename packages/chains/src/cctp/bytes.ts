import { StrKey } from "@stellar/stellar-sdk";

export class CctpFormatError extends Error {
  override readonly name = "CctpFormatError";
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) throw new CctpFormatError("not a hex string");
  return Uint8Array.from(Buffer.from(clean, "hex"));
}

export function bytesToHex(bytes: Uint8Array): `0x${string}` {
  return `0x${Buffer.from(bytes).toString("hex")}`;
}

/** A Stellar contract address (C...) as the 32 bytes CCTP puts in mintRecipient and destinationCaller. */
export function contractStrkeyToBytes32(strkey: string): `0x${string}` {
  if (!StrKey.isValidContract(strkey)) throw new CctpFormatError(`${strkey} is not a Stellar contract address`);
  return bytesToHex(StrKey.decodeContract(strkey));
}

/** A 20-byte EVM address left-padded to bytes32, as CCTP writes burnToken and messageSender. */
export function evmAddressToBytes32(address: string): `0x${string}` {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new CctpFormatError(`${address} is not an EVM address`);
  return `0x${"0".repeat(24)}${address.slice(2).toLowerCase()}`;
}

export function readUint32(bytes: Uint8Array, offset: number): number {
  if (offset + 4 > bytes.length) throw new CctpFormatError("message is too short");
  return Buffer.from(bytes.subarray(offset, offset + 4)).readUInt32BE(0);
}

export function readBytes32(bytes: Uint8Array, offset: number): `0x${string}` {
  if (offset + 32 > bytes.length) throw new CctpFormatError("message is too short");
  return bytesToHex(bytes.subarray(offset, offset + 32));
}

export function readUint256(bytes: Uint8Array, offset: number): bigint {
  return BigInt(readBytes32(bytes, offset));
}
