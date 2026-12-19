// pi-native verification harness (committed; N4 of the pi-native design).
//
// Reproduces the production query() configuration of index.ts (custom systemPrompt,
// tools: [], in-process cc MCP server with REAL converted schemas, settingSources: [],
// strict-mcp-config, canUseTool: deny) and observes:
//   A. tools exposed to the model as mcp__cc__* with converted schemas, and the model
//      emitting well-formed tool_use (deny path = production execution model).
//   B. the wire system prompt (via local ANTHROPIC_BASE_URL interception): pi prompt only,
//      no claude_code preset / no "Claude Code".
//   G. prompt-cache wire against a local fake server (no API request): the session-naming
//      request is suppressed by options.title, the main request is unchanged by it,
//      persistSession:false writes no CC transcript, the main request carries at most 4
//      cache_control entries with 1h entries ahead of 5m ones, and the promptCacheTtl setting
//      ("auto" / "1h" / "5m") reaches the wire as the ttl of those entries, also when the parent
//      environment sets FORCE_PROMPT_CACHING_5M.
//   H. prompt-cache read-back over three turns on sonnet-4-6 and sonnet-5-5, with the pre-change block
//      layout as the control arm of the 12-parallel-tool-result turn. Each arm starts with one unmeasured
//      warm-up request. BILLED: twelve real requests (nine measured ones of roughly 5k-15k input tokens and
//      three warm-ups of about 14,000 characters). It is opt-in: the no-argument run skips it and it runs
//      only when named.
//   I. the resident-session path (residentSession "on"), free: wire checks against a scripted local server
//      driven through the built dist/index.js (AC4-10..14 and AC4-16 of the D4 design), and pi --mode rpc
//      runs against the same kind of server (AC4-17, the AC4-19 re-run). Details above its code. It is
//      opt-in because it takes about 15 minutes and starts many processes: the no-argument run skips it.
//   J. the resident-session path against the real API (AC4-15 of the D4 design): the built dist/index.js driven
//      through a relay on 127.0.0.1 that counts every /v1/messages on the wire, with a hard cap of 40 requests kept
//      in a ledger file, a kill switch and a stop at the first refusal by the API's safeguards. The default run
//      is the 5.5 main arm (thinking medium, resident). VERIFY_J_ARMS adds the 5.5 arm with the
//      thinking-binding-controls beta header, 4.6 (control) and 5.5 off with the shipped ending (recorded
//      only). BILLED: 6 planned requests for the default run (22 for all four arms) on your Claude
//      subscription. Details above its code. It is opt-in: the no-argument run skips it.
//
// With no argument every section except H, I and J runs, and A is billed (uses your Claude subscription):
//   node verify/pi-native-verify.mjs
// Pass section letters to run only those (G reaches no API):
//   node verify/pi-native-verify.mjs G
// H is billed and must be named:
//   node verify/pi-native-verify.mjs H
// I reaches no API but needs a built dist (pnpm run build) and must be named:
//   node verify/pi-native-verify.mjs I
// H without any API request (usage numbers come from a cache model in a local server, so the verdicts
// test the harness, not the API):
//   VERIFY_H_FAKE=1 node verify/pi-native-verify.mjs H
// J is billed, needs a built dist and must be named (VERIFY_J_LEDGER=<file> keeps the request count; by default
// <tmpdir>/pi-claude-agent-sdk-verify-j-ledger.json):
//   node verify/pi-native-verify.mjs J
// J without any API request (a local upstream with a simulated cache; tests the harness, the relay, the caps and
// the verdicts, not the API):
//   VERIFY_J_FAKE=1 node verify/pi-native-verify.mjs J
// Variables of J: VERIFY_J_ARMS=<comma list> (main beta c46 off-fixed; unset means main), VERIFY_J_CAP=<1..40> (a
// lower cap), and, with VERIFY_J_FAKE=1 only, VERIFY_J_SIM_BREAK_READ=1, VERIFY_J_SIM_DROP_THINKING=1,
// VERIFY_J_SIM_NO_SESSION_ID=1, VERIFY_J_SIM_SHORT_READ=<tokens> and VERIFY_J_SIM_SAFEGUARD=<t1|t2|t3> (turn a
// verdict or the canary red or inconclusive, or end the run at a refusal), and VERIFY_J_SIM_CACHE=2026-10-07 (the
// cache model of that day; 2026-10-08 is the default).
// Exit code: 0 all pass, 1 a check failed, 2 bad arguments, 3 H had a precondition that did not hold
// (INCONCLUSIVE; no verdict) and nothing failed. In I a control arm that does not show what it is meant to
// show is INCONCLUSIVE in the same way, and a FINDING is reported but does not change the exit code. In J a
// precondition that does not hold (a ledger with too little room for the plan included) and a stop by the kill
// switch or by the API's safeguards are INCONCLUSIVE in the same way.
// Variables that need VERIFY_H_FAKE=1 and bend the simulated cache of H's local server:
//   VERIFY_H_SIM_LOOKBACK=<n>, VERIFY_H_SIM_IGNORE_TAIL_SYSTEM=1, VERIFY_H_SIM_TURN1_SKEW=<tokens>.
//
// NOTE: the JSON-Schema->Zod converter below MIRRORS index.ts's jsonSchemaToZodRawShape.
// index.ts (TS) cannot be imported by plain node, so the logic is duplicated here on
// purpose; keep the two in sync when either changes.

import http from "http";
import https from "https";
import { query, createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { normalizeContext } from "@earendil-works/pi-ai";
import { fileURLToPath, pathToFileURL } from "url";
import { dirname, join, resolve as resolvePath } from "path";
import { createHash, randomBytes } from "crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "fs";
import { homedir, tmpdir } from "os";
import { spawn, spawnSync } from "child_process";
import * as W from "./resident-wire.mjs";
import {
  buildBlocksNew, buildBlocksOld, hTurnContexts, hWarmupContext, incrementalReads, INCREMENTAL_READ_RATIO,
  PARALLEL_RESULTS, RECORDED_SERIES, RECORDED_TURN_TOTAL_PAIRS, TURN1_TOTAL_TOLERANCE, turn1Agrees, turnTotal,
  WARMUP_CHARS,
} from "./prompt-layouts.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
// The SDK package directory, found the way the import above finds it: npm hoists it to the root node_modules, pnpm links it under
// this package's node_modules. Its real path is used because the platform binary package sits next to it in both layouts.
function findSdkDir() {
  let dir = dirname(fileURLToPath(import.meta.resolve("@anthropic-ai/claude-agent-sdk")));
  for (;;) {
    const pkgJson = join(dir, "package.json");
    if (existsSync(pkgJson) && JSON.parse(readFileSync(pkgJson, "utf-8")).name === "@anthropic-ai/claude-agent-sdk") return realpathSync(dir);
    const parent = dirname(dir);
    if (parent === dir) throw new Error("[verify] package.json of @anthropic-ai/claude-agent-sdk not found above its entry");
    dir = parent;
  }
}
const SDK_DIR = findSdkDir();
const CLAUDE_BIN = join(dirname(SDK_DIR), "claude-agent-sdk-win32-x64", "claude.exe");
// MIRRORS index.ts writeModelsCache: the provider uses a cached model list only when it carries the SDK
// version it runs on (parseModelsCache), so a fixture list is written in the same form.
const SDK_VERSION = JSON.parse(readFileSync(join(SDK_DIR, "package.json"), "utf-8")).version;
const modelsCacheJson = (models) => JSON.stringify({ sdkVersion: SDK_VERSION, models }, null, 2);
const MODEL = "haiku";

// --- converter (mirror of index.ts) ---------------------------------------------------
const desc = (zt, s) => (typeof s.description === "string" && s.description ? zt.describe(s.description) : zt);
function jsonSchemaToZod(s) {
  if (!s || typeof s !== "object") return z.any();
  if (Array.isArray(s.enum)) {
    const vals = s.enum.filter((v) => typeof v === "string");
    if (vals.length) return desc(z.enum(vals), s);
  }
  if (s.const !== undefined) return desc(z.literal(s.const), s);
  const variants = Array.isArray(s.anyOf) ? s.anyOf : Array.isArray(s.oneOf) ? s.oneOf : undefined;
  if (variants) {
    const zs = variants.map(jsonSchemaToZod);
    if (zs.length >= 2) return desc(z.union(zs), s);
    if (zs.length === 1) return zs[0];
  }
  switch (s.type) {
    case "string": return desc(z.string(), s);
    case "number": return desc(z.number(), s);
    case "integer": return desc(z.number().int(), s);
    case "boolean": return desc(z.boolean(), s);
    case "null": return desc(z.null(), s);
    case "array": return desc(z.array(jsonSchemaToZod(s.items ?? {})), s);
    case "object": return desc(z.object(objectShape(s)), s);
    default: console.error(`[verify] unsupported type "${String(s.type)}" -> z.any()`); return z.any();
  }
}
function objectShape(s) {
  const props = s.properties ?? {};
  const required = new Set(Array.isArray(s.required) ? s.required : []);
  const shape = {};
  for (const [k, v] of Object.entries(props)) {
    let zt = jsonSchemaToZod(v);
    if (!required.has(k)) zt = zt.optional();
    shape[k] = zt;
  }
  return shape;
}
function rawShape(parameters) {
  if (!parameters || parameters.type !== "object") return {};
  return objectShape(parameters);
}

// --- real pi tool schemas (TypeBox runtime JSON Schema for edit.ts / find.ts) ----------
const editSchema = {
  type: "object", additionalProperties: false, required: ["path", "edits"],
  properties: {
    path: { type: "string", description: "Path to the file to edit (relative or absolute)" },
    edits: { type: "array", description: "One or more targeted replacements.",
      items: { type: "object", additionalProperties: false, required: ["oldText", "newText"],
        properties: {
          oldText: { type: "string", description: "Exact text for one targeted replacement." },
          newText: { type: "string", description: "Replacement text for this targeted edit." },
        } } },
  },
};
const findSchema = {
  type: "object", required: ["pattern"],
  properties: {
    pattern: { type: "string", description: "Glob pattern to match files, e.g. '*.ts'" },
    path: { type: "string", description: "Directory to search in (default: current directory)" },
    limit: { type: "number", description: "Maximum number of results (default: 1000)" },
  },
};

const piServer = createSdkMcpServer({
  name: "cc", version: "1.0.0",
  tools: [
    { name: "edit", description: "Edit a file by replacing exact text fragments.", inputSchema: rawShape(editSchema),
      handler: async () => ({ content: [{ type: "text", text: "Tool execution is unavailable in this environment." }], isError: true }) },
    { name: "find", description: "Find files by glob pattern.", inputSchema: rawShape(findSchema),
      handler: async () => ({ content: [{ type: "text", text: "Tool execution is unavailable in this environment." }], isError: true }) },
  ],
});

const PI_PROMPT = "You are a model running inside an application called 'pi'. Use the provided tools when relevant.";
const denyAll = async () => ({ behavior: "deny", message: "Tool execution is unavailable in this environment." });

// --- A: tool exposure + tool_use emission (production deny path) ------------------------
async function testToolExposure() {
  console.log("\n===== A: tool exposure + tool_use (deny path) =====");
  const toolUses = [];
  let sub = "";
  const q = query({
    prompt: "Use the edit tool to replace 'foo' with 'bar' in src/a.ts, then use find for all '*.ts' files.",
    options: {
      model: MODEL, pathToClaudeCodeExecutable: CLAUDE_BIN, cwd: G_CWD, includePartialMessages: false,
      systemPrompt: PI_PROMPT, tools: [], mcpServers: { cc: piServer },
      settingSources: [], canUseTool: denyAll, extraArgs: { "strict-mcp-config": null },
    },
  });
  for await (const m of q) {
    if (m.type === "system" && m.subtype === "init") console.log(`  [init] tools=${JSON.stringify(m.tools)}`);
    if (m.type === "assistant") for (const b of m.message.content) {
      if (b.type === "tool_use") toolUses.push({ name: b.name, input: b.input });
    }
    if (m.type === "result") sub = m.subtype;
  }
  for (const t of toolUses) console.log(`  tool_use ${t.name} input=${JSON.stringify(t.input)}`);
  console.log(`  result.subtype=${sub}`);
}

// --- B: wire system prompt capture -----------------------------------------------------
async function testWireSystemPrompt() {
  console.log("\n===== B: wire system prompt (pi-native config) =====");
  const captures = [];
  const server = http.createServer((req, res) => {
    let body = ""; req.on("data", (c) => (body += c));
    req.on("end", () => { captures.push(body); res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "capture-stop" } })); });
  });
  await new Promise((r) => server.listen(8799, "127.0.0.1", r));
  process.env.ANTHROPIC_BASE_URL = "http://127.0.0.1:8799";
  try {
    const q = query({ prompt: "Say OK", options: {
      model: MODEL, pathToClaudeCodeExecutable: CLAUDE_BIN, cwd: G_CWD, includePartialMessages: false,
      systemPrompt: PI_PROMPT, tools: [], settingSources: [], canUseTool: denyAll,
      extraArgs: { "strict-mcp-config": null } } });
    for await (const _ of q) { /* drain */ }
  } catch { /* expected 400 */ }
  server.close();
  delete process.env.ANTHROPIC_BASE_URL;
  for (const body of captures) {
    try {
      const j = JSON.parse(body);
      if (!j || !Array.isArray(j.system)) continue;
      const sys = JSON.stringify(j.system);
      console.log(`  system blocks=${j.system.length}  contains "Claude Code": ${/Claude Code/.test(sys)}  contains pi prompt: ${sys.includes("called 'pi'")}`);
    } catch { /* skip non-JSON (HEAD probes) */ }
  }
}

// --- C: dynamic model list via supportedModels() --------------------------------------
async function testSupportedModels() {
  console.log("\n===== C: supportedModels() (dynamic list) =====");
  let q;
  const timeout = (p) => Promise.race([p, new Promise((r) => setTimeout(() => r(undefined), 15000))]);
  try {
    const prompt = (async function* () { await new Promise(() => {}); })();
    q = query({ prompt, options: {
      model: "default", tools: [], permissionMode: "dontAsk", includePartialMessages: false,
      systemPrompt: "", settingSources: [], canUseTool: denyAll,
      pathToClaudeCodeExecutable: CLAUDE_BIN, extraArgs: { "strict-mcp-config": null } } });
    let models;
    try { models = await timeout(q.supportedModels()); } catch { models = undefined; }
    if (!models) { try { const init = await timeout(q.initializationResult()); models = init?.models; } catch { /* ignore */ } }
    if (!models || !models.length) { console.log("  (no models returned)"); return undefined; }
    for (const m of models) {
      console.log(`  ${m.value}: resolvedModel=${m.resolvedModel ?? "-"} supportsEffort=${!!m.supportsEffort} effortLevels=${JSON.stringify(m.supportedEffortLevels ?? null)} adaptive=${!!m.supportsAdaptiveThinking}`);
    }
    return models;
  } catch (e) { console.log(`  [ERROR] ${e?.message ?? e}`); return undefined; }
  finally { try { await q?.return(undefined); } catch { /* ignore */ } }
}

// --- D: thinking on the wire (selected model + adaptive/effort) ------------------------
async function testThinkingWire() {
  console.log("\n===== D: thinking on the wire (default + adaptive/effort=high) =====");
  const captures = [];
  const server = http.createServer((req, res) => {
    let body = ""; req.on("data", (c) => (body += c));
    req.on("end", () => { captures.push(body); res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "capture-stop" } })); });
  });
  await new Promise((r) => server.listen(8800, "127.0.0.1", r));
  process.env.ANTHROPIC_BASE_URL = "http://127.0.0.1:8800";
  try {
    const q = query({ prompt: "Think briefly then say OK", options: {
      model: "default", tools: [], permissionMode: "dontAsk", includePartialMessages: false,
      systemPrompt: PI_PROMPT, settingSources: [], canUseTool: denyAll,
      pathToClaudeCodeExecutable: CLAUDE_BIN,
      thinking: { type: "adaptive", display: "summarized" }, effort: "high",
      extraArgs: { "strict-mcp-config": null } } });
    for await (const _ of q) { /* drain */ }
  } catch { /* expected 400 */ }
  server.close();
  delete process.env.ANTHROPIC_BASE_URL;
  for (const body of captures) {
    try { const j = JSON.parse(body); if (!j || !j.model) continue;
      console.log(`  model=${j.model}  thinking=${JSON.stringify(j.thinking ?? null)}`);
    } catch { /* skip non-JSON probes */ }
  }
}

// --- E: applyThinking(reasoning) scenarios on the wire, post-fix ------------------------
// MIRRORS index.ts's applyThinking incl. PI_LEVEL_TO_EFFORT / clampEffort / budget branch
// (kept in sync manually; see file header note about the same convention for the converter).
const HAIKU_CAP = { supportsEffort: false, supportedEffortLevels: [], supportsAdaptiveThinking: false };
const ADAPTIVE_CAP = {
  supportsEffort: true,
  supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
  supportsAdaptiveThinking: true,
};
// claude-sonnet-4-6 as the README capability table lists it. It is not in THINKING_LOCKED_MODEL_IDS, so E
// sends it `thinking: disabled` to reach the README's disabled row on a model that can turn thinking off
// (the `haiku` and `default` scenarios reach thinking-locked models as of SDK 0.3.295). With reasoning
// undefined the cap is not read.
const SONNET_46_CAP = {
  supportsEffort: true,
  supportedEffortLevels: ["low", "medium", "high", "max"],
  supportsAdaptiveThinking: true,
};

const PI_LEVEL_TO_EFFORT = { minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" };
const EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"];
const DEFAULT_THINKING_BUDGETS = { minimal: 1024, low: 2048, medium: 8192, high: 16384 };

function clampEffortMirror(desired, supported) {
  if (supported.length === 0) return undefined;
  if (supported.includes(desired)) return desired;
  const desiredIdx = EFFORT_ORDER.indexOf(desired);
  for (let i = desiredIdx - 1; i >= 0; i--) if (supported.includes(EFFORT_ORDER[i])) return EFFORT_ORDER[i];
  for (const e of EFFORT_ORDER) if (supported.includes(e)) return e;
  return undefined;
}

function mirrorApplyThinking(queryOptions, cap, reasoning, thinkingBudgets) {
  if (!reasoning) {
    queryOptions.thinking = { type: "disabled" };
    return;
  }
  if (!cap) return; // capability unknown (bootstrap): defer to SDK default
  const supportedEfforts = cap.supportedEffortLevels;
  let desired = PI_LEVEL_TO_EFFORT[reasoning];
  if (reasoning === "xhigh" && !supportedEfforts.includes("xhigh")) {
    desired = supportedEfforts.includes("max") ? "max" : "high";
  }
  if (cap.supportsAdaptiveThinking) {
    queryOptions.thinking = { type: "adaptive", display: "summarized" };
    const effort = clampEffortMirror(desired, supportedEfforts);
    if (effort) queryOptions.effort = effort;
    return;
  }
  if (supportedEfforts.length > 0) {
    const effort = clampEffortMirror(desired, supportedEfforts);
    if (effort) queryOptions.effort = effort;
    return;
  }
  const level = reasoning === "xhigh" || reasoning === "max" ? "high" : reasoning;
  queryOptions.thinking = { type: "enabled", budgetTokens: thinkingBudgets?.[level] ?? DEFAULT_THINKING_BUDGETS[level] };
}

// Sends whatever `overrides` say, so a scenario can probe CLI behavior that mirrorApplyThinking
// never emits (effort with no thinking, settings-only). A run that captured nothing returns
// { noCapture: true } — never conflate that with a request that really carried no `thinking`.
async function captureOnWire(port, model, overrides) {
  const captures = [];
  const server = http.createServer((req, res) => {
    let body = ""; req.on("data", (c) => (body += c));
    req.on("end", () => { captures.push(body); res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "capture-stop" } })); });
  });
  await new Promise((r) => server.listen(port, "127.0.0.1", r));
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${port}`;
  const queryOptions = {
    model, tools: [], permissionMode: "dontAsk", includePartialMessages: false,
    systemPrompt: PI_PROMPT, settingSources: [], canUseTool: denyAll,
    pathToClaudeCodeExecutable: CLAUDE_BIN, extraArgs: { "strict-mcp-config": null },
    ...overrides,
  };
  try {
    const q = query({ prompt: "Say OK", options: queryOptions });
    for await (const _ of q) { /* drain */ }
  } catch { /* expected 400 */ }
  server.close();
  delete process.env.ANTHROPIC_BASE_URL;
  for (const body of captures) {
    try {
      const j = JSON.parse(body);
      if (!j || !j.model) continue;
      // effort travels as output_config.effort on the wire (verified 2026-08-01), not top-level.
      return { model: j.model, thinking: j.thinking ?? null, outputConfig: j.output_config ?? null };
    } catch { /* skip non-JSON probes */ }
  }
  return { noCapture: true };
}

function fmtWire(r) {
  if (!r || r.noCapture) return "[NO CAPTURE]";
  return `model=${r.model} thinking=${JSON.stringify(r.thinking)} output_config=${JSON.stringify(r.outputConfig)}`;
}

async function captureThinkingOnWire(port, model, cap, reasoning) {
  const overrides = {};
  mirrorApplyThinking(overrides, cap, reasoning);
  return captureOnWire(port, model, overrides);
}

async function testAppliedThinkingScenarios() {
  console.log("\n===== E: applyThinking scenarios on the wire (post-fix) =====");
  const scenarios = [
    { label: "haiku, reasoning=undefined -> thinking disabled", model: "haiku", cap: HAIKU_CAP, reasoning: undefined },
    { label: "haiku, reasoning=medium -> thinking enabled budget_tokens=8192", model: "haiku", cap: HAIKU_CAP, reasoning: "medium" },
    { label: "default(adaptive), reasoning=undefined -> thinking disabled", model: "default", cap: ADAPTIVE_CAP, reasoning: undefined },
    { label: "default(adaptive), reasoning=high -> adaptive + output_config.effort=high", model: "default", cap: ADAPTIVE_CAP, reasoning: "high" },
    { label: "default(adaptive), reasoning=xhigh -> adaptive + output_config.effort=xhigh", model: "default", cap: ADAPTIVE_CAP, reasoning: "xhigh" },
    { label: "default(adaptive), reasoning=max -> adaptive + output_config.effort=max", model: "default", cap: ADAPTIVE_CAP, reasoning: "max" },
    { label: "claude-sonnet-4-6(not thinking-locked), reasoning=undefined -> thinking disabled", model: "claude-sonnet-4-6", cap: SONNET_46_CAP, reasoning: undefined },
  ];
  let port = 8801;
  for (const s of scenarios) {
    const result = await captureThinkingOnWire(port++, s.model, s.cap, s.reasoning);
    console.log(`  [${s.label}] ${fmtWire(result)}`);
  }
}

// --- F: CLI fill-in + thinking-locked models on the wire --------------------------------
// Covers the two README claims E does not reach: the CLI adding `thinking` on its own when only
// `effort` is set, and the thinking-locked models (thinking-locked.ts THINKING_LOCKED_MODEL_IDS) where
// thinking: disabled, settings.alwaysThinkingEnabled: false, and both together are all discarded.
// Aliases come from C, because the alias set is account-dependent.
// MIRRORS thinking-locked.ts THINKING_LOCKED_MODEL_IDS (kept in sync manually, like the converter above).
const THINKING_LOCKED_NEEDLES = ["fable", "opus-5-5", "sonnet-5-5", "haiku-5-5"];

function thinkingLockedAliases(models) {
  if (!models) return [];
  const hit = (s) => THINKING_LOCKED_NEEDLES.some((needle) => `${s ?? ""}`.toLowerCase().includes(needle));
  return models.filter((m) => hit(m.value) || hit(m.resolvedModel)).map((m) => m.value);
}

async function testCliFillInAndLocked(models, startPort) {
  console.log("\n===== F: CLI fill-in + thinking-locked models =====");
  let port = startPort;

  const effortOnly = await captureOnWire(port++, "default", { effort: "high" });
  console.log(`  [F1 default, effort=high, no thinking] ${fmtWire(effortOnly)}`);

  const aliases = thinkingLockedAliases(models);
  if (!aliases.length) {
    console.log(`  [F4-F6] (no alias matching ${JSON.stringify(THINKING_LOCKED_NEEDLES)} in supportedModels(); skipped)`);
    return;
  }
  const lockedScenarios = [
    { label: "F4 thinking=disabled", overrides: { thinking: { type: "disabled" } } },
    { label: "F5 settings.alwaysThinkingEnabled=false", overrides: { settings: { alwaysThinkingEnabled: false } } },
    { label: "F6 both", overrides: { thinking: { type: "disabled" }, settings: { alwaysThinkingEnabled: false } } },
  ];
  for (const alias of aliases) {
    for (const s of lockedScenarios) {
      const r = await captureOnWire(port++, alias, s.overrides);
      console.log(`  [${s.label} @ ${alias}] ${fmtWire(r)}`);
    }
  }
}

// Mirrors DEFAULT_CLAUDE_ENTRYPOINT for direct SDK runs alongside the provider's default.
const VERIFY_PROVIDER_ENTRYPOINT = "my-ps10";

// --- G: prompt-cache wire (local fake server, free) ---------------------------------------
// MIRRORS the wire-relevant part of index.ts's streamClaudeAgentSdk queryOptions: title
// (sessionKey ?? "pi"), persistSession: false, the default entrypoint, and
// env.CLAUDE_CODE_PROMPT_CACHE_TTL written only for promptCacheTtl "1h" / "5m", and
// FORCE_PROMPT_CACHING_5M dropped from the parent env only for "1h" (kept in sync manually, like the
// converter above; index.ts drift itself is covered by test/prompt-cache.test.ts).
// The base env of every arm drops CLAUDE_CODE_PROMPT_CACHE_TTL and FORCE_PROMPT_CACHING_5M, so a
// value in the caller's shell cannot change which TTL an arm observes; an arm that needs either
// variable in its parent env adds it back explicitly (parentTtlEnv, parentForce5m).
// Every arm points ANTHROPIC_BASE_URL (through options.env) at a 127.0.0.1 server answering 400,
// so no request reaches the API. Only request bodies are printed; headers carry the auth token and stay in
// memory, where captureRun compares them to fold a re-sent request.
// Each check is recorded through check(); a control arm is recorded as a check that passes only
// when the control shows the failure it is meant to catch, and a precondition as a check that passes only
// when the comparison it guards can tell what its label claims.
const G_CWD = join(__dirname, "..");
const G_TITLE = "session:verify-g";
// With no title, a trivial prompt ("Say OK", 6 chars) drew no session-naming request while a 74-char sentence
// drew one (observed 2026-10-07, SDK 0.3.286, streaming input, model haiku, 127.0.0.1 fake server). A short
// prompt would make the no-title control pass vacuously, so G uses the sentence below.
const G_PROMPT = "USER:\nPlease summarize what this repository does and list the main entry points.";
const TITLE_REQUEST_MARKER = "naming a coding session";
const G_QUIET_MS = 2500;
const G_MAX_WAIT_MS = 30000;
const CLAUDE_PROJECTS_DIR = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "projects");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const gChecks = [];
const TTL_ENV_NAMES = ["CLAUDE_CODE_PROMPT_CACHE_TTL", "FORCE_PROMPT_CACHING_5M"];
const G_BASE_ENV = Object.fromEntries(Object.entries(process.env).filter(([name]) => !TTL_ENV_NAMES.includes(name.toUpperCase())));
const CACHE_CONTROL_LIMIT = 4;

function check(label, ok, detail = "") {
  gChecks.push({ label, ok });
  console.log(`  [${ok ? "PASS" : "FAIL"}] ${label}${detail ? ` -- ${detail}` : ""}`);
  if (!ok) process.exitCode = 1;
}

async function waitIdle(requests) {
  const start = Date.now();
  let seen = requests.length;
  let lastChange = Date.now();
  while (Date.now() - start < G_MAX_WAIT_MS) {
    await sleep(100);
    if (requests.length !== seen) { seen = requests.length; lastChange = Date.now(); }
    if (Date.now() - lastChange >= G_QUIET_MS) return;
  }
}

// Production hands query() an AsyncIterable of one SDKUserMessage (index.ts buildPromptStream), i.e.
// streaming-input mode; G mirrors that shape.
function promptStream(content) {
  const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content;
  return (async function* () {
    yield { type: "user", message: { role: "user", content: blocks }, parent_tool_use_id: null, session_id: "prompt" };
  })();
}

// Mirror of index.ts: only "1h" / "5m" write the variable; "auto" and unset leave the env alone.
function ttlEnvFor(promptCacheTtl) {
  return promptCacheTtl === "1h" || promptCacheTtl === "5m" ? { CLAUDE_CODE_PROMPT_CACHE_TTL: promptCacheTtl } : {};
}

// Mirror of index.ts: "1h" drops FORCE_PROMPT_CACHING_5M from the parent env, matching the name
// case-insensitively; every other setting passes the parent env through.
function parentEnvFor(promptCacheTtl, parentEnv) {
  if (promptCacheTtl !== "1h") return parentEnv;
  return Object.fromEntries(Object.entries(parentEnv).filter(([name]) => name.toUpperCase() !== "FORCE_PROMPT_CACHING_5M"));
}

async function captureRun({ systemPrompt, prompt = G_PROMPT, title, persistSession, promptCacheTtl, parentTtlEnv, parentForce5m }) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const bodyBytes = Buffer.concat(chunks);
      requests.push({ method: req.method, path: req.url ?? "", body: bodyBytes.toString("utf-8"), bodyBytes, headers: req.headers });
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "capture-stop" } }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const q = query({
    prompt: promptStream(prompt),
    options: {
      model: MODEL, pathToClaudeCodeExecutable: CLAUDE_BIN, cwd: G_CWD, includePartialMessages: true,
      tools: [], permissionMode: "dontAsk", systemPrompt, settingSources: [], canUseTool: denyAll,
      extraArgs: { "strict-mcp-config": null },
      env: {
        ...parentEnvFor(promptCacheTtl, {
          ...G_BASE_ENV, ...(parentTtlEnv ? { CLAUDE_CODE_PROMPT_CACHE_TTL: parentTtlEnv } : {}),
          ...(parentForce5m ? { FORCE_PROMPT_CACHING_5M: parentForce5m } : {}),
        }),
        CLAUDE_CODE_ENTRYPOINT: VERIFY_PROVIDER_ENTRYPOINT, ...ttlEnvFor(promptCacheTtl), ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
      },
      ...(title !== undefined ? { title } : {}),
      ...(persistSession !== undefined ? { persistSession } : {}),
    },
  });
  const watchdog = setTimeout(() => { try { q.close(); } catch { /* ignore */ } }, G_MAX_WAIT_MS * 2);
  // The init message carries the CLI's session id, which the CLI also writes into the body (withSessionIdReplaced).
  let sessionId;
  try {
    for await (const message of q) {
      if (sessionId === undefined && message?.type === "system" && message.subtype === "init" && typeof message.session_id === "string") sessionId = message.session_id;
    }
  } catch { /* expected 400 */ }
  clearTimeout(watchdog);
  await waitIdle(requests);
  try { q.close(); } catch { /* ignore */ }
  server.close();
  server.closeAllConnections?.();
  const posts = requests
    .filter((r) => r.method === "POST" && r.path.split("?")[0] === "/v1/messages")
    .map((r) => {
      try { return { json: JSON.parse(r.body), bodyBytes: r.bodyBytes, headers: r.headers }; } catch { return { json: null, bodyBytes: r.bodyBytes, headers: r.headers }; }
    });
  const isTitle = (m) => JSON.stringify(m.json?.system ?? "").includes(TITLE_REQUEST_MARKER);
  // The fake server answers 400 on purpose, and the CLI re-sends the request. Two kinds of re-send are
  // folded into the request they repeat, at most one of each kind per request:
  //   display: since CLI 2.1.295, a main request copy that differs only in thinking.display (the "updates"
  //            display and its beta header are dropped);
  //   beta:    since CLI 2.1.318, a copy whose body is byte-identical and whose only different header is
  //            anthropic-beta (the first request alone carries thinking-token-count-2026-05-13; observed
  //            2026-11-06 on 3 of 3 captures of the main request, where the copy sits between the first request
  //            and the display copy, and on 2 of 2 captures of the session-naming (title) request). The beta fold
  //            applies to a main request and to a title request alike, each against its own kind only.
  // A second re-send of a kind, or a duplicate that differs anywhere else (another header, a byte of the body)
  // or not at all, stays visible as a request of its own.
  const headerNamesDiffering = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((n) => a[n] !== b[n]).sort();
  const betaOnlyResend = (f, m) => f.bodyBytes.equals(m.bodyBytes) && headerNamesDiffering(f.headers, m.headers).join() === "anthropic-beta";
  const messages = [];
  const foldedDisplay = new Set();
  const foldedBeta = new Set();
  let retriesDisplay = 0;
  let retriesBeta = 0;
  let retriesTitleBeta = 0;
  for (const m of posts) {
    const mIsTitle = isTitle(m);
    const originals = !m.json ? [] : messages.filter((f) => f.json && isTitle(f) === mIsTitle);
    const betaOf = originals.find((f) => !foldedBeta.has(f) && betaOnlyResend(f, m));
    if (betaOf) {
      foldedBeta.add(betaOf);
      if (mIsTitle) retriesTitleBeta += 1;
      else retriesBeta += 1;
      continue;
    }
    const displayOf = mIsTitle ? undefined : originals.find((f) => !foldedDisplay.has(f) && diffPaths(f.json, m.json).join() === "$.thinking.display");
    if (displayOf) {
      foldedDisplay.add(displayOf);
      retriesDisplay += 1;
    } else messages.push(m);
  }
  return {
    requestLines: requests.map((r) => `${r.method} ${r.path.split("?")[0]}`),
    sessionId,
    messages,
    retries: retriesDisplay + retriesBeta,
    retriesDisplay,
    retriesBeta,
    retriesTitleBeta,
    titleRequests: messages.filter(isTitle),
    mainRequests: messages.filter((m) => !isTitle(m)),
  };
}

function diffPaths(a, b, path = "$", out = []) {
  if (a === b) return out;
  const bothObjects = a !== null && b !== null && typeof a === "object" && typeof b === "object";
  if (!bothObjects || Array.isArray(a) !== Array.isArray(b)) { out.push(path); return out; }
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) diffPaths(a[key], b[key], `${path}.${key}`, out);
  return out;
}

function withoutUserId(body) {
  const clone = JSON.parse(JSON.stringify(body));
  if (clone?.metadata) delete clone.metadata.user_id;
  return clone;
}

// CLI 2.1.318 may add a reminder line `<total_tokens>N tokens left</total_tokens>` (the CLAUDE_CODE_TOTAL_TOKENS_REMINDER
// setting; observed 2026-11-06 in the `# Environment` text of messages[1] of one arm only, followed by a blank line).
// Every main-body comparison removes it (comparableMainBody), from the string values under "text" / "content" inside
// `messages`, as the whole line plus the line break and at most one blank line after it. Returns the cloned body and
// the number of lines removed; the count is logged and takes no part in a verdict. Anything else that differs,
// including the same line elsewhere in the body or in another form, stays a difference (the session id aside,
// withSessionIdReplaced).
const TOTAL_TOKENS_LINE = /^<total_tokens>\d+ tokens left<\/total_tokens>$(?:\r?\n){0,2}/gm;

function withoutTotalTokensLines(body) {
  let removed = 0;
  const strip = (text) => text.replace(TOTAL_TOKENS_LINE, () => { removed += 1; return ""; });
  const walk = (value) => {
    if (Array.isArray(value)) return value.map(walk);
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, (key === "text" || key === "content") && typeof child === "string" ? strip(child) : walk(child)]));
  };
  const clone = body?.messages === undefined ? body : { ...body, messages: walk(body.messages) };
  return { body: clone, removed };
}

// The CLI writes values derived from its own session id into the body: metadata.user_id, and, seen on 2026-11-24 on
// CLI 2.1.330 and 2.1.331, the scratchpad path in the `# Environment` text of messages[1]
// (`Scratchpad directory: <temp>\claude\<hash>\<session id>\scratchpad`, followed by an instruction). The comparison
// had passed on CLI 2.1.330 on 2026-11-21, so the line is not tied to the CLI version. Two captureRun calls are two
// sessions, so every main-body comparison replaces the arm's own session id (from its init message) with
// SESSION_ID_PLACEHOLDER in every string of the body. Returns the cloned body and the number of replacements; the
// count is logged and takes no part in a verdict. A session-scoped value that is not the session id stays a
// difference; the same-options precondition of section G shows it.
const SESSION_ID_PLACEHOLDER = "<session-id>";

function withSessionIdReplaced(body, sessionId) {
  let replaced = 0;
  if (typeof sessionId !== "string" || sessionId === "") return { body, replaced };
  const walk = (value) => {
    if (typeof value === "string") {
      const parts = value.split(sessionId);
      replaced += parts.length - 1;
      return parts.join(SESSION_ID_PLACEHOLDER);
    }
    if (Array.isArray(value)) return value.map(walk);
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, walk(child)]));
  };
  return { body: walk(body), replaced };
}

// One normalization for every main-body comparison of section G: metadata.user_id removed (withoutUserId), the arm's
// own session id replaced (withSessionIdReplaced), the <total_tokens> line removed (withoutTotalTokensLines).
// `captured` is the body with only metadata.user_id removed, the form saveBodyDiff writes.
function comparableMainBody(arm) {
  const captured = withoutUserId(arm.mainRequests[0].json);
  const replaced = withSessionIdReplaced(captured, arm.sessionId);
  const stripped = withoutTotalTokensLines(replaced.body);
  return { body: stripped.body, captured, sessionIdReplaced: replaced.replaced, totalTokensRemoved: stripped.removed };
}

