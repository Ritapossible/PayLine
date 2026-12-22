import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

/**
 * Which deployment the scripts work on. Unset: the development one (`.env`,
 * `deploy/testnet.json`). `PAYLINE_ENV=hosted`: the hosted demo's own keys and
 * contracts (`.env.hosted`, `deploy/hosted.json`), so a script never mixes the two.
 */
export function paylineEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  const name = env["PAYLINE_ENV"]?.trim();
  if (!name) return null;
  if (!/^[a-z][a-z0-9-]{0,30}$/.test(name) || name === "example" || name === "testnet") {
    throw new Error(`PAYLINE_ENV must be a short lowercase name such as hosted (not ${JSON.stringify(name)})`);
  }
  return name;
}

const ENV_NAME = paylineEnv();
/** The secrets file: `.env`, or `.env.<PAYLINE_ENV>`. Never committed. */
export const ENV_FILE = resolve(ROOT, ENV_NAME ? `.env.${ENV_NAME}` : ".env");
/** Public facts about the deployment (never secrets): `deploy/testnet.json`, or `deploy/<PAYLINE_ENV>.json`. */
export const DEPLOY_FILE = resolve(ROOT, `deploy/${ENV_NAME ?? "testnet"}.json`);

/** Public testnet facts (never secrets). Each script merges in only its own section. */
export type DeployFile = Record<string, unknown>;

export function readDeploy(): DeployFile {
  return existsSync(DEPLOY_FILE) ? (JSON.parse(readFileSync(DEPLOY_FILE, "utf8")) as DeployFile) : {};
}

export function mergeDeploy(patch: DeployFile): DeployFile {
  const next = { ...readDeploy(), ...patch };
  mkdirSync(dirname(DEPLOY_FILE), { recursive: true });
  writeFileSync(DEPLOY_FILE, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}
