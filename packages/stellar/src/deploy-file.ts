import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
export const DEPLOY_FILE = resolve(ROOT, "deploy/testnet.json");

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