function valueAtPath(root, path) {
  let value = root;
  for (const key of path.split(".").slice(1)) {
    if (value === null || typeof value !== "object") return undefined;
    value = value[key];
  }
  return value;
}

// Evidence for a failed body comparison. Only called when VERIFY_G_SAVE_DIR is set: writes the value of each
// differing path (up to 20) from both bodies as raw text, and both compared bodies as JSON, into that directory.
// Returns the written file names. It does not take part in any verdict.
function saveBodyDiff(dir, label, aBody, bBody, paths) {
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:.]/g, "");
  const asText = (value) => (typeof value === "string" ? value : value === undefined ? "<absent>" : JSON.stringify(value, null, 2));
  const written = [];
  const put = (name, content) => {
    const file = join(dir, `${label}-${stamp}-${name}`);
    writeFileSync(file, content, "utf-8");
    written.push(file);
  };
  paths.slice(0, 20).forEach((path, i) => {
    const slug = `${i}-${path.replace(/[^A-Za-z0-9_.-]/g, "_")}`;
    put(`${slug}-a-titled.txt`, asText(valueAtPath(aBody, path)));
    put(`${slug}-b-untitled.txt`, asText(valueAtPath(bBody, path)));
  });
  put("body-a-titled.json", JSON.stringify(aBody, null, 2));
  put("body-b-untitled.json", JSON.stringify(bBody, null, 2));
  return written;
}

// cache_control entries of a /v1/messages body, in the order the API reads them: tools, then system,
// then messages (the body's own key order puts messages before system). ttl is "5m" when absent.
function cacheControls(body) {
  const found = [];
  const walk = (value, where) => {
    if (!value || typeof value !== "object") return;
    if (value.cache_control) found.push({ where, raw: value.cache_control, ttl: value.cache_control.ttl ?? "5m" });
    for (const [key, child] of Object.entries(value)) if (key !== "cache_control") walk(child, `${where}.${key}`);
  };
  for (const key of ["tools", "system", "messages"]) walk(body?.[key], key);
  return found;
}

const withinCacheControlLimit = (controls) => controls.length <= CACHE_CONTROL_LIMIT;

// The API rejects a 1h entry that comes after a 5m entry; each violation is one such 1h entry.
function ttlOrderViolations(controls) {
  const firstShort = controls.findIndex((c) => c.ttl === "5m");
  if (firstShort < 0) return [];
  return controls
    .slice(firstShort + 1)
    .filter((c) => c.ttl === "1h")
    .map((c) => `${c.where} (1h) after ${controls[firstShort].where} (5m)`);
}

const ttlSequence = (controls) => controls.map((c) => c.ttl).join(",");

const cacheControlText = (text, cache_control) => ({ type: "text", text, ...(cache_control ? { cache_control } : {}) });

function snapshotProjects() {
  const entries = new Map();
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) { entries.set(p, "dir"); walk(p); }
      else if (e.isFile()) { const s = statSync(p); entries.set(p, `${s.size}:${s.mtimeMs}`); }
    }
  };
  if (existsSync(CLAUDE_PROJECTS_DIR)) walk(CLAUDE_PROJECTS_DIR);
  return entries;
}

async function transcriptArm(persistSession) {
  const sysNonce = `verify-g-sys-${randomBytes(6).toString("hex")}`;
  const userNonce = `verify-g-usr-${randomBytes(6).toString("hex")}`;
  const before = snapshotProjects();
  const run = await captureRun({
    systemPrompt: `${PI_PROMPT} ${sysNonce}`, prompt: `${G_PROMPT} ${userNonce}`, title: G_TITLE, persistSession,
  });
  const after = snapshotProjects();
  const changedJsonl = [...after]
    .filter(([p, sig]) => p.endsWith(".jsonl") && before.get(p) !== sig)
    .map(([p]) => p);
  const matched = [];
  for (const p of changedJsonl) {
    const text = readFileSync(p, "utf-8");
    const hit = { path: p, isNew: !before.has(p), sysNonce: text.includes(sysNonce), userNonce: text.includes(userNonce) };
    if (hit.sysNonce || hit.userNonce) matched.push(hit);
  }
  for (const hit of matched) if (hit.isNew) unlinkSync(hit.path);
  const newDirs = [...after].filter(([p, sig]) => sig === "dir" && !before.has(p)).map(([p]) => p).sort((a, b) => b.length - a.length);
  for (const dir of newDirs) {
    try { if (readdirSync(dir).length === 0) rmdirSync(dir); } catch { /* leave it */ }
  }
  const leftover = [...snapshotProjects()].filter(([p]) => !before.has(p)).length;
  return { run, matched, changedCount: changedJsonl.length, leftover };
}

async function testPromptCacheWire() {
  console.log("\n===== G: prompt-cache wire (fake server, no API request) =====");
  const nonce = `verify-g-${randomBytes(6).toString("hex")}`;
  const systemPrompt = `${PI_PROMPT} ${nonce}`;

  const titled = await captureRun({ systemPrompt, title: G_TITLE, persistSession: false });
  const untitled = await captureRun({ systemPrompt, persistSession: false });
  const mutated = await captureRun({ systemPrompt: `${systemPrompt}x`, title: G_TITLE, persistSession: false });
  // the same options as `titled`, for the precondition that two sessions give the same normalized main body
  const titled2 = await captureRun({ systemPrompt, title: G_TITLE, persistSession: false });
  console.log(`  titled   requests: ${JSON.stringify(titled.requestLines)}`);
  console.log(`  untitled requests: ${JSON.stringify(untitled.requestLines)}`);
  console.log(`  titled2  requests: ${JSON.stringify(titled2.requestLines)}`);
  console.log(`  session ids (from each arm's init message): titled=${titled.sessionId ?? "(none)"} untitled=${untitled.sessionId ?? "(none)"} mutated=${mutated.sessionId ?? "(none)"} titled2=${titled2.sessionId ?? "(none)"}`);
  console.log(`  main-request retries folded (differ only in thinking.display, or byte-identical body with only anthropic-beta different): titled=${titled.retries} untitled=${untitled.retries} mutated=${mutated.retries}`);
  console.log(`    of which thinking.display only: titled=${titled.retriesDisplay} untitled=${untitled.retriesDisplay} mutated=${mutated.retriesDisplay}; anthropic-beta only: titled=${titled.retriesBeta} untitled=${untitled.retriesBeta} mutated=${mutated.retriesBeta}`);
  console.log(`  session-naming (title) request re-sends folded (byte-identical body, only anthropic-beta different): titled=${titled.retriesTitleBeta} untitled=${untitled.retriesTitleBeta} mutated=${mutated.retriesTitleBeta}`);

  check("title given: exactly one /v1/messages request", titled.messages.length === 1, `got ${titled.messages.length}`);
  check("title given: no session-naming request", titled.titleRequests.length === 0, `got ${titled.titleRequests.length}`);
  check(
    "control, no title: two /v1/messages requests, one of them session-naming",
    untitled.messages.length === 2 && untitled.titleRequests.length === 1,
    `messages=${untitled.messages.length} titleRequests=${untitled.titleRequests.length}`,
  );

  const haveMain = [titled, untitled, mutated, titled2].every((arm) => arm.mainRequests.length === 1);
  check("one main request per arm (needed for the body comparison)", haveMain);
  if (haveMain) {
    const titledCmp = comparableMainBody(titled);
    const untitledCmp = comparableMainBody(untitled);
    const mutatedCmp = comparableMainBody(mutated);
    const titled2Cmp = comparableMainBody(titled2);
    console.log(`  <total_tokens> reminder lines removed before the title/untitled body comparison (a count, not a verdict): titled=${titledCmp.totalTokensRemoved} untitled=${untitledCmp.totalTokensRemoved}`);
    console.log(`  session id replaced in the main bodies before the comparisons (a count, not a verdict): titled=${titledCmp.sessionIdReplaced} untitled=${untitledCmp.sessionIdReplaced} mutated=${mutatedCmp.sessionIdReplaced} titled2=${titled2Cmp.sessionIdReplaced}`);
    const baseline = diffPaths(titledCmp.body, titled2Cmp.body);
    check("precondition, the same options twice: the two titled main bodies are identical after the normalization", baseline.length === 0, baseline.length ? `differs at ${baseline.join(", ")}` : "");
    const same = diffPaths(titledCmp.body, untitledCmp.body);
    check(
      "main request body is identical with and without title, except metadata.user_id and the session id",
      same.length === 0,
      same.length ? `differs at ${same.join(", ")}${baseline.length ? " (the same-options precondition failed too, so this is not shown to be the title)" : ""}` : "",
    );
    if (same.length && process.env.VERIFY_G_SAVE_DIR) {
      // the bodies are saved with metadata.user_id removed, before the session id replacement and the line removal;
      // `same` was computed on the normalized copies
      try {
        const files = saveBodyDiff(resolvePath(process.env.VERIFY_G_SAVE_DIR), "g-main-body-diff", titledCmp.captured, untitledCmp.captured, same);
        console.log(`  saved the compared texts of the failed body comparison (${files.length} files): ${files.join(", ")}`);
      } catch (err) {
        console.log(`  could not save the compared texts: ${err?.message ?? err}`);
      }
    }
    // normalized the same way: a control that differed only in a session-scoped value would pass without showing that
    // the comparison sees a change of the system prompt
    const control = diffPaths(titledCmp.body, mutatedCmp.body);
    check("control, systemPrompt changed by one character: the comparison reports a difference under $.system", control.some((path) => path.startsWith("$.system.")), `differs at ${control.join(", ") || "nothing"}`);
  }

  const ttl1h = await captureRun({ systemPrompt, title: G_TITLE, persistSession: false, promptCacheTtl: "1h" });
  const ttl5m = await captureRun({ systemPrompt, title: G_TITLE, persistSession: false, promptCacheTtl: "5m" });
  const fiveInjected = await captureRun({
    systemPrompt, title: G_TITLE, persistSession: false,
    prompt: [cacheControlText(G_PROMPT), ...Array.from({ length: 5 }, (_, i) => cacheControlText(` part ${i}`, { type: "ephemeral" }))],
  });
  const shortBeforeLong = await captureRun({
    systemPrompt, title: G_TITLE, persistSession: false,
    prompt: [cacheControlText(G_PROMPT, { type: "ephemeral" }), cacheControlText(" second part")],
  });
  const oneHourAfterSystem = await captureRun({
    systemPrompt, title: G_TITLE, persistSession: false, promptCacheTtl: "5m",
    prompt: [cacheControlText(G_PROMPT, { type: "ephemeral", ttl: "1h" }), cacheControlText(" second part")],
  });
  const parent5mAuto = await captureRun({ systemPrompt, title: G_TITLE, persistSession: false, promptCacheTtl: "auto", parentTtlEnv: "5m" });
  const parent5mSet1h = await captureRun({ systemPrompt, title: G_TITLE, persistSession: false, promptCacheTtl: "1h", parentTtlEnv: "5m" });
  const parentForceAuto = await captureRun({ systemPrompt, title: G_TITLE, persistSession: false, promptCacheTtl: "auto", parentForce5m: "1" });
  const parentForce1h = await captureRun({ systemPrompt, title: G_TITLE, persistSession: false, promptCacheTtl: "1h", parentForce5m: "1" });
  const arms = [["auto", titled], ["1h", ttl1h], ["5m", ttl5m]];
  const bodyOf = (run) => (run.mainRequests.length === 1 ? run.mainRequests[0].json : null);
  const controlsOf = (run) => cacheControls(bodyOf(run));
  console.log(`  cache_control ttl sequence: ${arms.map(([name, run]) => `${name}=[${ttlSequence(controlsOf(run))}]`).join(" ")}`);

  const cacheArms = [ttl1h, ttl5m, fiveInjected, shortBeforeLong, oneHourAfterSystem, parent5mAuto, parent5mSet1h, parentForceAuto, parentForce1h];
  check(
    "one main request and no session-naming request in each ttl and injected-cache_control arm",
    cacheArms.every((run) => run.mainRequests.length === 1 && run.titleRequests.length === 0),
    cacheArms.map((run) => `main=${run.mainRequests.length}/title=${run.titleRequests.length}`).join(" "),
  );
  for (const [name, run] of arms) {
    const controls = controlsOf(run);
    check(
      `promptCacheTtl ${name}: the main request carries 1 to ${CACHE_CONTROL_LIMIT} cache_control entries`,
      controls.length >= 1 && withinCacheControlLimit(controls),
      `count=${controls.length} at ${controls.map((c) => c.where).join(", ")}`,
    );
    const violations = ttlOrderViolations(controls);
    check(
      `promptCacheTtl ${name}: no 1h cache_control entry comes after a 5m one`,
      controls.length >= 1 && violations.length === 0,
      violations.length ? violations.join("; ") : `sequence=[${ttlSequence(controls)}]`,
    );
  }
  const injectedControls = controlsOf(fiveInjected);
  check(
    "control, five cache_control blocks injected into the prompt: the limit check reports a violation",
    injectedControls.length >= 5 && !withinCacheControlLimit(injectedControls),
    `count=${injectedControls.length} limit=${CACHE_CONTROL_LIMIT}`,
  );
  const orderControls = controlsOf(shortBeforeLong);
  const orderViolations = ttlOrderViolations(orderControls);
  check(
    "control, a 5m cache_control block injected ahead of the CLI's 1h one: the order check reports a violation while the count stays within the limit",
    orderViolations.length > 0 && withinCacheControlLimit(orderControls),
    `count=${orderControls.length} sequence=[${ttlSequence(orderControls)}] ${orderViolations.join("; ")}`,
  );

  const crossControls = controlsOf(oneHourAfterSystem);
  const crossViolations = ttlOrderViolations(crossControls);
  check(
    "control, a 1h cache_control block injected into the messages under promptCacheTtl 5m (system entries are 5m): the order check reports a violation while the count stays within the limit",
    crossViolations.length > 0 && withinCacheControlLimit(crossControls),
    `count=${crossControls.length} sequence=[${ttlSequence(crossControls)}] ${crossViolations.join("; ")}`,
  );

  const rawTtls = (run) => controlsOf(run).map((c) => c.raw.ttl);
  check(
    "promptCacheTtl 1h: every cache_control entry on the wire has ttl 1h",
    rawTtls(ttl1h).length >= 1 && rawTtls(ttl1h).every((ttl) => ttl === "1h"),
    `ttl=[${rawTtls(ttl1h).map((ttl) => ttl ?? "none").join(",")}]`,
  );
  check(
    "promptCacheTtl 5m: every cache_control entry on the wire has no ttl",
    rawTtls(ttl5m).length >= 1 && rawTtls(ttl5m).every((ttl) => ttl === undefined),
    `ttl=[${rawTtls(ttl5m).map((ttl) => ttl ?? "none").join(",")}]`,
  );
  check(
    "promptCacheTtl auto: every cache_control entry on the wire has ttl 1h (subscription auth on this machine; API-key or cloud auth gives 5m)",
    rawTtls(titled).length >= 1 && rawTtls(titled).every((ttl) => ttl === "1h"),
    `ttl=[${rawTtls(titled).map((ttl) => ttl ?? "none").join(",")}]`,
  );
  check(
    "control, promptCacheTtl 1h versus 5m: the ttl values on the wire differ",
    rawTtls(ttl1h).length >= 1 && rawTtls(ttl5m).length >= 1 && ttlSequence(controlsOf(ttl1h)) !== ttlSequence(controlsOf(ttl5m)),
    `1h=[${ttlSequence(controlsOf(ttl1h))}] 5m=[${ttlSequence(controlsOf(ttl5m))}]`,
  );
  check(
    "parent env 5m with promptCacheTtl auto: the entries stay 5m (the provider adds nothing)",
    rawTtls(parent5mAuto).length >= 1 && rawTtls(parent5mAuto).every((ttl) => ttl === undefined),
    `ttl=[${rawTtls(parent5mAuto).map((ttl) => ttl ?? "none").join(",")}]`,
  );
  check(
    "parent env 5m with promptCacheTtl 1h: the entries become 1h (the setting wins over the parent env; auto already gives 1h here, so only this arm shows the 1h setting has an effect)",
    rawTtls(parent5mSet1h).length >= 1 && rawTtls(parent5mSet1h).every((ttl) => ttl === "1h"),
    `ttl=[${rawTtls(parent5mSet1h).map((ttl) => ttl ?? "none").join(",")}]`,
  );
  check(
    "control, parent env FORCE_PROMPT_CACHING_5M=1 with promptCacheTtl auto: the entries are 5m (the variable reaches the CLI and forces 5m)",
    rawTtls(parentForceAuto).length >= 1 && rawTtls(parentForceAuto).every((ttl) => ttl === undefined),
    `ttl=[${rawTtls(parentForceAuto).map((ttl) => ttl ?? "none").join(",")}]`,
  );
  check(
    "parent env FORCE_PROMPT_CACHING_5M=1 with promptCacheTtl 1h: the entries are 1h (the setting drops the variable)",
    rawTtls(parentForce1h).length >= 1 && rawTtls(parentForce1h).every((ttl) => ttl === "1h"),
    `ttl=[${rawTtls(parentForce1h).map((ttl) => ttl ?? "none").join(",")}]`,
  );

  const persisted = await transcriptArm(false);
  console.log(`  persistSession:false requests: ${JSON.stringify(persisted.run.requestLines)}`);
  check(
    "persistSession:false: no CC transcript contains the run's nonces",
    persisted.matched.length === 0,
    `changed .jsonl files=${persisted.changedCount} matched=${persisted.matched.length}`,
  );
  const control = await transcriptArm(undefined);
  console.log(`  persistSession unset requests: ${JSON.stringify(control.run.requestLines)}`);
  const only = control.matched[0];
  check(
    "control, persistSession unset: exactly one new CC transcript contains a nonce",
    control.matched.length === 1 && only.isNew,
    `matched=${control.matched.length} systemNonceFound=${only?.sysNonce} userNonceFound=${only?.userNonce} removed=${control.matched.filter((h) => h.isNew).length} leftoverNewEntries=${control.leftover}`,
  );

  const failed = gChecks.filter((c) => !c.ok).length;
  console.log(`  G summary: ${gChecks.length} checks, ${failed} failed`);
}

// --- H: prompt-cache read-back over three turns (BILLED unless VERIFY_H_FAKE=1) -----------------------
// Production sends every turn as a fresh query() whose prompt is the whole history flattened into one
// user message (index.ts buildPromptBlocks). H does the same with a synthetic history over three turns:
//   warm-up an unmeasured request sent first in every arm, with the arm's own system prompt (nonce included),
//           model and options and a separate user message (prompt-layouts.mjs hWarmupContext) that starts
//           differently from turn 1, so no measured turn can read its cache entry. It keeps whatever the first
//           request of an arm does differently out of the measured turns (in the billed run of 2026-10-07 turn 1
//           of the shipped 4.6 arm was 28 tokens shorter than turn 1 of the pre-change arm and turn 2 read
//           nothing; the cause is UNKNOWN). It belongs to no series and to no read-back rule.
//   turn 1  one long user message
//   turn 2  + an assistant message calling 12 tools in parallel + the 12 results
//   turn 3  + an assistant reply + a follow-up user message
// and reads cacheRead / cacheWrite from result.usage (main agent loop only) of each turn. One rule for
// every model (prompt-layouts.mjs incrementalRead): turn n read >= 0.9 x (turn n-1 read + write).
// Precondition of the two sonnet-4-6 arms: their turn 1 is the same request except for the nonce, so the token
// totals (input + read + write) of their turn 1 must agree within TURN1_TOTAL_TOLERANCE (prompt-layouts.mjs, with
// the derivation of the value). If not, both 4.6 verdicts are INCONCLUSIVE, whatever the read-back rule says,
// since a turn 2 that reads nothing could then be a prefix turn 1 never wrote.
//   sonnet-4-6, shipped layout       must read back incrementally on turns 2 and 3 (the 12-parallel turn
//                                    adds one block).
//   sonnet-4-6, pre-change layout    control: the 12-parallel turn must NOT read back; the pre-change
//                                    layout adds 26 text blocks, past the 20-position lookback window.
//                                    Counts only if the shipped-layout arm passed in the same run.
//   sonnet-5-5, shipped layout       pinned as the known limitation: no incremental read, because the CLI
//                                    puts the only conversation-side breakpoint on a trailing system
//                                    message. It is also the negative control of the rule: if it ever
//                                    reads back, H fails, since the model split the design rests on changed.
// Each arm has its own nonce in the system prompt, so arms and repeated runs share no cache entries. The
// padding is all in the conversation, so a request that misses it reads almost nothing and the rule can
// tell the arms apart. A precondition that does not hold (no result, a model key other than the one
// asked for, nothing written on turn 1, a request shape other than the expected one) is reported as
// INCONCLUSIVE, never as pass or fail. The free checks come first: layout mirrors, then the warm-up and
// the three turns of every arm sent to a local server on 127.0.0.1 and read off the wire. Billed turns
// start only if all of those pass. The free phase also requires that the warm-up and turn 1 of the two
// sonnet-4-6 arms reach the wire as the same request once the nonce is masked.
// VERIFY_H_FAKE=1 stops after that phase and takes usage from a small cache model in the local server
// (positions, 20-position lookback, 1024-token minimum), so no request leaves the machine and the
// verdicts test this harness only. VERIFY_H_SIM_LOOKBACK=<n> and VERIFY_H_SIM_IGNORE_TAIL_SYSTEM=1
// bend that model to show that the control and the pin can go red. VERIFY_H_SIM_TURN1_SKEW=<tokens> makes
// the measured turn 1 of the shipped 4.6 arm that many tokens shorter and gives it another prefix hash (the
// shape of the billed run of 2026-10-07) to show that the turn-1 precondition turns a miss into INCONCLUSIVE.
// All three need VERIFY_H_FAKE=1.
const H_MODEL_46 = process.env.VERIFY_H_MODEL_46 ?? "claude-sonnet-4-6";
const H_MODEL_55 = process.env.VERIFY_H_MODEL_55 ?? "claude-sonnet-5-5";
const H_TITLE = "session:verify-h";
const H_FAKE = process.env.VERIFY_H_FAKE === "1";
const H_SIM_LOOKBACK = Number(process.env.VERIFY_H_SIM_LOOKBACK ?? 20);
const H_SIM_IGNORE_TAIL_SYSTEM = process.env.VERIFY_H_SIM_IGNORE_TAIL_SYSTEM === "1";
const H_SIM_TURN1_SKEW = Number(process.env.VERIFY_H_SIM_TURN1_SKEW ?? 0);
const H_SIM_MIN_CACHEABLE_TOKENS = 1024;
const H_TURN_TIMEOUT_MS = 240000;
const H_CONTEXTS = hTurnContexts();
const H_WARMUP_CONTEXT = hWarmupContext();
const H_ARMS = [
  { id: "46-new", label: "sonnet-4-6, shipped layout", model: H_MODEL_46, layout: buildBlocksNew, placement: "last-user-block" },
  { id: "46-old", label: "sonnet-4-6, pre-change layout (control)", model: H_MODEL_46, layout: buildBlocksOld, placement: "last-user-block" },
  { id: "55-new", label: "sonnet-5-5, shipped layout", model: H_MODEL_55, layout: buildBlocksNew, placement: "trailing-system" },
];
const hChecks = [];
const wireTrouble = new Map();

function hcheck(label, status, detail = "") {
  hChecks.push({ label, status });
  const tag = status === "pass" ? "PASS" : status === "fail" ? "FAIL" : "INCONCLUSIVE";
  console.log(`  [${tag}] ${label}${detail ? ` -- ${detail}` : ""}`);
  if (status === "fail") process.exitCode = 1;
  else if (status === "inconclusive" && !process.exitCode) process.exitCode = 3;
}

const hPassIf = (ok) => (ok ? "pass" : "fail");
const stripCacheControl = ({ cache_control, ...rest }) => rest;
const blockTokens = (block) => Math.ceil((typeof block.text === "string" ? block.text : JSON.stringify(stripCacheControl(block))).length / 4);

// Cache model of the local server: every block is one position; a breakpoint writes the hash of the
// prefix up to it and reads the deepest earlier entry found within H_SIM_LOOKBACK positions of it.
// H calls it without options. J's options (all off by default):
//   tailEntry  a breakpoint on a trailing role:system message also writes the prefix that ends just before that
//              message, so the next flattened call reads all but the previous call's trailing system message
//              (the real API on 2026-10-08, section J)
//   tailRead   on top of tailEntry, a read of such an entry also covers the current trailing system message, so
//              the flattened path reads back as much as the resident path (a red path: the paths read alike)
//   shortRead  every non-zero read comes back that many tokens short, written again (a red path)
function simulateUsage(body, store, skew = 0, { tailEntry = false, tailRead = false, shortRead = 0 } = {}) {
  const positions = [];
  const push = (role, block) => positions.push({ key: `${role}:${canonicalJson(stripCacheControl(block))}`, tokens: blockTokens(block), cc: !!block.cache_control });
  for (const tool of body.tools ?? []) push("tool", tool);
  for (const block of typeof body.system === "string" ? [{ type: "text", text: body.system }] : body.system ?? []) push("system", block);
  let messages = body.messages ?? [];
  let tailTokens = 0;
  if (H_SIM_IGNORE_TAIL_SYSTEM && messages.at(-1)?.role === "system") {
    const tail = messages.at(-1);
    tailTokens = (Array.isArray(tail.content) ? tail.content : [{ type: "text", text: String(tail.content) }]).reduce((sum, b) => sum + blockTokens(b), 0);
    messages = messages.slice(0, -1);
  }
  let tailStart = -1;
  for (const [mi, message] of messages.entries()) {
    if (mi === messages.length - 1 && message.role === "system") tailStart = positions.length;
    for (const block of Array.isArray(message.content) ? message.content : [{ type: "text", text: String(message.content) }]) push(message.role, block);
  }
  if (H_SIM_IGNORE_TAIL_SYSTEM && tailTokens > 0 && positions.length > 0) positions.at(-1).cc = true;
  if (skew > 0 && positions.length > 0) {
    positions[0].key += "#skew";
    const biggest = positions.reduce((m, p) => (p.tokens > m.tokens ? p : m), positions[0]);
    biggest.tokens = Math.max(1, biggest.tokens - skew);
  }
  const cumulative = [];
  const hashes = [];
  let tokens = 0;
  let hash = "";
  for (const p of positions) {
    tokens += p.tokens;
    hash = createHash("sha1").update(hash).update(p.key).digest("hex");
    cumulative.push(tokens);
    hashes.push(hash);
  }
  const breakpoints = positions.map((p, i) => (p.cc && cumulative[i] >= H_SIM_MIN_CACHEABLE_TOKENS ? i : -1)).filter((i) => i >= 0);
  const tailBreakpoint = tailStart > 0 && breakpoints.some((b) => b >= tailStart);
  let read = 0;
  let readPreTail = false;
  for (const b of breakpoints) {
    for (let p = b; p >= Math.max(0, b - H_SIM_LOOKBACK); p--) {
      if (store.has(hashes[p])) {
        if (cumulative[p] > read) { read = cumulative[p]; readPreTail = store.has(`pre-tail:${hashes[p]}`); }
        break;
      }
    }
  }
  if (tailRead && tailBreakpoint && readPreTail) read = Math.min(tokens, read + tokens - cumulative[tailStart - 1]);
  if (shortRead > 0 && read > 0) read = Math.max(0, read - shortRead);
  const cachedUpTo = Math.max(read, breakpoints.length ? cumulative[breakpoints.at(-1)] : 0);
  for (const b of breakpoints) store.add(hashes[b]);
  if (tailEntry && tailBreakpoint && cumulative[tailStart - 1] >= H_SIM_MIN_CACHEABLE_TOKENS) {
    store.add(hashes[tailStart - 1]);
    store.add(`pre-tail:${hashes[tailStart - 1]}`);
  }
  return { input: tokens + tailTokens - cachedUpTo, read, write: cachedUpTo - read };
}

function sseReply(model, usage) {
  const event = (name, data) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
  return (
    event("message_start", { type: "message_start", message: { id: "msg_fake", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null,
      usage: { input_tokens: usage.input, cache_creation_input_tokens: usage.write, cache_read_input_tokens: usage.read, output_tokens: 1 } } }) +
    event("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
    event("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OK" } }) +
    event("content_block_stop", { type: "content_block_stop", index: 0 }) +
    event("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } }) +
    event("message_stop", { type: "message_stop" })
  );
}

async function startFakeApi() {
  const taken = [];
  const store = new Set();
  let skewNext = 0;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const path = (req.url ?? "").split("?")[0];
      if (req.method === "POST" && path === "/v1/messages") {
        let body = null;
        try { body = JSON.parse(Buffer.concat(chunks).toString("utf-8")); } catch { /* keep null */ }
        const isMain = !!body && !JSON.stringify(body.system ?? "").includes(TITLE_REQUEST_MARKER);
        const skew = isMain ? skewNext : 0;
        if (isMain) skewNext = 0;
        const usage = body ? simulateUsage(body, store, skew) : { input: 0, read: 0, write: 0 };
        taken.push({ body, usage });
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(sseReply(body?.model ?? "unknown", usage));
        return;
      }
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "capture-stop" } }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { address, port } = server.address();
  return {
    baseUrl: `http://${address}:${port}`,
    taken,
    take: () => taken.splice(0),
    skewNextMain: (tokens) => { skewNext = tokens; },
    close: async () => { server.close(); server.closeAllConnections?.(); },
  };
}

async function hRunTurn({ model, systemPrompt, blocks, fake }) {
  const q = query({
    prompt: promptStream(blocks),
    options: {
      model, pathToClaudeCodeExecutable: CLAUDE_BIN, cwd: G_CWD, includePartialMessages: true,
      tools: [], permissionMode: "dontAsk", systemPrompt, settingSources: [], canUseTool: denyAll,
      extraArgs: { "strict-mcp-config": null },
      env: { ...G_BASE_ENV, CLAUDE_CODE_ENTRYPOINT: VERIFY_PROVIDER_ENTRYPOINT, ...(fake ? { ANTHROPIC_BASE_URL: fake.baseUrl } : {}) },
      title: H_TITLE, persistSession: false, thinking: { type: "disabled" },
    },
  });
  const watchdog = setTimeout(() => { try { q.close(); } catch { /* ignore */ } }, H_TURN_TIMEOUT_MS);
  let result;
  let error;
  try {
    for await (const m of q) if (m.type === "result") result = m;
  } catch (e) { error = String(e?.message ?? e); }
  clearTimeout(watchdog);
  if (fake) await waitIdle(fake.taken);
  try { q.close(); } catch { /* ignore */ }
  return { result, error, requests: fake ? fake.take() : [] };
}

function hUsage(result, model) {
  const u = result?.usage;
  if (!result || result.subtype !== "success" || result.is_error || !u) return undefined;
  const row = result.modelUsage?.[model];
  return {
    input: u.input_tokens, cacheRead: u.cache_read_input_tokens, cacheWrite: u.cache_creation_input_tokens, output: u.output_tokens,
    modelKeys: Object.keys(result.modelUsage ?? {}),
    rowAgrees: !!row && row.cacheReadInputTokens === u.cache_read_input_tokens && row.cacheCreationInputTokens === u.cache_creation_input_tokens,
  };
}

// The warm-up goes first (n = 0), then the three measured turns. Only the free phase takes the simulated skew.
async function hRunArm(arm, fake) {
  const nonce = `verify-h-${arm.id}-${randomBytes(6).toString("hex")}`;
  const systemPrompt = `${PI_PROMPT} ${nonce}`;
  const send = async (n, context, skew = 0) => {
    const blocks = arm.layout(context);
    if (fake && skew > 0) fake.skewNextMain(skew);
    const run = await hRunTurn({ model: arm.model, systemPrompt, blocks, fake });
    const mains = run.requests.filter((r) => r.body && !JSON.stringify(r.body.system ?? "").includes(TITLE_REQUEST_MARKER));
    const titles = run.requests.filter((r) => r.body && JSON.stringify(r.body.system ?? "").includes(TITLE_REQUEST_MARKER));
    return { n, blocks, mains, titles, rawRequests: run.requests.length, error: run.error, subtype: run.result?.subtype, usage: hUsage(run.result, arm.model) };
  };
  const warmup = await send(0, H_WARMUP_CONTEXT);
  const turns = [];
  for (const [i, context] of H_CONTEXTS.entries()) turns.push(await send(i + 1, context, arm.id === "46-new" && i === 0 ? H_SIM_TURN1_SKEW : 0));
  return { arm, nonce, warmup, turns };
}

const turnName = (t) => (t.n === 0 ? "warm-up" : `turn ${t.n}`);

const isReminder = (block) => block.type === "text" && typeof block.text === "string" && block.text.startsWith("<system-reminder>");
const userPart = (body) => {
  const first = body?.messages?.[0];
  return first?.role === "user" && Array.isArray(first.content) ? first.content.filter((b) => !isReminder(b)).map(stripCacheControl) : null;
};
const leadingReminders = (body) => {
  const first = body?.messages?.[0];
  return first?.role === "user" && Array.isArray(first.content) ? first.content.filter(isReminder).map(stripCacheControl) : null;
};
// The CLI writes the block that carries cache_control with the keys in another order (text, type, ...), which
// the API does not see; compare with sorted keys.
const canonicalJson = (value) => JSON.stringify(value, (_key, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));
const isBlockPrefix = (shorter, longer) => shorter.length <= longer.length && shorter.every((b, i) => canonicalJson(b) === canonicalJson(longer[i]));
const textOfBlocks = (blocks) => blocks.map((b) => (b.type === "text" ? b.text : `\u0000${b.type}\u0000`)).join("");

function placementOf(body) {
  const messages = body.messages ?? [];
  const last = messages.at(-1);
  if (!last) return "none";
  const lastBlocks = Array.isArray(last.content) ? last.content : [];
  const lastHasCc = !!lastBlocks.at(-1)?.cache_control;
  const earlierCc = messages.slice(0, -1).some((m) => Array.isArray(m.content) && m.content.some((b) => b.cache_control));
  if (last.role === "system") return lastHasCc && !earlierCc ? "trailing-system" : "trailing-system-unexpected-cc";
  if (last.role === "user") return lastHasCc && !messages.some((m) => m.role === "system") ? "last-user-block" : "user-unexpected-cc";
  return `last-role-${last.role}`;
}

function checkLayoutMirrors() {
  const fixturePath = join(__dirname, "..", "test", "fixtures", "prompt-blocks-baseline.json");
  if (!existsSync(fixturePath)) {
    hcheck("pre-change layout mirror reproduces the recorded output of the pre-change code", "inconclusive", `missing ${fixturePath}`);
  } else {
    const { scenarios } = JSON.parse(readFileSync(fixturePath, "utf-8"));
    const differing = scenarios
      .filter((s) => JSON.stringify(buildBlocksOld({ messages: s.messages }, s.toolNameMap ? new Map(s.toolNameMap) : undefined, s.toolWatchNote)) !== JSON.stringify(s.blocks))
      .map((s) => s.name);
    hcheck(
      "pre-change layout mirror reproduces the recorded output of the pre-change code, byte for byte",
      hPassIf(scenarios.length > 0 && differing.length === 0),
      differing.length ? `differs in ${differing.join(", ")}` : `${scenarios.length} of ${scenarios.length} scenarios`,
    );
  }
  const counts = (layout) => H_CONTEXTS.map((c) => layout(c).length);
  const newCounts = counts(buildBlocksNew);
  const oldCounts = counts(buildBlocksOld);
  hcheck(
    `shipped layout mirror: the ${PARALLEL_RESULTS}-parallel-result turn adds at most 2 blocks`,
    hPassIf(newCounts[1] - newCounts[0] <= 2),
    `blocks per turn ${newCounts.join(" -> ")}`,
  );
  hcheck(
    `pre-change layout mirror: the ${PARALLEL_RESULTS}-parallel-result turn adds more than 20 blocks`,
    hPassIf(oldCounts[1] - oldCounts[0] > 20),
    `blocks per turn ${oldCounts.join(" -> ")}`,
  );
  const sameText = H_CONTEXTS.every((c) => textOfBlocks(buildBlocksNew(c)) === textOfBlocks(buildBlocksOld(c)));
  hcheck("both layouts carry the same text in every turn", hPassIf(sameText));
  const sameBlocks = [H_WARMUP_CONTEXT, H_CONTEXTS[0]].every((c) => JSON.stringify(buildBlocksNew(c)) === JSON.stringify(buildBlocksOld(c)));
  hcheck("the warm-up and turn 1 are the same blocks in both layouts (the premise of the turn-1 precondition)", hPassIf(sameBlocks));
  const warmupBlocks = buildBlocksNew(H_WARMUP_CONTEXT);
  const turn1Blocks = buildBlocksNew(H_CONTEXTS[0]);
  const warmupText = warmupBlocks[1]?.text ?? "";
  const turn1Text = turn1Blocks[1]?.text ?? "";
  const startsWithSlash = [...warmupBlocks, ...turn1Blocks].some((b) => b.type === "text" && b.text.startsWith("/"));
  hcheck(
    "the warm-up starts differently from turn 1 at its first content block, and no text block starts with a slash",
    hPassIf(warmupBlocks.length === 2 && warmupText.slice(0, 16) !== turn1Text.slice(0, 16) && !startsWithSlash),
    `${warmupBlocks.length} blocks, ${warmupText.length} characters (WARMUP_CHARS ${WARMUP_CHARS} of filler), starts "${warmupText.slice(0, 24)}"`,
  );
  const verdicts = RECORDED_SERIES.map((s) => ({ name: s.name, got: incrementalReads(s.turns), expected: s.expected }));
  const wrong = verdicts.filter((v) => JSON.stringify(v.got) !== JSON.stringify(v.expected));
  hcheck(
    `the read-back rule (ratio ${INCREMENTAL_READ_RATIO}) agrees with the recorded billed series`,
    hPassIf(wrong.length === 0),
    verdicts.map((v) => `${v.name}: ${JSON.stringify(v.got)}`).join("; "),
  );
  const pairs = RECORDED_TURN_TOTAL_PAIRS.map((p) => ({ name: p.name, difference: turnTotal(p.a) - turnTotal(p.b), got: turn1Agrees(p.a, p.b), expected: p.agree }));
  hcheck(
    `the turn-1 precondition (token totals within ${TURN1_TOTAL_TOLERANCE}) agrees with the recorded pairs of the two sonnet-4-6 arms`,
    hPassIf(pairs.every((p) => p.got === p.expected)),
    pairs.map((p) => `${p.name}: difference ${p.difference} -> ${p.got ? "agree" : "differ"}`).join("; "),
  );
}

