// Builds the private-receipt circuit and its Groth16 keys, and writes the
// verification key into the contract.
//
//   pnpm -F @payline/zk trusted-setup              testnet only: one contribution
//   pnpm -F @payline/zk trusted-setup init         ceremony step 1 (coordinator)
//   pnpm -F @payline/zk trusted-setup contribute <in.zkey> <out.zkey> [name]
//                                                  ceremony step 2, once per contributor
//   pnpm -F @payline/zk trusted-setup beacon <in.zkey> <out.zkey> <beacon hex> [iterations exp]
//                                                  ceremony step 3 (coordinator)
//   pnpm -F @payline/zk trusted-setup finalize <final.zkey>
//                                                  ceremony step 4: verify and install
//
// Phase 1 is the public Perpetual Powers of Tau (PSE, 80 contributions,
// 2^14), checked against a pinned SHA-256. Phase 2 is this circuit's own:
// the key is safe if at least one phase-2 contributor threw their randomness
// away. Each contribution's randomness is 64 bytes from the OS's random source,
// generated in this process and handed to snarkjs on stdin (snarkjs mixes in
// its own random bytes too). It is never on the command line, in the shell
// history, in a file or in the log. The beacon is public on purpose: a value
// nobody could know in advance (for example a future drand round or block
// hash), announced before the last contribution, so the coordinator can't
// choose the final key. See PRIVATE_RECEIPTS.md, "Trusted setup".
//
// A new key needs a new contract deployment (finalize rewrites
// contracts/payline_registry/src/zk_vk.rs), and `pnpm -F @payline/zk fixture`
// to remake the contract tests' proof.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { verificationKeyRust, type SnarkjsVerificationKey } from "../src/encode.js";

const PKG = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = resolve(PKG, "../..");
const BUILD = resolve(PKG, "build");
const CEREMONY = resolve(BUILD, "ceremony");
const ARTIFACTS = resolve(PKG, "artifacts");
const PTAU_URL = "https://pse-trusted-setup-ppot.s3.eu-central-1.amazonaws.com/pot28_0080/ppot_0080_14.ptau";
const PTAU_SHA256 = "3ca1149e9349b22b0ee0649399cfb787677129b7b1189d1899fc0d615d9583db";
const PTAU = resolve(BUILD, "ppot_0080_14.ptau");
const R1CS = resolve(BUILD, "payline_receipt.r1cs");
const CLI = resolve(PKG, "node_modules/snarkjs/build/cli.cjs");

const snarkjs = (...args: string[]) => execFileSync(process.execPath, [CLI, ...args], { stdio: "inherit", cwd: ROOT });
const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

/** One phase-2 contribution. The randomness goes to snarkjs's entropy prompt on stdin, never on argv. */
function contribute(input: string, output: string, name: string): void {
  if (!existsSync(input)) throw new Error(`${input} does not exist`);
  if (existsSync(output)) throw new Error(`${output} already exists; refusing to overwrite it`);
  const entropy = randomBytes(64).toString("hex");
  execFileSync(process.execPath, [CLI, "zkey", "contribute", input, output, `--name=${name}`], {
    input: `${entropy}\n`,
    stdio: ["pipe", "inherit", "inherit"],
    cwd: ROOT,
  });
  console.log(`contribution written to ${output} (sha256 ${sha256(output)}); publish this hash and keep nothing else`);
}

/** Compiles the circuit and checks the Powers of Tau file. */
async function compile(): Promise<void> {
  mkdirSync(BUILD, { recursive: true });
  // circom2 runs as WASI and only sees the working directory, so paths are relative to the repo root.
  const circomlib = resolve(PKG, "node_modules/circomlib");
  execFileSync(resolve(PKG, "node_modules/.bin/circom2"), [
    "circuits/payline_receipt.circom", "--O2", "--r1cs", "--wasm", "--sym",
    "-l", dirname(execFileSync("readlink", ["-f", circomlib]).toString().trim()).replace(ROOT + "/", ""),
    "-o", BUILD.replace(ROOT + "/", ""),
  ], { stdio: "inherit", cwd: ROOT });

  if (!existsSync(PTAU)) {
    console.log(`downloading ${PTAU_URL}`);
    const res = await fetch(PTAU_URL);
    if (!res.ok) throw new Error(`Powers of Tau download failed: ${res.status}`);
    writeFileSync(PTAU, Buffer.from(await res.arrayBuffer()));
  }
  if (sha256(PTAU) !== PTAU_SHA256) throw new Error("the Powers of Tau file's SHA-256 does not match; refusing to use it");
}

