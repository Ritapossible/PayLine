/**
 * pnpm judge (apps/web/src/lib/judge/cli.ts): checks PayLine live on Stellar testnet from your own machine.
 *
 * No keys, no accounts, no .env. A brand-new testnet wallet (funded by
 * friendbot) signs in to the live anchor, asks the live API for a payout,
 * and tries to cheat the live contracts. Every on-chain check is a Soroban
 * simulation with auth enforced: nothing is signed for anyone else, and
 * nothing is paid.
 */
import { Account, Address, BASE_FEE, Contract, Keypair, Networks, Operation, rpc, scValToNative, TransactionBuilder, WebAuth, xdr } from "@stellar/stellar-sdk";
import { HOSTED_REGISTRY_ID, BANK_PROOF, REGISTRY, txUrl } from "./evidence";
import { checkOnChain, RPC_URL, TAMPER_TEXT, type Tamper } from "./zk-check";
import { checkReserves } from "./reserves";
import { checkBankProof, payoutSource } from "./bank-proof";
import { checkAgentCap } from "./agent-cap";

const API = "https://api.payline.r3ta.xyz";
const ANCHOR = "https://anchor.payline.r3ta.xyz";
const MCP = "https://mcp.payline.r3ta.xyz/mcp";
const HORIZON = "https://horizon-testnet.stellar.org";

const server = new rpc.Server(RPC_URL);
const me = Keypair.random();
let passed = 0;
let failed = 0;

const green = (s: string) => `\x1b[32m${s}\x1b[0m`;
const red = (s: string) => `\x1b[31m${s}\x1b[0m`;

async function check(name: string, run: () => Promise<string>): Promise<void> {
  try {
    const detail = await run();
    passed++;
    console.log(`${green("PASS")}  ${name}  ${detail}`);
  } catch (error) {
    failed++;
    console.log(`${red("FAIL")}  ${name}  ${error instanceof Error ? error.message : String(error)}`);
  }
}

function must(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- live JSON from several services, checked field by field
type Json = any;

async function json(url: string, init?: RequestInit): Promise<{ status: number; body: Json; headers: Headers }> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
  const text = await res.text();
  let body: Json = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body, headers: res.headers };
}

/**
 * Tries a call as the new wallet, signed by the new wallet (the transaction's
 * source), with auth enforced. Returns the contract's refusal, or null if it
 * would have accepted.
 */
async function tryAsStranger(contractId: string, fn: string, ...args: xdr.ScVal[]): Promise<string | null> {
  const invocation = new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({ contractAddress: new Address(contractId).toScAddress(), functionName: fn, args }),
    ),
    subInvocations: [],
  });
  const ours = new xdr.SorobanAuthorizationEntry({ credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), rootInvocation: invocation });
  const source = await server.getAccount(me.publicKey());
  const tx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.invokeContractFunction({ contract: contractId, function: fn, args, auth: [ours] }))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx, undefined, "enforce");
  return rpc.Api.isSimulationError(sim) ? sim.error : null;
}

async function read(contractId: string, fn: string, ...args: xdr.ScVal[]): Promise<unknown> {
  const tx = new TransactionBuilder(new Account(REGISTRY.treasury, "0"), { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(new Contract(contractId).call(fn, ...args))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim) || !sim.result) return null;
  return scValToNative(sim.result.retval);
}