// The wire of one arm, in the order the requests were sent: the warm-up first, then turns 1 to 3.
const requestsOf = (r) => [r.warmup, ...r.turns];

function checkWire(runs) {
  const arms = H_ARMS.map((a) => runs[a.id]);
  const counts = arms.flatMap((r) => requestsOf(r).map((t) => ({ arm: r.arm.id, n: t.n, main: t.mains.length, title: t.titles.length, raw: t.rawRequests })));
  const detail = arms.map((r) => `${r.arm.id}=[${requestsOf(r).map((t) => `${t.mains.length}/${t.titles.length}`).join(" ")}]`).join(" ");
  const status = counts.some((c) => c.main === 0) ? "inconclusive" : counts.every((c) => c.main === 1 && c.title === 0) ? "pass" : "fail";
  hcheck("the warm-up and each turn send exactly one main request and no session-naming request (main/title per request, warm-up first)", status, detail);
  if (counts.some((c) => c.main !== 1)) {
    for (const r of arms) wireTrouble.set(r.arm.id, "the free phase did not see exactly one main request per request");
    return;
  }

  const sent = Object.fromEntries(arms.map((r) => [r.arm.id, requestsOf(r).map((t) => t.mains[0].body)]));
  const bodies = Object.fromEntries(arms.map((r) => [r.arm.id, sent[r.arm.id].slice(1)]));
  const wrongModel = arms.flatMap((r) => sent[r.arm.id].map((b, i) => ({ arm: r.arm.id, request: i === 0 ? "warm-up" : `turn ${i}`, model: b.model })).filter((x) => x.model !== r.arm.model));
  hcheck("the request carries the model that was asked for", wrongModel.length ? "inconclusive" : "pass", wrongModel.length ? JSON.stringify(wrongModel) : H_ARMS.map((a) => `${a.id}=${a.model}`).join(" "));
  for (const x of wrongModel) wireTrouble.set(x.arm, `the request carried model ${x.model}`);
  for (const r of arms) {
    const placements = sent[r.arm.id].map(placementOf);
    const placed = placements.every((p) => p === r.arm.placement);
    hcheck(
      `${r.arm.label}: the conversation-side breakpoint is where this arm assumes (${r.arm.placement})`,
      placed ? "pass" : "inconclusive",
      `placement per request (warm-up first) ${placements.join(", ")}`,
    );
    if (!placed) wireTrouble.set(r.arm.id, `the request shape is not the expected ${r.arm.placement}`);
  }
  const overLimit = arms.flatMap((r) => sent[r.arm.id].map((b, i) => ({ arm: r.arm.id, request: i, count: cacheControls(b).length })).filter((x) => x.count > CACHE_CONTROL_LIMIT));
  hcheck(`every request carries at most ${CACHE_CONTROL_LIMIT} cache_control entries`, hPassIf(overLimit.length === 0), overLimit.length ? JSON.stringify(overLimit) : `max ${Math.max(...arms.flatMap((r) => sent[r.arm.id].map((b) => cacheControls(b).length)))}`);

  if (arms.some((r) => sent[r.arm.id].some((b) => userPart(b) === null))) {
    hcheck("the provider-supplied blocks can be read back from the request", "inconclusive", "first message is not a user message with a block array");
    return;
  }
  const parts = Object.fromEntries(arms.map((r) => [r.arm.id, bodies[r.arm.id].map(userPart)]));
  for (const r of arms) {
    const p = parts[r.arm.id];
    const stable = isBlockPrefix(p[0], p[1]) && isBlockPrefix(p[1], p[2]);
    hcheck(
      `${r.arm.label}: each turn's blocks are a prefix of the next turn's, as the CLI forwarded them (JSON key order ignored)`,
      hPassIf(stable),
      `blocks on the wire ${p.map((x) => x.length).join(" -> ")}`,
    );
    if (!stable) wireTrouble.set(r.arm.id, "the turns are not prefixes of each other on the wire");
  }
  for (const r of arms) {
    const reminders = sent[r.arm.id].map((b) => canonicalJson(leadingReminders(b)));
    const same = reminders.every((x) => x === reminders[0]);
    hcheck(
      `${r.arm.label}: the CLI puts the same leading reminder blocks in front of the prompt in the warm-up and in every turn`,
      same ? "pass" : "inconclusive",
      `reminder blocks per request (warm-up first) ${sent[r.arm.id].map((b) => leadingReminders(b).length).join(", ")}${same ? "" : `; first blocks of the requests: ${sent[r.arm.id].map((b) => JSON.stringify(leadingReminders(b).map((x) => String(x.text).slice(0, 60)))).join(" | ")}`}`,
    );
    if (!same) wireTrouble.set(r.arm.id, "the leading reminder blocks differ between requests, so the cache prefix differs for a reason other than the layout");
  }
  // The turn-1 precondition is only worth anything if the two 4.6 arms really send the same turn 1 (and the same
  // warm-up): compare what reaches the wire with each arm's own nonce masked.
  const requestParts = (r, body) => ({
    system: canonicalJson(body.system ?? null).split(r.nonce).join("<nonce>"),
    tools: canonicalJson(body.tools ?? null),
    thinking: canonicalJson(body.thinking ?? null),
    reminders: canonicalJson(leadingReminders(body)),
    blocks: canonicalJson(userPart(body)),
    cacheControl: canonicalJson(cacheControls(body).map((c) => ({ where: c.where, raw: c.raw }))),
  });
  const sameRequest = (which, i) => {
    const a = requestParts(runs["46-new"], sent["46-new"][i]);
    const b = requestParts(runs["46-old"], sent["46-old"][i]);
    return { which, differing: Object.keys(a).filter((k) => a[k] !== b[k]) };
  };
  const unlike = [sameRequest("warm-up", 0), sameRequest("turn 1", 1)].filter((x) => x.differing.length > 0);
  hcheck(
    "sonnet-4-6, shipped and pre-change arm: the warm-up and turn 1 reach the wire as the same request once the nonce is masked (system, tools, thinking, reminders, provider blocks, cache_control)",
    unlike.length === 0 ? "pass" : unlike.every((x) => x.differing.every((k) => k === "reminders")) ? "inconclusive" : "fail",
    unlike.length ? unlike.map((x) => `${x.which}: ${x.differing.join(", ")}`).join("; ") : "identical",
  );
  if (unlike.length) for (const id of ["46-new", "46-old"]) wireTrouble.set(id, "the warm-up or turn 1 of the two sonnet-4-6 arms differ on the wire beyond the nonce");
  const added = (id) => parts[id][1].length - parts[id][0].length;
  hcheck(`sonnet-4-6, shipped layout: the ${PARALLEL_RESULTS}-parallel-result turn adds at most 2 blocks on the wire`, hPassIf(added("46-new") <= 2), `added ${added("46-new")}`);
  hcheck(`sonnet-5-5, shipped layout: the ${PARALLEL_RESULTS}-parallel-result turn adds at most 2 blocks on the wire`, hPassIf(added("55-new") <= 2), `added ${added("55-new")}`);
  hcheck(`control, pre-change layout: the ${PARALLEL_RESULTS}-parallel-result turn adds more than 20 blocks on the wire (past the lookback window)`, hPassIf(added("46-old") > 20), `added ${added("46-old")}`);
  const sameText = [0, 1, 2].every((i) => textOfBlocks(parts["46-new"][i]) === textOfBlocks(parts["46-old"][i]));
  hcheck("shipped and pre-change layouts reach the wire with the same text in every turn", hPassIf(sameText));
}

function checkUsage(runs) {
  const tag = H_FAKE ? " (simulated usage)" : "";
  const problems = (run) => {
    const found = [];
    if (wireTrouble.has(run.arm.id)) found.push(`free phase: ${wireTrouble.get(run.arm.id)}`);
    for (const t of [run.warmup, ...run.turns]) {
      if (!t.usage) found.push(`${turnName(t)}: no usable result (${t.subtype ?? "none"}${t.error ? `: ${t.error}` : ""})`);
      else {
        if (!t.usage.modelKeys.includes(run.arm.model)) found.push(`${turnName(t)}: modelUsage keys ${JSON.stringify(t.usage.modelKeys)} lack ${run.arm.model}`);
        else if (!t.usage.rowAgrees) found.push(`${turnName(t)}: modelUsage row differs from result.usage`);
      }
    }
    if (run.turns[0].usage && !(run.turns[0].usage.cacheWrite > 0)) found.push("turn 1 wrote nothing to the cache");
    return found;
  };
  const figures = (run) => run.turns.map((t) => (t.usage ? `${t.usage.cacheRead}/${t.usage.cacheWrite}` : "n/a")).join(" -> ");
  // Precondition of the two sonnet-4-6 arms: their turn 1 is the same request but for the nonce. It is judged
  // here, from usage, and never feeds the free phase's gate. An arm without a usable turn 1 gets no line of its
  // own; problems() already makes that arm INCONCLUSIVE.
  const turn1Of = (id) => runs[id].turns[0].usage;
  let pairProblem;
  if (turn1Of("46-new") && turn1Of("46-old")) {
    const a = turn1Of("46-new");
    const b = turn1Of("46-old");
    const difference = turnTotal(a) - turnTotal(b);
    const agree = turn1Agrees(a, b);
    const parts = (u) => `${turnTotal(u)} (${u.input}+${u.cacheRead}+${u.cacheWrite})`;
    hcheck(
      `sonnet-4-6, shipped and pre-change arm: turn 1 is the same request, so its token totals agree within ${TURN1_TOTAL_TOLERANCE} (the nonce is the only difference)${tag}`,
      agree ? "pass" : "inconclusive",
      `input+read+write of turn 1: shipped ${parts(a)}, pre-change ${parts(b)}, difference ${difference}`,
    );
    if (!agree) pairProblem = `turn 1 of the two sonnet-4-6 arms differs by ${Math.abs(difference)} tokens (limit ${TURN1_TOTAL_TOLERANCE}), so a turn 2 that reads nothing may be a prefix turn 1 never wrote and not the layout`;
  }
  const verdict = (run, extra) => {
    const found = [...problems(run), ...(extra ? [extra] : [])];
    return found.length ? { found } : { reads: incrementalReads(run.turns.map((t) => t.usage)) };
  };
  const shipped = verdict(runs["46-new"], pairProblem);
  const control = verdict(runs["46-old"], pairProblem);
  const limit = verdict(runs["55-new"]);

  if (shipped.found) hcheck(`sonnet-4-6, shipped layout: turns 2 and 3 read back incrementally${tag}`, "inconclusive", `${shipped.found.join("; ")}; read/write per turn ${figures(runs["46-new"])}`);
  else hcheck(`sonnet-4-6, shipped layout: turns 2 and 3 read back incrementally (read >= ${INCREMENTAL_READ_RATIO} x previous read+write)${tag}`, hPassIf(shipped.reads.every(Boolean)), `read/write per turn ${figures(runs["46-new"])}`);

  const shippedPassed = shipped.reads?.every(Boolean) === true;
  if (control.found || !shippedPassed) {
    hcheck(`control, sonnet-4-6 pre-change layout: the ${PARALLEL_RESULTS}-parallel-result turn does not read back${tag}`, "inconclusive", control.found ? `${control.found.join("; ")}; read/write per turn ${figures(runs["46-old"])}` : "the shipped-layout arm did not pass, so the control proves nothing");
  } else {
    hcheck(
      `control, sonnet-4-6 pre-change layout: the ${PARALLEL_RESULTS}-parallel-result turn does not read back${tag}`,
      control.reads[0] ? "fail" : "pass",
      `read/write per turn ${figures(runs["46-old"])}${control.reads[0] ? "; the control read back, so this run cannot tell the layouts apart" : ""}`,
    );
  }

  if (limit.found) hcheck(`sonnet-5-5: no incremental read (known limitation)${tag}`, "inconclusive", `${limit.found.join("; ")}; read/write per turn ${figures(runs["55-new"])}`);
  else if (!runs["55-new"].turns.slice(1).every((t) => t.usage.cacheWrite > 0)) hcheck(`sonnet-5-5: no incremental read (known limitation)${tag}`, "inconclusive", `a later turn wrote nothing, so caching may be off: read/write per turn ${figures(runs["55-new"])}`);
  else {
    hcheck(
      `sonnet-5-5: no incremental read (known limitation)${tag}`,
      limit.reads.some(Boolean) ? "fail" : "pass",
      `read/write per turn ${figures(runs["55-new"])}${limit.reads.some(Boolean) ? "; 5.5 now reads the conversation back, so the model split this design rests on has changed" : ""}`,
    );
  }
}

function printArms(runs, title) {
  console.log(`  ${title}`);
  for (const a of H_ARMS) {
    const run = runs[a.id];
    console.log(`    [${a.label}] model=${a.model}`);
    const w = run.warmup;
    if (!w.usage) console.log(`      warm-up (not measured): no usable result (${w.subtype ?? "none"}${w.error ? `: ${w.error}` : ""})`);
    else console.log(`      warm-up (not measured): provider blocks=${w.blocks.length} input=${w.usage.input} read=${w.usage.cacheRead} write=${w.usage.cacheWrite}`);
    let previousTotal = 0;
    for (const t of run.turns) {
      if (!t.usage) { console.log(`      turn ${t.n}: no usable result (${t.subtype ?? "none"}${t.error ? `: ${t.error}` : ""})`); continue; }
      const ratio = previousTotal > 0 ? (t.usage.cacheRead / previousTotal).toFixed(3) : "-";
      console.log(`      turn ${t.n}: provider blocks=${t.blocks.length} input=${t.usage.input} read=${t.usage.cacheRead} write=${t.usage.cacheWrite} read/previous(read+write)=${ratio}`);
      previousTotal = t.usage.cacheRead + t.usage.cacheWrite;
    }
  }
}

async function testPromptCacheBilled() {
  console.log(`\n===== H: prompt-cache read-back over three turns (${H_FAKE ? "FAKE: local server with a simulated cache, no API request" : "BILLED: real API requests"}) =====`);
  if (!H_FAKE && (process.env.VERIFY_H_SIM_LOOKBACK !== undefined || process.env.VERIFY_H_SIM_IGNORE_TAIL_SYSTEM !== undefined || process.env.VERIFY_H_SIM_TURN1_SKEW !== undefined)) {
    console.error("[verify] VERIFY_H_SIM_LOOKBACK, VERIFY_H_SIM_IGNORE_TAIL_SYSTEM and VERIFY_H_SIM_TURN1_SKEW only bend the simulated cache; they need VERIFY_H_FAKE=1");
    process.exit(2);
  }
  if (!Number.isInteger(H_SIM_LOOKBACK) || H_SIM_LOOKBACK < 0) {
    console.error("[verify] VERIFY_H_SIM_LOOKBACK must be a non-negative integer");
    process.exit(2);
  }
  if (!Number.isInteger(H_SIM_TURN1_SKEW) || H_SIM_TURN1_SKEW < 0) {
    console.error("[verify] VERIFY_H_SIM_TURN1_SKEW must be a non-negative integer");
    process.exit(2);
  }
  checkLayoutMirrors();

  const fake = await startFakeApi();
  let wireRuns;
  try {
    if (!fake.baseUrl.startsWith("http://127.0.0.1:")) throw new Error(`fake server is not on 127.0.0.1: ${fake.baseUrl}`);
    wireRuns = {};
    for (const arm of H_ARMS) wireRuns[arm.id] = await hRunArm(arm, fake);
  } finally {
    await fake.close();
  }
  checkWire(wireRuns);
  const wireOk = hChecks.every((c) => c.status === "pass");

  if (H_FAKE) {
    printArms(wireRuns, "simulated usage per turn (not API evidence)");
    checkUsage(wireRuns);
  } else if (!wireOk) {
    console.log("  billed turns skipped: the free checks above did not all pass");
  } else {
    console.log(`  billed turns start: ${H_ARMS.length * (H_CONTEXTS.length + 1)} real requests, per arm one unmeasured warm-up and ${H_CONTEXTS.length} measured turns (${H_ARMS.map((a) => `${a.id} on ${a.model}`).join(", ")})`);
    const billed = {};
    for (const arm of H_ARMS) billed[arm.id] = await hRunArm(arm, null);
    printArms(billed, "usage per turn (result.usage)");
    console.log("  the wire of the billed requests was not captured (only the free phase's was); if a verdict below contradicts the free phase, run H once more before concluding");
    checkUsage(billed);
  }
  const failed = hChecks.filter((c) => c.status === "fail").length;
  const inconclusive = hChecks.filter((c) => c.status === "inconclusive").length;
  console.log(`  H summary: ${hChecks.length} checks, ${failed} failed, ${inconclusive} inconclusive${H_FAKE ? " (simulated cache; no API request was made)" : ""}`);
}

// --- I: resident session wire (local fake server, free; imports dist) ----------------------------------------
// G and H mirror index.ts; I does not. It imports the built dist/index.js and drives the shipped
// streamSimple with a fake pi (registerProvider and on are captured), so there is no copy to drift. A
// dist older than its sources fails the section. Every arm talks to a scripted server on 127.0.0.1 with a
// fake API key, an isolated CLAUDE_CONFIG_DIR and a fixture PI_CODING_AGENT_DIR: no request reaches the API.
// The environment of this process is changed for the run and put back after. What it checks, by design
// section 10.4: AC4-10 (one request per pi call, none while the handler waits or after a teardown,
// cache_control <= 4, the 5.5 Environment position, the u9 prefix proxy), AC4-11 (a delta that starts
// with /compact), AC4-12 (large tool results), AC4-13 (autocompact off), AC4-14 (no files in the CLI
// config dir), AC4-16 (the resident process goes away on session_shutdown). It also records, without
// gating, what the CLI does with an image, an empty and an error result (K11), reversed delivery order
// (K3), steering, abort in a stream and in the handler wait, and the release path of pi-ai's session
// cleanup. Each AC has a control arm; a control that does not show what it is meant to show makes the AC
// INCONCLUSIVE, not a pass. K3 also checks that the CLI passes the tool_use id in the handler call's _meta, from the
// provider's event log (handler-match), against a control run whose CLI stdout goes through a wrapper that removes it.
//
// The flattened path (residentSession "off") is checked for follow-up leaks on its tool_use turns (design
// section 12 step 10, U14): the main-flat arm runs the AC4-10 script with the shipped ending (handler wait,
// interrupt, result, close) and must send one request per pi call. Its control, and the "off" control of
// AC4-10 and AC4-17, run with PI_CLAUDE_AGENT_SDK_FLAT_WAIT=off, the provider's switch back to the earlier
// ending (early break and close), which leaks one request per tool_use turn. The caller's value of that
// variable is removed for the run, so only those arms set it.
//
// The permission path has its own arm, perm (the section after this comment says how it reads the wire), and the
// real-pi legs load a probe extension (pi-tool-call-probe.mjs) that counts pi's tool_call event, so that a pi tool the
// provider's turn led pi to run is seen to pass the hook once, and a built-in tool the model asked for is not.
//
// The real-pi legs (AC4-17 and the AC4-19 re-run) are part of I as well; they spawn pi --mode rpc.
// VERIFY_I_ARMS=<comma list> runs only those arms (names in I_ARM_NAMES); VERIFY_I_KEEP=1 keeps the
// fixture directory.
const PKG_DIR = join(__dirname, "..");
const I_MODEL = "claude-sonnet-5-5";
const I_TOOLS = [
  { name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
  { name: "bash", description: "Run a shell command", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } },
];
const I_QUIET_MS = 1200;
const I_TOOL_QUIET_MS = 2500;
const I_GONE_MS = 10000;
const I_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const I_ARM_NAMES = ["main-on", "main-flat", "main-off", "steer", "slash", "big", "media", "abort", "k3", "compact", "shutdown", "perm", "idle", "pi-main", "pi-order", "pi-abort", "pi-child"];
const iChecks = [];

function icheck(label, status, detail = "") {
  iChecks.push({ label, status });
  const tag = status === "pass" ? "PASS" : status === "fail" ? "FAIL" : status === "inconclusive" ? "INCONCLUSIVE" : status === "finding" ? "FINDING" : "INFO";
  console.log(`  [${tag}] ${label}${detail ? ` -- ${detail}` : ""}`);
  if (status === "fail") process.exitCode = 1;
  else if (status === "inconclusive" && !process.exitCode) process.exitCode = 3;
}
const iPass = (ok) => (ok ? "pass" : "fail");
// "idle" waits out the 5-minute idle timeout, so it runs only when named.
const I_OPT_IN_ARMS = new Set(["idle"]);
const iArmEnabled = (name) => (process.env.VERIFY_I_ARMS ? process.env.VERIFY_I_ARMS.split(",").map((s) => s.trim()).includes(name) : !I_OPT_IN_ARMS.has(name));

const I_ENV = { dist: undefined, provider: undefined, handlers: new Map(), root: undefined, agentDir: undefined, cfgDir: undefined, cwd: undefined, statsFile: undefined, settingsPath: undefined, savedEnv: undefined, savedCwd: undefined, pidsBefore: undefined, models: {} };

function iWriteSettings(resident, extra = {}) {
  mkdirSync(dirname(I_ENV.settingsPath), { recursive: true });
  writeFileSync(I_ENV.settingsPath, JSON.stringify({ residentSession: resident, ...extra }, null, 2));
}

function iEmit(event, payload, sessionId) {
  const ctx = { sessionManager: { getSessionId: () => sessionId, getBranch: () => [] }, model: { provider: "pi-claude-agent-sdk" }, hasUI: false };
  return Promise.all((I_ENV.handlers.get(event) ?? []).map((h) => h(payload, ctx)));
}

