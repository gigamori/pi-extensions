import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
// The mode prompts are maintained in the ai-agent-toolkit repo, which is checked
// out beside this one. Resolve that sibling location from this script's own path
// so the pair of checkouts can live anywhere; set ROLE_MODE_SRC_DIR to override
// when they are not siblings. An env var rather than a CLI argument; the documented
// invocation is `pnpm --filter @gigamori/pi-role-mode run sync-defaults`.
const SRC_DIR = (
  process.env.ROLE_MODE_SRC_DIR
    ? resolve(process.env.ROLE_MODE_SRC_DIR)
    : resolve(SCRIPT_DIR, "../../../../../ai-agent-toolkit/plugins/role-mode/prompts/modes")
).replace(/\\/g, "/");
const OUT_PATH = resolve(SCRIPT_DIR, "../src/default-modes.yaml");

const MODE_ORDER = [
  "ask",
  "discuss",
  "brainstorm",
  "organize",
  "explain",
  "survey",
  "plan",
  "execute",
  "debug",
  "review-process",
  "review-dev",
  "review-doc",
  "auto-survey",
  "auto-plan",
  "auto-execute",
] as const;

const ALIASES: Record<string, readonly string[]> = {
  debug: ["verify"],
  execute: ["implement"],
};

function readBody(name: string): string {
  const path = `${SRC_DIR}/${name}.md`;
  if (!existsSync(path)) throw new Error(`Missing input: ${path}`);
  // Normalize CRLF: the source tree may check out with either ending, and a CR
  // surviving into a YAML block literal ships invisible \r into every injected
  // prompt line.
  return readFileSync(path, "utf8").replace(/\r\n/g, "\n").replace(/\s+$/g, "");
}

/**
 * Commit that last touched the source prompts, for the provenance stamp.
 *
 * Deliberately NOT the source repo's HEAD: the stamp has to stay stable while
 * the prompts are unchanged, or every unrelated upstream commit would rewrite
 * this file and destroy the no-op check below. Returns null outside a git
 * checkout so the sync still works from a tarball.
 *
 * The yaml is generated from the WORKING TREE, so a bare commit hash would be a
 * lie whenever the source has uncommitted edits: the stamp would still match
 * while the content had already diverged. Uncommitted sources get a `-dirty`
 * suffix, which the drift checker treats as unverifiable rather than current.
 */
function sourceStamp(): string | null {
  try {
    const hash = execFileSync("git", ["-C", SRC_DIR, "log", "-1", "--format=%h", "--", SRC_DIR], {
      encoding: "utf8",
    }).trim();
    if (!hash) return null;
    const dirty = execFileSync("git", ["-C", SRC_DIR, "status", "--porcelain", "--", SRC_DIR], {
      encoding: "utf8",
    }).trim();
    return dirty ? `${hash}-dirty` : hash;
  } catch {
    return null;
  }
}

function blockLiteralValue(content: string, indent: string): string {
  const indented = content
    .split("\n")
    .map((line) => (line === "" ? "" : `${indent}${line}`))
    .join("\n");
  return `|\n${indented}`;
}

const meta = readBody("_meta");
const metaRole = readBody("_meta_role");
const common = readBody("_common");
// Injected only when a `mode:<name>/<seg>` suffix is present, so it is not part
// of the ordinary header/common set. It still has to be READ here: the reads
// below are a hardcoded list, and a canonical file with no readBody call
// propagates as a no-op sync that a provenance-stamp bump then hides
// (happened for real -- ea865c0 stamped 9936964 while carrying none of it).
const subagent = readBody("_subagent");

const lines: string[] = [];
const stamp = sourceStamp();
if (stamp) {
  // Provenance for the drift checker on the Claude Code side: it compares this
  // hash against the commit that last touched the source prompts.
  lines.push(`# source: ai-agent-toolkit@${stamp}`);
  lines.push("");
}
lines.push(`meta: ${blockLiteralValue(meta, "  ")}`);
lines.push("");
lines.push(`meta_role: ${blockLiteralValue(metaRole, "  ")}`);
lines.push("");
lines.push(`common: ${blockLiteralValue(common, "  ")}`);
lines.push("");
lines.push(`subagent: ${blockLiteralValue(subagent, "  ")}`);
lines.push("");
lines.push("modes:");
for (const name of MODE_ORDER) {
  const body = readBody(name);
  lines.push(`  ${name}:`);
  const aliases = ALIASES[name];
  if (aliases) {
    lines.push(`    aliases: [${aliases.join(", ")}]`);
  }
  lines.push(`    body: ${blockLiteralValue(body, "      ")}`);
}

const outContent = `${lines.join("\n")}\n`;

if (existsSync(OUT_PATH) && readFileSync(OUT_PATH, "utf8") === outContent) {
  console.log(`no-op: ${OUT_PATH} unchanged`);
  process.exit(0);
}

mkdirSync(dirname(OUT_PATH), { recursive: true });
writeFileSync(OUT_PATH, outContent);
console.log(`updated: ${OUT_PATH}`);
