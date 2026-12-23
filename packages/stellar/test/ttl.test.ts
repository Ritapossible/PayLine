import { Keypair, Networks, StrKey, rpc, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { instanceKey, persistentKey, renewStorage, variant } from "../src/ttl.js";

const CONTRACT = "CCSVKSGEU2JJBP5NLHEW2WGCIUMTO7CFLPG5FBXXSJPBHMQEJE4BVYHJ";

describe("storage keys", () => {
  it("encodes a contract instance key the way the network (and scripts/monitor.ts) does", () => {
    const int = (n: number) => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b; };
    const expected = Buffer.concat([int(6), int(1), StrKey.decodeContract(CONTRACT), int(20), int(1)]).toString("base64");
    expect(instanceKey(CONTRACT).toXDR("base64")).toBe(expected);
  });

  it("encodes a contracttype enum variant as [Symbol, ...fields]", () => {
    const v = variant("Payee", xdr.ScVal.scvU32(3));
    expect(v.toXDR("base64")).toBe(xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Payee"), xdr.ScVal.scvU32(3)]).toXDR("base64"));
  });
});

/** A fake RPC: entries live until the ledgers given; nothing can be restored or sent. */
function fakeServer(liveUntil: Map<string, number>, latest = 1_000_000) {
  const sent: string[] = [];
  const server = {
    getLatestLedger: async () => ({ sequence: latest }),
    getLedgerEntries: async (...keys: xdr.LedgerKey[]) => ({
      entries: keys.flatMap((k) => {
        const until = liveUntil.get(k.toXDR("base64"));
        return until === undefined ? [] : [{ key: k, liveUntilLedgerSeq: until }];
      }),
    }),
    getAccount: async () => { throw new Error("no transaction expected"); },
    sendTransaction: async () => { throw new Error("no transaction expected"); },
  };
  return { server: server as unknown as rpc.Server, sent };
}

describe("renewStorage", () => {
  const a = persistentKey(CONTRACT, variant("Payee", xdr.ScVal.scvU32(1)));
  const b = persistentKey(CONTRACT, variant("Destination", xdr.ScVal.scvU32(1)));
  const never = persistentKey(CONTRACT, variant("Payee", xdr.ScVal.scvU32(99)));

  it("leaves entries with plenty of life alone and sends nothing", async () => {
    const { server } = fakeServer(new Map([[a.toXDR("base64"), 1_100_000], [b.toXDR("base64"), 1_090_000]]));
    const r = await renewStorage({ server, signer: Keypair.random(), networkPassphrase: Networks.TESTNET, keys: [a, b, a], renewBelow: 50_000 });
    expect(r).toMatchObject({ checked: 2, renewed: 0, restored: 0, absent: 0, transactions: [], lowestLedgersLeft: 90_000 });
  });

  it("counts a key that is neither live nor restorable as absent, without failing the run", async () => {
    const { server } = fakeServer(new Map([[a.toXDR("base64"), 1_100_000]]));
    const logs: string[] = [];
    const r = await renewStorage({ server, signer: Keypair.random(), networkPassphrase: Networks.TESTNET, keys: [a, never], log: (m) => logs.push(m) });
    expect(r).toMatchObject({ checked: 2, renewed: 0, restored: 0, absent: 1 });
    expect(logs.join()).toContain("not in the archive");
  });

  it("tries to renew an entry running low", async () => {
    const { server } = fakeServer(new Map([[a.toXDR("base64"), 1_010_000]]));
    await expect(renewStorage({ server, signer: Keypair.random(), networkPassphrase: Networks.TESTNET, keys: [a], renewBelow: 50_000 })).rejects.toThrow("no transaction expected");
  });
});