// Isolation and fixture. The process environment is the CLI's environment too (the provider spreads it into
// the child's), so everything inherited from Claude Code or a shell that could reach an account or an API is
// removed before the first query.
async function iSetup() {
  I_ENV.savedEnv = { ...process.env };
  I_ENV.savedCwd = process.cwd();
  for (const name of Object.keys(process.env)) if (/^(CLAUDE|ANTHROPIC)/i.test(name) || /OAUTH/i.test(name)) delete process.env[name];
  delete process.env.PI_CLAUDE_AGENT_SDK_FLAT_WAIT;
  const root = mkdtempSync(join(tmpdir(), "verify-i-"));
  Object.assign(I_ENV, { root, agentDir: join(root, "agent"), cfgDir: join(root, "claude-config"), cwd: join(root, "cwd"), statsFile: join(root, "resident-stats.jsonl") });
  for (const dir of [I_ENV.agentDir, I_ENV.cfgDir, I_ENV.cwd]) mkdirSync(dir, { recursive: true });
  I_ENV.settingsPath = join(I_ENV.agentDir, "extensions", "claude-agent-sdk", "config.json");
  iWriteSettings("on");
  const info = (value) => ({ value, resolvedModel: value, displayName: value, description: "verify fixture", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high"], supportsAdaptiveThinking: true });
  writeFileSync(join(I_ENV.agentDir, "claude-agent-sdk-models.json"), modelsCacheJson([info(I_MODEL), info("claude-sonnet-4-6")]));
  Object.assign(process.env, {
    PI_CODING_AGENT_DIR: I_ENV.agentDir, CLAUDE_CONFIG_DIR: I_ENV.cfgDir, ANTHROPIC_API_KEY: "sk-ant-fake-verify-i-not-a-key",
    PI_CLAUDE_AGENT_SDK_RESIDENT_STATS: I_ENV.statsFile,
  });
  process.chdir(I_ENV.cwd);
  I_ENV.pidsBefore = W.listClaudeProcesses();
}

function iTeardownEnv() {
  try { process.chdir(I_ENV.savedCwd); } catch { /* ignore */ }
  for (const name of Object.keys(process.env)) if (!(name in I_ENV.savedEnv)) delete process.env[name];
  Object.assign(process.env, I_ENV.savedEnv);
  if (!process.env.VERIFY_I_KEEP && I_ENV.root) {
    try { rmSync(I_ENV.root, { recursive: true, force: true }); } catch (error) { console.log(`  fixture directory not removed: ${I_ENV.root} (${error.message})`); }
  } else if (I_ENV.root) console.log(`  fixture directory kept: ${I_ENV.root}`);
}

// The dist must be built from the sources it sits beside: a stale build would verify yesterday's code.
function iCheckDistFresh(check = icheck) {
  const files = ["index", "model-fallback", "paths", "thinking-locked"];
  const stale = files.filter((f) => !existsSync(join(PKG_DIR, "dist", `${f}.js`)) || statSync(join(PKG_DIR, "dist", `${f}.js`)).mtimeMs < statSync(join(PKG_DIR, `${f}.ts`)).mtimeMs);
  check("dist is not older than its sources (index, model-fallback, paths, thinking-locked)", iPass(stale.length === 0), stale.length ? `stale or missing: ${stale.join(", ")}; run pnpm run build` : "all four dist files are newer than their .ts");
  return stale.length === 0;
}

async function iLoadProvider() {
  // The one-off supportedModels() refresh the extension starts at load would spawn a CLI of its own. It reads
  // the executable path once, synchronously, so pointing it at nothing for the duration of the load keeps it
  // from running; the models come from the seeded cache.
  process.env.CLAUDE_CODE_EXECUTABLE = join(I_ENV.root, "no-such-claude.exe");
  process.env.ANTHROPIC_BASE_URL = "http://127.0.0.1:9";
  const dist = await import(pathToFileURL(join(PKG_DIR, "dist", "index.js")).href);
  const handlers = new Map();
  let registered;
  const fakePi = { on(event, handler) { handlers.set(event, [...(handlers.get(event) ?? []), handler]); }, registerProvider(id, cfg) { registered = { id, cfg }; } };
  dist.default(fakePi);
  delete process.env.CLAUDE_CODE_EXECUTABLE;
  await W.sleep(500);
  I_ENV.dist = dist;
  I_ENV.handlers = handlers;
  I_ENV.provider = registered.cfg;
  for (const m of registered.cfg.models) I_ENV.models[m.id] = { ...m, api: "pi-claude-agent-sdk", provider: registered.id };
}

// ---- arms: a server per arm, a simulated pi session per arm ------------------------------------------------

const I_OPEN_SERVERS = new Set();

async function iBegin(name, resident, script, settingsExtra = {}) {
  iWriteSettings(resident, settingsExtra);
  const api = await W.startScriptedApi(script);
  I_OPEN_SERVERS.add(api);
  process.env.ANTHROPIC_BASE_URL = api.baseUrl;
  const tag = `${name}-${randomBytes(3).toString("hex")}`;
  return { name, tag, api, sessionId: `verify-i-${tag}`, startedAt: Date.now() };
}

async function iEnd(arm) {
  const before = arm.api.messages().length;
  await I_ENV.dist.teardownAllResidentSessions();
  await W.waitQuiet(arm.api, 1500);
  const afterTeardown = arm.api.messages().length - before;
  await arm.api.close();
  I_OPEN_SERVERS.delete(arm.api);
  return { requestsAfterTeardown: afterTeardown };
}

function iSim(arm, { model = I_MODEL, systemPrompt, tools = I_TOOLS } = {}) {
  return { arm, model: I_ENV.models[model], tools, systemPrompt: systemPrompt ?? `You are a verify agent. ${arm.tag}`, messages: [], sessionId: arm.sessionId };
}
const iUser = (text) => ({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
const iUserBlocks = (content) => ({ role: "user", content, timestamp: Date.now() });

// One streamSimple call as pi makes it: the whole context, a session id, optionally a signal. Returns the
// requests the server saw for the call (the call's own, then a quiet period of quietMs for stragglers).
async function iCall(sim, { signal, onEvent, quietMs = I_QUIET_MS, push = true, reasoning } = {}) {
  const api = sim.arm.api;
  const before = api.messages().length;
  const startedAt = Date.now();
  const context = normalizeContext({ systemPrompt: sim.systemPrompt, messages: sim.messages, tools: sim.tools });
  const stream = I_ENV.provider.streamSimple(I_ENV.models[sim.model.id] ?? sim.model, context, { sessionId: sim.sessionId, signal, ...(reasoning ? { reasoning } : {}) });
  let terminal;
  const types = [];
  for await (const event of stream) {
    types.push(event.type);
    onEvent?.(event);
    if (event.type === "done" || event.type === "error") { terminal = event; break; }
  }
  const endedAt = Date.now();
  const duringCall = api.messages().length - before;
  await W.waitQuiet(api, quietMs);
  const requests = api.messages().slice(before);
  const message = terminal ? JSON.parse(JSON.stringify(terminal.type === "done" ? terminal.message : terminal.error)) : undefined;
  if (push && terminal?.type === "done" && message) sim.messages.push(message);
  const outcome = terminal?.type === "done" ? `done:${terminal.reason}` : terminal ? `error:${terminal.reason}` : "none";
  return { types, outcome, message, requests, perCall: requests.length, duringCall, afterReturn: requests.length - duringCall, startedAt, endedAt, error: terminal?.type === "error" ? terminal.error?.errorMessage : undefined };
}

// What pi does after a tool_use response: run each call, add one toolResult per call in call order.
function iRunTools(sim, message, { reverse = false, build } = {}) {
  const calls = message.content.filter((b) => b.type === "toolCall");
  const results = calls.map((call) => ({
    role: "toolResult", toolCallId: call.id, toolName: call.name, isError: false, timestamp: Date.now(),
    content: [{ type: "text", text: `RESULT-${call.name}-${call.id}` }], ...(build?.(call) ?? {}),
  }));
  sim.messages.push(...(reverse ? [...results].reverse() : results));
  return { calls, results };
}

const I_SLOW_REPLY = { blocks: [{ type: "text", pieces: Array.from({ length: 40 }, (_, i) => `w${i} `) }], chunkDelayMs: 150 };
const iToolReply = (tag, n, calls) => ({ stopReason: "tool_use", blocks: calls.map(([name, input], i) => ({ type: "tool_use", id: `toolu_${tag}_${n}_${i}`, name: `mcp__cc__${name}`, input })) });
const iTextReply = (text, extra = {}) => ({ blocks: [{ type: "text", text }], ...extra });
// A tool_use for a Claude Code built-in, by its own name (no mcp__cc__ prefix): a tool the query does not offer.
const iBuiltinReply = (tag, n, name, input) => ({ stopReason: "tool_use", blocks: [{ type: "tool_use", id: `toolu_${tag}_${n}_0`, name, input }] });
const I_PERM_MARKER = "PERM-EXEC";

// Replies from markers in the prompt text: [S:read] one read call, [S:par] a read and a bash call, anything
// else text. A "RESULT-" after the last marker means pi's tool results are in: answer with text. This reads
// the same in a resident delta, where the history is real messages, and in the flattened prompt, where it is
// one text, which is what lets the same script drive the off control.
function iMarkerReply(body, n, tag, state = {}) {
  // The request ends with a tool_result: the model has what it asked for (or, in an off arm run with
  // PI_CLAUDE_AGENT_SDK_FLAT_WAIT=off, the CLI's denial of the call); it answers with text, as a model would,
  // and does not ask again.
  const lastMessage = body?.messages?.at(-1);
  if (Array.isArray(lastMessage?.content) && lastMessage.content.some((b) => b.type === "tool_result")) return iTextReply(`ok-${tag}-${n}`);
  const text = W.allText(body);
  let last;
  let lastAt = -1;
  for (const m of text.matchAll(/\[S:([a-z0-9]+)\]/g)) { last = m[1]; lastAt = m.index; }
  const resultsAt = Math.max(text.lastIndexOf("RESULT-"), text.lastIndexOf("TOOL RESULT (historical"));
  if (!last || resultsAt > lastAt) return iTextReply(`ok-${tag}-${n}`);
  if (last === "read") return iToolReply(tag, n, [["read", { path: "a.txt" }]]);
  if (last === "par") return iToolReply(tag, n, [["read", { path: "b.txt" }], ["bash", { command: "echo hi" }]]);
  if (last === "slow") return I_SLOW_REPLY;
  if (last === "slowbash") return iToolReply(tag, n, [["bash", { command: 'node -e "setTimeout(function(){},4000)"' }]]);
  if (last === "subagent") return iToolReply(tag, n, [["subagent", { agent: "ac19child", task: "AC19-CHILD-TASK answer briefly" }]]);
  if (last === "permbash") return iBuiltinReply(tag, n, "Bash", { command: `echo ${I_PERM_MARKER}-${tag}` });
  if (last === "permfetch") return iBuiltinReply(tag, n, "WebFetch", { url: "https://example.invalid/perm", prompt: "title?" });
  if (last === "err529" && state.err529 === undefined) {
    state.err529 = n;
    return { status: 529, json: { type: "error", error: { type: "overloaded_error", message: "Overloaded" } } };
  }
  return iTextReply(`ok-${tag}-${n}`);
}

const iFirstRequest = (call) => call.requests[0]?.body;
const iSession = (call) => W.sessionIdOf(iFirstRequest(call));
const iStatsLines = () => (existsSync(I_ENV.statsFile) ? readFileSync(I_ENV.statsFile, "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const iKeyDigest = (sessionId) => createHash("sha256").update(`session:${sessionId}`).digest("hex").slice(0, 12);
const iStatsFor = (sessionId) => iStatsLines().filter((l) => l.key === iKeyDigest(sessionId));

// ---- AC4-10: the script c1..c8 on the shipped resident path, and the same script with the mode off ---------
// The mode off runs twice: main-flat with the shipped flattened ending (step 10), main-off with
// PI_CLAUDE_AGENT_SDK_FLAT_WAIT=off, the earlier ending that the AC4-10 control and the step 10 control need.

// For each tool_use call of a flattened arm: the claude process the call started (listed at the first toolcall
// event) and how long after pi's done it was gone. The listing blocks this process for a moment, before done.
function iExitProbe() {
  const exits = [];
  return {
    exits,
    onEventFor(name) {
      const before = W.claudeChildrenOf(process.pid);
      const rec = { name, pids: undefined, gone: undefined };
      exits.push(rec);
      return (event) => {
        if (rec.pids === undefined && event.type === "toolcall_start") rec.pids = W.claudeChildrenOf(process.pid).filter((p) => !before.includes(p));
        if ((event.type === "done" || event.type === "error") && rec.pids?.length === 1) rec.gone = W.waitGone(rec.pids[0], I_GONE_MS);
      };
    },
  };
}

async function iMainChain(mode, { flatWait } = {}) {
  const name = mode === "on" ? "main-on" : flatWait === "off" ? "main-off" : "main-flat";
  if (flatWait === "off") process.env.PI_CLAUDE_AGENT_SDK_FLAT_WAIT = "off";
  try {
    return await iMainChainRun(name, mode, flatWait);
  } finally {
    if (flatWait === "off") delete process.env.PI_CLAUDE_AGENT_SDK_FLAT_WAIT;
  }
}

async function iMainChainRun(name, mode, flatWait) {
  const arm = await iBegin(name, mode, ({ n, body }) => iMarkerReply(body, n, arm.tag));
  const sim = iSim(arm);
  const calls = [];
  const probe = mode === "off" ? iExitProbe() : undefined;
  const step = async (name, opts) => { const c = { name, ...(await iCall(sim, opts)) }; calls.push(c); return c; };
  sim.messages.push(iUser("first question [S:read]"));
  let c = await step("c1", { quietMs: I_TOOL_QUIET_MS, onEvent: probe?.onEventFor("c1") });
  iRunTools(sim, c.message);
  await step("c2");
  sim.messages.push(iUser("second question [S:par]"));
  c = await step("c3", { quietMs: I_TOOL_QUIET_MS, onEvent: probe?.onEventFor("c3") });
  iRunTools(sim, c.message);
  await step("c4");
  sim.messages.push(iUser("third question [S:text]"));
  await step("c5");
  // pi's compaction: the history becomes one summary plus the new prompt, and session_compact fires first.
  sim.messages.splice(0, sim.messages.length, iUser("SUMMARY of the earlier conversation: two files were read."), iUser("fourth question [S:text]"));
  await iEmit("session_compact", {}, sim.sessionId);
  await step("c6");
  sim.messages.push(iUser("fifth question [S:text]"));
  await step("c7");
  // an edit of the history that no event announced: the judgment has to catch it.
  sim.messages[0] = iUser("SUMMARY of the earlier conversation: two files were READ.");
  sim.messages.push(iUser("sixth question [S:text]"));
  await step("c8");
  const end = await iEnd(arm);
  const exits = [];
  for (const rec of probe?.exits ?? []) exits.push({ name: rec.name, pids: rec.pids, goneMs: rec.gone ? await rec.gone : undefined });
  return { arm, calls, end, mode, flatWait, exits };
}

function iChainFacts(res) {
  const bodies = res.calls.map(iFirstRequest);
  const ids = res.calls.map(iSession);
  const firstOfSession = ids.map((id, i) => i === 0 || id !== ids[i - 1]);
  const transitions = res.calls.slice(1).map((_, i) => ({ from: res.calls[i].name, to: res.calls[i + 1].name, sameSession: ids[i] === ids[i + 1], prevFirst: firstOfSession[i], ...W.prefixMatch(bodies[i], bodies[i + 1]) }));
  return { bodies, ids, firstOfSession, transitions };
}

function iCheckMainOn(res) {
  const { calls } = res;
  const facts = iChainFacts(res);
  const counts = calls.map((c) => c.perCall);
  icheck("AC4-10 on: one /v1/messages request per pi call (8 calls: c1..c8)", iPass(counts.every((n) => n === 1) && calls.length === 8), `requests per call ${counts.join(",")}; outcomes ${calls.map((c) => c.outcome).join(",")}`);
  const toolTurns = calls.filter((c) => c.outcome === "done:toolUse");
  icheck("AC4-10 on: no request in the 2.5 s the handler waits after a tool_use call (c1, c3)", iPass(toolTurns.length === 2 && toolTurns.every((c) => c.afterReturn === 0)), `tool_use calls ${toolTurns.length}, requests after return ${toolTurns.map((c) => c.afterReturn).join(",")}`);
  icheck("AC4-10 on: no request while the session is torn down at the end of the arm", iPass(res.end.requestsAfterTeardown === 0), `requests after teardown ${res.end.requestsAfterTeardown}`);
  const ccs = calls.flatMap((c) => c.requests.map((r) => W.cacheControlCount(r.body)));
  icheck("AC4-10 on: cache_control entries <= 4 in every request", iPass(ccs.length > 0 && ccs.every((n) => n <= 4)), `counts ${ccs.join(",")}`);
  const envBad = [];
  facts.bodies.forEach((body, i) => {
    const e = W.environmentPlacement(body);
    const ok = facts.firstOfSession[i] ? !!e && e.last === true && e.shape === "block" && e.cacheControl === true : !!e && e.messageIndex === 1 && e.shape === "string" && e.cacheControl === false;
    if (!ok) envBad.push(`${calls[i].name}:${JSON.stringify(e)}`);
  });
  icheck("AC4-10 on (5.5): Environment is the last block with cache_control in a session's first request and a string at message index 1 from its second request on", iPass(envBad.length === 0), envBad.length ? envBad.join(" ") : `first-of-session ${facts.firstOfSession.map((f, i) => (f ? calls[i].name : null)).filter(Boolean).join(",")}`);
  const same = facts.transitions.filter((t) => t.sameSession);
  const steady = same.filter((t) => !t.prevFirst);
  icheck("AC4-10 on: extension transitions after a session's second request share the prefix up to the last breakpoint", iPass(steady.length === 3 && steady.every((t) => t.status === "full")), steady.map((t) => `${t.from}>${t.to} ${t.status}@${t.deepestWhere}`).join("; "));
  const first = same.filter((t) => t.prevFirst);
  icheck("AC4-10 on (5.5): first-to-second request keeps tools and system (the Environment move rewrites the rest, R2)", iPass(first.length === 2 && first.every((t) => t.status !== "none" && W.isSystemSection(t.deepestWhere))), first.map((t) => `${t.from}>${t.to} ${t.status}@${t.deepestWhere} firstDiff ${JSON.stringify(t.firstDiff)}`).join("; "));
  const seeds = facts.transitions.filter((t) => !t.sameSession);
  icheck("AC4-1 wire: a fallback or post-compaction seed shares tools and system with the request before it", iPass(seeds.length === 2 && seeds.every((t) => t.status !== "none" && W.isSystemSection(t.deepestWhere))), seeds.map((t) => `${t.from}>${t.to} ${t.status}@${t.deepestWhere}`).join("; "));
  icheck("AC4-10 on: a new CLI session after /compact and after an unannounced edit, none otherwise", iPass(new Set(facts.ids).size === 3 && facts.ids[4] !== facts.ids[5] && facts.ids[6] !== facts.ids[7]), `sessions ${new Set(facts.ids).size}: ${facts.ids.map((id) => id?.slice(0, 6)).join(",")}`);
  return facts;
}

function iCheckMainOff(on, off) {
  const onFacts = iChainFacts(on);
  const offFacts = iChainFacts(off);
  const counts = off.calls.map((c) => c.perCall);
  const toolIdx = off.calls.map((c, i) => (c.requests[0]?.reply?.stopReason === "tool_use" ? i : -1)).filter((i) => i >= 0);
  const leaks = toolIdx.filter((i) => off.calls[i].perCall >= 2).length;
  const quiet = off.calls.filter((_, i) => !toolIdx.includes(i)).every((c) => c.perCall === 1);
  icheck("AC4-10 control (off, PI_CLAUDE_AGENT_SDK_FLAT_WAIT=off): every tool_use turn is followed by an extra request and other turns are not", iPass(toolIdx.length === 2 && leaks === 2 && quiet), `requests per call ${counts.join(",")}; tool turns at ${toolIdx.map((i) => off.calls[i].name).join(",")}`);
  const onFull = onFacts.transitions.filter((t) => t.sameSession && !t.prevFirst && t.status === "full").length;
  const offFull = offFacts.transitions.filter((t) => t.status === "full").length;
  const offSystemOnly = offFacts.transitions.length > 0 && offFacts.transitions.every((t) => t.status !== "full" && W.isSystemSection(t.deepestWhere));
  icheck("AC4-10 control (off, 5.5): the shared prefix ends in system or tools, never at the last breakpoint, while on shares the last one", iPass(offFull === 0 && offSystemOnly && onFull === 3), `off ${offFull} of ${offFacts.transitions.length} transitions, on ${onFull} of 3 steady; off: ${offFacts.transitions.map((t) => `${t.status}@${t.deepestWhere}`).join(" ")}`);
  const offEnv = offFacts.bodies.map((b) => W.environmentPlacement(b));
  icheck("AC4-10 control (off, 5.5): Environment is the last block in every request", iPass(offEnv.every((e) => e?.last === true && e.shape === "block")), JSON.stringify(offEnv.map((e) => e && (e.last ? "last" : e.messageIndex))));
  const ccs = off.calls.flatMap((c) => c.requests.map((r) => W.cacheControlCount(r.body)));
  icheck("AC4-10 control (off): cache_control entries <= 4 in every request", iPass(ccs.every((n) => n <= 4)), `counts ${ccs.join(",")}`);
}

// ---- step 10 (U14): follow-up leaks of the flattened path's tool_use turns ------------------------------------
// Two instruments over every request the arm's server saw, whenever it came (a leak can come after the call's
// quiet window, since the provider ends the pi call before its teardown):
//   (a) the CLI session id. Every flattened call is a new CLI, so a call owns the first request in its window
//       whose session no earlier call owns; any other request of that session is a leak.
//   (b) requests carrying a tool_result block. pi's prompt on the flattened path is one text message, so only the
//       CLI itself sends one.
function iFlatLeakFacts(res) {
  const all = res.arm.api.messages();
  const owned = [];
  for (const call of res.calls) owned.push(call.requests.map((r) => W.sessionIdOf(r.body)).find((id) => id !== undefined && !owned.includes(id)));
  const ownRequest = res.calls.map((call, i) => call.requests.find((r) => W.sessionIdOf(r.body) === owned[i]));
  const toolIdx = ownRequest.map((r, i) => (r?.reply?.stopReason === "tool_use" ? i : -1)).filter((i) => i >= 0);
  const perSession = owned.map((id) => all.filter((r) => W.sessionIdOf(r.body) === id).length);
  const unattributed = all.filter((r) => { const id = W.sessionIdOf(r.body); return id === undefined || !owned.includes(id); }).length;
  const carriesToolResult = (r) => (r.body?.messages ?? []).some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === "tool_result"));
  const withToolResult = all.filter(carriesToolResult);
  return {
    owned, toolIdx, perSession, unattributed, total: all.length,
    allOwned: owned.every((id) => id !== undefined) && new Set(owned).size === owned.length,
    toolResultCalls: withToolResult.map((r) => owned.indexOf(W.sessionIdOf(r.body))),
    toolResultTexts: withToolResult.map((r) => JSON.stringify(W.textOf(W.lastToolResults(r.body).at(-1)?.content).slice(0, 80))),
  };
}

function iCheckMainFlat(flat, legacy) {
  const fmt = (res, x) => `requests per call by session ${x.perSession.join(",")}; tool_use calls ${x.toolIdx.map((i) => res.calls[i].name).join(",") || "none"}; outcomes ${res.calls.map((c) => c.outcome).join(",")}; requests ${x.total}, not owned by a call ${x.unattributed}, one new session per call ${x.allOwned}; requests carrying a tool_result ${x.toolResultCalls.length}${x.toolResultCalls.length ? ` (in the session of ${x.toolResultCalls.map((i) => res.calls[i]?.name ?? "none").join(",")}: ${x.toolResultTexts.join(" | ")})` : ""}`;
  const shape = (x) => x.allOwned && x.unattributed === 0 && x.toolIdx.join() === "0,2";
  const l = legacy ? iFlatLeakFacts(legacy) : undefined;
  const controlLabel = "step 10 control (off, PI_CLAUDE_AGENT_SDK_FLAT_WAIT=off): each tool_use call (c1, c3) leaks exactly one extra request in its own CLI session, carrying a tool_result, and no other call does";
  const shown = !!l && shape(l) && l.perSession.every((n, i) => n === (l.toolIdx.includes(i) ? 2 : 1)) && l.toolResultCalls.join() === "0,2";
  if (!l) icheck(controlLabel, "inconclusive", "the main-off arm did not run");
  else icheck(controlLabel, shown ? "pass" : "inconclusive", fmt(legacy, l));
  const f = iFlatLeakFacts(flat);
  const ok = shape(f) && f.perSession.every((n) => n === 1) && f.total === flat.calls.length && f.toolResultCalls.length === 0;
  icheck("step 10 / U14 (off, shipped flattened ending): one request per pi call, tool_use calls included, by CLI session over the whole arm, and no request carrying a tool_result: zero follow-up leaks", shown ? iPass(ok) : "inconclusive", `${fmt(flat, f)}${shown ? "" : "; the control did not show the leak, so zero here is not evidence"}`);
  const exits = (res) => (res?.exits ?? []).map((e) => `${e.name} pid ${JSON.stringify(e.pids)} gone ${e.goneMs} ms after done`).join("; ");
  const durations = (res) => (res?.calls ?? []).filter((c) => ["c1", "c3"].includes(c.name)).map((c) => `${c.name} ${c.endedAt - c.startedAt} ms`).join(", ");
  icheck("step 10 info: the claude process of each flattened tool_use call and when it was gone after pi's done (shipped: handler wait up to 2 s, interrupt, result, close; switch off: close at once); pi call durations", "info", `shipped: ${exits(flat)}; calls ${durations(flat)} | switch off: ${exits(legacy)}; calls ${durations(legacy)}`);
}

// ---- a direct SDK session, the control arms' counterpart of the provider ------------------------------------

function iInputQueue() {
  const buffered = [];
  let wake;
  let ended = false;
  return {
    push(message) { buffered.push(message); wake?.(); },
    end() { ended = true; wake?.(); },
    iterable: {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            for (;;) {
              if (buffered.length) return { done: false, value: buffered.shift() };
              if (ended) return { done: true, value: undefined };
              await new Promise((resolve) => { wake = resolve; });
            }
          },
          async return() { ended = true; return { done: true, value: undefined }; },
        };
      },
    },
  };
}

// The options mirror the resident path's (permissionMode dontAsk, no canUseTool, allowedTools for the cc
// server, settingSources [], persistSession false); a control changes the one thing under test.
function iDirect(arm, { tools, settings, model = I_MODEL, queryOptions = {} } = {}) {
  const input = iInputQueue();
  const server = tools ? createSdkMcpServer({ name: "cc", version: "1.0.0", tools }) : undefined;
  const q = query({
    prompt: input.iterable,
    options: {
      model, pathToClaudeCodeExecutable: CLAUDE_BIN, cwd: I_ENV.cwd, includePartialMessages: true, tools: [], permissionMode: "dontAsk",
      systemPrompt: `You are a verify agent (direct). ${arm.tag}`, settingSources: [], persistSession: false, title: `session:${arm.tag}`,
      extraArgs: { "strict-mcp-config": null }, env: { ...process.env, CLAUDE_CODE_ENTRYPOINT: VERIFY_PROVIDER_ENTRYPOINT },
      ...(server ? { mcpServers: { cc: server }, allowedTools: tools.map((t) => `mcp__cc__${t.name}`) } : {}),
      ...(settings ? { settings } : {}),
      ...queryOptions,
    },
  });
  const seen = { results: 0, systems: [], resultSubtypes: [], error: undefined };
  const pump = (async () => {
    try {
      for await (const m of q) {
        if (m.type === "result") { seen.results += 1; seen.resultSubtypes.push(`${m.subtype}${m.is_error ? ":error" : ""}`); }
        if (m.type === "system") seen.systems.push(m.subtype);
      }
    } catch (error) { seen.error = String(error?.message ?? error); }
  })();
  return {
    seen,
    send(text, { clientComposed = false } = {}) {
      input.push({ type: "user", message: { role: "user", content: [{ type: "text", text }] }, parent_tool_use_id: null, session_id: "direct", ...(clientComposed ? { client_composed: true } : {}) });
    },
    async waitResults(count, maxMs = 40000) {
      const start = Date.now();
      while (seen.results < count && !seen.error && Date.now() - start < maxMs) await W.sleep(100);
      return seen.results >= count;
    },
    async close() {
      try { await q.interrupt(); } catch { /* ignore */ }
      try { q.close(); } catch { /* ignore */ }
      input.end();
      await Promise.race([pump, W.sleep(5000)]);
    },
  };
}

const iSummaryRequests = (api) => api.messages().filter((r) => JSON.stringify(r.body ?? "").includes("TEXT ONLY"));
const iBigText = (tag, n) => {
  const head = `RESULT-big-${tag}-`;
  const tail = `-${tag}-END`;
  return head + "y".repeat(n - head.length - tail.length) + tail;
};
const iToolResultText = (body, index = -1) => W.textOf(W.lastToolResults(body).at(index)?.content);

// ---- steering: a toolResult and a user in one delta ----------------------------------------------------------

async function iSteer() {
  const arm = await iBegin("steer", "on", ({ n, body }) => iMarkerReply(body, n, arm.tag));
  const sim = iSim(arm);
  sim.messages.push(iUser("steer first [S:read]"));
  const c1 = await iCall(sim, { quietMs: I_TOOL_QUIET_MS });
  iRunTools(sim, c1.message);
  const nonce = `STEER-${randomBytes(3).toString("hex")}`;
  sim.messages.push(iUser(`steering note ${nonce} [S:text]`));
  const c2 = await iCall(sim);
  sim.messages.push(iUser("after steering [S:text]"));
  const c3 = await iCall(sim);
  const end = await iEnd(arm);
  return { arm, calls: [c1, c2, c3], nonce, end };
}

function iCheckSteer(res) {
  const [c1, c2, c3] = res.calls;
  const body = iFirstRequest(c2);
  const text = JSON.stringify(body?.messages ?? []);
  const carrier = (body?.messages ?? []).map((m, i) => ({ i, role: m.role, has: JSON.stringify(m).includes(res.nonce) })).find((m) => m.has);
  icheck("AC4-10 steering: a toolResult plus a user in one delta is one request, in the session it was sent to", iPass(c2.perCall === 1 && iSession(c2) === iSession(c1) && text.includes(res.nonce) && text.includes("RESULT-read")), `requests ${c1.perCall},${c2.perCall},${c3.perCall}; same session ${iSession(c2) === iSession(c1)}; note carried by message ${carrier?.i} role ${carrier?.role} of ${body?.messages?.length}`);
  icheck("AC4-10 steering: the call after it is one request in the same session and shares the previous prefix", iPass(c3.perCall === 1 && iSession(c3) === iSession(c1)), (() => { const m = W.prefixMatch(body, iFirstRequest(c3)); return `${m.status}@${m.deepestWhere} firstDiff ${JSON.stringify(m.firstDiff)} (K7: rewrite cost is not measured here)`; })());
  icheck("AC4-10 steering: no request after the teardown", iPass(res.end.requestsAfterTeardown === 0), `requests ${res.end.requestsAfterTeardown}`);
}

// ---- AC4-11: a delta that starts with /compact -----------------------------------------------------------------

async function iSlash() {
  const arm = await iBegin("slash", "on", ({ n, body }) => iMarkerReply(body, n, arm.tag));
  const sim = iSim(arm);
  sim.messages.push(iUser("slash first [S:text]"));
  const c1 = await iCall(sim);
  sim.messages.push(iUser("/compact please [S:text]"));
  const c2 = await iCall(sim);
  sim.messages.push(iUser("slash third [S:text]"));
  const c3 = await iCall(sim);
  const anomalies = I_ENV.dist.residentAnomalyKinds(`session:${sim.sessionId}`);
  const summaries = iSummaryRequests(arm.api).length;
  const end = await iEnd(arm);
  return { arm, calls: [c1, c2, c3], anomalies, summaries, end };
}

// SDK direct: the same words with and without client_composed. Without it the CLI runs a leading /compact.
async function iSlashControl() {
  const out = {};
  for (const variant of [
    { id: "raw", text: "/compact please", clientComposed: false },
    { id: "raw-composed", text: "/compact please", clientComposed: true },
    { id: "labelled", text: "USER:\n/compact please", clientComposed: false },
  ]) {
    const arm = await iBegin(`slashc-${variant.id}`, "off", ({ n, body }) => iMarkerReply(body, n, arm.tag));
    const direct = iDirect(arm);
    direct.send("direct first [S:text]");
    await direct.waitResults(1);
    direct.send(variant.text, { clientComposed: variant.clientComposed });
    await direct.waitResults(2, 20000);
    await W.waitQuiet(arm.api, 2000);
    out[variant.id] = { compactBoundary: direct.seen.systems.filter((s) => s === "compact_boundary").length, summaries: iSummaryRequests(arm.api).length, requests: arm.api.messages().length, results: direct.seen.results, error: direct.seen.error };
    await direct.close();
    await iEnd(arm);
  }
  return out;
}

function iCheckSlash(res, control) {
  const [c1, c2, c3] = res.calls;
  const last = iFirstRequest(c2)?.messages?.at(-1);
  const lastText = W.textOf(last?.content);
  icheck("AC4-11: a delta that starts with /compact is one ordinary request, in the same session", iPass(c2.perCall === 1 && iSession(c2) === iSession(c1) && res.summaries === 0 && lastText.includes("/compact please")), `requests ${c1.perCall},${c2.perCall},${c3.perCall}; summary requests ${res.summaries}; last message role ${last?.role} text ${JSON.stringify(lastText.slice(0, 60))}`);
  icheck("AC4-11: no compact_boundary reached the provider (no anomaly recorded) and the session continued", iPass(res.anomalies.length === 0 && c3.perCall === 1 && iSession(c3) === iSession(c1)), `anomalies ${JSON.stringify(res.anomalies)}; call 3 outcome ${c3.outcome}`);
  const raw = control.raw;
  if (raw.compactBoundary >= 1 && raw.summaries >= 1) icheck("AC4-11 control: SDK direct, raw /compact without client_composed -> compact_boundary and a summary request", "pass", `compact_boundary ${raw.compactBoundary}, summary requests ${raw.summaries}, requests ${raw.requests}`);
  else icheck("AC4-11 control: SDK direct, raw /compact without client_composed -> compact_boundary and a summary request", "inconclusive", `the control did not compact (compact_boundary ${raw.compactBoundary}, summary requests ${raw.summaries}, results ${raw.results}, error ${raw.error}); AC4-11 cannot be called a pass`);
  const composed = control["raw-composed"];
  icheck("AC4-11 info: raw /compact with client_composed is plain text", iPass(composed.compactBoundary === 0 && composed.summaries === 0 && composed.results >= 2), `compact_boundary ${composed.compactBoundary}, summary requests ${composed.summaries}`);
  const labelled = control.labelled;
  icheck("AC4-11 limit: the provider's USER: label alone also keeps /compact from running (without client_composed)", "info", `compact_boundary ${labelled.compactBoundary}, summary requests ${labelled.summaries}; so the main arm shows the label and the flag together, the raw/composed pair shows the flag`);
}

// ---- AC4-12 / AC4-14: large tool results -----------------------------------------------------------------------

async function iBig() {
  const arm = await iBegin("big", "on", ({ n, body }) => iMarkerReply(body, n, arm.tag));
  const sim = iSim(arm);
  const steps = [];
  const turn = async (label, size) => {
    sim.messages.push(iUser(`big ${label} [S:read]`));
    const a = await iCall(sim, { quietMs: I_TOOL_QUIET_MS });
    const text = iBigText(label, size);
    iRunTools(sim, a.message, { build: () => ({ content: [{ type: "text", text }] }) });
    const b = await iCall(sim);
    steps.push({ label, size, text, a, b });
  };
  await turn("s60k", 60_000);
  await turn("s300k", I_ENV.dist.RESULT_INLINE_LIMIT);
  await turn("s300k1", I_ENV.dist.RESULT_INLINE_LIMIT + 1);
  const end = await iEnd(arm);
  return { arm, steps, end };
}

function iCheckBig(res) {
  const [s60, s300, s300p] = res.steps;
  const intact = (step) => iToolResultText(iFirstRequest(step.b)) === step.text;
  icheck("AC4-12: a 60,000-character tool result reaches the model intact", iPass(intact(s60) && s60.b.perCall === 1 && iSession(s60.b) === iSession(s60.a)), `length in request ${iToolResultText(iFirstRequest(s60.b)).length} of ${s60.size}; ${iToolResultText(iFirstRequest(s60.b)).includes("<persisted-output>") ? "persisted" : "inline"}`);
  icheck("AC4-12: a result of exactly RESULT_INLINE_LIMIT characters is still handed over inline", iPass(intact(s300) && s300.b.perCall === 1 && iSession(s300.b) === iSession(s300.a)), `length in request ${iToolResultText(iFirstRequest(s300.b)).length} of ${s300.size}`);
  const over = iFirstRequest(s300p.b);
  const overText = JSON.stringify(over?.messages ?? []);
  icheck("AC4-12: a result over RESULT_INLINE_LIMIT falls back: one request in a new session carrying the whole text, no excerpt", iPass(s300p.b.perCall === 1 && iSession(s300p.b) !== iSession(s300p.a) && overText.includes(s300p.text) && !overText.includes("<persisted-output>")), `requests ${s300p.b.perCall}; new session ${iSession(s300p.b) !== iSession(s300p.a)}; whole text present ${overText.includes(s300p.text)}; persisted-output present ${overText.includes("<persisted-output>")}`);
  icheck("AC4-12: the tool_use turns themselves stayed one request each", iPass(res.steps.every((s) => s.a.perCall === 1)), res.steps.map((s) => s.a.perCall).join(","));
}

async function iBigControl() {
  const out = {};
  for (const variant of [
    { id: "no-meta-60k", size: 60_000, meta: false },
    { id: "meta-614400", size: 614_400, meta: true },
  ]) {
    const arm = await iBegin(`bigc-${variant.id}`, "off", ({ n, body }) => {
      const lastMessage = body?.messages?.at(-1);
      if (Array.isArray(lastMessage?.content) && lastMessage.content.some((b) => b.type === "tool_result")) return iTextReply(`ok-${arm.tag}-${n}`);
      return iToolReply(arm.tag, n, [["read", { path: "big.txt" }]]);
    });
    const text = iBigText(variant.id, variant.size);
    const tools = [{
      name: "read", description: "Read a file", inputSchema: { path: z.string() },
      ...(variant.meta ? { _meta: { "anthropic/maxResultSizeChars": 10_000_000 } } : {}),
      handler: async () => ({ content: [{ type: "text", text }] }),
    }];
    const projectsDir = join(I_ENV.cfgDir, "projects");
    const snapBefore = W.snapshotTree(projectsDir);
    const direct = iDirect(arm, { tools });
    direct.send("control big [S:read]");
    await direct.waitResults(1, 60000);
    await W.waitQuiet(arm.api, 1500);
    const second = arm.api.messages()[1]?.body;
    const got = second ? iToolResultText(second) : "";
    const toolResultFiles = iToolResultFiles(snapBefore, W.snapshotTree(projectsDir)).length;
    out[variant.id] = { requests: arm.api.messages().length, length: got.length, persisted: got.includes("<persisted-output>"), intact: got === text, toolResultFiles };
    await direct.close();
    await iEnd(arm);
  }
  return out;
}

function iToolResultFiles(before, after) {
  return W.newEntries(before, after).filter((p) => /[\\/]tool-results[\\/]/.test(p) && after.get(p) !== "dir");
}

// ---- K11 / Q5: image, empty and error results ---------------------------------------------------------------------

async function iMedia() {
  const arm = await iBegin("media", "on", ({ n, body }) => iMarkerReply(body, n, arm.tag));
  const sim = iSim(arm);
  const run = async (label, build) => {
    sim.messages.push(iUser(`${label} [S:read]`));
    const a = await iCall(sim, { quietMs: I_TOOL_QUIET_MS });
    iRunTools(sim, a.message, { build });
    const b = await iCall(sim);
    return { label, a, b, results: W.lastToolResults(iFirstRequest(b)).at(-1) };
  };
  const image = await run("image", () => ({ content: [{ type: "text", text: "RESULT-image-text" }, { type: "image", data: I_PNG, mimeType: "image/png" }] }));
  const empty = await run("empty", () => ({ content: [] }));
  const error = await run("error", () => ({ isError: true, content: [{ type: "text", text: "RESULT-error-text" }, { type: "image", data: I_PNG, mimeType: "image/png" }] }));
  const end = await iEnd(arm);
  return { arm, image, empty, error, end };
}

function iCheckMedia(res) {
  const shape = (r) => (typeof r.results?.content === "string" ? `string ${JSON.stringify(r.results.content.slice(0, 40))}` : JSON.stringify((r.results?.content ?? []).map((b) => b.type === "image" ? `image:${b.source?.media_type}:${b.source?.data === I_PNG ? "same-data" : "other"}` : `${b.type}:${JSON.stringify((b.text ?? "").slice(0, 30))}`)));
  const img = res.image.results?.content;
  const imageBlock = Array.isArray(img) ? img.find((b) => b.type === "image") : undefined;
  icheck("Q5 on the provider path: an image in a tool result reaches the model with the same data", iPass(!!imageBlock && imageBlock.source?.data === I_PNG && res.image.b.perCall === 1), shape(res.image));
  icheck("K11: an empty tool result is one ordinary request (the session continues)", iPass(res.empty.b.perCall === 1 && res.empty.b.outcome === "done:stop" && iSession(res.empty.b) === iSession(res.image.b)), `observed tool_result content: ${shape(res.empty)}; is_error ${res.empty.results?.isError}`);
  icheck("Q5 on the provider path: an error result keeps its text; whether the image survives is recorded", iPass(res.error.b.perCall === 1 && JSON.stringify(res.error.results?.content ?? "").includes("RESULT-error-text") && res.error.results?.isError === true), `${shape(res.error)}; is_error ${res.error.results?.isError}`);
  icheck("media arm: no request after the teardown, every tool_use turn one request", iPass(res.end.requestsAfterTeardown === 0 && [res.image, res.empty, res.error].every((r) => r.a.perCall === 1)), `after teardown ${res.end.requestsAfterTeardown}`);
}

// ---- abort in a stream, abort at the handler wait, and no reuse after an interrupt -----------------------------------------

async function iAbort() {
  const arm = await iBegin("abort", "on", ({ n, body }) => iMarkerReply(body, n, arm.tag));
  const out = { arm };
  // A: the signal fires after the first streamed text.
  const a = iSim(arm);
  a.sessionId = `${arm.sessionId}-a`;
  a.messages.push(iUser("abort me [S:slow]"));
  const controller = new AbortController();
  let abortedAt;
  let pidA;
  let goneA;
  const childrenBeforeA = W.claudeChildrenOf(process.pid);
  const aCall = await iCall(a, {
    signal: controller.signal, push: false, quietMs: 3000,
    onEvent: (event) => {
      if (event.type === "text_delta" && abortedAt === undefined) {
        pidA = W.claudeChildrenOf(process.pid).filter((pid) => !childrenBeforeA.includes(pid));
        abortedAt = Date.now();
        controller.abort();
        if (pidA.length === 1) goneA = W.waitGone(pidA[0], I_GONE_MS);
      }
    },
  });
  out.a = { call: aCall, abortToReturnMs: aCall.endedAt - abortedAt, pids: pidA };
  out.a.gone = await goneA;
  a.messages.push(aCall.message);
  a.messages.push(iUser("again after the abort [S:text]"));
  out.a.next = await iCall(a);
  // B: the next call starts with the signal already aborted, after a tool_use (pi aborted while running tools).
  const b = iSim(arm);
  b.sessionId = `${arm.sessionId}-b`;
  b.messages.push(iUser("tool then abort [S:read]"));
  const childrenBefore = W.claudeChildrenOf(process.pid);
  const b1 = await iCall(b, { quietMs: I_TOOL_QUIET_MS });
  const pidB = W.claudeChildrenOf(process.pid).filter((pid) => !childrenBefore.includes(pid));
  iRunTools(b, b1.message);
  const goneB = pidB.length === 1 ? W.waitGone(pidB[0], I_GONE_MS) : undefined;
  const b2 = await iCall(b, { signal: AbortSignal.abort(), push: false, quietMs: 3000 });
  out.b = { b1, b2, pids: pidB };
  out.b.gone = await goneB;
  b.messages.push(iUser("retry after the abort [S:text]"));
  out.b.next = await iCall(b);
  out.end = await iEnd(arm);
  return out;
}

function iCheckAbort(res) {
  const { a, b } = res;
  icheck("abort in a stream: aborted promptly, one request in total, the CLI process gone, the connection dropped", iPass(a.call.outcome === "error:aborted" && a.call.perCall === 1 && a.abortToReturnMs < 3000 && a.gone !== undefined && a.call.requests[0].clientLeft), `outcome ${a.call.outcome}; abort to return ${a.abortToReturnMs} ms; requests ${a.call.perCall}; claude children at abort ${JSON.stringify(a.pids)}; gone ${a.gone} ms after the abort; client left ${a.call.requests[0].clientLeft}`);
  icheck("no reuse after an interrupt: the next call is a new CLI session (first-request shape) with one request", iPass(a.next.perCall === 1 && iSession(a.next) !== iSession(a.call) && W.environmentPlacement(iFirstRequest(a.next))?.last === true), `sessions ${iSession(a.call)?.slice(0, 6)} -> ${iSession(a.next)?.slice(0, 6)}; requests ${a.next.perCall}; outcome ${a.next.outcome}`);
  icheck("abort at the handler wait (signal already aborted at the call): aborted with no request, the parked handler not released, the process gone", iPass(b.b2.outcome === "error:aborted" && b.b2.perCall === 0 && b.b1.afterReturn === 0 && b.gone !== undefined), `outcome ${b.b2.outcome}; requests ${b.b2.perCall}; claude process started by the tool_use call ${JSON.stringify(b.pids)}; gone ${b.gone} ms after the aborted call started`);
  icheck("after that abort the next call is a new session with one request", iPass(b.next.perCall === 1 && iSession(b.next) !== iSession(b.b1)), `sessions ${iSession(b.b1)?.slice(0, 6)} -> ${iSession(b.next)?.slice(0, 6)}; outcome ${b.next.outcome}`);
  icheck("abort arm: no request after the teardown", iPass(res.end.requestsAfterTeardown === 0), `requests ${res.end.requestsAfterTeardown}`);
}

// ---- K3: results delivered in reverse order still reach the right tool_use -------------------------------------------
// The k3 arm runs the script twice: as shipped, and as a control with a wrapper between the SDK and the CLI that removes
// _meta["claudecode/toolUseId"] from the CLI's tools/call messages (CLAUDE_CODE_EXECUTABLE points at the wrapper for that
// run only). The result checks pass either way, because the provider's fallback by call order and tool name finds the
// same pairs. What tells the two apart is the provider's event log: handler-match says, per handler call, whether the
// id matched it (id) or the order and name did (order:no-id, order:id-not-in-round).

const I_TOOL_USE_ID_META_KEY = "claudecode/toolUseId";

// One stdout line of the CLI. A tools/call message loses `key` from its params._meta (and _meta, once empty); every other
// line comes back as the same string. Self-contained: the wrapper embeds its source.
function iStripToolUseIdLine(line, key) {
  if (!line.includes('"tools/call"')) return { line };
  let msg;
  try { msg = JSON.parse(line); } catch { return { line }; }
  const rpc = msg?.type === "control_request" && msg.request?.subtype === "mcp_message" ? msg.request.message : undefined;
  if (rpc?.method !== "tools/call") return { line };
  const meta = rpc.params?._meta;
  if (!meta || typeof meta !== "object" || !(key in meta)) return { line, toolsCall: { tool: rpc.params?.name, stripped: false } };
  const id = meta[key];
  delete meta[key];
  if (Object.keys(meta).length === 0) delete rpc.params._meta;
  return { line: JSON.stringify(msg), toolsCall: { tool: rpc.params?.name, stripped: true, id } };
}

// The wrapper: node runs it in place of claude.exe (the SDK runs a .mjs executable with node). It starts the real CLI with
// the same arguments, passes stdin through, rewrites stdout line by line, and logs its own pid, the CLI's pid, each
// tools/call and the CLI's exit.
function iK3WrapperSource() {
  return `import { spawn } from "child_process";
import { appendFileSync } from "fs";
const strip = ${iStripToolUseIdLine.toString()};
const key = ${JSON.stringify(I_TOOL_USE_ID_META_KEY)};
const note = (o) => appendFileSync(process.env.VERIFY_K3_STRIP_LOG, JSON.stringify({ t: Date.now(), ...o }) + "\\n");
const child = spawn(process.env.VERIFY_K3_REAL_CLAUDE, process.argv.slice(2), { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
note({ event: "spawn", wrapper: process.pid, cli: child.pid });
child.stdin.on("error", () => {});
process.stdin.pipe(child.stdin);
child.stdout.setEncoding("utf8");
let buf = "";
const emit = (text, newline) => {
  const r = strip(text, key);
  if (r.toolsCall) note({ event: "tools/call", ...r.toolsCall });
  process.stdout.write(newline ? r.line + "\\n" : r.line);
};
child.stdout.on("data", (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); emit(line, true); }
});
child.stdout.on("end", () => { if (buf) emit(buf, false); buf = ""; process.stdout.end(); });
child.on("error", (e) => { note({ event: "error", message: String(e && e.message) }); process.exitCode = 1; process.stdout.end(); process.stdin.destroy(); });
child.on("close", (code, signal) => { note({ event: "exit", code, signal }); process.exitCode = code ?? 1; process.stdin.unpipe(child.stdin); process.stdin.destroy(); });
`;
}

function iK3WrapperFacts(logFile) {
  const lines = existsSync(logFile) ? readFileSync(logFile, "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  const spawns = lines.filter((l) => l.event === "spawn");
  const calls = lines.filter((l) => l.event === "tools/call");
  return { spawns, toolsCalls: calls.length, stripped: calls.filter((c) => c.stripped).length, strippedIds: calls.filter((c) => c.stripped).map((c) => c.id), exits: lines.filter((l) => l.event === "exit"), errors: lines.filter((l) => l.event === "error") };
}

// The wrapper's processes after the arm's teardown: the CLI is a grandchild of this process, so AC4-16 (children of this
// process) would not see it left behind. Whatever is still alive after I_GONE_MS is killed by pid and reported.
async function iK3WrapperGone(facts) {
  const pids = facts.spawns.flatMap((s) => [s.wrapper, s.cli]).filter((p) => Number.isInteger(p));
  const deadline = Date.now() + I_GONE_MS;
  while (Date.now() < deadline && pids.some((p) => W.pidAlive(p))) await W.sleep(250);
  const alive = pids.filter((p) => W.pidAlive(p));
  for (const pid of alive) spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)], { encoding: "utf-8", windowsHide: true, timeout: 20000 });
  return { pids, alive, aliveAfterKill: alive.filter((p) => W.pidAlive(p)) };
}

async function iK3({ stripMeta = false } = {}) {
  const name = stripMeta ? "k3-nometa" : "k3";
  const strip = stripMeta ? { wrapper: join(I_ENV.root, "k3-strip-tool-use-id.mjs"), log: join(I_ENV.root, `k3-strip-${randomBytes(3).toString("hex")}.jsonl`) } : undefined;
  if (strip) {
    writeFileSync(strip.wrapper, iK3WrapperSource());
    Object.assign(process.env, { CLAUDE_CODE_EXECUTABLE: strip.wrapper, VERIFY_K3_REAL_CLAUDE: CLAUDE_BIN, VERIFY_K3_STRIP_LOG: strip.log });
  }
  try {
    const arm = await iBegin(name, "on", ({ n, body }) => iMarkerReply(body, n, arm.tag));
    const sim = iSim(arm);
    sim.messages.push(iUser("k3 parallel [S:par]"));
    const a = await iCall(sim, { quietMs: I_TOOL_QUIET_MS });
    const { calls } = iRunTools(sim, a.message, { reverse: true });
    const b = await iCall(sim);
    const end = await iEnd(arm);
    const matches = iStatsFor(arm.sessionId).filter((l) => l.event === "handler-match").map((l) => l.reason);
    const wrap = strip ? iK3WrapperFacts(strip.log) : undefined;
    const gone = wrap ? await iK3WrapperGone(wrap) : undefined;
    return { arm, a, b, calls, end, matches, wrap, gone, control: stripMeta };
  } finally {
    if (strip) for (const k of ["CLAUDE_CODE_EXECUTABLE", "VERIFY_K3_REAL_CLAUDE", "VERIFY_K3_STRIP_LOG"]) delete process.env[k];
  }
}

