import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Language, Parser, type Node } from "web-tree-sitter";

// ----------------------------------------------------------------------------
// Static checker for pi-studio's bundled-tooling shellReview exemption.
//
// Scans every `uv run --script` invocation this package ships (prompts,
// agents, and skills) and reports whether it would qualify for the Workspace
// Sandbox's stage-2 exemption, so a prompt edit that silently drops a command
// back out of the exemption is caught mechanically instead of by re-reading
// the whole corpus by hand.
//
// WHY A PORT, AND WHAT THAT COSTS
// The authoritative predicate is `isBundledToolingExemptPrepass` in
// pi-studio's `src/extensions/bash-prepass.ts` (called through
// `isBundledToolingExemptCommand` in `shell-review-core.ts`). It is an AST
// predicate over the tree-sitter-bash parse of the command. That is a
// different repo and not a dependency of this package, so this file carries a
// hand-kept PORT: the same parser (web-tree-sitter + tree-sitter-bash, pinned
// to pi-studio's versions as devDependencies), the parts of the pre-pass the
// predicate reads (top-level node types, the trailing-`&` flag, every
// `command` node with its name, arguments, redirects, assignments and
// nesting, and the literal/quoting/value of each word), and the predicate
// itself. If the predicate or those parts change there, this file MUST be
// updated in the same changeset. There is no automated link between them.
//
// THE PATH GATE IS NOT CHECKABLE HERE
// The real predicate also requires `<P>` to normalize (MSYS dialect) and
// resolve under one of the host's bundled tooling roots. That depends on the
// install location at run time, so this checker omits it. A line this checker
// calls EXEMPT is therefore "exempt as far as the command text goes", not
// "exempt".
//
// PLACEHOLDERS
// The prompts keep `<angle bracket>` placeholders. Each `<...>` span is
// replaced with a representative value for its kind (PLACEHOLDER_KINDS)
// before the predicate runs, so the question answered is "once the model
// substitutes values of the expected kind, is this command exempt?". The
// values cover each kind's character range: the glob gap went unnoticed
// because `<glob>` used to be replaced with a value holding no glob character.
// A placeholder with no entry in PLACEHOLDER_KINDS makes its command
// non-exempt, so a new placeholder is classified before it ships.
//
// An unreplaced placeholder is no longer caught at run time: inside double
// quotes, `"<title>"` is a literal string and the command stays exempt (the
// bundled CLI runs with an argument named `<title>`). An unquoted `<x>`
// parses as a redirect and is not exempt. A runtime value that itself carries
// a Z* or C* code point (a title with U+3000) cannot be caught here either.
//
// Usage:
//   node --experimental-strip-types scripts/check-exemption-charset.ts
//   node --experimental-strip-types scripts/check-exemption-charset.ts --strict
//
// Exits 0 in report mode (the default) whatever it finds; `--strict` exits 1
// only on a non-exempt command that carries no `not-exempt:` marker (see
// NOT_EXEMPT_MARKER_RE below). Commands that cannot be exempt by nature are
// declared in place, so `--strict` is usable as a gate rather than a mode that
// can never pass — it runs as part of `pnpm test` for this package. Exits 2
// when the parser cannot be loaded.
// ----------------------------------------------------------------------------

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const PACKAGE_ROOT = resolve(SCRIPT_DIR, "..");

// All three ship: package.json's build copies src/prompts, src/agents AND
// src/skills into dist/. Omitting skills is exactly the miscount that made
// the owning task's corpus read 24 lines instead of 28.
export const SCAN_DIRS = ["src/prompts", "src/agents", "src/skills"];

const MARKER = "uv run --script";

// --- Parser -----------------------------------------------------------------

const require = createRequire(import.meta.url);

let parser: Parser | undefined;

/** Loads the parser once. Throws when the wasm files cannot be loaded. */
export async function initParser(): Promise<void> {
  if (parser) return;
  await Parser.init({
    locateFile: (name: string) => require.resolve(`web-tree-sitter/${name}`),
  });
  const language = await Language.load(require.resolve("tree-sitter-bash/tree-sitter-bash.wasm"));
  const p = new Parser();
  p.setLanguage(language);
  parser = p;
}

