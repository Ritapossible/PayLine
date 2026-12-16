// The Groth16 prover, over snarkjs and the files `pnpm -F @payline/zk trusted-setup` writes.
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { groth16 } from "snarkjs";
import type { SnarkjsVerificationKey } from "./encode.js";
import type { CircuitInput, Prover } from "./prover.js";

/** artifacts/ next to this package's dist/ or src/. */
export const DEFAULT_ARTIFACTS = resolve(dirname(fileURLToPath(import.meta.url)), "../artifacts");

export class SnarkjsProver implements Prover {
  readonly #wasm: string;
  readonly #zkey: string;
  readonly #vk: SnarkjsVerificationKey;

  constructor(artifacts: string = DEFAULT_ARTIFACTS) {
    this.#wasm = resolve(artifacts, "payline_receipt.wasm");
    this.#zkey = resolve(artifacts, "payline_receipt.zkey");
    const vk = resolve(artifacts, "verification_key.json");
    for (const f of [this.#wasm, this.#zkey, vk]) if (!existsSync(f)) throw new Error(`missing circuit file ${f}; run pnpm -F @payline/zk trusted-setup`);
    this.#vk = JSON.parse(readFileSync(vk, "utf8")) as SnarkjsVerificationKey;
  }

  /** Proves, then checks the proof against the verification key before handing it out. */
  async prove(input: CircuitInput) {
    const { proof, publicSignals } = await groth16.fullProve(input, this.#wasm, this.#zkey, undefined, undefined, { singleThread: true });
    if (!(await groth16.verify(this.#vk, publicSignals, proof))) throw new Error("the prover made a proof that does not verify");
    return { proof, publicSignals };
  }

  get verificationKey(): SnarkjsVerificationKey {
    return this.#vk;
  }
}