const authRefused = (error: string | null) => error !== null && /Error\(Auth/.test(error);
const short = (s: string) => `${s.slice(0, 8)}…`;

async function main(): Promise<void> {
  console.log(`PayLine, live on Stellar testnet. Your new wallet: ${me.publicKey()}\n`);

  let toml = "";
  await check("SEP-1 stellar.toml lists the anchor's services", async () => {
    const r = await fetch(`${ANCHOR}/.well-known/stellar.toml`, { signal: AbortSignal.timeout(30_000) });
    toml = await r.text();
    for (const k of ["WEB_AUTH_ENDPOINT", "TRANSFER_SERVER_SEP0024", "DIRECT_PAYMENT_SERVER", "ANCHOR_QUOTE_SERVER", "SIGNING_KEY"]) must(toml.includes(k), `${k} missing`);
    return "SEP-10, 24, 31, 38";
  });
  const tomlValue = (k: string) => toml.match(new RegExp(`^${k}\\s*=\\s*"([^"]+)"`, "m"))?.[1] ?? "";

  await check("friendbot funds a brand-new wallet", async () => {
    const r = await fetch(`https://friendbot.stellar.org?addr=${me.publicKey()}`, { signal: AbortSignal.timeout(60_000) });
    must(r.ok, `friendbot answered ${r.status}`);
    return short(me.publicKey());
  });

  let token = "";
  await check("SEP-10 challenge signed, session token issued", async () => {
    const auth = tomlValue("WEB_AUTH_ENDPOINT");
    const c = await json(`${auth}?account=${me.publicKey()}`);
    must(c.status === 200 && c.body.transaction, `challenge answered ${c.status}`);
    const { tx } = WebAuth.readChallengeTx(c.body.transaction, tomlValue("SIGNING_KEY"), Networks.TESTNET, new URL(ANCHOR).host, new URL(ANCHOR).host);
    tx.sign(me);
    const t = await json(auth, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ transaction: tx.toXDR() }) });
    must(t.status === 200 && t.body.token, `token answered ${t.status}`);
    token = t.body.token;
    return "signed by the anchor's SIGNING_KEY";
  });

  await check("SEP-38 live naira price for USDC", async () => {
    const q = await json(`${tomlValue("ANCHOR_QUOTE_SERVER")}/prices?sell_asset=stellar:USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5&sell_amount=10`);
    must(q.status === 200 && Array.isArray(q.body.buy_assets) && q.body.buy_assets.length, `prices answered ${q.status}`);
    const ngn = q.body.buy_assets.find((a: Json) => String(a.asset).includes("NGN")) ?? q.body.buy_assets[0];
    // SEP-38 prices are what one unit of the bought asset costs in USDC.
    return `1 USDC = ₦${(1 / Number(ngn.price)).toFixed(2)}`;
  });

  await check("SEP-24 interactive cash-out opened with your token", async () => {
    const w = await json(`${tomlValue("TRANSFER_SERVER_SEP0024")}/transactions/withdraw/interactive`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ asset_code: "USDC", account: me.publicKey() }),
    });
    must(w.status === 200 && w.body.type === "interactive_customer_info_needed" && w.body.url, `withdraw answered ${w.status}`);
    return `transaction ${short(w.body.id)}`;
  });

  await check("the API refuses a request with no key", async () => {
    const r = await json(`${API}/v1/payouts`);
    must(r.status === 401, `expected 401, got ${r.status}`);
    return "401 unauthorized";
  });

  await check("x402: an agent's payout request gets 402 Payment Required", async () => {
    const r = await json(`${API}/v1/x402/payouts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ amount_ngn: "1500.00", bank_code: "058", account_number: "0123456789", reference: `judge-${Date.now().toString(36)}`, refund_to: me.publicKey() }),
    });
    must(r.status === 402, `expected 402, got ${r.status}`);
    const req = JSON.parse(Buffer.from(r.headers.get("payment-required") ?? "", "base64").toString());
    const a = req.accepts?.[0];
    must(a?.network === "stellar:testnet" && a.amount, "no Stellar payment terms");
    return `pay ${(Number(a.amount) / 1e7).toFixed(7)} USDC to ${short(a.payTo)} for ₦1,500`;
  });

  await check("attack refused: an agent asks ₦0.01 over its cap", async () => {
    const r = await checkAgentCap(API);
    must(r.state === "refused", `API answered ${r.status} ${r.code ?? ""}`);
    return `${r.status} ${r.code}, refused in code before any quote`;
  });

  // A real, accepted payee on the hosted payroll contract.
  let payeeId = 0;
  let owner = "";
  for (let id = 1; id <= 20 && !payeeId; id++) {
    const p = (await read(HOSTED_REGISTRY_ID, "payee", xdr.ScVal.scvU32(id))) as { owner?: string; accepted?: boolean; active?: boolean } | null;
    if (p?.accepted && p.active && p.owner) {
      payeeId = id;
      owner = String(p.owner);
    }
  }

  await check("attack refused: a stranger redirects someone's pay to their own wallet", async () => {
    must(payeeId, "no accepted payee found to try");
    const dest = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("bank_ref"), val: xdr.ScVal.scvBytes(Buffer.alloc(32, 7)) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("naira_bps"), val: xdr.ScVal.scvU32(0) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("usdc_wallet"), val: new Address(me.publicKey()).toScVal() }),
    ]);
    const error = await tryAsStranger(HOSTED_REGISTRY_ID, "set_destination", xdr.ScVal.scvU32(payeeId), dest);
    must(authRefused(error), error ? `refused for another reason: ${error.slice(0, 120)}` : "the contract accepted our signature");
    return `payee #${payeeId}: needs its owner ${short(owner)}, our signature refused`;
  });

  await check("attack refused: a stranger marks a naira payout as paid at the bank", async () => {
    const cfg = (await read(HOSTED_REGISTRY_ID, "config")) as { settler?: string } | null;
    must(cfg?.settler, "could not read the contract's settler");
    // The settler's signature is checked before the receipt is even read.
    const error = await tryAsStranger(HOSTED_REGISTRY_ID, "mark_bank_paid", payoutSource(1n), xdr.ScVal.scvString("fake-bank-ref"));
    must(authRefused(error), error ? `refused for another reason: ${error.slice(0, 120)}` : "the contract accepted our signature");
    return `needs the settler ${short(String(cfg.settler))}, our signature refused`;
  });

  await check("private receipt: the ZK proof verifies on chain", async () => {
    const r = await checkOnChain("none");
    must(r.verified, "the contract refused the honest proof");
    return `verify_receipt_proof = true on ${short(r.contractId)}`;
  });

  for (const tamper of ["ngn_min", "rate_max", "context"] as Tamper[]) {
    await check(`forged proof refused: ${TAMPER_TEXT[tamper].toLowerCase()}`, async () => {
      const r = await checkOnChain(tamper);
      must(!r.verified, "the contract accepted a forged proof");
      return "verify_receipt_proof = false";
    });
  }

  await check("zkTLS bank proof: Nomba's answer, signed by Reclaim's attestor, matches the receipt", async () => {
    const r = await checkBankProof();
    must(r.amountsMatch && r.code === "00", `proof ₦${r.provedNgn} vs receipt ₦${r.receiptNgn}, code ${r.code}`);
    must(r.attestor.toLowerCase() === BANK_PROOF.attestor, `unknown attestor ${r.attestor}`);
    const tx = await json(`${HORIZON}/transactions/${BANK_PROOF.proveTx}`);
    must(tx.status === 200 && tx.body.successful === true, "the proving transaction isn't on chain");
    return `₦${r.provedNgn}, checked on chain in ${txUrl(BANK_PROOF.proveTx)}`;
  });

  await check("proof of reserves: the anchor holds what it owes", async () => {
    const r = await checkReserves();
    must(r.covered, `holds ${r.heldUsdc} USDC, owes ${r.owedUsdc}`);
    return `holds ${r.heldUsdc} USDC, owes ${r.owedUsdc}; ${r.oracle.available ? `oracle ₦${Number(r.oracle.rate).toFixed(2)}` : "oracle unavailable"}`;
  });

  await check("MCP server: an AI assistant can connect and list its tools", async () => {
    const h = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    const init = await fetch(MCP, { method: "POST", headers: h, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "payline-judge", version: "1" } } }), signal: AbortSignal.timeout(30_000) });
    must(init.ok, `initialize answered ${init.status}`);
    const session = init.headers.get("mcp-session-id");
    await init.text();
    const list = await fetch(MCP, { method: "POST", headers: { ...h, ...(session ? { "mcp-session-id": session } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }), signal: AbortSignal.timeout(30_000) });
    const text = await list.text();
    const body = JSON.parse(text.startsWith("{") ? text : (text.match(/^data: (.*)$/m)?.[1] ?? "{}"));
    const tools = body.result?.tools ?? [];
    must(tools.length > 0, "no tools listed");
    return `${tools.length} tools: ${tools.map((t: Json) => t.name).slice(0, 4).join(", ")}…`;
  });

  console.log(`\n${failed ? red(`${failed} failed, `) : ""}${passed}/${passed + failed} checks passed`);
  console.log("Run a real payroll yourself: https://payline.r3ta.xyz/demo#payroll");
  process.exitCode = failed ? 1 : 0;
}

await main();