// --- Port of pi-studio bash-prepass.ts (see header) -------------------------

/** From `PREPASS_MAX_INPUT_CHARS`. */
const PREPASS_MAX_INPUT_CHARS = 100_000;

export type PrepassStatus = "ok" | "error" | "too_long";

export interface Word {
  raw: string;
  value: string | null;
  literal: boolean;
  quoting: "none" | "double" | "single" | "ansi_c" | "mixed";
}

export interface SimpleCommand {
  name: Word;
  args: Word[];
  assignments: string[];
  redirects: { target: Word }[];
  nested: boolean;
}

/** The fields of pi-studio's `PrepassResult` that the exemption predicate reads. */
export interface ExemptionPrepass {
  status: PrepassStatus;
  topLevel: string[];
  commands: SimpleCommand[];
  background: boolean;
}

function isNode(n: Node | null): n is Node {
  return n !== null;
}

const UNQUOTED_EXPANSION_CHARS = /[*?[\]{}]/;

function unquoteWord(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i] as string;
    if (ch === "\\" && i + 1 < raw.length) {
      out += raw[i + 1];
      i++;
    } else if (ch !== "\\") {
      out += ch;
    }
  }
  return out;
}

const DOUBLE_QUOTE_ESCAPABLE = new Set(["\\", "$", "`", '"']);

