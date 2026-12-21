import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Account, Keypair, Networks, NotFoundError, Operation, TransactionBuilder, rpc, xdr, type Horizon, type Transaction } from "@stellar/stellar-sdk";
import { loadEnvFile } from "../src/config.js";
import { Chain, ChainBusy, ChainOpFailed, ChainRejected, horizonHistory, isTransportError, type TxHistory } from "../src/chain.js";
import { createDb, migrate, type Db } from "../src/db/index.js";

loadEnvFile(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."));
const url = process.env["TEST_DATABASE_URL"];
const signer = Keypair.random();
const T0 = Date.parse("2026-12-15T10:00:00Z");

/** A signed transaction whose time bounds end 60 s after `nowMs`. */
function signedTx(sequence: string, nowMs: number): Transaction {
  const tx = new TransactionBuilder(new Account(signer.publicKey(), sequence), {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
    timebounds: { minTime: 0, maxTime: Math.floor(nowMs / 1000) + 60 },
  })
    .addOperation(Operation.bumpSequence({ bumpTo: "1" }))
    .build();
  tx.sign(signer);
  return tx;
}

type Landed = "SUCCESS" | "FAILED" | "NOT_FOUND";

/** Just enough of rpc.Server to drive Chain.once. */
class FakeServer {
  landed = new Map<string, Landed>();
  sent: string[] = [];
  nextSend: { status: string; code?: string } = { status: "PENDING" };
  landOnSend: Landed = "SUCCESS";
  /** The source account's current sequence number, as RPC reports it. */
  sequence = "0";
  /** When RPC's latest ledger closed (ms). */
  latestClose = Number.MAX_SAFE_INTEGER;
  getLatestLedger() {
    return Promise.resolve({ sequence: 100 });
  }
  getLedgers() {
    return Promise.resolve({ ledgers: [{ sequence: 100, ledgerCloseTime: String(Math.floor(this.latestClose / 1000)) }] });
  }
  sendThrows: Error | undefined;

  getAccount(id: string) {
    return Promise.resolve(new Account(id, this.sequence));
  }

  getTransaction(hash: string) {
    return Promise.resolve({ status: this.landed.get(hash) ?? "NOT_FOUND" });
  }
  sendTransaction(tx: Transaction) {
    if (this.sendThrows) return Promise.reject(this.sendThrows);
    const hash = Buffer.from(tx.hash()).toString("hex");
    this.sent.push(hash);
    const reply = this.nextSend;
    if (reply.status === "ERROR") {
      return Promise.resolve({
        status: "ERROR",
        hash,
        errorResult: { result: { type: reply.code } } as unknown as xdr.TransactionResult,
      });
    }
    if (reply.status === "PENDING") this.landed.set(hash, this.landOnSend);
    return Promise.resolve({ status: reply.status, hash });
  }
  pollTransaction(hash: string) {
    return this.getTransaction(hash);
  }
}

describe.skipIf(!url)("Chain.once", () => {
  let db: Db;
  let server: FakeServer;
  let now = T0;
  let built = 0;
  let history: TxHistory | undefined;
  const chain = () =>
    new Chain({ db, server: server as unknown as rpc.Server, networkPassphrase: Networks.TESTNET, now: () => now, ...(history ? { history } : {}) });
  /** A history (Horizon) that knows `known`, and covers ledgers closed between `elder` and `latest`. */
  const fakeHistory = (known: Map<string, "success" | "failed">, latest: number, elder = T0 - 86_400_000): TxHistory => ({
    lookup: (hash) => Promise.resolve(known.get(hash) ?? "missing"),
    coverage: () => Promise.resolve({ latestClosedAt: new Date(latest), elderClosedAt: new Date(elder) }),
  });
  /** Stores a transaction as if it was sent before a crash; it can land until T0 + 60 s. */
  async function stored(subject: string, sequence: string): Promise<string> {
    const tx = signedTx(sequence, T0);
    const hash = Buffer.from(tx.hash()).toString("hex");
    await db.query(
      "insert into chain_ops (subject, kind, tx_hash, envelope_xdr, max_time, status, created_at) values ($1, 'refund', $2, $3, $4, 'prepared', $5)",
      [subject, hash, tx.toXDR(), new Date(T0 + 60_000), new Date(T0)],
    );
    return hash;
  }
  const prepare = () => {
    built++;
    return Promise.resolve(signedTx(String(built), now));
  };

  beforeAll(async () => {
    db = createDb(url ?? "");
    await db.query("drop schema public cascade; create schema public;");
    await migrate(db);
  });
  afterAll(async () => {
    await db.end();
  });
  beforeEach(async () => {
    server = new FakeServer();
    now = T0;
    built = 0;
    history = undefined;
    await db.query("truncate chain_ops");
  });

  it("stores the envelope before sending and returns the same hash on repeat calls", async () => {
    const first = await chain().once("po_1", "refund", prepare);
    const again = await chain().once("po_1", "refund", prepare);
    expect(again).toBe(first);
    expect(built).toBe(1);
    expect(server.sent).toEqual([first]);
    const { rows } = await db.query("select status from chain_ops where tx_hash = $1", [first]);
    expect(rows[0]).toEqual({ status: "succeeded" });
  });

  it("after a crash, finds the stored transaction on-chain instead of building another", async () => {
    const tx = signedTx("7", now);
    const hash = Buffer.from(tx.hash()).toString("hex");
    await db.query(
      "insert into chain_ops (subject, kind, tx_hash, envelope_xdr, max_time, status) values ('po_2', 'refund', $1, $2, $3, 'prepared')",
      [hash, tx.toXDR(), new Date(now + 60_000)],
    );
    server.landed.set(hash, "SUCCESS");
    expect(await chain().once("po_2", "refund", prepare)).toBe(hash);
    expect(built).toBe(0);
    expect(server.sent).toEqual([]);
  });

  it("resubmits the same bytes while the stored transaction can still land", async () => {
    const tx = signedTx("8", now);
    const hash = Buffer.from(tx.hash()).toString("hex");
    await db.query(
      "insert into chain_ops (subject, kind, tx_hash, envelope_xdr, max_time, status) values ('po_3', 'refund', $1, $2, $3, 'prepared')",
      [hash, tx.toXDR(), new Date(now + 60_000)],
    );
    expect(await chain().once("po_3", "refund", prepare)).toBe(hash);
    expect(server.sent).toEqual([hash]);
    expect(built).toBe(0);
  });

  it("builds a replacement only once the stored one has provably expired", async () => {
    const tx = signedTx("9", now);
    const hash = Buffer.from(tx.hash()).toString("hex");
    await db.query(
      "insert into chain_ops (subject, kind, tx_hash, envelope_xdr, max_time, status) values ('po_4', 'refund', $1, $2, $3, 'prepared')",
      [hash, tx.toXDR(), new Date(now + 60_000)],
    );
    now += 60_000 + 16_000;
    const replacement = await chain().once("po_4", "refund", prepare);
    expect(replacement).not.toBe(hash);
    expect(built).toBe(1);
    const { rows } = await db.query("select tx_hash, status from chain_ops where subject = 'po_4' order by id");
    expect(rows).toEqual([
      { tx_hash: hash, status: "dropped" },
      { tx_hash: replacement, status: "succeeded" },
    ]);
  });

  it("never rebuilds a resent payment that RPC refuses with txBadSeq while it could still have landed", async () => {
    const hash = await stored("po_b2a", "20");
    server.nextSend = { status: "ERROR", code: "txBadSeq" };
    server.sequence = "21"; // the sequence was used: maybe by this very transaction, with RPC lagging
    await expect(chain().once("po_b2a", "refund", prepare)).rejects.toBeInstanceOf(ChainBusy);
    expect(built).toBe(0);
    const { rows } = await db.query("select tx_hash, status from chain_ops where subject = 'po_b2a'");
    expect(rows).toEqual([{ tx_hash: hash, status: "prepared" }]);
  });

  it("does not trust an RPC node that has not caught up past the transaction's expiry", async () => {
    await stored("po_b2lag", "50");
    now = T0 + 60_000 + 16_000;
    server.sequence = "0"; // a lagging node still shows the old sequence
    server.latestClose = T0 + 30_000; // and its newest ledger is from before the transaction expired
    await expect(chain().once("po_b2lag", "refund", prepare)).rejects.toThrow(/has not reached the ledger/);
    expect(built).toBe(0);
    server.latestClose = now;
    await chain().once("po_b2lag", "refund", prepare); // caught up: the sequence proves it never ran
    expect(built).toBe(1);
  });

  it("finds an expired transaction RPC forgot in the full history instead of paying again", async () => {
    const hash = await stored("po_b2b", "30");
    now = T0 + 60_000 + 16_000;
    server.sequence = "31";
    history = fakeHistory(new Map([[hash, "success"]]), now);
    expect(await chain().once("po_b2b", "refund", prepare)).toBe(hash);
    expect(built).toBe(0);
    expect(server.sent).toEqual([]);
  });

  it("waits when the sequence was used and the history cannot yet rule the transaction out", async () => {
    const hash = await stored("po_b2c", "40");
    now = T0 + 60_000 + 16_000;
    server.sequence = "41";
    await expect(chain().once("po_b2c", "refund", prepare)).rejects.toThrow(/no history is configured/);
    history = fakeHistory(new Map(), T0 + 60_000); // Horizon has not ingested the ledger where it expired
    await expect(chain().once("po_b2c", "refund", prepare)).rejects.toBeInstanceOf(ChainBusy);
    history = fakeHistory(new Map(), now, T0 - 60_000); // history starts after the transaction was built
    await expect(chain().once("po_b2c", "refund", prepare)).rejects.toThrow(/does not reach back/);
    expect(built).toBe(0);
    history = fakeHistory(new Map(), now);
    const replacement = await chain().once("po_b2c", "refund", prepare);
    expect(replacement).not.toBe(hash);
    expect(built).toBe(1);
  });

  it("treats a network failure while sending as busy, and keeps the stored envelope", async () => {
    server.sendThrows = Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
    await expect(chain().once("po_b3a", "refund", prepare)).rejects.toBeInstanceOf(ChainBusy);
    const { rows } = await db.query("select status from chain_ops where subject = 'po_b3a'");
    expect(rows).toEqual([{ status: "prepared" }]);
  });

  it("drops a fresh transaction the network refused, and says whether to wait or count it", async () => {
    server.nextSend = { status: "ERROR", code: "txInsufficientFee" };
    await expect(chain().once("po_b3b", "refund", prepare)).rejects.toBeInstanceOf(ChainBusy);
    server.nextSend = { status: "ERROR", code: "txNoAccount" };
    await expect(chain().once("po_b3c", "refund", prepare)).rejects.toBeInstanceOf(ChainRejected);
    const { rows } = await db.query("select subject, status from chain_ops where subject in ('po_b3b', 'po_b3c') order by subject");
    expect(rows).toEqual([
      { subject: "po_b3b", status: "dropped" },
      { subject: "po_b3c", status: "dropped" },
    ]);
  });

  it("rebuilds after a bad sequence number, which can never land", async () => {
    server.nextSend = { status: "ERROR", code: "txBadSeq" };
    const pending = chain().once("po_5", "refund", async () => {
      if (built === 1) server.nextSend = { status: "PENDING" }; // the replacement goes through
      return prepare();
    });
    await expect(pending).resolves.toMatch(/^[0-9a-f]{64}$/);
    expect(built).toBe(2);
  });

  it("stops for a person when the transaction failed on-chain, and stays stopped", async () => {
    server.landOnSend = "FAILED";
    await expect(chain().once("po_6", "refund", prepare)).rejects.toBeInstanceOf(ChainOpFailed);
    await expect(chain().once("po_6", "refund", prepare)).rejects.toBeInstanceOf(ChainOpFailed);
    expect(built).toBe(1);
  });

  it("waits for the next tick when the network is busy", async () => {
    server.nextSend = { status: "TRY_AGAIN_LATER" };
    await expect(chain().once("po_7", "refund", prepare)).rejects.toBeInstanceOf(ChainBusy);
    const { rows } = await db.query("select status from chain_ops where subject = 'po_7'");
    expect(rows).toEqual([{ status: "prepared" }]);
  });
});

describe("horizonHistory", () => {
  it("looks transactions up and reads the range of ledgers Horizon holds", async () => {
    const horizon = {
      transactions: () => ({
        transaction: (hash: string) => ({
          call: () => (hash === "aa" ? Promise.resolve({ successful: true }) : hash === "bb" ? Promise.resolve({ successful: false }) : Promise.reject(new NotFoundError("nope", {}))),
        }),
      }),
      ledgers: () => ({ ledger: (n: number) => ({ call: () => Promise.resolve({ sequence: n, closed_at: "2025-01-01T00:00:00Z" }) }) }),
    } as unknown as Horizon.Server;
    const fetchMock = vi.fn(() =>
      Promise.resolve(new Response(JSON.stringify({ history_latest_ledger_closed_at: "2026-12-21T10:00:00Z", history_elder_ledger: 2 }), { status: 200 })),
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      const history = horizonHistory(horizon, "https://horizon.test/");
      expect(await history.lookup("aa")).toBe("success");
      expect(await history.lookup("bb")).toBe("failed");
      expect(await history.lookup("cc")).toBe("missing");
      expect(await history.coverage()).toEqual({ latestClosedAt: new Date("2026-12-21T10:00:00Z"), elderClosedAt: new Date("2025-01-01T00:00:00Z") });
      expect(fetchMock).toHaveBeenCalledWith("https://horizon.test/", expect.anything());
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("isTransportError", () => {
  it("knows network trouble from an answer", () => {
    expect(isTransportError(new TypeError("fetch failed"))).toBe(true);
    expect(isTransportError({ message: "Request failed", response: { status: 502 } })).toBe(true);
    expect(isTransportError({ message: "Too many", response: { status: 429 } })).toBe(true);
    expect(isTransportError(Object.assign(new Error("x"), { code: "ETIMEDOUT" }))).toBe(true);
    expect(isTransportError(new Error("wrapped", { cause: Object.assign(new Error("y"), { code: "ECONNREFUSED" }) }))).toBe(true);
    expect(isTransportError(new Error("Account not found: GABC"))).toBe(false);
    expect(isTransportError({ message: "bad request", response: { status: 400 } })).toBe(false);
  });
});

// Keep the enum names aligned with what Chain compares against.
describe("rpc status names", () => {
  it("match the SDK's enum", () => {
    expect(rpc.Api.GetTransactionStatus.SUCCESS).toBe("SUCCESS");
    expect(rpc.Api.GetTransactionStatus.FAILED).toBe("FAILED");
    expect(rpc.Api.GetTransactionStatus.NOT_FOUND).toBe("NOT_FOUND");
  });
});
