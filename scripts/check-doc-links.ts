/**
 * Fails when a Markdown file links to a repository path that does not exist.
 *
 * Checks every relative link (`[text](path)` and `[text](path#section)`) in
 * the repository's Markdown files, so docs cannot point at a file that was
 * renamed or never written. Web links, mail links and in-page anchors are
 * skipped: they need the network or a Markdown renderer to check.
 *
 *   pnpm check:links
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SKIP_DIRS = new Set([".git", "node_modules", "target", ".next", "dist", "build", ".turbo"]);
const LINK = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
const FENCE = /^\s*(```|~~~)/;

function markdownFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...markdownFiles(path));
    else if (name.endsWith(".md")) out.push(path);
  }
  return out;
}

function isExternal(target: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("#") || target.startsWith("//");
}

const broken: string[] = [];
let checked = 0;
for (const file of markdownFiles(ROOT)) {
  let inFence = false;
  readFileSync(file, "utf8")
    .split("\n")
    .forEach((line, index) => {
      if (FENCE.test(line)) inFence = !inFence;
      if (inFence) return;
      for (const match of line.matchAll(LINK)) {
        const target = match[1];
        if (!target || isExternal(target)) continue;
        const path = decodeURIComponent(target.split("#")[0] ?? "");
        if (!path) continue;
        checked += 1;
        const absolute = path.startsWith("/") ? join(ROOT, path) : resolve(dirname(file), path);
        if (!existsSync(absolute)) broken.push(`${relative(ROOT, file)}:${index + 1}: ${target}`);
      }
    });
}

if (broken.length > 0) {
  console.error(`Broken links (${broken.length}):\n${broken.map((b) => `  ${b}`).join("\n")}`);
  process.exit(1);
}
console.log(`Checked ${checked} relative links in Markdown files: all resolve.`);