function unquoteDoubleQuoted(inner: string): string {
  let out = "";
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i] as string;
    const next = inner[i + 1];
    if (ch === "\\" && next !== undefined) {
      if (DOUBLE_QUOTE_ESCAPABLE.has(next)) {
        out += next;
        i++;
        continue;
      }
      if (next === "\n") {
        i++;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

interface Segment {
  literal: boolean;
  value: string | null;
  quoting: Word["quoting"];
}

function segment(node: Node): Segment {
  switch (node.type) {
    case "word": {
      const raw = node.text;
      if (UNQUOTED_EXPANSION_CHARS.test(raw)) return { literal: false, value: null, quoting: "none" };
      return { literal: true, value: unquoteWord(raw), quoting: "none" };
    }
    case "number":
      return { literal: true, value: node.text, quoting: "none" };
    case "raw_string":
      return { literal: true, value: node.text.slice(1, -1), quoting: "single" };
    case "string": {
      const literal = node.namedChildren.every((c) => c !== null && c.type === "string_content");
      const text = node.text;
      return literal
        ? { literal: true, value: unquoteDoubleQuoted(text.slice(1, -1)), quoting: "double" }
        : { literal: false, value: null, quoting: "double" };
    }
    case "ansi_c_string":
      return { literal: false, value: null, quoting: "ansi_c" };
    default:
      return { literal: false, value: null, quoting: "none" };
  }
}

function toWord(node: Node): Word {
  const raw = node.text;
  if (node.type === "concatenation") {
    const parts = node.children.filter(isNode).map(segment);
    const literal = !raw.startsWith("~") && parts.length > 0 && parts.every((p) => p.literal);
    return {
      raw,
      value: literal ? parts.map((p) => p.value ?? "").join("") : null,
      literal,
      quoting: "mixed",
    };
  }
  const seg = segment(node);
  const literal = seg.literal && !(node.type === "word" && raw.startsWith("~"));
  return { raw, value: literal ? seg.value : null, literal, quoting: seg.quoting };
}

const STATEMENT_WRAPPERS = new Set(["redirected_statement", "pipeline", "list", "negated_command"]);

function isNested(command: Node): boolean {
  let p = command.parent;
  while (p !== null) {
    if (p.type === "program") return false;
    if (!STATEMENT_WRAPPERS.has(p.type)) return true;
    p = p.parent;
  }
  return true;
}

function fieldChildren(node: Node, field: string): Node[] {
  const out: Node[] = [];
  for (let i = 0; i < node.childCount; i++) {
    if (node.fieldNameForChild(i) === field) {
      const c = node.child(i);
      if (c) out.push(c);
    }
  }
  return out;
}

function redirectTarget(redirect: Node): { target: Node; extra: Node[] } {
  if (redirect.type === "file_redirect") {
    const dests = fieldChildren(redirect, "destination");
    const [first, ...extra] = dests;
    return { target: first ?? redirect, extra };
  }
  if (redirect.type === "herestring_redirect") {
    const target = redirect.namedChildren.find((c) => c !== null && c.type !== "file_descriptor");
    return { target: target ?? redirect, extra: [] };
  }
  const start = redirect.namedChildren.find((c) => c !== null && c.type === "heredoc_start");
  return { target: start ?? redirect, extra: [] };
}

function commandRedirects(command: Node): Node[] {
  const own = fieldChildren(command, "redirect");
  const parent = command.parent;
  if (parent?.type === "redirected_statement" && parent.childForFieldName("body")?.id === command.id) {
    return [...own, ...fieldChildren(parent, "redirect")];
  }
  return own;
}

function buildCommand(node: Node): SimpleCommand {
  const nameField = node.childForFieldName("name");
  const nameNode = nameField?.namedChildren.find(isNode) ?? null;
  const name: Word = nameNode
    ? toWord(nameNode)
    : { raw: nameField?.text ?? "", value: null, literal: false, quoting: "none" };
  const argNodes = fieldChildren(node, "argument");
  const redirects: { target: Word }[] = [];
  for (const r of commandRedirects(node)) {
    const { target, extra } = redirectTarget(r);
    redirects.push({ target: toWord(target) });
    argNodes.push(...extra);
  }
  const assignments = node.namedChildren
    .filter((c): c is Node => c !== null && c.type === "variable_assignment")
    .map((c) => c.text);
  return { name, args: argNodes.map(toWord), assignments, redirects, nested: isNested(node) };
}

function exceedsCharLimit(input: string): boolean {
  if (input.length <= PREPASS_MAX_INPUT_CHARS) return false;
  let count = 0;
  for (const _ of input) {
    if (++count > PREPASS_MAX_INPUT_CHARS) return true;
  }
  return false;
}

/** Parses `input` the way pi-studio's `runBashPrepass` does, keeping what the predicate reads. Call initParser first. */
export function parseForExemption(input: string): ExemptionPrepass {
  if (!parser) throw new Error("initParser() has not completed");
  const empty = (status: PrepassStatus, topLevel: string[] = []): ExemptionPrepass => ({
    status,
    topLevel,
    commands: [],
    background: false,
  });
  if (exceedsCharLimit(input)) return empty("too_long");
  const tree = parser.parse(input);
  if (!tree) return empty("error");
  try {
    const root = tree.rootNode;
    const topLevel = root.namedChildren.filter(isNode).map((n) => n.type);
    if (root.hasError) return empty("error", topLevel);
    const commands: SimpleCommand[] = [];
    let background = false;
    const stack: Node[] = [root];
    while (stack.length > 0) {
      const n = stack.pop() as Node;
      if (n.type === "command") commands.push(buildCommand(n));
      else if (n.type === "&" && !n.isNamed) background = true;
      for (let i = n.childCount - 1; i >= 0; i--) {
        const c = n.child(i);
        if (c) stack.push(c);
      }
    }
    return { status: "ok", topLevel, commands, background };
  } finally {
    tree.delete();
  }
}

/** From `hasDisallowedCodePoint`: any Z* or C* code point other than U+0020, across the whole range. */
export function hasDisallowedCodePoint(s: string): boolean {
  for (const ch of s) {
    if (ch === " ") continue;
    if (/[\p{Z}\p{C}]/u.test(ch)) return true;
  }
  return false;
}

/** Distinct disallowed code points of `s`, as `U+XXXX "c"` strings. */
export function disallowedCodePoints(s: string): string[] {
  const out = new Set<string>();
  for (const ch of s) {
    if (ch === " " || !/[\p{Z}\p{C}]/u.test(ch)) continue;
    const cp = ch.codePointAt(0) ?? 0;
    out.add(`U+${cp.toString(16).toUpperCase().padStart(4, "0")} ${JSON.stringify(ch)}`);
  }
  return [...out];
}

/**
 * `isBundledToolingExemptPrepass` without the path gate, in the same order.
 * Returns why `input` is not exempt, or null when its text is exempt.
 * `result` must be `parseForExemption(input)`.
 */
export function exemptionRejection(input: string, result: ExemptionPrepass): string | null {
  if (hasDisallowedCodePoint(input))
    return `code point: ${disallowedCodePoints(input).join(", ")} (Z* / C* other than U+0020)`;
  if (result.status !== "ok") return `parse: status ${result.status}`;
  if (result.topLevel.length !== 1 || result.topLevel[0] !== "command")
    return `shape: top level is [${result.topLevel.join(", ")}], not one command`;
  if (result.background) return "shape: trailing `&`";
  if (result.commands.length !== 1) return "shape: more than one command (substitution or nesting)";
  const cmd = result.commands[0] as SimpleCommand;
  if (cmd.nested) return "shape: the command is nested";
  if (cmd.redirects.length > 0) return "shape: redirect";
  if (cmd.assignments.length > 0) return "shape: variable assignment";
  if (!cmd.name.literal || cmd.name.value !== "uv") return "shape: the command name is not a literal `uv`";
  const [run, script, target, ...rest] = cmd.args;
  if (!run?.literal || run.value !== "run") return "shape: the first argument is not a literal `run`";
  if (!script?.literal || script.value !== "--script")
    return "shape: the second argument is not a literal `--script`";
  if (!target || target.quoting !== "double" || !target.literal || target.value === null)
    return "shape: `<P>` is not a single double-quoted literal string";
  const nonLiteral = rest.find((a) => !a.literal);
  if (nonLiteral) return `shape: argument \`${nonLiteral.raw}\` is not literal`;
  return null;
}

export function isExemptText(input: string): boolean {
  return exemptionRejection(input, parseForExemption(input)) === null;
}

// --- Placeholders -----------------------------------------------------------

export type PlaceholderKind = "path" | "glob" | "title" | "id" | "word" | "json" | "int";

/** One value per kind, covering the characters values of that kind carry. */
export const REPRESENTATIVE_VALUES: Record<PlaceholderKind, string> = {
  // A bundled-style absolute Windows path: backslashes, `.`, `@`, `-`.
  path: "C:\\Users\\user\\.vscode-oss\\extensions\\gigamori.pi-studio-0.1.0\\dist\\node_modules\\@gigamori\\pi-llm-wiki\\bin",
  glob: "*.md",
  // Free text: non-ASCII letters and punctuation.
  title: "設計・実装「第2版」",
  id: "a22727c49b79",
  word: "explicit",
  json: '["wiki/derived/a.md"]',
  // A positive integer (an exchange count).
  int: "3",
};

/** Every placeholder the shipped commands use, by kind. */
export const PLACEHOLDER_KINDS: Record<string, PlaceholderKind> = {
  "<llmwiki_bin_dir>": "path",
  "<wiki root>": "path",
  "<the --root value>": "path",
  "<out dir>": "path",
  "<stage1 blob path>": "path",
  "<turns path>": "path",
  "<source>": "path",
  "<derived rel path>": "path",
  "<the llmwiki-body-... path>": "path",
  "<glob>": "glob",
  "<title>": "title",
  "<log title>": "title",
  "<distinctive words>": "title",
  "<session_id>": "id",
  "<sid 1>": "id",
  "<sid 2>": "id",
  "<session-set sid>": "id",
  "<...one quoted sid per session, in order...>": "id",
  "<page>": "id",
  // The transaction token `begin` prints (an opaque hex id); `abort` echoes it back.
  "<txn>": "id",
  "<token printed by the first call>": "id",
  "<write_mode>": "word",
  "<outcome>": "word",
  "<doc_type>": "word",
  "<external>": "word",
  "<apply_fanout_k>": "word",
  "<exchanges>": "int",
  "<pj name>": "word",
  "<the JSON array from the ---CANDIDATES--- block>": "json",
};

const PLACEHOLDER_RE = /<[^<>]*>/g;

export interface Substitution {
  command: string;
  placeholders: number;
  /** Placeholders with no entry in PLACEHOLDER_KINDS; left in place. */
  unknown: string[];
}

export function substitutePlaceholders(command: string): Substitution {
  const unknown = new Set<string>();
  let placeholders = 0;
  const substituted = command.replace(PLACEHOLDER_RE, (span) => {
    placeholders++;
    const kind = PLACEHOLDER_KINDS[span];
    if (kind === undefined) {
      unknown.add(span);
      return span;
    }
    return REPRESENTATIVE_VALUES[kind];
  });
  return { command: substituted, placeholders, unknown: [...unknown] };
}

// --- Extraction -------------------------------------------------------------

export interface Finding {
  file: string;
  line: number;
  /** The command as extracted: continuations folded, markdown framing removed, placeholders kept. */
  command: string;
  /** The command the predicate saw, placeholders substituted. */
  substituted: string;
  placeholders: number;
  /** Why the command is not exempt, or null when it is. */
  rejection: string | null;
  /** Reason from a `not-exempt:` marker above the command, if declared. */
  declaredReason: string | undefined;
}

// Some shipped commands CANNOT be exempt and should not be: `floor-check` reads
// its candidates on STDIN, and `wiki-view --serve` has to background itself.
// Without a way to say so, `--strict` can never pass, which is why it was never
// wired into anything. An author declares the intent next to the command:
//
//   <!-- not-exempt: floor-check reads STDIN, so the pipe is unavoidable -->
//
// A declared command is still evaluated and still appears in the report — the
// marker only stops it from failing the gate. The reason is required (an empty
// one does not match), so declaring is a deliberate act that leaves its own
// justification in the file.
const NOT_EXEMPT_MARKER_RE = /^\s*<!--\s*not-exempt:\s*(\S.*?)\s*-->\s*$/;
/** How far above the command the marker may sit (fence + a short preamble). */
const MARKER_LOOKBEHIND = 12;

/**
 * The nearest `not-exempt:` reason within the lookbehind window, if any.
 *
 * The upward scan STOPS at a line that itself contains a `MARKER` invocation
 * (review R3): a declaration binds to the nearest command BELOW it only.
 * Without the stop, a marker above command A would silently blanket a second,
 * undeclared command B sitting within the window — the same silent-pass shape
 * this checker exists to prevent. (No such adjacent pair exists in the corpus
 * today; this closes the latent leak, not a live one.)
 */
function declaredNotExempt(lines: string[], idx: number): string | undefined {
  for (let i = idx - 1; i >= 0 && i >= idx - MARKER_LOOKBEHIND; i--) {
    const line = lines[i] ?? "";
    const m = NOT_EXEMPT_MARKER_RE.exec(line);
    if (m) return m[1];
    if (line.includes(MARKER)) return undefined;
  }
  return undefined;
}

function walk(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) walk(p, out);
    else if (entry.name.endsWith(".md")) out.push(p);
  }
}

