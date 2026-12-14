import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseEnv } from "node:util";

/**
 * Reads and updates a dotenv file without ever printing its values.
 * Writes keep existing lines and comments, and the file stays owner-only.
 */
export class EnvFile {
  private values: Record<string, string>;

  constructor(private readonly path: string) {
    this.values = existsSync(path) ? (parseEnv(readFileSync(path, "utf8")) as Record<string, string>) : {};
  }

  get(key: string): string | undefined {
    const value = this.values[key];
    return value === undefined || value === "" ? undefined : value;
  }

  require(key: string): string {
    const value = this.get(key);
    if (value === undefined) throw new Error(`${key} is not set in ${this.path}`);
    return value;
  }

  set(key: string, value: string): void {
    if (/[\r\n]/.test(value)) throw new Error(`${key} must be a single line`);
    const lines = existsSync(this.path) ? readFileSync(this.path, "utf8").split("\n") : [];
    const index = lines.findIndex((line) => line.startsWith(`${key}=`));
    const entry = `${key}=${value}`;
    if (index >= 0) lines[index] = entry;
    else lines.splice(lines.at(-1) === "" ? lines.length - 1 : lines.length, 0, entry);
    writeFileSync(this.path, lines.join("\n").replace(/\n?$/, "\n"), { mode: 0o600 });
    chmodSync(this.path, 0o600);
    this.values[key] = value;
  }
}