/** Phase 2 start: the circuit-specific key before any contribution. */
async function init(): Promise<void> {
  await compile();
  mkdirSync(CEREMONY, { recursive: true });
  const zkey0 = resolve(CEREMONY, "payline_receipt_0000.zkey");
  if (existsSync(zkey0)) throw new Error(`${zkey0} already exists; a ceremony starts once`);
  snarkjs("groth16", "setup", R1CS, PTAU, zkey0);
  console.log(`ceremony started: ${zkey0} (sha256 ${sha256(zkey0)}). Send it to the first contributor.`);
}

/** Verifies the final key against the circuit and phase 1, then installs it. */
function finalize(zkey: string): void {
  if (!existsSync(R1CS) || !existsSync(PTAU)) {
    throw new Error("run `init` (or the testnet setup) first: the circuit and the Powers of Tau file are needed to verify");
  }
  // zkey verify lists every contribution; keep its output as the public transcript.
  const transcript = execFileSync(process.execPath, [CLI, "zkey", "verify", R1CS, PTAU, zkey], { cwd: ROOT, encoding: "utf8" });
  process.stdout.write(transcript);
  if (!transcript.includes("ZKey Ok!")) throw new Error("snarkjs did not verify the key");
  mkdirSync(ARTIFACTS, { recursive: true });
  const installed = resolve(ARTIFACTS, "payline_receipt.zkey");
  const vkPath = resolve(ARTIFACTS, "verification_key.json");
  if (resolve(zkey) !== installed) copyFileSync(zkey, installed);
  snarkjs("zkey", "export", "verificationkey", installed, vkPath);
  copyFileSync(resolve(BUILD, "payline_receipt_js/payline_receipt.wasm"), resolve(ARTIFACTS, "payline_receipt.wasm"));
  writeFileSync(resolve(ARTIFACTS, "setup-transcript.txt"), transcript);

  const vk = JSON.parse(readFileSync(vkPath, "utf8")) as SnarkjsVerificationKey;
  const note = `Generated by pnpm -F @payline/zk trusted-setup from circuits/payline_receipt.circom (zkey sha256 ${sha256(installed)}).`;
  writeFileSync(resolve(ROOT, "contracts/payline_registry/src/zk_vk.rs"), verificationKeyRust(vk, note));
  console.log("wrote artifacts/ and contracts/payline_registry/src/zk_vk.rs; redeploy the contract to use the new key");
}

async function main(argv: readonly string[]): Promise<void> {
  const [command, ...args] = argv;
  switch (command) {
    case undefined: {
      // Testnet only: one contribution, by whoever runs this.
      console.warn("single-contribution setup: fine for testnet, not for real use (see PRIVATE_RECEIPTS.md)");
      await compile();
      mkdirSync(CEREMONY, { recursive: true });
      const stamp = Date.now();
      const zkey0 = resolve(CEREMONY, `payline_receipt_dev_${stamp}_0.zkey`);
      const zkey1 = resolve(CEREMONY, `payline_receipt_dev_${stamp}_1.zkey`);
      snarkjs("groth16", "setup", R1CS, PTAU, zkey0);
      contribute(zkey0, zkey1, "payline phase 2 (testnet, single contribution)");
      finalize(zkey1);
      return;
    }
    case "init":
      await init();
      return;
    case "contribute": {
      const [input, output, name] = args;
      if (!input || !output) throw new Error("usage: contribute <in.zkey> <out.zkey> [name]");
      contribute(resolve(input), resolve(output), name ?? "payline phase 2 contributor");
      return;
    }
    case "beacon": {
      const [input, output, beacon, exp] = args;
      if (!input || !output || !beacon || !/^[0-9a-fA-F]{64}$/.test(beacon)) {
        throw new Error("usage: beacon <in.zkey> <out.zkey> <32-byte beacon hex> [iterations exponent, default 10]");
      }
      if (existsSync(output)) throw new Error(`${output} already exists; refusing to overwrite it`);
      const iterations = exp ?? "10";
      if (!/^[0-9]{1,2}$/.test(iterations)) throw new Error("the iterations exponent must be a small whole number");
      snarkjs("zkey", "beacon", resolve(input), resolve(output), beacon, iterations, "--name=payline phase 2 beacon");
      return;
    }
    case "finalize": {
      const [zkey] = args;
      if (!zkey) throw new Error("usage: finalize <final.zkey>");
      finalize(resolve(zkey));
      return;
    }
    default:
      throw new Error(`unknown command ${command}; see the comment at the top of packages/zk/scripts/setup.ts`);
  }
}

await main(process.argv.slice(2));