/**
 * Strip the markdown framing around a shipped command so the predicate sees
 * what the model would actually emit: leading indentation (fenced blocks and
 * prose-embedded code are both indented in this corpus) and the single
 * backticks around an inline-code invocation.
 *
 * Leading whitespace is stripped rather than reported: tree-sitter skips it,
 * so it does not change the parse. How a command is presented to the model is
 * a prompt-authoring concern, not something this checker can decide from the
 * source line.
 */
function unwrap(text: string): string {
  let s = text.trim();
  if (s.startsWith("`") && s.endsWith("`") && s.length > 1) s = s.slice(1, -1).trim();
  return s;
}

/** Fold a trailing-backslash continuation chain starting at `start`. */
function foldContinuation(lines: string[], start: number): string {
  const parts: string[] = [];
  let i = start;
  while (i < lines.length) {
    const raw = lines[i] ?? "";
    const isContinued = /\\\s*$/.test(raw);
    parts.push(isContinued ? raw.replace(/\\\s*$/, "").trim() : raw.trim());
    if (!isContinued) break;
    i++;
  }
  return parts.join(" ");
}

/** Classifies one extracted command. Call initParser first. */
export function classify(command: string): { substituted: string; placeholders: number; rejection: string | null } {
  const sub = substitutePlaceholders(command);
  if (sub.unknown.length > 0) {
    return {
      substituted: sub.command,
      placeholders: sub.placeholders,
      rejection: `placeholder: ${sub.unknown.join(", ")} has no entry in PLACEHOLDER_KINDS`,
    };
  }
  return {
    substituted: sub.command,
    placeholders: sub.placeholders,
    rejection: exemptionRejection(sub.command, parseForExemption(sub.command)),
  };
}