// On the control the two result checks are recorded, not judged: they pass without the id as well, which is why they
// cannot say whether the CLI passed it.
function iCheckK3(res) {
  const status = (ok) => (res.control ? "info" : iPass(ok));
  const label = res.control ? "K3 control (no toolUseId in _meta)" : "K3";
  const sent = W.lastToolResults(iFirstRequest(res.b));
  const pairs = sent.map((r) => `${r.id?.slice(-6)}=>${W.textOf(r.content).slice(0, 16)}`);
  const right = res.calls.length === 2 && sent.length === 2 && res.calls.every((call) => {
    const mine = sent.find((r) => W.textOf(r.content).includes(`RESULT-${call.name}-${call.id}`));
    return !!mine;
  });
  const idsSeq = sent.map((r) => r.id);
  const inCallOrder = res.calls.length === 2 && sent.length === 2 && idsSeq.join() === res.calls.map((c) => c.id).join();
  const bothOk = res.b.perCall === 1 && sent.length === 2 && right;
  const orderOk = inCallOrder && res.calls.every((call) => W.textOf(sent.find((r) => r.id === call.id)?.content ?? "").includes(`RESULT-${call.name}-${call.id}`));
  icheck(`${label}: pi's results delivered in reverse order are all returned, each text intact, in one request`, status(bothOk), `${res.control ? `${bothOk ? "holds" : "does not hold"}; ` : ""}pairs ${pairs.join("; ")}`);
  icheck(`${label}: the tool_result blocks keep the tool_use order, and each tool_use id carries its own tool's result`, status(orderOk), `${res.control ? `${orderOk ? "holds" : "does not hold"}; ` : ""}sent ids ${idsSeq.join(",")}; call ids ${res.calls.map((c) => c.id).join(",")}; the CLI's tool_use ids are the model's, pi's ids come from the provider's output`);
}

// Whether the CLI passed _meta["claudecode/toolUseId"]: the shipped run must have every handler call matched by id. The
// control must show the instrument sees the other case: the wrapper removed the key from each tools/call (so the CLI did
// send it there) and the provider matched each call by order and name. A control that does not show that leaves the
// shipped verdict INCONCLUSIVE.
function iCheckK3Match(shipped, control) {
  const count = (list, reason) => (list ?? []).filter((r) => r === reason).length;
  const wrap = control?.wrap;
  const detected = !!wrap && wrap.spawns.length === 1 && wrap.toolsCalls === 2 && wrap.stripped === 2 && control.matches.length === 2 && count(control.matches, "order:no-id") === 2;
  icheck("K3 control: with toolUseId removed from the CLI's tools/call _meta, every handler call is matched by order and name, none by id", control ? (detected ? "pass" : "inconclusive") : "inconclusive", control ? `handler-match ${JSON.stringify(control.matches)}; wrapper: CLI processes ${wrap?.spawns.length}, tools/call ${wrap?.toolsCalls}, toolUseId removed ${wrap?.stripped} (ids ${JSON.stringify(wrap?.strippedIds?.map((id) => String(id).slice(-8)))}), CLI exits ${JSON.stringify(wrap?.exits?.map((e) => e.code ?? e.signal))}, errors ${wrap?.errors?.length}` : "the control arm did not run to the end");
  if (control?.gone) icheck("K3 control: the wrapper and the CLI behind it are gone after the teardown", iPass(control.gone.alive.length === 0), `pids ${JSON.stringify(control.gone.pids)}; alive after ${I_GONE_MS} ms ${JSON.stringify(control.gone.alive)}${control.gone.alive.length ? `; killed by pid, alive after the kill ${JSON.stringify(control.gone.aliveAfterKill)}` : ""}`);
  const byId = shipped.matches.length === 2 && count(shipped.matches, "id") === 2;
  icheck(`K3: the CLI passes _meta["${I_TOOL_USE_ID_META_KEY}"] -- every handler call of the shipped run is matched by id (event log handler-match)`, detected ? iPass(byId) : "inconclusive", `handler-match ${JSON.stringify(shipped.matches)}${detected ? "" : "; the control did not show the order-and-name match, so this cannot be told apart"}`);
}

// ---- AC4-13: autocompact off ------------------------------------------------------------------------------------------

async function iAutoCompact() {
  const big = 980_000;
  const arm = await iBegin("compact", "on", ({ n, body }) => iTextReply(`ok-${arm.tag}-${n}`, { usage: { input: big } }));
  const sim = iSim(arm);
  sim.messages.push(iUser("compact first [S:text]"));
  const c1 = await iCall(sim);
  sim.messages.push(iUser("compact second [S:text]"));
  const c2 = await iCall(sim);
  sim.messages.push(iUser("compact third [S:text]"));
  const c3 = await iCall(sim);
  const key = `session:${sim.sessionId}`;
  const out = { c1, c2, c3, anomalies: I_ENV.dist.residentAnomalyKinds(key), summaries: iSummaryRequests(arm.api).length, requests: arm.api.messages().length };
  out.end = await iEnd(arm);
  return out;
}

// control: the same words through the SDK directly, without the autoCompactEnabled setting
async function iAutoCompactControl() {
  const big = 980_000;
  const carm = await iBegin("compactc", "off", ({ n }) => iTextReply(`ok-${carm.tag}-${n}`, { usage: { input: big } }));
  const direct = iDirect(carm);
  direct.send("compact control first [S:text]");
  await direct.waitResults(1);
  direct.send("compact control second [S:text]");
  direct.send("compact control third [S:text]");
  await direct.waitResults(3, 60000);
  await W.waitQuiet(carm.api, 2000);
  const out = { compactBoundary: direct.seen.systems.filter((s) => s === "compact_boundary").length, summaries: iSummaryRequests(carm.api).length, requests: carm.api.messages().length, results: direct.seen.results, subtypes: direct.seen.resultSubtypes };
  await direct.close();
  await iEnd(carm);
  return out;
}

function iCheckAutoCompact(res, control) {
  icheck("AC4-13: with a 980,000-token first answer, the resident session issues no summary request and the provider records no compact_boundary", iPass(res.summaries === 0 && res.anomalies.length === 0), `summary requests ${res.summaries}; anomalies ${JSON.stringify(res.anomalies)}; /v1/messages requests ${res.requests}; outcomes ${[res.c1, res.c2, res.c3].map((c) => c.outcome).join(",")}`);
  icheck("AC4-13 info: what the off setting does instead (K1): the next call fails locally with Prompt is too long, no request", "info", `c2 ${res.c2.outcome} requests ${res.c2.perCall} error ${JSON.stringify((res.c2.error ?? "").slice(0, 60))}; c3 (a new session after the failure) ${res.c3.outcome} requests ${res.c3.perCall}`);
  if (control.compactBoundary >= 1 && control.summaries >= 1) icheck("AC4-13 control: SDK direct without autoCompactEnabled:false -> compact_boundary and a summary request", "pass", `compact_boundary ${control.compactBoundary}, summary requests ${control.summaries}, requests ${control.requests}`);
  else icheck("AC4-13 control: SDK direct without autoCompactEnabled:false -> compact_boundary and a summary request", "inconclusive", `the control did not compact (compact_boundary ${control.compactBoundary}, summary requests ${control.summaries}, results ${control.subtypes?.join(",")}); AC4-13 cannot be called a pass`);
}

// ---- AC4-16: the resident process goes away with its pi session --------------------------------------------------------

async function iShutdown() {
  const out = {};
  const arm = await iBegin("shutdown", "on", ({ n, body }) => iMarkerReply(body, n, arm.tag));
  const piAi = await import("@earendil-works/pi-ai");
  const session = async (suffix, prompt) => {
    const sim = iSim(arm);
    sim.sessionId = `${arm.sessionId}-${suffix}`;
    sim.messages.push(iUser(prompt));
    const call = await iCall(sim, { quietMs: prompt.includes("[S:read]") ? I_TOOL_QUIET_MS : I_QUIET_MS });
    return { sim, call, pids: W.claudeChildrenOf(process.pid) };
  };
  const gone = async (pid, from) => ({ ms: await W.waitGone(pid, I_GONE_MS), sinceMs: Date.now() - from });
  // idle session, session_shutdown
  const idle = await session("idle", "shutdown idle [S:text]");
  let t = Date.now();
  await iEmit("session_shutdown", { reason: "quit" }, idle.sim.sessionId);
  out.idle = { pids: idle.pids, ...(idle.pids.length === 1 ? await gone(idle.pids[0], t) : {}), stats: iStatsFor(idle.sim.sessionId).filter((l) => l.event === "teardown").map((l) => l.reason) };
  // a session waiting for pi's tool results, session_shutdown
  const waiting = await session("waiting", "shutdown waiting [S:read]");
  const before = arm.api.messages().length;
  t = Date.now();
  await iEmit("session_shutdown", { reason: "quit" }, waiting.sim.sessionId);
  out.waiting = { pids: waiting.pids, ...(waiting.pids.length === 1 ? await gone(waiting.pids[0], t) : {}), requestsAfter: (await W.waitQuiet(arm.api, 2500)) - before, stats: iStatsFor(waiting.sim.sessionId).filter((l) => l.event === "teardown").map((l) => l.reason) };
  // pi-ai's session cleanup (how a finished child session releases its resources)
  const cleanup = await session("cleanup", "shutdown cleanup [S:text]");
  t = Date.now();
  piAi.cleanupSessionResources(cleanup.sim.sessionId);
  out.cleanup = { pids: cleanup.pids, ...(cleanup.pids.length === 1 ? await gone(cleanup.pids[0], t) : {}), stats: iStatsFor(cleanup.sim.sessionId).filter((l) => l.event === "teardown").map((l) => l.reason) };
  // control: a session nobody releases stays, and an unspecified cleanup does not close it
  const kept = await session("kept", "shutdown kept [S:text]");
  piAi.cleanupSessionResources();
  piAi.cleanupSessionResources("some-other-session");
  await W.sleep(12000);
  out.kept = { pids: kept.pids, aliveAt12s: kept.pids.length === 1 && W.pidAlive(kept.pids[0]), stateAt12s: I_ENV.dist.residentSessionState(`session:${kept.sim.sessionId}`) };
  await I_ENV.dist.teardownAllResidentSessions();
  out.kept.goneAfterTeardown = kept.pids.length === 1 ? await W.waitGone(kept.pids[0], I_GONE_MS) : undefined;
  out.end = await iEnd(arm);
  return out;
}

function iCheckShutdown(res) {
  const ok = (r) => r.pids.length === 1 && r.ms !== undefined && r.sinceMs <= I_GONE_MS;
  icheck("AC4-16: after session_shutdown of an idle session its claude process is gone within 10 s, and the provider logged the teardown", iPass(ok(res.idle) && res.idle.stats.includes("session_shutdown")), `children ${JSON.stringify(res.idle.pids)}; gone ${res.idle.sinceMs} ms after the trigger; teardown reasons ${JSON.stringify(res.idle.stats)}`);
  icheck("AC4-16: the same for a session waiting for pi's tool results, with no request after it (Q1 on the shipped path)", iPass(ok(res.waiting) && res.waiting.requestsAfter === 0 && res.waiting.stats.includes("session_shutdown")), `gone ${res.waiting.sinceMs} ms after the trigger; requests after ${res.waiting.requestsAfter}; teardown reasons ${JSON.stringify(res.waiting.stats)}`);
  icheck("AC4-16 / step 6: pi-ai cleanupSessionResources(sessionId) closes that session's process (the release path of finished child sessions)", iPass(ok(res.cleanup) && res.cleanup.stats.includes("session-cleanup")), `gone ${res.cleanup.sinceMs} ms after the call (the close waits up to 2,000 ms for the interrupt's result first); teardown reasons ${JSON.stringify(res.cleanup.stats)}`);
  icheck("AC4-16 control: with no shutdown (and an unspecified or foreign cleanup) the process is still alive and the session still resident 12 s later", iPass(res.kept.aliveAt12s && res.kept.stateAt12s === "idle" && res.kept.goneAfterTeardown !== undefined), `alive ${res.kept.aliveAt12s}; state ${res.kept.stateAt12s}; gone ${res.kept.goneAfterTeardown} ms after teardownAll; the idle timeout (5 min with promptCacheTtl 5m, 60 min otherwise) was not waited for`);
  icheck("AC4-16: no request after any teardown in this arm", iPass(res.end.requestsAfterTeardown === 0), `requests ${res.end.requestsAfterTeardown}`);
}

// ---- the instruments of I, tried on bodies built by hand ------------------------------------------------------------------
// The prefix proxy, the Environment locator and the session-id reader decide most verdicts above. Each is shown
// to answer "same", "changed deep" and "changed early" differently before any verdict that uses it is believed.

function iCheckInstruments() {
  const cc = { type: "ephemeral" };
  const base = () => ({
    tools: [{ name: "t1", description: "d" }],
    system: [{ type: "text", text: "s0" }, { type: "text", text: "s1", cache_control: cc }, { type: "text", text: "s2", cache_control: cc }],
    messages: [{ role: "user", content: [{ type: "text", text: "u0" }, { type: "text", text: "u1", cache_control: cc }] }],
    metadata: { user_id: JSON.stringify({ device_id: "d", session_id: "11111111-2222-3333-4444-555555555555" }) },
  });
  const a = base();
  const grown = base();
  grown.messages[0].content[1] = { type: "text", text: "u1" };
  grown.messages.push({ role: "assistant", content: [{ type: "text", text: "a0", cache_control: cc }] });
  const deepChange = base();
  deepChange.messages[0].content[1].text = "u1-changed";
  const sysChange = base();
  sysChange.system[2].text = "s2-changed";
  const toolChange = base();
  toolChange.tools[0].description = "d2";
  const strVsArray = base();
  strVsArray.messages[0] = { role: "user", content: "u0u1" };
  const results = {
    grown: W.prefixMatch(a, grown), deep: W.prefixMatch(a, deepChange), sys: W.prefixMatch(a, sysChange), tool: W.prefixMatch(a, toolChange), same: W.prefixMatch(a, base()), shape: W.prefixMatch(a, strVsArray),
  };
  const ok = results.grown.status === "full" && results.same.status === "full"
    && results.deep.status === "partial" && W.isSystemSection(results.deep.deepestWhere)
    && results.sys.status === "partial" && results.sys.deepestWhere === "system[1]"
    && results.tool.status === "none" && results.shape.status !== "full";
  icheck("instrument: the prefix proxy tells an extension, a change in the last block, in system and in tools apart; a string is not an array", iPass(ok), Object.entries(results).map(([k, v]) => `${k}=${v.status}@${v.deepestWhere ?? "-"}`).join(" "));
  const envBlock = { messages: [{ role: "user", content: "x" }, { role: "system", content: [{ type: "text", text: "# Environment\nYou have been invoked in", cache_control: cc }] }] };
  const envString = { messages: [{ role: "user", content: "x" }, { role: "system", content: "# Environment\nYou have been invoked in" }, { role: "assistant", content: "y" }] };
  const e1 = W.environmentPlacement(envBlock);
  const e2 = W.environmentPlacement(envString);
  icheck("instrument: the Environment locator separates the last cache-controlled block from a string at index 1, and finds nothing where there is nothing", iPass(e1?.last === true && e1.shape === "block" && e1.cacheControl && e2?.messageIndex === 1 && e2.shape === "string" && !e2.cacheControl && W.environmentPlacement(a) === undefined), `block ${JSON.stringify(e1)}; string ${JSON.stringify(e2)}`);
  icheck("instrument: the session id is read from metadata.user_id and cache_control entries are counted", iPass(W.sessionIdOf(a) === "11111111-2222-3333-4444-555555555555" && W.sessionIdOf({}) === undefined && W.cacheControlCount(a) === 3 && W.cacheControlCount(grown) === 3), `session ${W.sessionIdOf(a)}; counts ${W.cacheControlCount(a)},${W.cacheControlCount(grown)}`);
  const k = I_TOOL_USE_ID_META_KEY;
  const callLine = (meta) => JSON.stringify({ type: "control_request", request_id: "r1", request: { subtype: "mcp_message", server_name: "cc", message: { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "read", arguments: { path: "a" }, ...(meta ? { _meta: meta } : {}) } } } });
  const listLine = JSON.stringify({ type: "control_request", request_id: "r2", request: { subtype: "mcp_message", server_name: "cc", message: { jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: { [k]: "x" } } } } });
  const sOnly = iStripToolUseIdLine(callLine({ [k]: "toolu_x" }), k);
  const sMixed = iStripToolUseIdLine(callLine({ [k]: "toolu_y", other: 1 }), k);
  const sNone = iStripToolUseIdLine(callLine(undefined), k);
  const sList = iStripToolUseIdLine(listLine, k);
  const sText = iStripToolUseIdLine('{"type":"stream_event","x":"tools/call"', k);
  const onlyParams = JSON.parse(sOnly.line).request.message.params;
  const mixedParams = JSON.parse(sMixed.line).request.message.params;
  const stripOk = sOnly.toolsCall?.stripped === true && sOnly.toolsCall.id === "toolu_x" && !("_meta" in onlyParams) && onlyParams.name === "read"
    && sMixed.toolsCall?.stripped === true && JSON.stringify(mixedParams._meta) === '{"other":1}'
    && sNone.toolsCall?.stripped === false && sNone.line === callLine(undefined)
    && sList.toolsCall === undefined && sList.line === listLine && sText.toolsCall === undefined && sText.line === '{"type":"stream_event","x":"tools/call"';
  icheck("instrument: the K3 wrapper's line rewrite removes toolUseId from a tools/call _meta only, keeps other _meta keys, and leaves every other line as the same string", iPass(stripOk), `only-key ${JSON.stringify(onlyParams)}; mixed ${JSON.stringify(mixedParams._meta)}; no _meta ${sNone.toolsCall?.stripped}; tools/list unchanged ${sList.line === listLine}; non-JSON unchanged ${sText.line.length}`);
  // The verdicts of the real-pi abort and compaction checks, tried on the values the AC4-17 run recorded on
  // 2026-10-08 before the two provider fixes (they must reject those) and on the shape the fixes are meant to give.
  // This replays recorded values through the predicates; it does not re-run the old provider.
  const recorded = { mainKey: "6fb335601061", keys: ["6fb335601061", "9e50d1f39d43"], sessionNew: 4, mainSessions: 3, before: [28372], compactNew: [28120], later: [[18064, 28120], [18064, 22612, 28120], [22612, 28120]] };
  const fixed = { ...recorded, keys: ["6fb335601061"], sessionNew: 3, compactNew: [], later: [[18064], [18064, 22612], [22612]] };
  const shortLived = { ...fixed, compactNew: [4242] };
  const abortV = {
    recorded: iAbortFallbackVerdict([{ reason: "delta-shape", step: "a3" }], []),
    fixed: iAbortFallbackVerdict([{ reason: "interrupted", step: "a3" }], []),
    mixed: iAbortFallbackVerdict([{ reason: "interrupted", step: "a3" }, { reason: "delta-shape", step: "a3" }], []),
    elsewhere: iAbortFallbackVerdict([{ reason: "interrupted", step: "a5" }], []),
    stopped: iAbortFallbackVerdict([{ reason: "interrupted", step: "a3" }], ["churn"]),
    none: iAbortFallbackVerdict([], []),
  };
  const compactV = {
    recorded: iCompactionVerdict(recorded),
    fixed: iCompactionVerdict(fixed),
    shortLived: iCompactionVerdict(shortLived),
    keyOnly: iCompactionVerdict({ ...fixed, keys: recorded.keys, sessionNew: 4 }),
    processOnly: iCompactionVerdict({ ...recorded, keys: ["6fb335601061"], sessionNew: 3 }),
    unseen: iCompactionVerdict({ ...fixed, before: [] }),
    noMainKey: iCompactionVerdict({ ...fixed, keys: [] }),
  };
  const instrumentOk = abortV.recorded === false && abortV.fixed === true && abortV.mixed === false && abortV.elsewhere === false && abortV.stopped === false && abortV.none === false
    && compactV.recorded.ok === false && compactV.recorded.log === false && compactV.recorded.os === false && compactV.fixed.ok === true && compactV.shortLived.ok === true
    && compactV.keyOnly.ok === false && compactV.keyOnly.log === false && compactV.processOnly.ok === false && compactV.processOnly.os === false && compactV.unseen.ok === false && compactV.noMainKey.ok === false;
  icheck("instrument: the abort and compaction verdicts reject the values recorded before the fixes (delta-shape at a3; a second provider key and a claude process that stayed under pi) and accept the fixed shape, also with a short-lived summary process", iPass(instrumentOk), `abort ${JSON.stringify(abortV)}; compaction ${JSON.stringify(Object.fromEntries(Object.entries(compactV).map(([k, v]) => [k, v.ok ? "ok" : `rejected(log ${v.log}, os ${v.os})`])))}`);
}

// Verdict of the abort leg's fallback check (decision 02a): the one fallback of the leg is `interrupted`, recorded in the a3
// window (pi's own error assistant after the tool abort), nothing else (so not delta-shape, edit or oversize), and the
// provider did not stop the resident mode. `fallbacks` is [{ reason, step }] in log order; `stops` the reasons of stop events.
function iAbortFallbackVerdict(fallbacks, stops) {
  return fallbacks.length === 1 && fallbacks[0].reason === "interrupted" && fallbacks[0].step === "a3" && stops.length === 0;
}

// Verdict of the compaction check (decision 01a). The summary call carries a fresh sessionId and cacheRetention "none",
// so it must be served by the flatten path: the provider log has no key but pi's own and creates as many sessions as the
// main script has CLI sessions (log), and no claude process that first appeared in the compact step is still under pi at
// a later step (os; a flattened one-shot process may still be there at the end of the compact step itself). `before` is
// what was under pi at the last step before the compaction: if it is empty the process listing saw nothing and the os
// half would pass for nothing. `later` is a list of process lists.
function iCompactionVerdict({ mainKey, keys, sessionNew, mainSessions, before, compactNew, later }) {
  const others = keys.filter((k) => k !== mainKey);
  const stayed = compactNew.filter((pid) => later.some((pids) => pids.includes(pid)));
  const log = keys.includes(mainKey) && others.length === 0 && sessionNew === mainSessions;
  const os = before.length > 0 && stayed.length === 0;
  return { ok: log && os, log, os, others, stayed };
}

// ---- AC4-16 control: with no shutdown the process stays until the idle timeout ------------------------------------------------
// promptCacheTtl "5m" makes the timeout 5 minutes. The arm checks that the process is still there at 30 s,
// 120 s and 240 s and then that it goes away by itself, with the provider's own log naming idle-timeout.

async function iIdle() {
  const arm = await iBegin("idle", "on", ({ n, body }) => iMarkerReply(body, n, arm.tag), { promptCacheTtl: "5m" });
  const sim = iSim(arm);
  sim.messages.push(iUser("idle control [S:text]"));
  const c1 = await iCall(sim);
  const pids = W.claudeChildrenOf(process.pid);
  const t0 = Date.now();
  const marks = [];
  for (const at of [30_000, 120_000, 240_000]) {
    await W.sleep(Math.max(0, at - (Date.now() - t0)));
    marks.push({ atMs: Date.now() - t0, alive: pids.length === 1 && W.pidAlive(pids[0]), state: I_ENV.dist.residentSessionState(`session:${sim.sessionId}`) });
  }
  const goneMs = pids.length === 1 ? await W.waitGone(pids[0], 5 * 60_000 + 60_000 - (Date.now() - t0)) : undefined;
  const sinceCall = Date.now() - t0;
  const stats = iStatsFor(sim.sessionId).filter((l) => l.event === "teardown").map((l) => l.reason);
  const end = await iEnd(arm);
  return { c1, pids, marks, sinceCall, goneMs, stats, end };
}

function iCheckIdle(res) {
  icheck("AC4-16 control: with no shutdown the process is still alive at 30 s, 120 s and 240 s and closes by itself near the 5-minute idle timeout, logged as idle-timeout", iPass(res.pids.length === 1 && res.marks.every((m) => m.alive && m.state === "idle") && res.goneMs !== undefined && res.sinceCall >= 290_000 && res.stats.includes("idle-timeout")), `alive at ${res.marks.map((m) => `${Math.round(m.atMs / 1000)}s:${m.alive}/${m.state}`).join(" ")}; gone ${Math.round(res.sinceCall / 1000)} s after the call; teardown reasons ${JSON.stringify(res.stats)}`);
  icheck("AC4-16 control: no request came from the idle teardown", iPass(res.end.requestsAfterTeardown === 0), `requests ${res.end.requestsAfterTeardown}`);
}

// ---- runner ------------------------------------------------------------------------------------------------

// ---- real pi legs: AC4-17 and the AC4-19 re-run -------------------------------------------------------------------
// pi --mode rpc against the scripted server. The provider is loaded as pi loads it: the package root through
// -e (its index.ts, by jiti), or through the fixture's settings "packages" for the child-session legs. This is
// the only place where the messages the provider is given are ones pi made: its own output coming back, its
// steering, its retry, its compaction.

const I_ROLE_MODE_DIR = join(PKG_DIR, "..", "role-mode");
const I_PROBE_PATH = join(__dirname, "pi-tool-call-probe.mjs");
const I_SUBAGENT_DIR = join(PKG_DIR, "..", "subagent");
const I_ADDENDUM_LABEL = "SYSTEM ADDENDUM (this turn only):";
const iFwd = (p) => p.replace(/\\/g, "/");

function iPiCli() {
  try {
    const entry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
    const cli = join(dirname(entry), "cli.js");
    return existsSync(cli) ? cli : undefined;
  } catch { return undefined; }
}

