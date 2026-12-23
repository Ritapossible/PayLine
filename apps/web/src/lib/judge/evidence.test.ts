import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ATTACKS, BANK_PROOF, FLOWS, PRIVATE_RECEIPT, REGISTRY } from "./evidence";

// deploy/testnet.json is what the live smoke runs wrote; this page must show the same.
const deploy = JSON.parse(readFileSync(fileURLToPath(new URL("../../../../../deploy/testnet.json", import.meta.url)), "utf8"));

const fullOf = (key: string, prefix: string) => FLOWS.find((f) => f.key === key)?.links.find((l) => l.href.endsWith(prefix) || l.short === prefix);

describe("judge evidence matches deploy/testnet.json", () => {
  it("names the deployed contract and treasury", () => {
    expect(REGISTRY.contractId).toBe(deploy.registry.contractId);
    expect(REGISTRY.deployTx).toBe(deploy.registry.deployTx);
    expect(REGISTRY.treasury).toBe(deploy.registry.roles.treasury);
  });

  it("links every transaction in full", () => {
    const checks: [string, string][] = [
      ["payroll", deploy.payroll.inviteTx],
      ["payroll", deploy.payroll.acceptTx],
      ["payroll", deploy.payroll.runTxs[0]],
      ["agent", deploy.agent.x402Tx],
      ["agent", deploy.agent.receiptTx],
      ["api", deploy.api.paid.depositTx],
      ["api", deploy.api.paid.receiptTx],
      ["api", deploy.api.refused.refundTx],
      ["treasury", deploy.treasurySmoke.deploy],
      ["treasury", deploy.treasurySmoke.addApiKey],
      ["treasury", deploy.treasurySmoke.ownerPays],
      ["treasury", deploy.treasurySmoke.raiseLimit],
      ["treasury", deploy.treasurySmoke.ownerPaysAgain],
      ["pq", deploy.treasuryKit.mlDsaVerifierDeployTx],
      ["pq", deploy.mlDsaSmoke.deploy],
      ["pq", deploy.mlDsaSmoke.ownerPays],
      ["pq", deploy.mlDsaSmoke.raiseLimit],
      ["pq", deploy.mlDsaSmoke.ownerPaysAgain],
      ["zk", deploy.privateReceipt.receiptTx],
      ["zk", deploy.privateReceipt.commitTx],
      ["cctp", deploy.cctpFunding.burnTx],
      ["cctp", deploy.cctpFunding.stellarReceiveTx],
    ];
    for (const [key, full] of checks) {
      expect(full, `${key}: deploy/testnet.json is missing a value`).toBeTruthy();
      expect(fullOf(key, full), `${key}: ${full} must be linked in full`).toBeDefined();
    }
  });

  it("shows the bank transfer ids the runs saved", () => {
    expect(fullOf("payroll", deploy.payroll.bankTransferId)).toBeDefined();
    expect(fullOf("agent", deploy.agent.bankTransferId)).toBeDefined();
    expect(fullOf("api", deploy.api.paid.bankTransferId)).toBeDefined();
  });

  it("carries the private receipt's proof and claim unchanged", () => {
    expect(BANK_PROOF.contractId).toBe(deploy.bankProof.contractId);
    expect(BANK_PROOF.deployTx).toBe(deploy.bankProof.deployTx);
    expect(BANK_PROOF.attestor).toBe(deploy.bankProof.attestors[0]);
    const paid = deploy.anchor.paid;
    expect(BANK_PROOF.transferRef).toBe(paid.transferRef);
    expect(BANK_PROOF.transferRef).toBe(`pl-po-${BANK_PROOF.payoutId}`);
    expect(BANK_PROOF.recordTx).toBe(paid.recordTx);
    expect(BANK_PROOF.proveTx).toBe(paid.bankProof.tx);
    expect(PRIVATE_RECEIPT.contractId).toBe(deploy.privateReceipt.contractId);
    expect(PRIVATE_RECEIPT.proof).toEqual(deploy.privateReceipt.proof);
    expect(PRIVATE_RECEIPT.claim).toEqual(deploy.privateReceipt.claim);
  });

  it("lists five refused attacks, each with a command to rerun it", () => {
    expect(ATTACKS).toHaveLength(5);
    for (const a of ATTACKS) expect(a.command).toMatch(/^pnpm /);
  });
});

describe("verifiable registries", () => {
  it("names the dev registry and the hosted one in deploy/hosted.json", async () => {
    const { readFileSync } = await import("node:fs");
    const { HOSTED_REGISTRY_ID, PREVIOUS_HOSTED_REGISTRY_ID, REGISTRY, VERIFIABLE_REGISTRIES } = await import("./evidence");
    const hosted = JSON.parse(readFileSync(new URL("../../../../../deploy/hosted.json", import.meta.url), "utf8")) as { registry: { contractId: string } };
    expect(HOSTED_REGISTRY_ID).toBe(hosted.registry.contractId);
    expect([...VERIFIABLE_REGISTRIES].sort()).toEqual([HOSTED_REGISTRY_ID, PREVIOUS_HOSTED_REGISTRY_ID, REGISTRY.contractId].sort());
  });
});