function inspect(file: string, packageRoot: string): Finding[] {
  const lines = readFileSync(file, "utf8").split(/\r?\n/);
  const findings: Finding[] = [];

  lines.forEach((line, idx) => {
    // Iterate CHAIN HEADS, not marker lines. A head is any line that is not
    // itself the continuation of the previous one; the marker is then looked
    // for in the FOLDED chain.
    //
    // Scanning marker lines directly and skipping continuations instead
    // drops any invocation whose chain head does not itself carry the
    // marker — `printf '%s' "$BODY" \` + `  | uv run --script ... file ...`
    // is exactly that shape, and it is the FE-A filing write. Losing it is
    // the same class of silent undercount this checker exists to prevent.
    const prev = lines[idx - 1] ?? "";
    if (idx > 0 && /\\\s*$/.test(prev)) return;

    const folded = foldContinuation(lines, idx);
    if (!folded.includes(MARKER)) return;

    const command = unwrap(folded);
    findings.push({
      file: relative(packageRoot, file).split("\\").join("/"),
      line: idx + 1,
      command,
      ...classify(command),
      declaredReason: declaredNotExempt(lines, idx),
    });
  });

  return findings;
}

/** Every shipped invocation under `packageRoot`, classified. */
export async function scanCorpus(packageRoot: string = PACKAGE_ROOT): Promise<{ files: string[]; findings: Finding[] }> {
  await initParser();
  const files: string[] = [];
  for (const dir of SCAN_DIRS) walk(resolve(packageRoot, dir), files);
  files.sort();
  return { files, findings: files.flatMap((f) => inspect(f, packageRoot)) };
}