function iPiFixture(name, { resident = "on", packages, agents = {}, settings = {} } = {}) {
  const root = join(I_ENV.root, `pi-${name}`);
  const fx = { root, agentDir: join(root, "agent"), cfgDir: join(root, "claude-config"), cwd: join(root, "cwd"), sessionDir: join(root, "sessions"), statsFile: join(root, "resident-stats.jsonl"), logFile: join(root, "session-events.jsonl"), toolCallFile: join(root, "tool-calls.jsonl") };
  for (const dir of [fx.agentDir, fx.cfgDir, fx.cwd, fx.sessionDir]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(fx.cwd, "a.txt"), "alpha\nsecond line\n");
  writeFileSync(join(fx.cwd, "b.txt"), "bravo\n");
  mkdirSync(join(fx.agentDir, "extensions", "claude-agent-sdk"), { recursive: true });
  writeFileSync(join(fx.agentDir, "extensions", "claude-agent-sdk", "config.json"), JSON.stringify({ residentSession: resident, webTools: "off" }, null, 2));
  writeFileSync(join(fx.agentDir, "settings.json"), JSON.stringify({
    retry: { enabled: true, maxRetries: 2, baseDelayMs: 200 },
    compaction: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20 },
    quietStartup: true, ...(packages ? { packages } : {}), ...settings,
  }, null, 2));
  writeFileSync(join(fx.agentDir, "claude-agent-sdk-models.json"), modelsCacheJson([{ value: "sonnet", resolvedModel: "claude-sonnet-5-5", displayName: "Sonnet", description: "verify fixture", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"], supportsAdaptiveThinking: true }]));
  if (Object.keys(agents).length) {
    mkdirSync(join(fx.agentDir, "agents"), { recursive: true });
    for (const [agent, body] of Object.entries(agents)) writeFileSync(join(fx.agentDir, "agents", `${agent}.md`), body);
  }
  return fx;
}

function iPiStart(fx, api, { extensions = [], extraArgs = [], extraEnv = {} } = {}) {
  const cli = iPiCli();
  if (!api.baseUrl.startsWith("http://127.0.0.1:")) throw new Error(`fake server is not on 127.0.0.1: ${api.baseUrl}`);
  const env = {
    ...process.env, PI_CODING_AGENT_DIR: fx.agentDir, CLAUDE_CONFIG_DIR: fx.cfgDir, ANTHROPIC_BASE_URL: api.baseUrl,
    ANTHROPIC_API_KEY: "sk-ant-fake-verify-i-not-a-key", PI_CLAUDE_AGENT_SDK_RESIDENT_STATS: fx.statsFile, SESSION_EVENT_LOG: fx.logFile, VERIFY_TOOL_CALL_LOG: fx.toolCallFile, ...extraEnv,
  };
  const argv = [cli, "--mode", "rpc", "--provider", "pi-claude-agent-sdk", "--model", "sonnet", "--session-dir", fx.sessionDir, "-ns", "-np", "-nc", "--no-themes", "--offline", ...(extensions.length ? ["-ne", ...extensions.flatMap((e) => ["-e", iFwd(e)])] : []), ...extraArgs];
  const proc = spawn(process.execPath, argv, { cwd: fx.cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: false });
  const events = [];
  const pending = new Map();
  let stderr = "";
  let buffer = "";
  let nextId = 1;
  let exited;
  const exitPromise = new Promise((resolve) => { proc.on("exit", (code, signal) => { exited = { code, signal }; resolve(exited); }); });
  proc.stderr.setEncoding("utf8");
  proc.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-20000); });
  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (chunk) => {
    buffer += chunk;
    let at;
    while ((at = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, at).replace(/\r$/, "");
      buffer = buffer.slice(at + 1);
      if (!line.trim()) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { events.push({ type: "unparsed", line: line.slice(0, 200), _t: Date.now() }); continue; }
      obj._t = Date.now();
      events.push(obj);
      if (obj.type === "response" && obj.id && pending.has(obj.id)) { pending.get(obj.id)(obj); pending.delete(obj.id); }
      if (obj.type === "extension_ui_request" && ["select", "confirm", "input", "editor"].includes(obj.method)) proc.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id: obj.id, cancelled: true })}\n`);
    }
  });
  const waitFor = async (predicate, ms, label) => {
    const start = Date.now();
    while (Date.now() - start < ms) {
      if (predicate()) return;
      if (exited) throw new Error(`pi exited (${JSON.stringify(exited)}) while waiting for ${label}; stderr tail: ${stderr.slice(-400)}`);
      await W.sleep(50);
    }
    throw new Error(`timed out after ${ms} ms waiting for ${label}; stderr tail: ${stderr.slice(-400)}`);
  };
  const cmd = (obj, ms = 60000) => new Promise((resolve, reject) => {
    const id = `c${nextId++}`;
    const timer = setTimeout(() => reject(new Error(`rpc ${obj.type} timed out after ${ms} ms`)), ms);
    pending.set(id, (response) => { clearTimeout(timer); resolve(response); });
    proc.stdin.write(`${JSON.stringify({ id, ...obj })}\n`);
  });
  const settledCount = () => events.filter((e) => e.type === "agent_settled").length;
  return {
    pid: proc.pid, events, cmd, waitFor, settledCount, exitPromise, stderr: () => stderr, exited: () => exited,
    toolCallLog: () => (existsSync(fx.toolCallFile) ? readFileSync(fx.toolCallFile, "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []),
    async ready() {
      const state = await cmd({ type: "get_state" }, 90000);
      if (!state.success) throw new Error(`get_state failed: ${JSON.stringify(state).slice(0, 300)}`);
      return state.data;
    },
    async prompt(message, { wait = true, ms = 180000 } = {}) {
      const before = settledCount();
      const startIndex = events.length;
      const response = await cmd({ type: "prompt", message });
      if (!response.success) throw new Error(`prompt rejected: ${JSON.stringify(response).slice(0, 300)}`);
      if (wait) await waitFor(() => settledCount() > before, ms, `agent_settled after ${JSON.stringify(message.slice(0, 40))}`);
      return { startIndex, endIndex: events.length };
    },
    async close() {
      try { proc.stdin.end(); } catch { /* ignore */ }
      const done = await Promise.race([exitPromise, W.sleep(30000).then(() => undefined)]);
      if (!done) {
        spawnSync("taskkill", ["/F", "/T", "/PID", String(proc.pid)], { windowsHide: true });
        await Promise.race([exitPromise, W.sleep(5000)]);
      }
      return { exit: exited, forced: !done };
    },
  };
}

// Replies of a pi leg: the compaction summary call gets a summary, the markers of iMarkerReply drive the rest,
// plus [S:slowbash] (a bash call that takes about 4 s, for steering), [S:err529] (the first request that sees it
// is answered with a 529 that the CLI is told not to retry) and [S:subagent] (a call of pi's subagent tool).
function iPiReply(body, n, tag, state) {
  if (JSON.stringify(body?.system ?? "").includes("context summarization assistant")) { state.summaries = (state.summaries ?? 0) + 1; return iTextReply("## Goal\nSUMMARY-verify-i"); }
  return iMarkerReply(body, n, tag, state);
}

const iIsSummary = (body) => JSON.stringify(body?.system ?? "").includes("context summarization assistant");
const iLabelCount = (body) => (JSON.stringify(body?.messages ?? []).match(/SYSTEM ADDENDUM \(this turn only\):/g) ?? []).length;
const iAssistantEnds = (events, from, to) => events.slice(from, to).filter((e) => e.type === "message_end" && e.message?.role === "assistant");

// per-request facts of a leg, in arrival order: session, summary or not, label count, the 529
function iPiRequestFacts(api) {
  return api.messages().map((r) => ({ n: r.messageIndex, summary: iIsSummary(r.body), session: W.sessionIdOf(r.body), labels: iLabelCount(r.body), status: r.reply?.status, tools: (r.reply?.blocks ?? []).includes("tool_use") }));
}

// The provider's event file (one JSON per line, appended synchronously by the provider inside pi) is placed in the
// steps by line number, not by clock: `t` is stamped by pi's process and the steps' windows by this one, and on
// Windows the two clocks were measured up to 12.5 ms apart (one machine, default 15.6 ms timer resolution), enough to
// put an event in the previous step.
// iStatsLineCount is the number of lines that ended with a newline (0 without the file); a step records it before its
// prompt is written (statsFrom) and after the requests went quiet (statsTo). iReadStatsLines keeps the file's order and
// gives each parsed line its 0-based number in the file (lineNo), empty lines included, so the numbers do not shift.
const iStatsLineCount = (file) => (existsSync(file) ? (readFileSync(file, "utf-8").match(/\n/g) ?? []).length : 0);
const iReadStatsLines = (file) => (existsSync(file) ? readFileSync(file, "utf-8").split("\n").map((l, lineNo) => (l ? { ...JSON.parse(l), lineNo } : undefined)).filter(Boolean) : []);
const iStepOfStatsLine = (steps, l) => steps.find((s) => l.lineNo >= s.statsFrom && l.lineNo < s.statsTo)?.name;

async function iPiLegMain(resident, { flatWait } = {}) {
  const cli = iPiCli();
  if (!cli) throw new Error("pi cli.js not found (@earendil-works/pi-coding-agent)");
  const fx = iPiFixture(`main-${resident}`, { resident });
  const state = {};
  const tag = `pi-${resident}-${randomBytes(3).toString("hex")}`;
  const api = await W.startScriptedApi(({ n, body }) => iPiReply(body, n, tag, state));
  // CLAUDE_CODE_MAX_RETRIES=0: left alone, the CLI retries a 529 itself up to ten times over minutes (measured: 9 requests in 120 s,
  // no result) and pi never sees the error; with 0 the CLI reports it at once and pi's own retry is what runs.
  const pi = iPiStart(fx, api, { extensions: [PKG_DIR, I_ROLE_MODE_DIR, I_PROBE_PATH], extraEnv: { CLAUDE_CODE_MAX_RETRIES: "0", ...(flatWait ? { PI_CLAUDE_AGENT_SDK_FLAT_WAIT: flatWait } : {}) } });
  const steps = [];
  const out = { fx, api, steps, state, tag };
  try {
    out.state0 = await pi.ready();
    // Each step also records the provider's event-file lines it spans (statsFrom to statsTo) and the claude
    // processes under pi at its end, so a process that the compaction's summary call starts can be told apart
    // from the main session's. Its clock window stays for reference; events are placed by line number.
    const step = async (name, run) => {
      const apiFrom = api.messages().length;
      const statsFrom = iStatsLineCount(fx.statsFile);
      const startedAt = Date.now();
      const result = await run();
      await W.waitQuiet(api, 1500);
      const apiTo = api.messages().length;
      steps.push({ name, apiFrom, apiTo, startedAt, statsFrom, statsTo: iStatsLineCount(fx.statsFile), endedAt: Date.now(), children: W.claudeChildrenOf(pi.pid), assistants: iAssistantEnds(pi.events, result?.startIndex ?? 0, pi.events.length).length, ...result });
    };
    await step("p1", () => pi.prompt("hello [S:text]"));
    await step("p2", () => pi.prompt("mode:execute read the file [S:read]"));
    await step("p3", () => pi.prompt("plain parallel [S:par]"));
    await step("p4", async () => {
      const before = pi.settledCount();
      const startIndex = pi.events.length;
      await pi.cmd({ type: "prompt", message: "mode:plan slow tool [S:slowbash]" });
      await pi.waitFor(() => pi.events.slice(startIndex).some((e) => e.type === "tool_execution_start"), 120000, "the slow bash call to start");
      await W.sleep(800);
      out.steerNonce = `STEER-${randomBytes(3).toString("hex")}`;
      await pi.cmd({ type: "steer", message: `steering note ${out.steerNonce} [S:text]` });
      await pi.waitFor(() => pi.settledCount() > before, 180000, "agent_settled after the steered prompt");
      return { startIndex };
    });
    await step("p5", () => pi.prompt("after the steer [S:text]"));
    await step("compact", async () => {
      const startIndex = pi.events.length;
      const response = await pi.cmd({ type: "compact" }, 120000);
      out.compactResponse = { success: response.success, error: response.error };
      return { startIndex };
    });
    await step("p6", () => pi.prompt("after the compaction [S:text]"));
    await step("p7", () => pi.prompt("retry me [S:err529]"));
    await step("p8", () => pi.prompt("final [S:text]"));
    out.settleChildren = W.claudeChildrenOf(pi.pid);
  } finally {
    out.close = await pi.close();
    await api.close();
    out.stderr = pi.stderr();
    out.events = pi.events;
  }
  // every claude process seen under pi: is it gone once pi has exited (a process whose parent exited is not a
  // child of this run any more, so the end-of-run AC4-16 check cannot see it)
  out.toolCallLog = pi.toolCallLog();
  out.piPids = [...new Set([...steps.flatMap((s) => s.children), ...(out.settleChildren ?? [])])].sort((a, b) => a - b);
  out.goneAfterExit = {};
  for (const pid of out.piPids) out.goneAfterExit[pid] = await W.waitGone(pid, I_GONE_MS);
  out.requests = iPiRequestFacts(api);
  out.statsLines = iReadStatsLines(fx.statsFile);
  return out;
}

// The load-order legs (K16): the same four prompts with the provider before role-mode and after it.
async function iPiLegOrder(order) {
  const cli = iPiCli();
  if (!cli) throw new Error("pi cli.js not found (@earendil-works/pi-coding-agent)");
  const fx = iPiFixture(`order-${order}`, { resident: "on" });
  const state = {};
  const tag = `pi-order-${order}-${randomBytes(3).toString("hex")}`;
  const api = await W.startScriptedApi(({ n, body }) => iPiReply(body, n, tag, state));
  const extensions = order === "provider-first" ? [PKG_DIR, I_ROLE_MODE_DIR] : [I_ROLE_MODE_DIR, PKG_DIR];
  const pi = iPiStart(fx, api, { extensions });
  const out = { fx, api, order, steps: [] };
  try {
    await pi.ready();
    for (const [name, text] of [["q1", "mode:execute first [S:text]"], ["q2", "plain second [S:text]"], ["q3", "mode:plan third [S:text]"], ["q4", "plain fourth [S:text]"]]) {
      const apiFrom = api.messages().length;
      await pi.prompt(text);
      await W.waitQuiet(api, 1500);
      out.steps.push({ name, apiFrom, apiTo: api.messages().length });
    }
  } finally {
    out.close = await pi.close();
    await api.close();
    out.stderr = pi.stderr();
  }
  out.requests = iPiRequestFacts(api);
  out.statsLines = existsSync(fx.statsFile) ? readFileSync(fx.statsFile, "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  return out;
}


// The continuation after an abort in pi (AC4-17 names it): rpc "abort" while a tool runs and again while the model
// is streaming, each followed by an ordinary prompt. The provider alone is loaded (-e), so nothing else changes
// the system prompt. What pi does to its context after an abort is pi's; the provider only has to cope.
async function iPiLegAbort() {
  const cli = iPiCli();
  if (!cli) throw new Error("pi cli.js not found (@earendil-works/pi-coding-agent)");
  const fx = iPiFixture("abort", { resident: "on" });
  const state = {};
  const tag = `pi-abort-${randomBytes(3).toString("hex")}`;
  const api = await W.startScriptedApi(({ n, body }) => iPiReply(body, n, tag, state));
  const pi = iPiStart(fx, api, { extensions: [PKG_DIR, I_PROBE_PATH] });
  const out = { fx, api, steps: [] };
  try {
    await pi.ready();
    const step = async (name, run) => {
      const apiFrom = api.messages().length;
      const statsFrom = iStatsLineCount(fx.statsFile);
      const startedAt = Date.now();
      const result = await run();
      await W.waitQuiet(api, 2000);
      out.steps.push({ name, apiFrom, apiTo: api.messages().length, startedAt, statsFrom, statsTo: iStatsLineCount(fx.statsFile), endedAt: Date.now(), ...result });
    };
    const abortDuring = async (message, isTrigger) => {
      const before = pi.settledCount();
      const startIndex = pi.events.length;
      await pi.cmd({ type: "prompt", message });
      await pi.waitFor(() => pi.events.slice(startIndex).some(isTrigger), 120000, "the moment to abort");
      await W.sleep(500);
      out.abortedAt = Date.now();
      await pi.cmd({ type: "abort" });
      await pi.waitFor(() => pi.settledCount() > before, 120000, "agent_settled after the abort");
      return { startIndex };
    };
    await step("a1", () => pi.prompt("hello [S:text]"));
    await step("a2", () => abortDuring("slow tool then abort [S:slowbash]", (e) => e.type === "tool_execution_start"));
    await step("a3", () => pi.prompt("after the tool abort [S:text]"));
    await step("a4", () => abortDuring("stream then abort [S:slow]", (e) => e.type === "message_update" && e.assistantMessageEvent?.type === "text_delta"));
    await step("a5", () => pi.prompt("after the stream abort [S:text]"));
    await step("a6", () => pi.prompt("last [S:text]"));
  } finally {
    out.close = await pi.close();
    await api.close();
    out.stderr = pi.stderr();
    out.events = pi.events;
  }
  out.toolCallLog = pi.toolCallLog();
  out.requests = iPiRequestFacts(api);
  out.records = api.messages();
  out.statsLines = iReadStatsLines(fx.statsFile);
  return out;
}

function iCheckPiAbort(res) {
  const stepOf = (name) => res.steps.find((s) => s.name === name);
  const sessionsOf = (name) => [...new Set(res.requests.slice(stepOf(name).apiFrom, stepOf(name).apiTo).map((r) => r.session))];
  const count = (name) => stepOf(name).apiTo - stepOf(name).apiFrom;
  // the step an event belongs to: by its line number in the event file (see iStatsLineCount); `clockStepAt` is the old
  // clock-window label, kept only to count how many events it would have named differently (the info line below)
  const stepAt = (l) => iStepOfStatsLine(res.steps, l) ?? "outside";
  const clockStepAt = (l) => res.steps.find((s) => { const t = Date.parse(l.t); return t >= s.startedAt && t <= s.endedAt; })?.name ?? "outside";
  const fallbackLines = res.statsLines.filter((l) => l.event === "fallback").map((l) => ({ reason: l.reason, step: stepAt(l) }));
  const stops = res.statsLines.filter((l) => l.event === "stop").map((l) => l.reason);
  const a3Events = res.statsLines.filter((l) => stepAt(l) === "a3").map((l) => `${l.event}:${l.reason}`);
  const reasons = (name) => res.events.slice(stepOf(name).startIndex ?? 0).filter((e) => e.type === "message_end" && e.message?.role === "assistant").map((e) => e.message.stopReason).slice(0, 2);
  icheck("AC4-17 abort (real pi): aborting during a tool adds no request; the tool_use call was the only one", iPass(count("a2") === 1), `requests in a2 ${count("a2")}; assistant stop reasons ${JSON.stringify(reasons("a2"))}`);
  // Decision 02a: the delta of the prompt after the tool abort holds pi's own error assistant, so the provider falls back
  // (reason `interrupted`, torn down and seeded again) and the call goes to a new CLI session, not the aborted one.
  const [s1, s2, s3, s4] = ["a1", "a2", "a3", "a4"].map((name) => sessionsOf(name)[0]);
  icheck("AC4-17 abort (real pi): the prompt after a tool abort is one request in a new CLI session (not the aborted one; seeded again after the fallback), and the next prompt continues that session", iPass(count("a3") === 1 && s3 !== undefined && s3 !== s1 && s3 !== s2 && a3Events.includes("session-new:after-fallback") && count("a4") === 1 && s4 === s3), `requests in a3 ${count("a3")}; sessions a1 ${s1?.slice(0, 6)}, a2 ${s2?.slice(0, 6)}, a3 ${s3?.slice(0, 6)}, a4 ${s4?.slice(0, 6)}; provider events in a3 ${JSON.stringify(a3Events)}`);
  const aborted = res.records.slice(stepOf("a4").apiFrom, stepOf("a4").apiTo);
  icheck("AC4-17 abort (real pi): aborting in a stream adds no request after the first, and the connection is dropped", iPass(count("a4") === 1 && aborted[0]?.clientLeft === true), `requests in a4 ${count("a4")}; client left ${aborted[0]?.clientLeft}; stop reasons ${JSON.stringify(reasons("a4"))}`);
  icheck("AC4-17 abort (real pi): the prompt after a stream abort is one request in a new CLI session, and the next one continues that session", iPass(count("a5") === 1 && sessionsOf("a5")[0] !== sessionsOf("a4")[0] && count("a6") === 1 && sessionsOf("a6")[0] === sessionsOf("a5")[0]), `sessions a4 ${sessionsOf("a4").map((x) => x?.slice(0, 6))}, a5 ${sessionsOf("a5").map((x) => x?.slice(0, 6))}, a6 ${sessionsOf("a6").map((x) => x?.slice(0, 6))}`);
  // Not "a result left missing": pi's bash returns an isError "Command aborted" result, then the loop calls the
  // model again with the aborted signal, pi's auth setup throws, and pi-ai's lazyStream records an error
  // assistant (content [], "This operation was aborted") without calling the provider. The next prompt's delta
  // is toolResult + that assistant + user. Since decision 02a the provider names that fallback `interrupted`, which
  // is not counted towards the churn limit; it was delta-shape (counted) before. One abort cannot tell counted from
  // not counted (the limit is 3 of the last 6), so this check holds the reason and the absence of a stop event; that
  // `interrupted` is not counted is fixed by the vitest of the package, not by this leg. See the info line below.
  icheck("AC4-17 abort (real pi): the leg's only fallback is `interrupted`, at a3 (pi's own error assistant after the tool abort): no delta-shape, edit or oversize, and no resident stop event", iPass(iAbortFallbackVerdict(fallbackLines, stops)), `fallbacks ${JSON.stringify(fallbackLines)}; stop events ${JSON.stringify(stops)}; teardown reasons ${JSON.stringify(res.statsLines.filter((l) => l.event === "teardown").map((l) => l.reason))}`);
  // what pi put in its context around the tool abort: the assistants of a2 with their stop reason and error
  // text, the toolResults with isError, and the provider's events in order with the step they fell in
  const ctxOf = (name) => res.events.slice(stepOf(name).startIndex ?? 0, stepOf(name === "a2" ? "a3" : "a4").startIndex ?? res.events.length).filter((e) => e.type === "message_end").map((e) => ({ role: e.message?.role, stop: e.message?.stopReason, error: e.message?.errorMessage?.slice(0, 120), isError: e.message?.isError, toolCallId: e.message?.toolCallId?.slice(-8), text: e.message?.role === "toolResult" ? JSON.stringify(e.message.content ?? "").slice(0, 80) : undefined }));
  icheck("AC4-17 abort (real pi) info: what pi added to its context in a2 (tool abort) and a3, and the provider's events per step", "info", `a2 message_end ${JSON.stringify(ctxOf("a2"))}; a3 message_end ${JSON.stringify(ctxOf("a3"))}; provider events ${JSON.stringify(res.statsLines.map((l) => `${stepAt(l)}:${l.event}:${l.reason}`))}; clock-labelled differently: ${res.statsLines.filter((l) => clockStepAt(l) !== stepAt(l)).length}`);
  icheck("AC4-17 abort (real pi): the leg ended cleanly", iPass(res.close.exit?.code === 0 && !res.close.forced), JSON.stringify(res.close));
  iCheckToolCallCounts("perm (real pi, abort)", res.events, res.toolCallLog);
}

// For one run of requests, how many sessions, and the label count added by each request over the previous
// request of the same session (the first request of a session counts all it has).
function iSessionLabelDeltas(requests) {
  const last = new Map();
  return requests.filter((r) => !r.summary && r.status === undefined).map((r) => {
    const delta = r.labels - (last.get(r.session) ?? 0);
    last.set(r.session, r.labels);
    return { n: r.n, session: r.session, delta };
  });
}

function iCheckPiMain(on, off) {
  const sessionsOf = (res) => [...new Set(res.requests.filter((r) => !r.summary).map((r) => r.session))];
  const llmCalls = on.steps.reduce((sum, s) => sum + s.assistants, 0);
  const nonSummary = on.requests.filter((r) => !r.summary);
  icheck("AC4-17 (real pi, on): one /v1/messages request per LLM call across tool, parallel, steering, compaction and retry turns", iPass(nonSummary.length === llmCalls && on.steps.length === 9), `assistant messages pi produced ${llmCalls}; non-summary requests ${nonSummary.length} (of which the 529: ${nonSummary.filter((r) => r.status === 529).length}); summary requests ${on.requests.length - nonSummary.length}; steps ${on.steps.map((s) => `${s.name}:${s.apiTo - s.apiFrom}/${s.assistants}`).join(" ")}`);
  const bySession = [];
  for (const r of nonSummary) { const k = r.session; if (!bySession.length || bySession.at(-1).session !== k) bySession.push({ session: k, from: r.n, count: 1 }); else bySession.at(-1).count += 1; }
  const stepOf = (n) => on.steps.find((s) => n >= s.apiFrom && n < s.apiTo)?.name;
  icheck("AC4-17 (real pi, on): CLI sessions are 1 until /compact, a second after it, and a third at the retry; mode: on and off does not make one", iPass(bySession.length === 3 && stepOf(bySession[1].from) === "p6" && stepOf(bySession[2].from) === "p7"), `runs of requests per session: ${bySession.map((b) => `${b.session?.slice(0, 6)} from ${stepOf(b.from)} x${b.count}`).join(" | ")}`);
  const deltas = iSessionLabelDeltas(on.requests);
  const bumps = deltas.filter((d) => d.delta > 0).map((d) => `${stepOf(d.n)}+${d.delta}`);
  const leading = ["p2", "p4"].map((name) => {
    const body = on.api.messages()[on.steps.find((x) => x.name === name).apiFrom]?.body;
    const lastUser = [...(body?.messages ?? [])].reverse().find((m) => m.role === "user");
    const firstText = typeof lastUser?.content === "string" ? lastUser.content : (lastUser?.content?.[0]?.text ?? "");
    return { name, starts: firstText.startsWith(I_ADDENDUM_LABEL), userLabelNext: JSON.stringify(lastUser?.content ?? "").includes("USER:") };
  });
  icheck("AC4-17 (real pi, on): the addendum block is sent with the first request of a mode: prompt (p2, p4), at the head of that delta's user message, and not otherwise", iPass(bumps.join() === "p2+1,p4+1" && leading.every((l) => l.starts && l.userLabelNext)), `label count increments: ${bumps.join(",") || "none"}; at the head of the delta: ${JSON.stringify(leading)}`);
  const p4 = on.steps.find((s) => s.name === "p4");
  const steered = on.api.messages().slice(p4.apiFrom, p4.apiTo).filter((r) => JSON.stringify(r.body?.messages ?? []).includes(on.steerNonce));
  icheck("AC4-17 (real pi, on): the steering message of p4 reached the model in one request, and p4 took two requests in all (tool_use, then the answer)", iPass(steered.length === 1 && p4.apiTo - p4.apiFrom === 2 && JSON.stringify(steered[0].body.messages).includes("tool_result")), `p4 requests ${p4.apiTo - p4.apiFrom}; requests carrying the note ${steered.length}; the note rides in message role ${(steered[0]?.body?.messages ?? []).filter((m) => JSON.stringify(m).includes(on.steerNonce)).map((m) => m.role).join(",")}; the same request holds a tool_result ${JSON.stringify(steered[0]?.body?.messages ?? []).includes("tool_result")}`);
  const compactStep = on.steps.find((s) => s.name === "compact");
  icheck("AC4-17 (real pi, on): pi's compact succeeded, issued one summary request, and the next prompt started a new CLI session", iPass(on.compactResponse?.success === true && compactStep.apiTo - compactStep.apiFrom === 1 && on.requests[compactStep.apiFrom]?.summary === true), `compact response ${JSON.stringify(on.compactResponse)}; requests in the compact step ${compactStep.apiTo - compactStep.apiFrom}`);
  const retryStep = on.steps.find((s) => s.name === "p7");
  const retryEvents = on.events.filter((e) => e.type === "auto_retry_start" || e.type === "auto_retry_end").map((e) => `${e.type}${e.success === undefined ? "" : `:${e.success}`}`);
  icheck("AC4-17 (real pi, on): the 529 answer made pi retry once and the retry ran in a new CLI session", iPass(retryEvents.join() === "auto_retry_start,auto_retry_end:true" && retryStep.apiTo - retryStep.apiFrom === 2), `retry events ${retryEvents.join(",")}; requests in p7 ${retryStep.apiTo - retryStep.apiFrom}; statuses ${on.requests.slice(retryStep.apiFrom, retryStep.apiTo).map((r) => r.status ?? 200).join(",")}`);
  const fallbacks = on.statsLines.filter((l) => l.event === "fallback").map((l) => l.reason);
  icheck("AC4-17 (real pi, on): the provider's event log shows no fallback for edit, delta-shape or oversize (nothing pi made was judged an edit)", iPass(!fallbacks.some((r) => ["edit", "delta-shape", "oversize"].includes(r))), `fallbacks ${JSON.stringify(fallbacks)}; events ${JSON.stringify(Object.fromEntries([...new Set(on.statsLines.map((l) => l.event))].map((e) => [e, on.statsLines.filter((l) => l.event === e).length])))}`);
  // Compaction (S10, decision 01a). pi's summary call carries a fresh sessionId (uuidv7) and cacheRetention "none"; the
  // provider treats that as no session key and serves it on the flatten path, so it must not make a resident session. Two
  // independent sources: the provider's event log (which keys, how many sessions) and the OS (which claude processes under
  // pi). Before the fix this run recorded a second key and a claude process that stayed under pi to the end of the leg.
  const newEvents = on.statsLines.filter((l) => l.event === "session-new").length;
  const keysSeen = [...new Set(on.statsLines.map((l) => l.key))];
  const mainKey = iKeyDigest(on.state0?.sessionId);
  const inWindow = (l, s) => iStepOfStatsLine([s], l) !== undefined;
  const childrenAt = (name) => on.steps.find((s) => s.name === name)?.children ?? [];
  const compactNew = childrenAt("compact").filter((p) => !childrenAt("p5").includes(p));
  const laterChildren = [...["p6", "p7", "p8"].map(childrenAt), on.settleChildren ?? []];
  const compaction = iCompactionVerdict({ mainKey, keys: keysSeen, sessionNew: newEvents, mainSessions: bySession.length, before: childrenAt("p5"), compactNew, later: laterChildren });
  const otherKeys = compaction.others.map((k) => ({
    key: k,
    created: on.statsLines.filter((l) => l.key === k && l.event === "session-new").map((l) => `${l.reason}@${on.steps.find((s) => inWindow(l, s))?.name ?? "outside-steps"}`),
    teardowns: on.statsLines.filter((l) => l.key === k && l.event === "teardown").map((l) => l.reason),
  }));
  icheck("AC4-17 / S10 (real pi, on): the compaction's summary call makes no resident session: the provider log holds no key but pi's own, and resident sessions created equal the main CLI sessions", iPass(compaction.log), `pi session key ${mainKey} (pi sessionId ${on.state0?.sessionId?.slice(0, 8)}); keys in the log ${JSON.stringify(keysSeen)}; other keys ${JSON.stringify(otherKeys)}; resident sessions created ${newEvents} (session-new events), main CLI sessions ${bySession.length}; main key events ${JSON.stringify(on.statsLines.filter((l) => l.key === mainKey).map((l) => `${l.event}:${l.reason}`))}`);
  const offCompactNew = off ? (off.steps.find((s) => s.name === "compact")?.children ?? []).filter((p) => !(off.steps.find((s) => s.name === "p5")?.children ?? []).includes(p)) : undefined;
  icheck("AC4-17 / S10 (real pi, on): no claude process that first appeared in the compact step is still under pi at p6, p7, p8 or the end of the leg (the main CLI is closed at compaction)", iPass(compaction.os), `claude under pi per step ${on.steps.map((s) => `${s.name}=[${s.children.join(",")}]`).join(" ")}; at the end ${JSON.stringify(on.settleChildren)}; first seen in the compact step ${JSON.stringify(compactNew)}, of which still under pi later ${JSON.stringify(compaction.stayed)}; under pi before the compaction (p5) ${JSON.stringify(childrenAt("p5"))}; off arm (flatten path), first seen in its compact step ${JSON.stringify(offCompactNew)}`);
  const survivors = (on.piPids ?? []).filter((p) => on.goneAfterExit?.[p] === undefined);
  icheck("leftover (real pi, on): every claude process seen under pi is gone within 10 s of pi's exit", iPass(on.piPids?.length > 0 && survivors.length === 0), `pids seen under pi ${JSON.stringify(on.piPids)}; gone after exit (ms) ${JSON.stringify(on.goneAfterExit)}; survivors ${JSON.stringify(survivors)}`);
  icheck("AC4-17 (real pi, on): the leg ended cleanly (pi exited on stdin close)", iPass(on.close.exit?.code === 0 && !on.close.forced), JSON.stringify(on.close));
  iCheckToolCallCounts("perm (real pi, on)", on.events, on.toolCallLog);
  iReportToolDescriptions("perm (real pi, on)", on.toolCallLog);
  if (off) {
    const offNon = off.requests.filter((r) => !r.summary);
    const offCalls = off.steps.reduce((sum, s) => sum + s.assistants, 0);
    const offSessions = new Set(offNon.map((r) => r.session)).size;
    const toolTurns = off.requests.filter((r) => r.tools).length;
    icheck("AC4-17 control (real pi, off, PI_CLAUDE_AGENT_SDK_FLAT_WAIT=off): every LLM call is its own CLI session, and each tool_use turn leaks one extra request", iPass(offSessions === offCalls && offNon.length - offCalls === toolTurns && toolTurns >= 3), `assistant messages ${offCalls}; non-summary requests ${offNon.length} (extra ${offNon.length - offCalls}); CLI sessions ${offSessions}; tool_use answers ${toolTurns}`);
  }
}

function iCheckPiOrder(first, second) {
  const sessions = (res) => new Set(res.requests.filter((r) => !r.summary).map((r) => r.session)).size;
  const fb = (res) => res.statsLines.filter((l) => l.event === "fallback").map((l) => l.reason);
  const base = (res) => res.statsLines.filter((l) => l.event === "base").map((l) => l.reason);
  const labels = (res) => iSessionLabelDeltas(res.requests).map((d) => d.delta).join(",");
  icheck("AC4-17 / K16 (provider before role-mode): the four mode: and plain prompts share one CLI session; the addendum goes out with q1 and q3", iPass(sessions(first) === 1 && labels(first) === "1,0,1,0"), `sessions ${sessions(first)}; label increments per request ${labels(first)}; fallbacks ${JSON.stringify(fb(first))}; base ${JSON.stringify(base(first))}`);
  icheck("AC4-17 / K16 (role-mode before provider): the first prompt's injection is taken into the base, so q2 (no mode) makes one new session by config:systemPrompt; q3 sends the addendum", iPass(sessions(second) === 2 && fb(second).includes("config:systemPrompt") && labels(second) === "0,0,1,0"), `sessions ${sessions(second)}; label increments ${labels(second)}; fallbacks ${JSON.stringify(fb(second))}; base ${JSON.stringify(base(second))}`);
  icheck("AC4-17 / K16 control: the two load orders do differ (otherwise the order claim is not exercised)", iPass(sessions(first) !== sessions(second)), `sessions ${sessions(first)} vs ${sessions(second)}`);
}

// ---- AC4-19 re-run: does the finished child session's resident process close? ---------------------------------------------
// pi --mode rpc runs a parent that calls the subagent tool once. The provider, the subagent package and a tiny
// logger of session_start / session_shutdown ids are loaded through the fixture's settings "packages" (the way a
// child session can receive extensions). Evidence, from independent sources: the provider's own event log (the
// child key's session-new and teardown with its reason), the OS (the child's claude process, found as the one
// that appears while the child's request is held, is gone while the parent's is alive), and the logger (the
// parent's session_shutdown counted on its own, as the control; and its own counter of the pi-ai cleanup calls,
// by session id, which counts calls where the provider's teardown event records only the first trigger).

// The counter sits on pi's own session-resources module, imported by file URL: the module that pi core and
// child-session-core call (a bare "@earendil-works/pi-ai" import from the fixture dir resolved to a separate copy
// under the home directory's node_modules, which no pi call reaches). A self-call proves that the counter counts.
const I_LOGGER_SOURCE = String.raw`import { appendFileSync } from "node:fs";
export default async function (pi) {
  const write = (entry) => {
    try { appendFileSync(process.env.SESSION_EVENT_LOG, JSON.stringify({ t: Date.now(), ...entry }) + "\n"); } catch { /* ignore */ }
  };
  const log = (event, ctx, payload) => write({ event, id: ctx?.sessionManager?.getSessionId?.(), reason: payload?.reason });
  pi.on("session_start", (e, ctx) => log("session_start", ctx, e));
  pi.on("session_shutdown", (e, ctx) => log("session_shutdown", ctx, e));
  // The counter is per process: a child session that inherits this package loads it again in the same
  // process, and a second listener would count every cleanup call twice.
  if (globalThis.__ac19LoggerCounting) return;
  globalThis.__ac19LoggerCounting = true;
  let sessionResources;
  try { sessionResources = await new Function("u", "return import(u)")(process.env.AC19_NATIVE_SESSION_RESOURCES); } catch (error) { write({ event: "logger_route_error", error: String(error?.message ?? error).slice(0, 200) }); }
  const can = typeof sessionResources?.registerSessionResourceCleanup === "function" && typeof sessionResources?.cleanupSessionResources === "function";
  if (can) sessionResources.registerSessionResourceCleanup((id) => write({ event: "cleanup", id, caller: new Error().stack.split("\n").slice(3, 5).map((l) => l.trim().replace(/^at /, "").replace(/\(file:.*\/(.*?)\)/, "($1)").slice(0, 120)) }));
  write({ event: "logger_ready", cleanupRegistered: can });
  if (can) { try { sessionResources.cleanupSessionResources("selftest"); } catch { /* the check reads the log */ } }
}
`;

async function iPiLegChild(declared) {
  const cli = iPiCli();
  if (!cli) throw new Error("pi cli.js not found (@earendil-works/pi-coding-agent)");
  const variant = declared ? "declared" : "plain";
  const root = join(I_ENV.root, `pi-child-${variant}`);
  const loaderDir = join(root, "logger");
  mkdirSync(loaderDir, { recursive: true });
  writeFileSync(join(loaderDir, "package.json"), JSON.stringify({ name: "ac19-logger", version: "0.0.0", type: "module", pi: { extensions: ["./index.mjs"] } }, null, 2));
  writeFileSync(join(loaderDir, "index.mjs"), I_LOGGER_SOURCE);
  const probeDir = join(root, "probe");
  mkdirSync(probeDir, { recursive: true });
  writeFileSync(join(probeDir, "package.json"), JSON.stringify({ name: "verify-tool-call-probe", version: "0.0.0", type: "module", pi: { extensions: ["./index.mjs"] } }, null, 2));
  writeFileSync(join(probeDir, "index.mjs"), readFileSync(I_PROBE_PATH, "utf-8"));
  const agentBody = `---\nname: ac19child\ndescription: Child of the AC4-19 re-run\n${declared ? 'extensions: "@gigamori/pi-claude-agent-sdk"\n' : ""}---\nAC19-CHILD-MARKER You are the child of a verification run. Answer briefly.\n`;
  const fx = iPiFixture(`child-${variant}`, { resident: "on", packages: [iFwd(PKG_DIR), iFwd(I_SUBAGENT_DIR), iFwd(loaderDir), iFwd(probeDir)], agents: { ac19child: agentBody } });
  const state = {};
  const tag = `child-${variant}-${randomBytes(3).toString("hex")}`;
  let pi;
  const api = await W.startScriptedApi(({ n, body, record }) => {
    const system = JSON.stringify(body?.system ?? "");
    if (system.includes("AC19-CHILD-MARKER")) {
      state.childRequestAt ??= Date.now();
      state.pidsAtChild ??= W.claudeChildrenOf(pi.pid);
      const childCandidate = (state.pidsAtChild ?? []).filter((p) => !(state.pidsAtParent ?? []).includes(p))[0];
      if (childCandidate && !state.diedTimer) state.diedTimer = setInterval(() => { if (!W.pidAlive(childCandidate)) { state.childDiedAt ??= Date.now(); clearInterval(state.diedTimer); } }, 50);
      state.childRecord ??= record;
      return { ...iTextReply("child finished"), firstDelayMs: 3000 };
    }
    state.pidsAtParent ??= W.claudeChildrenOf(pi.pid);
    if (JSON.stringify(body?.messages?.at(-1) ?? "").includes("tool_result")) { state.followupAt ??= Date.now(); state.pidsAtFollowup ??= W.claudeChildrenOf(pi.pid); }
    return iMarkerReply(body, n, tag, state);
  });
  let nativeSessionResources = "";
  try { nativeSessionResources = pathToFileURL(join(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-ai"))), "session-resources.js")).href; } catch { /* the logger reports the missing route */ }
  pi = iPiStart(fx, api, { extraEnv: { AC19_NATIVE_SESSION_RESOURCES: nativeSessionResources } });
  const out = { fx, api, state, variant, declared };
  try {
    out.state0 = await pi.ready();
    out.parentId = out.state0.sessionId;
    // the one-off model refresh at startup spawns a CLI of its own; let it finish before counting
    const settleStart = Date.now();
    while (Date.now() - settleStart < 30000 && W.claudeChildrenOf(pi.pid).length > 0) await W.sleep(500);
    out.startupChildren = W.claudeChildrenOf(pi.pid);
    await pi.prompt("delegate to the child [S:subagent]");
    await W.waitQuiet(api, 1500);
    out.settledAt = Date.now();
    out.pidsAfterSettled = W.claudeChildrenOf(pi.pid);
    const childPid = (state.pidsAtChild ?? []).filter((p) => !(state.pidsAtParent ?? []).includes(p))[0];
    out.childPid = childPid;
    out.parentPid = (state.pidsAtParent ?? [])[0];
    out.childGoneMs = childPid ? await W.waitGone(childPid, 15000) : undefined;
    out.childGoneObservedAt = Date.now();
    await W.sleep(120);
    out.parentAliveAfterChild = out.parentPid ? W.pidAlive(out.parentPid) : undefined;
    out.pidsAfterChildGone = W.claudeChildrenOf(pi.pid);
  } finally {
    clearInterval(state.diedTimer);
    out.close = await pi.close();
    await api.close();
    out.stderr = pi.stderr();
  }
  out.closedAt = Date.now();
  out.parentGoneMs = out.parentPid ? await W.waitGone(out.parentPid, I_GONE_MS) : undefined;
  const transcripts = [...W.snapshotTree(fx.root).keys()].filter((p) => p.endsWith(".jsonl"));
  out.childTranscript = transcripts.find((p) => { try { return readFileSync(p, "utf-8").includes("AC19-CHILD-TASK") && !p.includes(`${out.parentId}`); } catch { return false; } });
  if (out.childTranscript) {
    try { out.childId = JSON.parse(readFileSync(out.childTranscript, "utf-8").split("\n")[0]).id; } catch { /* leave undefined */ }
  }
  out.stats = existsSync(fx.statsFile) ? readFileSync(fx.statsFile, "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  out.sessionEvents = existsSync(fx.logFile) ? readFileSync(fx.logFile, "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  out.toolCallLog = pi.toolCallLog();
  out.requests = iPiRequestFacts(api);
  out.events = pi.events;
  return out;
}

function iCheckPiChild(res) {
  const key = (id) => (id ? iKeyDigest(id) : undefined);
  const statsOf = (id, event) => res.stats.filter((l) => l.key === key(id) && (!event || l.event === event));
  const childNew = statsOf(res.childId, "session-new");
  const childTeardown = statsOf(res.childId, "teardown");
  const parentTeardown = statsOf(res.parentId, "teardown");
  const shutdowns = (id) => res.sessionEvents.filter((e) => e.event === "session_shutdown" && e.id === id);
  const label = `AC4-19 re-run (${res.variant})`;
  icheck(`${label}: the run had a parent and a child with different session ids, and the child's transcript was found`, iPass(!!res.parentId && !!res.childId && res.parentId !== res.childId), `parent ${res.parentId?.slice(0, 8)}; child ${res.childId?.slice(0, 8)}; transcript ${res.childTranscript ? "found" : "missing"}; subagent request seen ${!!res.state.childRequestAt}`);
  let childProvider;
  try { childProvider = readFileSync(res.childTranscript, "utf-8").split("\n").map((l) => (l ? JSON.parse(l) : {})).find((e) => e.type === "model_change")?.provider; } catch { /* leave undefined */ }
  icheck(`${label}: the child ran on this provider (not on pi's own anthropic provider, which would send its request to the real API)`, iPass(childProvider === "pi-claude-agent-sdk"), `child model_change provider ${childProvider}`);
  icheck(`${label}: the child's id reached the provider and made a resident session`, iPass(childNew.length >= 1), `session-new events for the child key: ${childNew.length} (${childNew.map((l) => l.reason).join(",")})`);
  const cleanupEvents = (id) => res.sessionEvents.filter((e) => e.event === "cleanup" && e.id === id);
  const callerOf = (events) => JSON.stringify(events.map((e) => e.caller?.[0]));
  const loggerReady = res.sessionEvents.filter((e) => e.event === "logger_ready");
  icheck(`${label}: instrument: the logger's counter on pi's session-resources module counts (one self-call, one event)`, iPass(loggerReady.length === 1 && loggerReady[0].cleanupRegistered === true && cleanupEvents("selftest").length === 1), `logger_ready ${JSON.stringify(loggerReady.map((e) => e.cleanupRegistered))}; self-call events ${cleanupEvents("selftest").length}`);
  const childCleanup = cleanupEvents(res.childId);
  const otherCleanup = res.sessionEvents.filter((e) => e.event === "cleanup" && ![res.childId, res.parentId, "selftest"].includes(e.id));
  icheck(`${label}: pi-ai's cleanup was called with the child's id (the logger's count)`, iPass(childCleanup.length >= 1), `cleanup calls with the child's id ${childCleanup.length} (caller ${callerOf(childCleanup)}); with the parent's id ${cleanupEvents(res.parentId).length} (caller ${callerOf(cleanupEvents(res.parentId))}); with any other id ${otherCleanup.length}`);
  icheck(`${label}: pi-ai's cleanup reached the provider with the child's id: the child key's teardown reason is session-cleanup`, iPass(childTeardown.some((l) => l.reason === "session-cleanup")), `teardown events for the child key: ${JSON.stringify(childTeardown.map((l) => l.reason))}`);
  const providerAt = childTeardown.find((l) => l.reason === "session-cleanup")?.t;
  const loggerAt = childCleanup[0]?.t;
  const skewMs = providerAt && loggerAt ? Math.abs(Date.parse(providerAt) - loggerAt) : undefined;
  icheck(`${label}: the provider's session-cleanup teardown and the logger's count are the same cleanup call (within 100 ms of each other)`, iPass(skewMs !== undefined && skewMs <= 100), `provider teardown ${providerAt}; logger count ${loggerAt ? new Date(loggerAt).toISOString() : undefined}; difference ${skewMs} ms`);
  const childPidOk = !!res.childPid && res.childGoneMs !== undefined;
  const followupGone = res.state.pidsAtFollowup && res.childPid ? !res.state.pidsAtFollowup.includes(res.childPid) : undefined;
  icheck(`${label}: the child's claude process closed while the parent's stayed alive (before pi was closed)`, iPass(childPidOk && res.parentAliveAfterChild === true), `parent pid ${res.parentPid}; child pid ${res.childPid} (appeared while its request was held); gone ${res.childGoneMs} ms after pi settled (${res.childGoneObservedAt - res.settledAt} ms by clock); at the parent's follow-up request the children were ${JSON.stringify(res.state.pidsAtFollowup)} (child already gone: ${followupGone}); after: ${JSON.stringify(res.pidsAfterChildGone)}`);
  const diedAfterCleanupMs = res.state.childDiedAt && childCleanup[0] ? res.state.childDiedAt - childCleanup[0].t : undefined;
  icheck(`${label}: the child's claude process exited after pi-ai's cleanup call with its id, and before pi was closed (polled every 50 ms)`, iPass(diedAfterCleanupMs !== undefined && diedAfterCleanupMs >= 0 && res.state.childDiedAt <= res.closedAt), `child pid ${res.childPid} first seen gone ${diedAfterCleanupMs} ms after the cleanup call (the provider's close waits up to 2,000 ms for the interrupt's result first; the poll's resolution is 50 ms, but it stands still during the 0.4 s process listings of this node process); pi closed ${res.state.childDiedAt ? res.closedAt - res.state.childDiedAt : undefined} ms later`);
  icheck(`${label}: the logger saw no session_shutdown for the child's id`, iPass(shutdowns(res.childId).length === 0), `shutdown events: child ${shutdowns(res.childId).length}, parent ${shutdowns(res.parentId).length}; all events ${JSON.stringify(res.sessionEvents.map((e) => `${e.event}:${e.id?.slice(0, 6)}:${e.reason ?? ""}`))}`);
  icheck(`${label} control: the parent's own session_shutdown is counted (logger) and its resident process is gone within 10 s of pi closing`, iPass(shutdowns(res.parentId).length === 1 && res.parentGoneMs !== undefined && res.close.exit?.code === 0), `parent shutdown events ${shutdowns(res.parentId).length} (${shutdowns(res.parentId).map((e) => e.reason).join(",")}); parent process gone ${res.parentGoneMs} ms after pi exited; provider teardown reasons for the parent key ${JSON.stringify(parentTeardown.map((l) => l.reason))}`);
  const knownKeys = new Set([key(res.parentId), key(res.childId)]);
  const otherNew = res.stats.filter((l) => l.event === "session-new" && !knownKeys.has(l.key));
  icheck(`${label}: no resident session was created under a key other than the parent's and the child's`, otherNew.length === 0 ? "pass" : "finding", `session-new events by key: ${JSON.stringify(res.stats.filter((l) => l.event === "session-new").map((l) => `${l.key === key(res.parentId) ? "parent" : l.key === key(res.childId) ? "child" : l.key}:${l.reason}`))}`);
  const subagentStderr = String(res.stderr ?? "").split("\n").filter((l) => /\[subagent\]|\[child-session\]/.test(l)).map((l) => l.trim().slice(0, 200));
  icheck(`${label}: pi's stderr lines about the subagent or child session (recorded, not judged: the child's transcript above is the evidence)`, "info", JSON.stringify(subagentStderr));
  icheck(`${label}: the child closed earlier than the parent, so the idle timeout is not what closed it`, iPass(childTeardown.length > 0 && parentTeardown.length > 0 && childTeardown[0].t < parentTeardown[0].t), `child teardown ${childTeardown[0]?.t}; parent teardown ${parentTeardown[0]?.t}`);
  iCheckToolCallCounts(`perm (real pi, child ${res.variant})`, res.events, res.toolCallLog);
}

// ---- perm: a built-in tool the model asks for is refused by the CLI, and pi's tool_call hook is not reached ----------
// The query runs with tools: [] and permissionMode "dontAsk", and allows only the pi tools' MCP names. A model that
// asks for a Claude Code built-in anyway (Bash, WebFetch: the scripted server does) must not get it run. Nothing in
// the provider is counted for this: the instrument is the CLI's own answer on the wire. The request that follows the
// tool_use turn carries a tool_result for that id with is_error, which is not the provider's own denial text (so no
// MCP handler and no canUseTool answered) and does not hold what the command prints (the command echoes a marker).
// The control is the same script against an SDK query that offers and allows Bash: there the marker comes back, so a
// regression that ran the tool would show. Both paths are run (resident on, flattened). A real pi leg adds the other
// side: the toolCall pi is given has the built-in's name, which no pi tool has, so pi answers with an error result
// and its tool_call event (the hook the permission and sandbox extensions use) does not fire; a pi tool run in the
// same leg is the control that the probe sees tool_call events at all.

const I_PERM_BUILTINS = [["Bash", "permbash"], ["WebFetch", "permfetch"]];
// The provider's own answer when a handler or canUseTool refuses (TOOL_EXECUTION_DENIED_MESSAGE in index.ts).
const I_PROVIDER_DENIAL = "Tool execution is unavailable in this environment.";

async function iPerm(mode) {
  const name = mode === "on" ? "perm-on" : "perm-flat";
  const arm = await iBegin(name, mode, ({ n, body }) => iMarkerReply(body, n, arm.tag));
  const sim = iSim(arm);
  const calls = [];
  for (const [builtin, marker] of I_PERM_BUILTINS) {
    sim.messages.push(iUser(`ask for a built-in tool [S:${marker}]`));
    const c = { builtin, ...(await iCall(sim, { quietMs: I_TOOL_QUIET_MS })) };
    calls.push(c);
    iRunTools(sim, c.message, { build: () => ({ isError: true }) });
  }
  await W.waitQuiet(arm.api, 1500);
  const end = await iEnd(arm);
  return { arm, mode, calls, end };
}

// The same script against an SDK query that offers Bash and allows it: the command runs and prints the marker.
async function iPermControl() {
  const arm = await iBegin("perm-control", "off", ({ n, body }) => iMarkerReply(body, n, arm.tag));
  const direct = iDirect(arm, { queryOptions: { tools: ["Bash"], allowedTools: ["Bash"] } });
  direct.send("run the built-in tool [S:permbash]");
  await direct.waitResults(1, 60000);
  await W.waitQuiet(arm.api, 1500);
  const results = arm.api.messages().flatMap((r) => W.lastToolResults(r.body));
  const out = { tag: arm.tag, results, requests: arm.api.messages().length, error: direct.seen.error };
  await direct.close();
  await iEnd(arm);
  return out;
}

function iPermFacts(res) {
  const all = res.arm.api.messages();
  return res.calls.map((c) => {
    const toolCall = c.message?.content?.find((b) => b.type === "toolCall");
    const hit = toolCall ? all.map((r) => ({ r, t: W.lastToolResults(r.body).find((t) => t.id === toolCall.id) })).find((x) => x.t) : undefined;
    return {
      builtin: c.builtin, outcome: c.outcome, toolName: toolCall?.name, id: toolCall?.id,
      answered: !!hit, isError: hit?.t.isError, text: hit ? W.textOf(hit.t.content) : undefined, answerRequest: hit?.r.messageIndex,
    };
  });
}

function iCheckPerm(res, control) {
  const facts = iPermFacts(res);
  const label = `perm (${res.mode === "on" ? "resident path" : "flattened path"})`;
  const reached = facts.every((f) => f.outcome === "done:toolUse" && f.toolName === f.builtin);
  icheck(`${label} instrument: the scripted tool_use of each built-in reached pi as a toolCall of that name`, reached ? "pass" : "inconclusive", facts.map((f) => `${f.builtin}: ${f.outcome} as ${f.toolName}`).join("; "));
  const bash = facts.find((f) => f.builtin === "Bash");
  const fetch = facts.find((f) => f.builtin === "WebFetch");
  icheck(`${label}: the CLI itself answered each built-in tool_use with an error result in a later request`, iPass(facts.every((f) => f.answered && f.isError === true)), facts.map((f) => `${f.builtin}: answered ${f.answered} (request ${f.answerRequest}) is_error ${f.isError} text ${JSON.stringify((f.text ?? "").slice(0, 120))}`).join("; "));
  icheck(`${label}: that result is not the provider's denial text (no MCP handler and no canUseTool answered) and holds no output of the command`, iPass(facts.every((f) => f.answered && f.text !== I_PROVIDER_DENIAL && !String(f.text).includes(I_PERM_MARKER))), facts.map((f) => `${f.builtin}: ${JSON.stringify((f.text ?? "").slice(0, 80))}`).join("; "));
  const same = bash?.text !== undefined && fetch?.text !== undefined && bash.text.split("Bash").join("<T>") === fetch.text.split("WebFetch").join("<T>");
  icheck(`${label}: WebFetch is refused in the same words as Bash (an executed or failed fetch would read differently)`, iPass(same), `Bash ${JSON.stringify(bash?.text)}; WebFetch ${JSON.stringify(fetch?.text)}`);
  icheck(`${label}: no request after teardown`, iPass(res.end.requestsAfterTeardown === 0), `requests after teardown ${res.end.requestsAfterTeardown}`);
  if (control) {
    const ran = control.results.some((t) => !t.isError && W.textOf(t.content).includes(`${I_PERM_MARKER}-${control.tag}`));
    icheck("perm control: SDK direct with Bash offered and allowed -> the command runs and its marker comes back in the tool_result", ran ? "pass" : "inconclusive", ran ? `requests ${control.requests}` : `the control did not run the command (results ${JSON.stringify(control.results.map((t) => ({ isError: t.isError, text: W.textOf(t.content).slice(0, 80) })))}, error ${control.error}); the refusal checks cannot be called a pass`);
  }
}

// One pi --mode rpc run: two prompts in which the model asks for a built-in, one in which it asks for a pi tool.
async function iPiLegPerm() {
  const cli = iPiCli();
  if (!cli) throw new Error("pi cli.js not found (@earendil-works/pi-coding-agent)");
  const fx = iPiFixture("perm", { resident: "on" });
  const state = {};
  const tag = `pi-perm-${randomBytes(3).toString("hex")}`;
  const api = await W.startScriptedApi(({ n, body }) => iPiReply(body, n, tag, state));
  const pi = iPiStart(fx, api, { extensions: [PKG_DIR, I_PROBE_PATH] });
  const out = { fx, api, steps: [], tag };
  try {
    await pi.ready();
    for (const [name, text] of [["x1", "ask for a built-in [S:permbash]"], ["x2", "ask for another built-in [S:permfetch]"], ["x3", "ask for a pi tool [S:read]"]]) {
      const startIndex = pi.events.length;
      await pi.prompt(text);
      await W.waitQuiet(api, 1500);
      out.steps.push({ name, startIndex, endIndex: pi.events.length });
    }
  } finally {
    out.close = await pi.close();
    await api.close();
    out.stderr = pi.stderr();
    out.events = pi.events;
  }
  out.toolCallLog = pi.toolCallLog();
  return out;
}

function iCheckPiPerm(res) {
  const runs = (step) => res.events.slice(step.startIndex, step.endIndex).filter((e) => e.type === "tool_execution_start").map((e) => ({ id: e.toolCallId, name: e.toolName }));
  const ends = (step) => res.events.slice(step.startIndex, step.endIndex).filter((e) => e.type === "tool_execution_end");
  const calls = res.toolCallLog.filter((r) => r.event === "tool_call");
  const [x1, x2, x3] = res.steps;
  const builtinRuns = [...runs(x1), ...runs(x2)];
  icheck("perm (real pi): pi was handed a toolCall named Bash in the first prompt and WebFetch in the second, and had no tool of those names: each ended as an error result", iPass(runs(x1).length === 1 && runs(x1)[0].name === "Bash" && runs(x2).length === 1 && runs(x2)[0].name === "WebFetch" && [...ends(x1), ...ends(x2)].every((e) => e.isError === true)), `x1 ${JSON.stringify(runs(x1))}; x2 ${JSON.stringify(runs(x2))}; ends is_error ${JSON.stringify([...ends(x1), ...ends(x2)].map((e) => e.isError))}`);
  icheck("perm (real pi): pi's tool_call event did not fire for either built-in", iPass(builtinRuns.length === 2 && builtinRuns.every((r) => !calls.some((c) => c.toolCallId === r.id))), `tool_call events ${JSON.stringify(calls.map((c) => c.toolName))}; built-in toolCall ids ${JSON.stringify(builtinRuns.map((r) => r.id.slice(-8)))}`);
  const piRun = runs(x3);
  icheck("perm (real pi) control: a pi tool the model asks for in the third prompt runs and fires pi's tool_call event once", iPass(piRun.length === 1 && calls.filter((c) => c.toolCallId === piRun[0].id).length === 1), `x3 ${JSON.stringify(piRun)}; tool_call events for it ${calls.filter((c) => c.toolCallId === piRun[0]?.id).length}`);
  icheck("perm (real pi): the leg ended cleanly (pi exited on stdin close)", iPass(res.close.exit?.code === 0 && !res.close.forced), JSON.stringify(res.close));
}

// pi's tool_call event against the tool calls pi ran: once each, none besides. Used by the legs that have tool turns.
function iCheckToolCallCounts(label, events, log) {
  const ran = events.filter((e) => e.type === "tool_execution_start").map((e) => e.toolCallId);
  const fired = log.filter((r) => r.event === "tool_call").map((r) => r.toolCallId);
  const duplicates = fired.filter((id, i) => fired.indexOf(id) !== i);
  const missing = ran.filter((id) => !fired.includes(id));
  const extra = fired.filter((id) => !ran.includes(id));
  icheck(`${label}: pi's tool_call event fired once for each tool call pi ran, and for no other`, iPass(ran.length > 0 && missing.length === 0 && extra.length === 0 && duplicates.length === 0), `tool calls run ${ran.length}; tool_call events ${fired.length}; without an event ${missing.length}; events for no run ${extra.length}; duplicated ${duplicates.length}`);
}

// Tool description lengths from the probe's session_start record, not judged: a description over 2,048 characters is
// cut by older CLIs' MCP listing and not by newer ones (a bump changes what reaches the wire).
function iReportToolDescriptions(label, log) {
  const record = log.find((r) => r.event === "tools");
  if (!record) return icheck(`${label} info: tool description lengths`, "info", "the probe recorded none");
  const long = record.tools.filter((t) => t.descriptionLength > 2048).map((t) => `${t.name}=${t.descriptionLength}`);
  icheck(`${label} info: tool descriptions longer than 2,048 characters (of ${record.tools.length} tools)`, "info", long.length ? long.join(", ") : `none; longest ${Math.max(...record.tools.map((t) => t.descriptionLength))}`);
}

// An arm that throws is a failed check, not the end of the section: the others still run.
async function iGuard(name, fn) {
  try {
    return await fn();
  } catch (error) {
    icheck(`arm ${name} ran to the end`, "fail", String(error?.stack ?? error).split("\n").slice(0, 4).join(" | "));
    try { await I_ENV.dist.teardownAllResidentSessions(); } catch { /* ignore */ }
    return undefined;
  }
}

async function testResidentWire() {
  console.log("\n===== I: resident session (fake server, shipped dist, no API request) =====");
  const unknownArms = (process.env.VERIFY_I_ARMS ?? "").split(",").map((a) => a.trim()).filter((a) => a && !I_ARM_NAMES.includes(a));
  if (unknownArms.length) {
    console.error(`[verify] unknown VERIFY_I_ARMS name(s): ${unknownArms.join(", ")} (valid: ${I_ARM_NAMES.join(" ")})`);
    process.exit(2);
  }
  if (!iCheckDistFresh()) return;
  iCheckInstruments();
  await iSetup();
  const R = {};
  try {
    await iLoadProvider();
    console.log(`  fixture ${I_ENV.root}; claude.exe on the machine before: ${I_ENV.pidsBefore.length}; claude-resume dirs: ${W.claudeResumeDirs().length}`);
    const projectsDir = join(I_ENV.cfgDir, "projects");
    const snapStart = W.snapshotTree(projectsDir);
    // arms on the shipped path
    const arm = async (name, fn, check) => {
      if (!iArmEnabled(name)) return undefined;
      const result = await iGuard(name, fn);
      if (result && check) check(result);
      return result;
    };
    R.on = await arm("main-on", () => iMainChain("on"), iCheckMainOn);
    R.flat = await arm("main-flat", () => iMainChain("off"));
    R.off = await arm("main-off", () => iMainChain("off", { flatWait: "off" }));
    if (R.on && R.off) iCheckMainOff(R.on, R.off);
    if (R.flat) iCheckMainFlat(R.flat, R.off);
    await arm("steer", iSteer, iCheckSteer);
    R.slash = await arm("slash", iSlash);
    R.big = await arm("big", iBig, iCheckBig);
    await arm("media", iMedia, iCheckMedia);
    await arm("abort", iAbort, iCheckAbort);
    const k3 = await arm("k3", () => iK3(), iCheckK3);
    if (k3) {
      const control = await iGuard("k3 control", () => iK3({ stripMeta: true }));
      if (control) iCheckK3(control);
      iCheckK3Match(k3, control);
    }
    R.compact = await arm("compact", iAutoCompact);
    await arm("shutdown", iShutdown, iCheckShutdown);
    R.permOn = await arm("perm", () => iPerm("on"));
    R.permFlat = iArmEnabled("perm") ? await iGuard("perm flat", () => iPerm("off")) : undefined;
    await arm("idle", iIdle, iCheckIdle);
    const snapShipped = W.snapshotTree(projectsDir);
    const created = W.newEntries(snapStart, snapShipped).filter((p) => snapShipped.get(p) !== "dir" || /tool-results/.test(p));
    const jsonl = created.filter((p) => p.endsWith(".jsonl"));
    const toolResultFiles = iToolResultFiles(snapStart, snapShipped);
    icheck("AC4-14: after every shipped-path arm the CLI config dir has no new .jsonl and no tool-results file", iPass(jsonl.length === 0 && toolResultFiles.length === 0), `new entries under projects/: ${created.length} (jsonl ${jsonl.length}, tool-results files ${toolResultFiles.length})${created.length ? " " + created.slice(0, 3).join(" ") : ""}`);
    // control arms: SDK direct
    if (R.slash) {
      const control = await iGuard("slash control", iSlashControl);
      if (control) iCheckSlash(R.slash, control);
    }
    const bigControl = R.big ? await iGuard("big control", iBigControl) : undefined;
    if (bigControl) {
      const control = bigControl;
      const noMeta = control["no-meta-60k"];
      icheck("AC4-12 control: SDK direct, no _meta, a 60,000-character result -> replaced by a <persisted-output> excerpt", iPass(noMeta.persisted && !noMeta.intact && noMeta.requests === 2), `length in request ${noMeta.length}; persisted ${noMeta.persisted}; requests ${noMeta.requests}`);
      const big = control["meta-614400"];
      icheck("AC4-14 control: SDK direct, a 614,400-character result even with _meta -> a tool-results file appears in the config dir", iPass(big.toolResultFiles >= 1 && big.persisted), `new tool-results files in this variant ${big.toolResultFiles} (in the no-_meta 60,000 variant ${noMeta.toolResultFiles}); length in request ${big.length}; persisted ${big.persisted}`);
    }
    if (R.compact) {
      const control = await iGuard("compact control", iAutoCompactControl);
      if (control) iCheckAutoCompact(R.compact, control);
    }
    if (R.permOn || R.permFlat) {
      const control = await iGuard("perm control", iPermControl);
      if (R.permOn) iCheckPerm(R.permOn, control);
      if (R.permFlat) iCheckPerm(R.permFlat, R.permOn ? undefined : control);
    }
    if (iArmEnabled("perm")) {
      if (!iPiCli()) {
        icheck("the real pi leg of perm can run (pi cli.js is present)", "inconclusive", "@earendil-works/pi-coding-agent has no cli.js here");
      } else {
        const leg = await iGuard("perm real pi", () => iPiLegPerm());
        if (leg) iCheckPiPerm(leg);
      }
    }
    // real pi legs
    if (["pi-main", "pi-order", "pi-abort", "pi-child"].some(iArmEnabled)) {
      if (!iPiCli() || !existsSync(I_ROLE_MODE_DIR) || !existsSync(I_SUBAGENT_DIR)) {
        icheck("the real pi legs can run (pi cli.js, role-mode and subagent packages are present)", "inconclusive", `pi cli ${iPiCli()}; role-mode ${existsSync(I_ROLE_MODE_DIR)}; subagent ${existsSync(I_SUBAGENT_DIR)}`);
      } else {
        if (iArmEnabled("pi-main")) {
          const on = await iGuard("pi-main on", () => iPiLegMain("on"));
          const off = await iGuard("pi-main off", () => iPiLegMain("off", { flatWait: "off" }));
          if (on) iCheckPiMain(on, off);
        }
        if (iArmEnabled("pi-order")) {
          const first = await iGuard("pi-order provider-first", () => iPiLegOrder("provider-first"));
          const second = await iGuard("pi-order role-first", () => iPiLegOrder("role-first"));
          if (first && second) iCheckPiOrder(first, second);
        }
        if (iArmEnabled("pi-abort")) {
          const aborted = await iGuard("pi-abort", () => iPiLegAbort());
          if (aborted) iCheckPiAbort(aborted);
        }
        if (iArmEnabled("pi-child")) {
          for (const declared of [false, true]) {
            const child = await iGuard(`pi-child ${declared ? "declared" : "plain"}`, () => iPiLegChild(declared));
            if (child) iCheckPiChild(child);
          }
        }
      }
    }
    // the end state of the run
    await W.sleep(1000);
    const leftover = W.claudeChildrenOf(process.pid);
    const after = W.listClaudeProcesses();
    const added = after.filter((p) => !I_ENV.pidsBefore.some((b) => b.pid === p.pid));
    const removed = I_ENV.pidsBefore.filter((b) => !after.some((p) => p.pid === b.pid));
    icheck("AC4-16: no claude.exe started by this run is left, and no claude-resume-* directory exists", iPass(leftover.length === 0 && W.claudeResumeDirs().length === 0), `children of this process ${JSON.stringify(leftover)}; resume dirs ${W.claudeResumeDirs().length}; machine-wide set before ${I_ENV.pidsBefore.length}, after ${after.length}, added ${JSON.stringify(added)}, removed ${JSON.stringify(removed)}`);
    const stats = iStatsLines();
    console.log(`  resident event log: ${stats.length} lines; events ${JSON.stringify([...new Set(stats.map((l) => l.event))])}`);
  } finally {
    for (const server of I_OPEN_SERVERS) await server.close();
    I_OPEN_SERVERS.clear();
    iTeardownEnv();
  }
  const failed = iChecks.filter((c) => c.status === "fail").length;
  const inconclusive = iChecks.filter((c) => c.status === "inconclusive").length;
  const findings = iChecks.filter((c) => c.status === "finding").length;
  console.log(`  I summary: ${iChecks.length} checks, ${failed} failed, ${inconclusive} inconclusive, ${findings} findings (not gating)`);
}

// --- J: resident session, BILLED unless VERIFY_J_FAKE=1 (prompt-cache read-back through a counting relay) ----------
// Design section 10.3 and AC4-15 of the D4 design: the billed checks C1 and C2 again, on the shipped provider. Like I,
// J imports the built dist/index.js and drives the shipped streamSimple with a fake pi (I's fixture, provider loader
// and call helper). Unlike I, the CLI talks to a relay on 127.0.0.1 that forwards each POST /v1/messages to the API
// and counts it on the wire: the flattened path's follow-ups cannot be seen from inside the provider. Every other
// request of the CLI is refused there. The relay holds
//   a hard cap      at most VERIFY_J_CAP (default and maximum 40) forwarded requests, counted in a ledger file that
//                   outlives the process (VERIFY_J_LEDGER; in the billed run it defaults to
//                   <tmpdir>/pi-claude-agent-sdk-verify-j-ledger.json), so a split or repeated run cannot pass the cap
//                   in total. Deleting the file resets it.
//   an arm cap      the arm's planned count + 2.
//   a gate          requests are forwarded only while an arm runs; after the arm's teardown it waits for 5 s without
//                   a request, then closes. A later request is refused and reported.
//   a kill switch   the first request past the hard cap is refused (400, which the CLI does not retry) and stops the
//                   section: the running arm is torn down, the arms after it are skipped, and the result is
//                   INCONCLUSIVE (exit 3).
//   a safeguards stop  a forwarded request whose reply ends with stop_reason "refusal" (the API's safeguards flagged
//                   it; the CLI then reports "safeguards flagged this message") stops the section at once: the
//                   relay forwards nothing more, the running arm is torn down, the arms after it are skipped, and the
//                   result is INCONCLUSIVE (exit 3). The line "  J stop: safeguards arm=<arm> call=<step>
//                   request=<id>" is printed once, followed once by a detail line (what the relay saw, the CLI's
//                   error text). The flagged arm gets no verdict. The flagged call's own error text is read as well,
//                   in case the stop_reason is not seen.
//   a canary        the first forwarded request of the run must carry a session id, get 200 and the usage of
//                   message_start, which every verdict needs; if not, the kill switch fires after that one request.
// Before the first request the ledger is read: if the cap minus its count is less than the planned requests of the
// selected arms, nothing is sent and the section ends INCONCLUSIVE with one check.
// Arms, in the order they run (so the cap can only take the later ones), with the requests each is planned to send.
// Without VERIFY_J_ARMS only main runs; the others run only when VERIFY_J_ARMS names them. An arm that does not run
// has no check line.
//   main       5.5, thinking medium, residentSession "on": T1 (one read), T2 (two reads in parallel; the tools carry
//              no readOnlyHint), T3 (bash), all in one CLI session.                                                 6
//   beta       as main, with the anthropic-beta "thinking-binding-controls-2026-08-01" added by the relay (C2). The
//              header is the only difference from main. Opt-in.                                                    6
//   c46        4.6, thinking disabled, residentSession "on": T1..T3 (the shape of C1's 4.6 control). Opt-in.       6
//   off-fixed  5.5, thinking medium, residentSession "off", the shipped flattened ending: T1, T2. Recorded only.
//              Opt-in.                                                                                              4
// Verdicts (AC4-15). A read is judged by its deficit: the previous request's read + write minus this read, in tokens
// (J_READ_DEFICIT_MAX, with the measurements behind it).
//   main  every judged request has a deficit of at most 64 and reads >= 0.9 x (the previous request's read + write).
//         The first two requests of the CLI session are not judged: its first request, and the second, where 5.5
//         moves the Environment block (R2). That leaves out T1's two requests. It needs at least 4 judged requests
//         in the arm's one CLI session, a session id on every request and no upstream error; otherwise
//         INCONCLUSIVE.
//   main  one relay-counted request per pi call, as many requests as calls, and none after the arm's teardown. J has
//         no positive control for this predicate: a pass shows zero extra requests, and J never shows the predicate
//         flagging one. (I's AC4-10 control, run with PI_CLAUDE_AGENT_SDK_FLAT_WAIT=off, counts the requests of a
//         pi call the same way and passes only when each tool_use call has a follow-up request.)
//   beta  every request that resends a thinking block gets 200 and input_transformations []. No resend at all, or a
//         response without the field, is INCONCLUSIVE.
//   c46   the main read-back rule on 4.6.
//   off-fixed  recorded only: the requests the relay counted per pi call, by CLI session.
// VERIFY_J_FAKE=1 makes no request leave the machine. The relay's upstream is a local server on 127.0.0.1 (asserted;
// the https leg cannot be taken). It answers from markers in the prompt, sends signed thinking on 5.5 tool_use
// replies, computes usage with H's cache model and returns input_transformations only when the relay added the
// header. The cache model is the real API's of 2026-10-08 by default: a breakpoint on a trailing system message also
// caches the prefix before that message (VERIFY_J_SIM_CACHE=2026-10-07 drops that entry, as the API behaved then).
// The CLI gets a fake key and an isolated CLAUDE_CONFIG_DIR, as in I. It tests the harness, the relay, the caps and
// the verdicts, not the API. These variables need it and turn something red or INCONCLUSIVE: VERIFY_J_SIM_BREAK_READ=1
// (the cache forgets everything before each request), VERIFY_J_SIM_SHORT_READ=<tokens> (every read comes back that
// many tokens short), VERIFY_J_SIM_DROP_THINKING=1 (every resent thinking block is reported as thinking_dropped),
// VERIFY_J_SIM_NO_SESSION_ID=1 (the relay reads no session id: the canary fires) and VERIFY_J_SIM_SAFEGUARD=<t1|t2|t3>
// (the first request of that step is answered with a 200 stream that has no content and ends with stop_reason
// "refusal" and stop_details; the refusal of the real API of 2026-12-01 was seen as such by the relay, and stop_details
// is assumed from the SDK's message schema, not read from a wire log).
// The billed run uses the Claude subscription (OAuth): neither CLAUDE_CONFIG_DIR nor an API key is set, and the
// caller's CLAUDE*/ANTHROPIC*/OAUTH variables, PI_CLAUDE_AGENT_SDK_RESIDENT and PI_CLAUDE_AGENT_SDK_FLAT_WAIT are
// removed. CLAUDE_CODE_MAX_RETRIES=0 in both modes, so an upstream 529 costs one request, not ten.
// VERIFY_J_ARMS=<comma list> runs only those arms (names in J_ARMS); unset means main.
const J_FAKE = process.env.VERIFY_J_FAKE === "1";
const J_HARD_CAP = 40;
const J_CAP = Number(process.env.VERIFY_J_CAP ?? J_HARD_CAP);
const J_ARM_MARGIN = 2;
const J_BINDING_BETA = "thinking-binding-controls-2026-08-01";
const J_UPSTREAM = "https://api.anthropic.com";
const J_DEFAULT_LEDGER = join(tmpdir(), "pi-claude-agent-sdk-verify-j-ledger.json");
const J_MIN_JUDGED = 4;
const J_GATE_QUIET_MS = 5000;
const J_CALLS_PER_TURN = 3;
// The read verdicts compare tokens, not a ratio: deficit = the previous pi call's request read + write minus this
// request's read. Every judged resident request of section J (2026-10-08: main 6, beta 4, c46 5) and of C1/C2
// (2026-10-07: 15) had deficit 0. Each flattened 5.5 call of J (the arms off, since removed, and off-fixed, 6 of 6) had
// deficit 220: it read back all of the previous call's request except its trailing Environment message. 64 lies between the two with room
// on both sides; a ratio cannot, since the flattened ratio 1 - 220/total only nears 1 as the conversation grows.
const J_READ_DEFICIT_MAX = 64;
const J_SIM_BREAK_READ = process.env.VERIFY_J_SIM_BREAK_READ === "1";
const J_SIM_DROP_THINKING = process.env.VERIFY_J_SIM_DROP_THINKING === "1";
const J_SIM_NO_SESSION_ID = process.env.VERIFY_J_SIM_NO_SESSION_ID === "1";
// The fake's cache model (simulateUsage options): the real API's behaviour on 2026-10-08 (the default) or on 2026-10-07
// (a flattened call read system and tools only). VERIFY_J_SIM_SHORT_READ=<tokens> takes that many tokens off every
// read (a red path for the resident path: 220 is what each flattened call lost on 2026-10-08).
const J_SIM_CACHES = { "2026-10-08": { tailEntry: true }, "2026-10-07": {} };
const J_SIM_CACHE = process.env.VERIFY_J_SIM_CACHE ?? "2026-10-08";
const J_SIM_SHORT_READ = Number(process.env.VERIFY_J_SIM_SHORT_READ ?? 0);
// The step whose first request the fake answers with a refusal (the steps that ask for a tool, so that the refused
// request is one the model would have answered with a tool_use).
const J_SIM_SAFEGUARD_STEPS = ["t1", "t2", "t3"];
const J_SIM_SAFEGUARD = process.env.VERIFY_J_SIM_SAFEGUARD;
const J_SIM_VARIABLES = ["VERIFY_J_SIM_BREAK_READ", "VERIFY_J_SIM_DROP_THINKING", "VERIFY_J_SIM_NO_SESSION_ID", "VERIFY_J_SIM_CACHE", "VERIFY_J_SIM_SHORT_READ", "VERIFY_J_SIM_SAFEGUARD"];
const J_MODEL_46 = "claude-sonnet-4-6";
const J_ARMS = [
  { name: "main", label: "5.5 main (thinking medium, residentSession on)", model: I_MODEL, reasoning: "medium", resident: "on", script: "tools", planned: 6 },
  { name: "beta", label: `5.5 resident with the ${J_BINDING_BETA} beta header`, model: I_MODEL, reasoning: "medium", resident: "on", beta: true, script: "tools", planned: 6 },
  { name: "c46", label: "4.6 control (thinking disabled, residentSession on)", model: J_MODEL_46, reasoning: undefined, resident: "on", script: "tools", planned: 6 },
  { name: "off-fixed", label: "5.5 residentSession off, shipped flattened ending (recorded only)", model: I_MODEL, reasoning: "medium", resident: "off", script: "tools2", planned: 4 },
];
// The arms that run only when VERIFY_J_ARMS names them (without it, main alone runs).
const J_OPT_IN_ARMS = new Set(["beta", "c46", "off-fixed"]);
const J_SCRIPTS = { tools: ["t1", "t2", "t3"], tools2: ["t1", "t2"] };
const J_PROMPTS = {
  t1: "[J:read] Call the read tool once, on notes/alpha.txt. When its result is in, say in one sentence what the file holds and which of 391, 397 and 403 is prime.",
  t2: "[J:par] In one response, call the read tool twice in parallel: once on notes/beta.txt and once on notes/gamma.txt. When both results are in, compare the two files in one sentence and give 17 x 23.",
  t3: "[J:bash] Call the bash tool once, with the command: wc -l notes/alpha.txt. When its result is in, report the line count and the digit sum of 4096 in one sentence.",
};
const J_WORDS = ["review", "session", "budget", "module", "layout", "schema", "policy", "signal", "vector", "ledger", "cursor", "window"];
const J_FILLER = Array.from({ length: 90 }, (_, i) => `Reference note ${i + 1}: the ${J_WORDS[i % J_WORDS.length]} records of unit ${i + 1} are kept apart from the ${J_WORDS[(i + 5) % J_WORDS.length]} records and belong to no task.`).join("\n");
const jChecks = [];

function jcheck(label, status, detail = "") {
  jChecks.push({ label, status });
  const tag = status === "pass" ? "PASS" : status === "fail" ? "FAIL" : status === "inconclusive" ? "INCONCLUSIVE" : "INFO";
  console.log(`  [${tag}] ${label}${detail ? ` -- ${detail}` : ""}`);
  if (status === "fail") process.exitCode = 1;
  else if (status === "inconclusive" && !process.exitCode) process.exitCode = 3;
}

class JStop extends Error {}

// About 9,900 characters of system prompt with a nonce per arm, as in C1 (arms and repeated runs share no cache entry).
const jSystemPrompt = (tag) => [
  "You are a verify agent running inside an application called pi.",
  "Follow each user message exactly. Call a tool only when the user message asks for it, exactly as often as it asks, and do not call it again once its result is in.",
  "When a user message says not to call a tool, answer in text only. Keep every answer to one short sentence.",
  `Run tag: ${tag}.`,
  J_FILLER,
].join("\n");

// pi's side of a tool call: about 3,000 characters for a read (as in C1), a line count for bash.
function jToolResult(call) {
  if (call.name === "bash") return { content: [{ type: "text", text: `RESULT-bash-${call.id}\n120 notes/alpha.txt` }] };
  const digest = createHash("sha256").update(String(call.arguments?.path ?? "unknown")).digest();
  const lines = [];
  for (let i = 0, length = 0; length < 3000; i++) {
    const line = `${String(i + 1).padStart(3, "0")} ${Array.from({ length: 12 }, (_, k) => J_WORDS[(digest[(i + k) % digest.length] + k) % J_WORDS.length]).join(" ")}`;
    lines.push(line);
    length += line.length + 1;
  }
  return { content: [{ type: "text", text: `RESULT-read-${call.id}\n${lines.join("\n")}` }] };
}

// ---- ledger and relay ----------------------------------------------------------------------------------------------

function jLedgerOpen(path) {
  let state = { count: 0 };
  if (existsSync(path)) {
    state = JSON.parse(readFileSync(path, "utf-8"));
    if (!Number.isInteger(state?.count) || state.count < 0) throw new Error(`the ledger ${path} holds no valid count`);
  }
  return {
    path,
    get count() { return state.count; },
    add() {
      state.count += 1;
      state.updated = new Date().toISOString();
      writeFileSync(path, JSON.stringify(state, null, 2));
    },
  };
}

function jFindKey(value, key) {
  if (value === null || typeof value !== "object") return undefined;
  if (!Array.isArray(value) && Object.prototype.hasOwnProperty.call(value, key)) return value[key];
  for (const child of Array.isArray(value) ? value : Object.values(value)) {
    const found = jFindKey(child, key);
    if (found !== undefined) return found;
  }
  return undefined;
}

// The response as the relay saw it: usage of message_start, the stop reason of message_delta, the block types, an
// error event, and input_transformations wherever in the stream it appears (its place in the SSE is not documented).
function jParseReply(text, status) {
  const reply = { status, stopReason: undefined, blocks: [], usage: undefined, inputTransformations: undefined, errorEvent: undefined };
  const take = (obj) => {
    if (reply.inputTransformations !== undefined) return;
    const found = jFindKey(obj, "input_transformations");
    if (found !== undefined) reply.inputTransformations = found;
  };
  const trimmed = text.trimStart();
  if (trimmed.startsWith("{")) {
    try {
      const json = JSON.parse(trimmed);
      take(json);
      reply.errorEvent = json?.error;
    } catch { reply.errorEvent = { message: trimmed.slice(0, 200) }; }
    return reply;
  }
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (!line.startsWith("data:")) continue;
    let data;
    try { data = JSON.parse(line.slice(5).trim()); } catch { continue; }
    take(data);
    if (data.type === "message_start") {
      const u = data.message?.usage;
      reply.model = data.message?.model;
      if (u) reply.usage = { input: u.input_tokens ?? 0, read: u.cache_read_input_tokens ?? 0, write: u.cache_creation_input_tokens ?? 0, write1h: u.cache_creation?.ephemeral_1h_input_tokens, write5m: u.cache_creation?.ephemeral_5m_input_tokens };
    } else if (data.type === "content_block_start") reply.blocks.push(data.content_block?.type);
    else if (data.type === "message_delta") {
      reply.stopReason = data.delta?.stop_reason ?? reply.stopReason;
      reply.stopDetails = data.delta?.stop_details ?? reply.stopDetails;
    }
    else if (data.type === "error") reply.errorEvent = data.error ?? data;
  }
  return reply;
}