// --- Report -----------------------------------------------------------------

async function main(): Promise<void> {
  const strict = process.argv.includes("--strict");

  let scan: { files: string[]; findings: Finding[] };
  try {
    scan = await scanCorpus();
  } catch (e) {
    console.error(`ERROR: could not load the bash parser: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(2);
  }
  const { files, findings } = scan;
  const exempt = findings.filter((f) => f.rejection === null);
  const notExempt = findings.filter((f) => f.rejection !== null);
  const declared = notExempt.filter((f) => f.declaredReason !== undefined);
  const failing = notExempt.filter((f) => f.declaredReason === undefined);

  console.log(`Scanned ${files.length} file(s) across ${SCAN_DIRS.join(", ")}`);
  console.log(`Found ${findings.length} \`${MARKER}\` invocation(s)`);
  console.log(`  exempt (command text):  ${exempt.length}`);
  console.log(`  non-exempt, declared:   ${declared.length}`);
  console.log(`  non-exempt, UNDECLARED: ${failing.length}`);
  console.log("");

  if (exempt.length > 0) {
    console.log("## Exempt (command text only — the bundled-root path gate is runtime)");
    console.log("");
    for (const f of exempt) {
      const ph = f.placeholders > 0 ? ` [${f.placeholders} placeholder(s)]` : "";
      console.log(`  ${f.file}:${f.line}${ph}`);
    }
    console.log("");
  }

  if (declared.length > 0) {
    console.log("## Non-exempt, declared (intentional — `not-exempt:` marker present)");
    console.log("");
    for (const f of declared) {
      console.log(`  ${f.file}:${f.line}`);
      console.log(`    ${f.declaredReason}`);
      console.log(`    ! ${f.rejection}`);
    }
    console.log("");
  }

  if (failing.length > 0) {
    console.log("## Non-exempt, UNDECLARED");
    console.log("");
    for (const f of failing) {
      console.log(`  ${f.file}:${f.line}`);
      console.log(`    ${f.substituted.length > 140 ? `${f.substituted.slice(0, 140)}…` : f.substituted}`);
      console.log(`    ! ${f.rejection}`);
      console.log("");
    }
  }

  if (strict && failing.length > 0) {
    console.error(
      `FAIL (--strict): ${failing.length} invocation(s) would not be exempt and are not declared. ` +
        "Reshape the command, or add a `<!-- not-exempt: <reason> -->` marker above it.",
    );
    process.exit(1);
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