// The one forwarding path of both modes; only the transport (http to the local fake, https to the API) differs.
function jForward(transport, target, req, headers, raw, res, rec) {
  return new Promise((resolve) => {
    let text = "";
    let settled = false;
    const fail = (why) => {
      if (settled) return;
      settled = true;
      rec.upstreamError = why;
      rec.status = rec.status ?? 400;
      rec.reply = { status: rec.status, errorEvent: { message: why } };
      try {
        if (!res.headersSent) res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: `verify-j relay: the upstream failed (${why})` } }));
      } catch { /* the CLI left */ }
      rec.tEnd = Date.now();
      resolve();
    };
    const out = transport.request({ protocol: target.protocol, hostname: target.hostname, port: target.port || undefined, method: req.method, path: req.url, headers }, (up) => {
      rec.status = up.statusCode;
      rec.requestId = up.headers["request-id"];
      try { res.writeHead(up.statusCode ?? 400, up.headers); } catch { /* the CLI left */ }
      up.setEncoding("utf8");
      up.on("data", (chunk) => {
        text += chunk;
        try { res.write(chunk); } catch { /* the CLI left */ }
      });
      up.on("end", () => {
        if (settled) return;
        settled = true;
        try { res.end(); } catch { /* the CLI left */ }
        rec.tEnd = Date.now();
        rec.reply = jParseReply(text, up.statusCode);
        resolve();
      });
      up.on("error", (error) => fail(String(error?.message ?? error)));
    });
    out.on("error", (error) => fail(String(error?.message ?? error)));
    out.end(raw);
  });
}

// Records have the shape of W.startScriptedApi's ({ method, path, body, t, reply: { stopReason } }), so I's call
// helper and leak instrument read them unchanged, plus the arm, the session id, and why a request was refused.
async function jStartRelay({ upstream, ledger, cap }) {
  const target = new URL(upstream);
  const transport = target.protocol === "https:" ? https : target.protocol === "http:" ? http : undefined;
  if (!transport) throw new Error(`the relay's upstream ${upstream} is neither http nor https`);
  if (J_FAKE && (transport !== http || target.hostname !== "127.0.0.1")) throw new Error(`VERIFY_J_FAKE=1 but the relay's upstream is ${upstream}, not a server on 127.0.0.1`);
  const records = [];
  let gate;
  let killed;
  let flagged;
  let canary;
  const handle = async (req, res, raw) => {
    res.on("error", () => { /* the CLI left */ });
    const path = (req.url ?? "").split("?")[0];
    let body = null;
    try { body = raw.length ? JSON.parse(raw.toString("utf-8")) : null; } catch { /* keep null */ }
    const rec = { n: records.length, t: Date.now(), method: req.method, path, arm: gate?.arm, body, sessionId: J_SIM_NO_SESSION_ID ? undefined : W.sessionIdOf(body), forwarded: false };
    records.push(rec);
    // 400, never 5xx (the CLI retries those), and no word the provider reads as a thinking rejection.
    const refuse = (why) => {
      rec.refused = why;
      rec.status = 400;
      rec.reply = { status: 400 };
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: `verify-j relay: ${why}; not forwarded` } }));
      rec.tEnd = Date.now();
    };
    if (!(req.method === "POST" && path === "/v1/messages")) return refuse(`${req.method} ${path} is not relayed`);
    if (killed) return refuse(killed);
    if (flagged) return refuse("stopped: the API's safeguards flagged a request");
    if (!gate) return refuse("no arm is running");
    if (ledger.count >= cap) {
      killed = `the request cap of ${cap} was reached (ledger ${ledger.path})`;
      return refuse(killed);
    }
    if (gate.count >= gate.cap) {
      gate.capped = `the arm cap of ${gate.cap} was reached`;
      return refuse(gate.capped);
    }
    ledger.add();
    gate.count += 1;
    rec.forwarded = true;
    rec.ledgerN = ledger.count;
    const headers = { ...req.headers };
    delete headers.host;
    headers["accept-encoding"] = "identity";
    headers["content-length"] = String(raw.length);
    rec.betaBefore = String(headers["anthropic-beta"] ?? "");
    if (gate.beta) {
      headers["anthropic-beta"] = rec.betaBefore ? `${rec.betaBefore},${J_BINDING_BETA}` : J_BINDING_BETA;
      rec.injectedBeta = true;
    }
    await jForward(transport, target, req, headers, raw, res, rec);
    // A refusal by the API's safeguards ends a 200 stream with stop_reason "refusal" (no content block). Nothing more is
    // forwarded after it; the stop is set before the CLI can send its next request.
    if (rec.reply?.stopReason === "refusal") flagged ??= { arm: rec.arm, request: rec.requestId, details: rec.reply.stopDetails };
    // The first forwarded request of the run is a canary: every verdict needs a session id, a 200 and the usage of
    // message_start, so if it lacks one the run stops here, at one request, instead of spending the whole budget.
    if (canary === undefined) {
      canary = rec.sessionId === undefined ? "the first request carries no session id in metadata.user_id"
        : rec.status !== 200 ? `the first request got ${rec.status}`
        : !rec.reply?.usage ? "the first response carries no message_start usage" : "ok";
      if (canary !== "ok") killed = `canary: ${canary}`;
    }
  };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      handle(req, res, Buffer.concat(chunks)).catch((error) => {
        console.log(`  relay error: ${String(error?.message ?? error)}`);
        try { if (!res.headersSent) res.writeHead(400, { "content-type": "application/json" }); res.end(); } catch { /* ignore */ }
      });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { address, port } = server.address();
  const baseUrl = `http://${address}:${port}`;
  if (!baseUrl.startsWith("http://127.0.0.1:")) throw new Error(`the relay is not on 127.0.0.1: ${baseUrl}`);
  return {
    baseUrl,
    records,
    get killed() { return killed; },
    get canary() { return canary; },
    get flagged() { return flagged; },
    flag(info) { flagged ??= info; },
    open(arm, { beta, cap: armCap }) { gate = { arm, beta, cap: armCap, count: 0 }; },
    close() { gate = undefined; },
    check(arm) {
      if (killed) throw new JStop(`kill switch: ${killed}`);
      if (flagged) throw new JStop("the API's safeguards flagged a request (see the J stop line)");
      if (gate?.arm === arm && gate.capped) throw new JStop(gate.capped);
    },
    view: (arm) => ({ messages: () => records.filter((r) => r.arm === arm && r.method === "POST" && r.path === "/v1/messages") }),
    shutdown: async () => { server.close(); server.closeAllConnections?.(); },
  };
}

// ---- the fake upstream (VERIFY_J_FAKE=1) ------------------------------------------------------------------------------

// Markers in the prompt choose the reply: [J:read] one read, [J:par] two reads, [J:bash] one bash, anything else text.
// A request that ends with a tool_result, or a "RESULT-" after the last marker, has its results: text. step is the
// script step of a reply that asks for a tool (the request VERIFY_J_SIM_SAFEGUARD refuses).
function jFakeReply(body, n) {
  const text = (t) => ({ stopReason: "end_turn", blocks: [{ type: "text", text: t }] });
  const last = body?.messages?.at(-1);
  if (Array.isArray(last?.content) && last.content.some((b) => b.type === "tool_result")) return text(`ok-${n}`);
  const all = W.allText(body);
  let mark;
  let at = -1;
  for (const m of all.matchAll(/\[J:([a-z0-9]+)\]/g)) { mark = m[1]; at = m.index; }
  const resultsAt = Math.max(all.lastIndexOf("RESULT-"), all.lastIndexOf("TOOL RESULT (historical"));
  if (!mark || resultsAt > at) return text(`ok-${n}`);
  const use = (name, input, i) => ({ type: "tool_use", id: `toolu_j${n}_${i}`, name: `mcp__cc__${name}`, input });
  if (mark === "read") return { step: "t1", stopReason: "tool_use", blocks: [use("read", { path: "notes/alpha.txt" }, 0)] };
  if (mark === "par") return { step: "t2", stopReason: "tool_use", blocks: [use("read", { path: "notes/beta.txt" }, 0), use("read", { path: "notes/gamma.txt" }, 1)] };
  if (mark === "bash") return { step: "t3", stopReason: "tool_use", blocks: [use("bash", { command: "wc -l notes/alpha.txt" }, 0)] };
  return text(`ok-${n}`);
}

// The fake's prefix check: a resent thinking block must be one it issued, word for word.
function jFakeBinding(body, issued) {
  const out = [];
  (body.messages ?? []).forEach((m, mi) => {
    if (m.role !== "assistant" || !Array.isArray(m.content)) return;
    m.content.forEach((b, bi) => {
      if (b.type !== "thinking") return;
      if (J_SIM_DROP_THINKING || issued.get(b.signature) !== b.thinking) out.push({ type: "thinking_dropped", path: `messages.${mi}.content.${bi}`, reason: "prefix_binding_mismatch" });
    });
  });
  return out;
}

function jFakeSse({ id, model, blocks, stopReason, stopDetails, usage, transformations }) {
  const ev = (name, data) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
  let s = ev("message_start", {
    type: "message_start",
    message: {
      id, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null,
      usage: { input_tokens: usage.input, cache_creation_input_tokens: usage.write, cache_read_input_tokens: usage.read, output_tokens: 1 },
      ...(transformations ? { input_transformations: transformations } : {}),
    },
  });
  blocks.forEach((b, index) => {
    if (b.type === "thinking") {
      s += ev("content_block_start", { type: "content_block_start", index, content_block: { type: "thinking", thinking: "", signature: "" } });
      s += ev("content_block_delta", { type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: b.thinking } });
      s += ev("content_block_delta", { type: "content_block_delta", index, delta: { type: "signature_delta", signature: b.signature } });
    } else if (b.type === "text") {
      s += ev("content_block_start", { type: "content_block_start", index, content_block: { type: "text", text: "" } });
      s += ev("content_block_delta", { type: "content_block_delta", index, delta: { type: "text_delta", text: b.text } });
    } else {
      s += ev("content_block_start", { type: "content_block_start", index, content_block: { type: "tool_use", id: b.id, name: b.name, input: {} } });
      s += ev("content_block_delta", { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input) } });
    }
    s += ev("content_block_stop", { type: "content_block_stop", index });
  });
  s += ev("message_delta", { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null, ...(stopDetails ? { stop_details: stopDetails } : {}) }, usage: { output_tokens: 2 } });
  s += ev("message_stop", { type: "message_stop" });
  return s;
}

async function jStartFakeUpstream() {
  const store = new Set();
  const issued = new Map();
  let refused = false;
  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const path = (req.url ?? "").split("?")[0];
      received.push({ t: Date.now(), method: req.method, path });
      if (!(req.method === "POST" && path === "/v1/messages")) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: "fake upstream: not handled" } }));
        return;
      }
      let body = null;
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf-8")); } catch { /* keep null */ }
      if (!body) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "fake upstream: no body" } }));
        return;
      }
      const n = received.length - 1;
      const withBeta = String(req.headers["anthropic-beta"] ?? "").split(",").map((s) => s.trim()).includes(J_BINDING_BETA);
      if (J_SIM_BREAK_READ) store.clear();
      const usage = simulateUsage(body, store, 0, { ...J_SIM_CACHES[J_SIM_CACHE], shortRead: J_SIM_SHORT_READ });
      const reply = jFakeReply(body, n);
      // VERIFY_J_SIM_SAFEGUARD=<step>: the first request of that step ends as the flagged request of the real API did on
      // 2026-12-01 (200, no content block, stop_reason refusal); stop_details is assumed (SDK message schema).
      if (J_SIM_SAFEGUARD && !refused && reply.step === J_SIM_SAFEGUARD) {
        refused = true;
        res.writeHead(200, { "content-type": "text/event-stream", "request-id": `req_fake_j_${n}` });
        res.end(jFakeSse({ id: `msg_fake_j_${n}`, model: body.model, blocks: [], stopReason: "refusal", stopDetails: { type: "refusal", category: "reasoning_extraction", explanation: null }, usage }));
        return;
      }
      const blocks = [];
      if (["adaptive", "enabled"].includes(body.thinking?.type) && reply.stopReason === "tool_use") {
        const signature = `sig-${randomBytes(12).toString("hex")}`;
        const thinking = `fake reasoning ${n}`;
        issued.set(signature, thinking);
        blocks.push({ type: "thinking", thinking, signature });
      }
      blocks.push(...reply.blocks);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(jFakeSse({ id: `msg_fake_j_${n}`, model: body.model, blocks, stopReason: reply.stopReason, usage, transformations: withBeta ? jFakeBinding(body, issued) : undefined }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { address, port } = server.address();
  return {
    baseUrl: `http://${address}:${port}`,
    messages: () => received.filter((r) => r.method === "POST" && r.path === "/v1/messages"),
    close: async () => { server.close(); server.closeAllConnections?.(); },
  };
}

// ---- one arm ----------------------------------------------------------------------------------------------------------

async function jRunArm(spec, relay) {
  if (!I_ENV.models[spec.model]) throw new Error(`model ${spec.model} is not among the provider's models (${Object.keys(I_ENV.models).join(", ")})`);
  iWriteSettings(spec.resident);
  const tag = `j-${spec.name}-${randomBytes(4).toString("hex")}`;
  const arm = { name: spec.name, tag, sessionId: `verify-j-${tag}`, api: relay.view(spec.name) };
  const sim = iSim(arm, { model: spec.model, systemPrompt: jSystemPrompt(tag) });
  const res = { spec, arm, calls: [], aborted: undefined, flagged: undefined, afterTeardown: undefined, records: [], ms: 0 };
  const startedAt = Date.now();
  relay.open(spec.name, { beta: !!spec.beta, cap: spec.planned + J_ARM_MARGIN });
  try {
    for (const step of J_SCRIPTS[spec.script]) {
      sim.messages.push(iUser(J_PROMPTS[step]));
      for (let k = 0; ; k++) {
        const call = { name: k ? `${step}.${k + 1}` : step, step, ...(await iCall(sim, { reasoning: spec.reasoning })) };
        res.calls.push(call);
        // The relay saw the refusal as stop_reason; the CLI's error text is the other way to see it.
        if (/safeguards flagged/i.test(call.error ?? "")) relay.flag({ arm: spec.name, request: /Request ID: (req_\w+)/.exec(call.error)?.[1] });
        if (relay.flagged) res.flagged = call;
        relay.check(spec.name);
        if (!call.outcome.startsWith("done:")) throw new JStop(`call ${call.name} ended ${call.outcome}${call.error ? `: ${call.error}` : ""}`);
        if (call.outcome !== "done:toolUse") break;
        if (k + 1 >= J_CALLS_PER_TURN) throw new JStop(`turn ${step} still asked for a tool after ${J_CALLS_PER_TURN} calls`);
        iRunTools(sim, call.message, { build: jToolResult });
      }
    }
  } catch (error) {
    if (!(error instanceof JStop)) throw error;
    res.aborted = error.message;
  } finally {
    const before = arm.api.messages().length;
    await I_ENV.dist.teardownAllResidentSessions();
    await W.waitQuiet(arm.api, J_GATE_QUIET_MS, 30000);
    res.afterTeardown = arm.api.messages().length - before;
    relay.close();
    res.records = arm.api.messages();
    res.ms = Date.now() - startedAt;
  }
  return res;
}

async function jGuard(spec, fn) {
  try {
    return await fn();
  } catch (error) {
    jcheck(`arm ${spec.name} ran to the end`, "fail", String(error?.stack ?? error).split("\n").slice(0, 4).join(" | "));
    try { await I_ENV.dist.teardownAllResidentSessions(); } catch { /* ignore */ }
    return undefined;
  }
}

// ---- instruments and verdicts -----------------------------------------------------------------------------------------

const jForwarded = (res) => res.records.filter((r) => r.forwarded);
const jThinkingResent = (body) => (body?.messages ?? []).filter((m) => m.role === "assistant" && Array.isArray(m.content)).reduce((n, m) => n + m.content.filter((b) => b.type === "thinking" || b.type === "redacted_thinking").length, 0);

// Wire order; the previous request is the one before in the arm. pos is the request's place in its CLI session.
function jReadRows(records) {
  const position = new Map();
  return records.map((r, i) => {
    const pos = position.get(r.sessionId) ?? 0;
    position.set(r.sessionId, pos + 1);
    const u = r.reply?.usage;
    const p = records[i - 1]?.reply?.usage;
    const base = p ? p.read + p.write : undefined;
    const ratio = u && base ? u.read / base : undefined;
    const deficit = u && base !== undefined ? base - u.read : undefined;
    const judged = pos >= 2;
    return { r, pos, ratio, deficit, judged, pass: judged ? ratio !== undefined && ratio >= INCREMENTAL_READ_RATIO && deficit <= J_READ_DEFICIT_MAX : undefined };
  });
}

// What keeps an arm's numbers from being evidence. layout: "one" (one CLI session for the whole arm), or undefined
// (flattened arms: one per call, judged by the leak instrument).
function jTrouble(res, layout) {
  const found = [];
  if (res.aborted) found.push(`stopped: ${res.aborted}`);
  const refused = res.records.filter((r) => r.refused);
  if (refused.length) found.push(`${refused.length} request(s) refused by the relay (${[...new Set(refused.map((r) => r.refused))].join("; ")})`);
  const fwd = jForwarded(res);
  const bad = fwd.filter((r) => r.status !== 200 || r.reply?.errorEvent);
  if (bad.length) found.push(`upstream answered ${bad.map((r) => `${r.status}${r.reply?.errorEvent ? `:${r.reply.errorEvent.type ?? r.reply.errorEvent.message ?? "error"}` : ""}`).join(",")}`);
  if (fwd.length === 0) found.push("no request was forwarded");
  if (fwd.some((r) => r.sessionId === undefined)) found.push("a request carries no session id in metadata.user_id");
  else if (layout === "one") {
    const sessions = [...new Set(res.calls.flatMap((c) => c.requests.filter((r) => r.forwarded).map((r) => r.sessionId)))];
    if (sessions.length !== 1) found.push(`expected one CLI session, saw ${sessions.length}`);
  }
  return found;
}

const jLayout = (spec) => (spec.resident === "on" ? "one" : undefined);

function jCheckReadBack(res, label) {
  const trouble = jTrouble(res, jLayout(res.spec));
  const rows = jReadRows(jForwarded(res));
  const judged = rows.filter((x) => x.judged);
  const misses = judged.filter((x) => !x.pass);
  const belowRatio = judged.filter((x) => !(x.ratio >= INCREMENTAL_READ_RATIO));
  const figures = rows.map((x) => `${x.r.reply?.usage?.read ?? "?"}/${x.r.reply?.usage?.write ?? "?"}${x.judged ? `=${x.ratio === undefined ? "?" : x.ratio.toFixed(3)}~${x.deficit ?? "?"}${x.pass ? "" : "!"}` : "*"}`).join(" ");
  let status;
  let why = "";
  if (trouble.length) { status = "inconclusive"; why = trouble.join("; "); }
  else if (judged.length < J_MIN_JUDGED) { status = "inconclusive"; why = `only ${judged.length} judged request(s), at least ${J_MIN_JUDGED} needed`; }
  else if (misses.length) status = "fail";
  else status = "pass";
  jcheck(label, status, `judged ${judged.length}, over the deficit ${misses.length}, below the ratio ${INCREMENTAL_READ_RATIO} ${belowRatio.length}; read/write per request (* not judged, =ratio to the previous read+write, ~deficit in tokens, ! over) ${figures}${why ? `; ${why}` : ""}`);
}

function jOnePerCallFacts(res) {
  const fwd = jForwarded(res);
  const per = res.calls.map((c) => c.perCall);
  return {
    fwd, per,
    extra: per.some((n) => n > 1) || fwd.length > res.calls.length || res.afterTeardown > 0,
    exact: per.every((n) => n === 1) && fwd.length === res.calls.length,
    detail: `requests per call ${per.join(",")} (${res.calls.map((c) => c.name).join(",")}); forwarded ${fwd.length} for ${res.calls.length} calls; after the teardown ${res.afterTeardown}`,
  };
}

// "One request per call" is a claim of absence. J has no positive control for it (see the header): a pass shows zero
// extra requests here, not that the predicate flags one.
function jCheckOnePerCall(res, label) {
  const trouble = jTrouble(res, jLayout(res.spec));
  const f = jOnePerCallFacts(res);
  let status;
  let why = "";
  if (f.extra) status = "fail";
  else if (trouble.length) { status = "inconclusive"; why = trouble.join("; "); }
  else if (!f.exact) status = "fail";
  else status = "pass";
  jcheck(label, status, `${f.detail}${why ? `; ${why}` : ""}`);
}

function jCheckBinding(res) {
  const trouble = jTrouble(res, jLayout(res.spec));
  const fwd = jForwarded(res);
  const resend = fwd.filter((r) => jThinkingResent(r.body) > 0);
  const missing = fwd.filter((r) => !Array.isArray(r.reply?.inputTransformations));
  const notInjected = fwd.filter((r) => !r.injectedBeta);
  const nonEmpty = resend.filter((r) => Array.isArray(r.reply?.inputTransformations) && r.reply.inputTransformations.length > 0);
  const rejected = resend.filter((r) => r.status === 400 && !r.refused && !r.upstreamError);
  const label = `AC4-15 beta: every request that resends a thinking block gets 200 and input_transformations [] (${J_BINDING_BETA} added by the relay)`;
  const detail = `requests ${fwd.length}, resending thinking ${resend.length} (blocks per request ${fwd.map((r) => jThinkingResent(r.body)).join(",")}); statuses ${resend.map((r) => r.status).join(",") || "-"}; input_transformations ${fwd.map((r) => JSON.stringify(r.reply?.inputTransformations ?? "absent")).join(" ")}; header added ${fwd.length - notInjected.length}/${fwd.length}`;
  let status;
  let why = "";
  if (nonEmpty.length || rejected.length) status = "fail";
  else if (trouble.length) { status = "inconclusive"; why = trouble.join("; "); }
  else if (notInjected.length) { status = "inconclusive"; why = "the relay did not add the header to every request"; }
  else if (missing.length) { status = "inconclusive"; why = `${missing.length} response(s) carry no input_transformations, so the check may not have run`; }
  else if (resend.length === 0) { status = "inconclusive"; why = "no request resent a thinking block"; }
  else status = iPass(resend.every((r) => r.status === 200));
  jcheck(label, status, `${detail}${why ? `; ${why}` : ""}`);
}

// The flattened arm (off-fixed, recorded only): I's leak instrument (session ids over every request of the arm) and
// the reads of each pi call's own request (the first request of its CLI session). From the second call on, each own
// request is compared with the previous call's own request (a leaked follow-up is not a pi call): the deficit is that
// request's read + write minus this read (on 2026-10-08 each was the trailing Environment message, 220 tokens; on
// 2026-10-07 it was the whole conversation). The Environment is listed as the CLI sends it: a trailing role:system
// message with cache_control, the CLI's only conversation-side breakpoint there.
function jFlatFacts(res) {
  const leak = iFlatLeakFacts(res);
  const fwd = jForwarded(res);
  const own = leak.owned.map((id) => fwd.find((r) => r.sessionId === id));
  const usages = own.map((r) => r?.reply?.usage);
  const deficits = usages.slice(1).map((u, i) => (u && usages[i] ? usages[i].read + usages[i].write - u.read : undefined));
  const ratios = usages.slice(1).map((u, i) => (u && usages[i] && usages[i].read + usages[i].write > 0 ? u.read / (usages[i].read + usages[i].write) : undefined));
  const placements = own.map((r) => { const e = W.environmentPlacement(r?.body); return e && !e.inSystem && e.role === "system" && e.last && e.cacheControl; });
  const fmt = `requests per call by CLI session ${leak.perSession.join(",")} (${res.calls.map((c) => c.name).join(",")}); tool_use calls ${leak.toolIdx.map((i) => res.calls[i]?.name).join(",") || "none"}; requests ${leak.total}, not owned by a call ${leak.unattributed}, one new session per call ${leak.allOwned}; carrying a tool_result ${leak.toolResultCalls.length}; read/write of each call's own request ${usages.map((u) => (u ? `${u.read}/${u.write}` : "?")).join(" ")}; deficit to the previous call's own request ${JSON.stringify(deficits)} (ratio ${ratios.map((x) => (x === undefined ? "?" : x.toFixed(3))).join(",")}); Environment a trailing system message with cache_control ${placements.map((x) => (x ? "y" : "n")).join("")}`;
  return { leak, fmt };
}

function jPrintArm(res) {
  const s = res.spec;
  const fwd = jForwarded(res);
  console.log(`  [${s.name}] ${s.label}: model ${s.model}, reasoning ${s.reasoning ?? "none (thinking disabled)"}, residentSession ${s.resident}${s.beta ? `, +${J_BINDING_BETA}` : ""}; calls ${res.calls.length}, forwarded ${fwd.length} (planned ${s.planned}), refused ${res.records.filter((r) => r.refused).length}, after the teardown ${res.afterTeardown}, ${Math.round(res.ms / 100) / 10} s${res.aborted ? `; STOPPED: ${res.aborted}` : ""}`);
  const rows = jReadRows(fwd);
  const sessions = [...new Set(rows.map((x) => x.r.sessionId))];
  const callOf = (r) => res.calls.find((c) => c.requests.includes(r))?.name ?? "late";
  for (const x of rows) {
    const r = x.r;
    const u = r.reply?.usage;
    const e = W.environmentPlacement(r.body);
    const env = e ? (e.inSystem ? "system" : `${e.messageIndex}:${e.role}:${e.shape}${e.last ? ":last" : ""}`) : "-";
    console.log(`    #${r.ledgerN} ${callOf(r)} s${sessions.indexOf(r.sessionId)}.${x.pos} ${r.status} ${r.reply?.stopReason ?? "-"} [${(r.reply?.blocks ?? []).join(",")}] input ${u?.input ?? "?"} read ${u?.read ?? "?"} write ${u?.write ?? "?"} (1h ${u?.write1h ?? "-"} / 5m ${u?.write5m ?? "-"}) cc ${W.cacheControlCount(r.body)} env ${env} ratio ${x.ratio === undefined ? "-" : x.ratio.toFixed(3)} deficit ${x.deficit ?? "-"} ${x.judged ? (x.pass ? "judged" : "judged:below") : "not-judged"} thinking-resent ${jThinkingResent(r.body)} input_transformations ${JSON.stringify(r.reply?.inputTransformations ?? "absent")}${r.injectedBeta ? " +beta" : ""}${r.requestId ? ` ${r.requestId}` : ""}`);
  }
  const refusedBy = new Map();
  for (const r of res.records.filter((x) => x.refused)) refusedBy.set(`${callOf(r)}: ${r.refused}`, (refusedBy.get(`${callOf(r)}: ${r.refused}`) ?? 0) + 1);
  for (const [what, n] of refusedBy) console.log(`    refused ${what}${n > 1 ? ` (x${n})` : ""}`);
}

async function testResidentBilled() {
  console.log(`\n===== J: resident session, prompt-cache read-back through a counting relay (${J_FAKE ? "FAKE: local upstream with a simulated cache, no API request" : "BILLED: real API requests on the Claude subscription"}) =====`);
  if (!J_FAKE && J_SIM_VARIABLES.some((name) => process.env[name] !== undefined)) {
    console.error(`[verify] ${J_SIM_VARIABLES.join(", ")} only bend the fake run; they need VERIFY_J_FAKE=1`);
    process.exit(2);
  }
  if (!Object.hasOwn(J_SIM_CACHES, J_SIM_CACHE)) {
    console.error(`[verify] VERIFY_J_SIM_CACHE must be one of ${Object.keys(J_SIM_CACHES).join(", ")}`);
    process.exit(2);
  }
  if (!Number.isInteger(J_SIM_SHORT_READ) || J_SIM_SHORT_READ < 0) {
    console.error("[verify] VERIFY_J_SIM_SHORT_READ must be a non-negative integer");
    process.exit(2);
  }
  if (J_SIM_SAFEGUARD !== undefined && !J_SIM_SAFEGUARD_STEPS.includes(J_SIM_SAFEGUARD)) {
    console.error(`[verify] VERIFY_J_SIM_SAFEGUARD must be one of ${J_SIM_SAFEGUARD_STEPS.join(" ")}`);
    process.exit(2);
  }
  if (!Number.isInteger(J_CAP) || J_CAP < 1 || J_CAP > J_HARD_CAP) {
    console.error(`[verify] VERIFY_J_CAP must be an integer from 1 to ${J_HARD_CAP}`);
    process.exit(2);
  }
  const names = J_ARMS.map((a) => a.name);
  const asked = (process.env.VERIFY_J_ARMS ?? "").split(",").map((a) => a.trim()).filter(Boolean);
  const unknownArms = asked.filter((a) => !names.includes(a));
  if (unknownArms.length) {
    console.error(`[verify] unknown VERIFY_J_ARMS name(s): ${unknownArms.join(", ")} (valid: ${names.join(" ")})`);
    process.exit(2);
  }
  const arms = J_ARMS.filter((a) => (asked.length ? asked.includes(a.name) : !J_OPT_IN_ARMS.has(a.name)));
  const ledgerPath = process.env.VERIFY_J_LEDGER ? resolvePath(process.env.VERIFY_J_LEDGER) : undefined;
  if (!iCheckDistFresh(jcheck)) return;
  await iSetup();
  let upstream;
  let relay;
  const results = {};
  try {
    delete process.env.PI_CLAUDE_AGENT_SDK_RESIDENT;
    process.env.CLAUDE_CODE_MAX_RETRIES = "0";
    if (!J_FAKE) {
      delete process.env.CLAUDE_CONFIG_DIR;
      delete process.env.ANTHROPIC_API_KEY;
    }
    if (!I_ENV.provider) await iLoadProvider();
    upstream = J_FAKE ? await jStartFakeUpstream() : { baseUrl: J_UPSTREAM };
    let ledger;
    try { ledger = jLedgerOpen(ledgerPath ?? (J_FAKE ? join(I_ENV.root, "j-ledger.json") : J_DEFAULT_LEDGER)); } catch (error) {
      jcheck("the relay's ledger can be read", "inconclusive", String(error?.message ?? error));
      return;
    }
    const ledgerStart = ledger.count;
    relay = await jStartRelay({ upstream: upstream.baseUrl, ledger, cap: J_CAP });
    process.env.ANTHROPIC_BASE_URL = relay.baseUrl;
    const planned = arms.reduce((n, a) => n + a.planned, 0);
    console.log(`  fixture ${I_ENV.root}; relay ${relay.baseUrl} -> ${upstream.baseUrl}${J_FAKE ? ` (fake cache model ${J_SIM_CACHE}${J_SIM_SHORT_READ ? `, reads ${J_SIM_SHORT_READ} short` : ""}${J_SIM_BREAK_READ ? ", break-read" : ""})` : ""}; ledger ${ledger.path}: ${ledgerStart} of cap ${J_CAP}; planned ${planned} (${arms.map((a) => `${a.name} ${a.planned}`).join(", ")}); claude.exe on the machine before: ${I_ENV.pidsBefore.length}`);
    if (J_CAP - ledgerStart < planned) {
      jcheck("the relay's ledger leaves room for the plan", "inconclusive", `the ledger counts ${ledgerStart}, the cap is ${J_CAP}, the plan needs ${planned}; nothing was sent; delete ${ledger.path} to reset the count`);
      return;
    }
    for (const spec of arms) {
      if (relay.killed || relay.flagged) {
        jcheck(`arm ${spec.name} ran`, "inconclusive", `skipped: ${relay.flagged ? "the API's safeguards stop" : `kill switch (${relay.killed})`}`);
        continue;
      }
      results[spec.name] = await jGuard(spec, () => jRunArm(spec, relay));
      if (relay.flagged) {
        // Once per run: the stop line, then what the relay saw and the error text of the flagged call.
        const call = results[spec.name]?.flagged;
        const request = relay.flagged.request ?? /Request ID: (req_\w+)/.exec(call?.error ?? "")?.[1] ?? "unknown";
        console.log(`  J stop: safeguards arm=${relay.flagged.arm ?? spec.name} call=${call?.name ?? results[spec.name]?.calls.at(-1)?.name ?? "unknown"} request=${request}`);
        console.log(`  J stop detail: stop_details seen by the relay ${JSON.stringify(relay.flagged.details ?? "none")}; the call's error text: ${(call?.error ?? "none").replace(/\s+/g, " ").trim()}`);
      }
    }
    console.log("  requests per arm (wire order; s<session>.<place in session>; read/write from message_start)");
    for (const spec of arms) if (results[spec.name]) jPrintArm(results[spec.name]);
    // An arm the safeguards stopped has no verdict: its numbers end at the refusal.
    for (const name of Object.keys(results)) {
      if (results[name]?.flagged) {
        jcheck(`arm ${name} ran to the end`, "inconclusive", `stopped by the API's safeguards (see the J stop line); forwarded ${jForwarded(results[name]).length} of ${results[name].spec.planned} planned`);
        results[name] = undefined;
      }
    }
    const { main, beta, c46 } = results;
    const fixed = results["off-fixed"];
    if (main) {
      jCheckReadBack(main, `AC4-15 main (5.5, thinking medium): every judged request leaves at most ${J_READ_DEFICIT_MAX} tokens of the previous request's read+write unread, and reads >= ${INCREMENTAL_READ_RATIO} x it (not judged: the first two requests of the CLI session)`);
      jCheckOnePerCall(main, "AC4-15 main: one relay-counted request per pi call, and none after the teardown");
      const resend = jForwarded(main).filter((r) => jThinkingResent(r.body) > 0);
      jcheck("main (no header): requests that resend a thinking block and their statuses (recorded only)", "info", `${resend.length} of ${jForwarded(main).length}; statuses ${resend.map((r) => r.status).join(",") || "-"}`);
    }
    if (beta) jCheckBinding(beta);
    if (c46) {
      jCheckReadBack(c46, `4.6 control (thinking disabled, resident): every judged request leaves at most ${J_READ_DEFICIT_MAX} tokens of the previous request's read+write unread, and reads >= ${INCREMENTAL_READ_RATIO} x it`);
      jCheckOnePerCall(c46, "4.6 control: one relay-counted request per pi call, and none after the teardown");
    }
    if (fixed) {
      const f = jFlatFacts(fixed);
      const trouble = jTrouble(fixed, undefined);
      jcheck("5.5 off with the shipped flattened ending (recorded only): requests the relay counted per pi call", "info", `${f.fmt}; forwarded ${jForwarded(fixed).length} for ${fixed.calls.length} calls; leaks ${f.leak.perSession.reduce((n, x) => n + Math.max(0, x - 1), 0)}${trouble.length ? `; ${trouble.join("; ")}` : ""}`);
    }
    const all = relay.records;
    const forwarded = all.filter((r) => r.forwarded);
    const refused = all.filter((r) => r.refused);
    const stray = refused.filter((r) => r.arm === undefined && r.method === "POST" && r.path === "/v1/messages");
    jcheck("the relay (recorded)", "info", `forwarded ${forwarded.length}; ledger ${ledgerStart} -> ${ledger.count} of cap ${J_CAP}; refused ${refused.length} (${[...new Set(refused.map((r) => r.refused))].join("; ") || "none"}); /v1/messages with no arm running ${stray.length}; first-request canary ${relay.canary ?? "not reached"}; kill switch ${relay.killed ? "fired" : "not fired"}`);
    if (J_FAKE) {
      const got = upstream.messages().length;
      jcheck("fake: the upstream received exactly what the relay forwarded, and no more than the cap allowed", iPass(got === forwarded.length && ledgerStart + got <= J_CAP), `upstream ${got}; relay forwarded ${forwarded.length}; ledger before ${ledgerStart}, cap ${J_CAP}`);
    }
    await W.sleep(1000);
    const leftover = W.claudeChildrenOf(process.pid);
    jcheck("no claude.exe started by this run is left", iPass(leftover.length === 0), `children of this process ${JSON.stringify(leftover)}; claude.exe on the machine before ${I_ENV.pidsBefore.length}, after ${W.listClaudeProcesses().length}`);
    const stats = iStatsLines();
    console.log(`  resident event log: ${stats.length} lines; events ${JSON.stringify(Object.fromEntries([...new Set(stats.map((l) => l.event))].map((e) => [e, stats.filter((l) => l.event === e).length])))}`);
  } finally {
    await relay?.shutdown();
    await upstream?.close?.();
    iTeardownEnv();
    const failed = jChecks.filter((c) => c.status === "fail").length;
    const inconclusive = jChecks.filter((c) => c.status === "inconclusive").length;
    const info = jChecks.filter((c) => c.status === "info").length;
    console.log(`  J summary: ${jChecks.length} checks, ${jChecks.length - failed - inconclusive - info} passed, ${failed} failed, ${inconclusive} inconclusive, ${info} recorded only${J_FAKE ? " (fake upstream; no API request was made)" : ""}`);
  }
}

const SECTIONS = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J"];
const OPT_IN_SECTIONS = new Set(["H", "I", "J"]);
const selected = new Set(process.argv.slice(2).map((s) => s.toUpperCase()));
const unknown = [...selected].filter((s) => !SECTIONS.includes(s));
if (unknown.length) {
  console.error(`[verify] unknown section(s): ${unknown.join(", ")} (valid: ${SECTIONS.join(" ")})`);
  process.exit(2);
}
const runSection = (id) => (selected.size === 0 ? !OPT_IN_SECTIONS.has(id) : selected.has(id));

if (runSection("A")) await testToolExposure();
if (runSection("B")) await testWireSystemPrompt();
let supportedModelInfos;
if (runSection("C")) supportedModelInfos = await testSupportedModels();
if (runSection("D")) await testThinkingWire();
if (runSection("E")) await testAppliedThinkingScenarios();
if (runSection("F")) await testCliFillInAndLocked(supportedModelInfos, 8808);
if (runSection("G")) await testPromptCacheWire();
if (runSection("H")) await testPromptCacheBilled();
if (runSection("I")) await testResidentWire();
if (runSection("J")) await testResidentBilled();
console.log("\n===== DONE =====");
