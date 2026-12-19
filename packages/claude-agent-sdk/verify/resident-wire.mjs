// Helpers of verify/pi-native-verify.mjs section I (resident-session wire, free). Plain JS so node can
// load them without a TypeScript step. Nothing here imports index.ts or dist: the section imports dist.
//
// What lives here: a scripted fake Anthropic server on 127.0.0.1 (SSE replies chosen by a callback),
// the u9 prefix-match proxy for the server-side prompt cache (tools -> system -> messages as one list
// of positions, cache_control ignored), where the 5.5 "Environment" block sits, the session id the CLI
// puts in metadata.user_id, and which claude processes a given parent started. Pure functions are
// exercised by the section's own control arms before they are trusted.

import http from "http";
import { spawnSync } from "child_process";
import { existsSync, readdirSync, statSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- scripted fake server ------------------------------------------------------------------

const sseEvent = (name, data) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;

// A reply is { blocks, stopReason, usage, model }. A block is { type: "text", text } or
// { type: "tool_use", id, name, input }. Returns the list of SSE chunks (one string per event) so a
// caller can pace them.
export function sseChunks({ model, blocks, stopReason, usage, id }) {
  const u = { input: 1000, read: 0, write: 0, ...usage };
  const chunks = [
    sseEvent("message_start", {
      type: "message_start",
      message: {
        id: id ?? "msg_fake", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null,
        usage: { input_tokens: u.input, cache_creation_input_tokens: u.write, cache_read_input_tokens: u.read, output_tokens: 1 },
      },
    }),
  ];
  blocks.forEach((block, index) => {
    if (block.type === "text") {
      chunks.push(sseEvent("content_block_start", { type: "content_block_start", index, content_block: { type: "text", text: "" } }));
      const pieces = block.pieces ?? [block.text];
      for (const piece of pieces) chunks.push(sseEvent("content_block_delta", { type: "content_block_delta", index, delta: { type: "text_delta", text: piece } }));
    } else {
      chunks.push(sseEvent("content_block_start", { type: "content_block_start", index, content_block: { type: "tool_use", id: block.id, name: block.name, input: {} } }));
      const json = JSON.stringify(block.input ?? {});
      const mid = Math.max(1, Math.floor(json.length / 2));
      for (const piece of [json.slice(0, mid), json.slice(mid)]) {
        chunks.push(sseEvent("content_block_delta", { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: piece } }));
      }
    }
    chunks.push(sseEvent("content_block_stop", { type: "content_block_stop", index }));
  });
  chunks.push(sseEvent("message_delta", { type: "message_delta", delta: { stop_reason: stopReason ?? "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } }));
  chunks.push(sseEvent("message_stop", { type: "message_stop" }));
  return chunks;
}

// onRequest({ n, body, path }) -> reply:
//   { blocks, stopReason?, usage?, model?, chunkDelayMs?, firstDelayMs? }   200 SSE
//   { status, json, headers? }                                              an HTTP error
// The server records every request (method, path, parsed body, arrival time, whether the client left
// before the reply ended). Only an exact "/v1/messages" POST goes to onRequest; count_tokens answers a
// fixed number and anything else 404s.
export async function startScriptedApi(onRequest, { logEvery, maxMessages = 300 } = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const path = (req.url ?? "").split("?")[0];
      let body = null;
      const raw = Buffer.concat(chunks).toString("utf-8");
      try { body = raw ? JSON.parse(raw) : null; } catch { /* keep null */ }
      const record = { n: requests.length, t: Date.now(), method: req.method, path, body, rawLength: raw.length, clientLeft: false, replyEndedAt: undefined };
      requests.push(record);
      res.on("close", () => { if (!res.writableFinished) record.clientLeft = true; });
      if (req.method === "POST" && path === "/v1/messages/count_tokens") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ input_tokens: 1234 }));
        return;
      }
      if (!(req.method === "POST" && path === "/v1/messages")) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: "fake server: not handled" } }));
        return;
      }
      const messageIndex = requests.filter((r) => r.path === "/v1/messages").length - 1;
      record.messageIndex = messageIndex;
      let reply;
      if (messageIndex >= maxMessages) reply = { status: 500, json: { type: "error", error: { type: "api_error", message: `fake server: more than ${maxMessages} requests, the script is looping` } } };
      else try { reply = await onRequest({ n: messageIndex, body, record }); } catch (error) { reply = { status: 500, json: { type: "error", error: { type: "api_error", message: `fake server script threw: ${String(error?.message ?? error)}` } } }; }
      record.reply = reply?.status ? { status: reply.status } : { blocks: (reply?.blocks ?? []).map((b) => b.type), stopReason: reply?.stopReason ?? "end_turn" };
      if (logEvery) logEvery(record);
      if (reply?.status) {
        res.writeHead(reply.status, { "content-type": "application/json", ...(reply.headers ?? {}) });
        res.end(JSON.stringify(reply.json ?? { type: "error", error: { type: "api_error", message: "fake" } }));
        record.replyEndedAt = Date.now();
        return;
      }
      if (reply?.firstDelayMs) await sleep(reply.firstDelayMs);
      res.writeHead(200, { "content-type": "text/event-stream" });
      const events = sseChunks({ model: reply.model ?? body?.model ?? "unknown", blocks: reply.blocks, stopReason: reply.stopReason, usage: reply.usage, id: `msg_fake_${String(messageIndex).padStart(4, "0")}` });
      for (const chunk of events) {
        if (res.destroyed || record.clientLeft) break;
        res.write(chunk);
        if (reply.chunkDelayMs) await sleep(reply.chunkDelayMs);
      }
      if (!record.clientLeft) res.end();
      record.replyEndedAt = Date.now();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { address, port } = server.address();
  const baseUrl = `http://${address}:${port}`;
  if (!baseUrl.startsWith("http://127.0.0.1:")) throw new Error(`fake server is not on 127.0.0.1: ${baseUrl}`);
  const messages = () => requests.filter((r) => r.method === "POST" && r.path === "/v1/messages");
  return {
    baseUrl,
    requests,
    messages,
    countTokens: () => requests.filter((r) => r.path === "/v1/messages/count_tokens").length,
    close: async () => { server.close(); server.closeAllConnections?.(); },
  };
}

// Waits until no new /v1/messages request arrives for quietMs (or maxMs passes). Returns the total.
export async function waitQuiet(api, quietMs = 1500, maxMs = 20000) {
  const start = Date.now();
  let seen = api.messages().length;
  let last = Date.now();
  while (Date.now() - start < maxMs) {
    await sleep(100);
    const now = api.messages().length;
    if (now !== seen) { seen = now; last = Date.now(); }
    if (Date.now() - last >= quietMs) break;
  }
  return api.messages().length;
}

// ---- request body analysis -----------------------------------------------------------------

function sortKeys(value) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(sortKeys);
  const out = {};
  for (const key of Object.keys(value).sort()) out[key] = sortKeys(value[key]);
  return out;
}
export const canon = (value) => JSON.stringify(sortKeys(value));

function stripCacheControl(value) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(stripCacheControl);
  const out = {};
  for (const [key, child] of Object.entries(value)) if (key !== "cache_control") out[key] = stripCacheControl(child);
  return out;
}

function hasCacheControl(value) {
  if (value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(hasCacheControl);
  if (value.cache_control) return true;
  return Object.values(value).some(hasCacheControl);
}

export function cacheControlCount(body) {
  let count = 0;
  const walk = (value) => {
    if (value === null || typeof value !== "object") return;
    if (Array.isArray(value)) { value.forEach(walk); return; }
    if (value.cache_control) count += 1;
    for (const [key, child] of Object.entries(value)) if (key !== "cache_control") walk(child);
  };
  for (const key of ["tools", "system", "messages"]) walk(body?.[key]);
  return count;
}

// The order the API reads a request in, as a list of positions. A message's first block carries the
// role and whether the content was a string or an array, so "one block in an array" and "a string"
// are different positions (u9).
export function flattenBody(body) {
  const items = [];
  (body?.tools ?? []).forEach((tool, i) => items.push({ where: `tools[${i}]`, key: canon(stripCacheControl(tool)), bp: hasCacheControl(tool) }));
  const system = body?.system;
  if (typeof system === "string") items.push({ where: "system[str]", key: canon({ str: system }), bp: false });
  else (system ?? []).forEach((block, i) => items.push({ where: `system[${i}]`, key: canon(stripCacheControl(block)), bp: hasCacheControl(block) }));
  (body?.messages ?? []).forEach((message, mi) => {
    if (typeof message.content === "string") {
      items.push({ where: `m${mi}.${message.role}[str]`, key: canon({ role: message.role, str: message.content }), bp: false });
    } else {
      (message.content ?? []).forEach((block, bi) => {
        const head = bi === 0 ? { role: message.role, arr: true } : {};
        items.push({ where: `m${mi}.${message.role}[${bi}]`, key: canon({ ...head, b: stripCacheControl(block) }), bp: hasCacheControl(block) });
      });
    }
  });
  return items;
}

// How much of the previous request's cache breakpoints the next request still shares as a prefix.
//   full    the last breakpoint of prev lies inside the shared prefix
//   partial a breakpoint of prev lies inside it, but not the last one
//   none    no breakpoint of prev lies inside it
// deepestWhere names the deepest shared breakpoint (system[2], m4.user[0], ...).
export function prefixMatch(prevBody, nextBody) {
  const a = flattenBody(prevBody);
  const b = flattenBody(nextBody);
  let matched = 0;
  while (matched < a.length && matched < b.length && a[matched].key === b[matched].key) matched += 1;
  const breakpoints = a.map((item, i) => (item.bp ? i : -1)).filter((i) => i >= 0);
  const inside = breakpoints.filter((i) => i < matched);
  const last = breakpoints.at(-1);
  const deepest = inside.at(-1);
  const status = last !== undefined && inside.includes(last) ? "full" : inside.length ? "partial" : "none";
  return { matched, prevLength: a.length, nextLength: b.length, status, deepestWhere: deepest === undefined ? undefined : a[deepest].where, firstDiff: matched < Math.min(a.length, b.length) ? { prev: a[matched].where, next: b[matched].where } : undefined };
}

export const isSystemSection = (where) => where !== undefined && (where.startsWith("system") || where.startsWith("tools"));

const ENVIRONMENT_MARK = "# Environment\nYou have been invoked";
const blockText = (block) => (typeof block === "string" ? block : typeof block?.text === "string" ? block.text : "");

// Where the "# Environment" text sits in a request: which message (index, role, last or not), as a
// block array or a string, and whether it carries cache_control. undefined when it is not in a
// message (it may then be in system, which is reported as { inSystem: true }).
export function environmentPlacement(body) {
  const messages = body?.messages ?? [];
  for (const [mi, message] of messages.entries()) {
    if (typeof message.content === "string") {
      if (message.content.includes(ENVIRONMENT_MARK)) return { messageIndex: mi, role: message.role, shape: "string", last: mi === messages.length - 1, cacheControl: false };
    } else {
      for (const [bi, block] of (message.content ?? []).entries()) {
        if (blockText(block).includes(ENVIRONMENT_MARK)) return { messageIndex: mi, role: message.role, shape: "block", blockIndex: bi, last: mi === messages.length - 1, cacheControl: !!block.cache_control };
      }
    }
  }
  const system = body?.system;
  const inSystem = typeof system === "string" ? system.includes(ENVIRONMENT_MARK) : (system ?? []).some((b) => blockText(b).includes(ENVIRONMENT_MARK));
  return inSystem ? { inSystem: true } : undefined;
}

// The id of the CLI session behind a request. metadata.user_id is a JSON string in recent CLIs;
// an older plain-string form is matched by pattern.
export function sessionIdOf(body) {
  const raw = body?.metadata?.user_id;
  if (typeof raw !== "string") return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.session_id === "string") return parsed.session_id;
  } catch { /* fall through */ }
  const match = /session[_-]?id["':= _]+([0-9a-fA-F-]{8,})/.exec(raw) ?? /_session_([0-9a-fA-F-]{8,})/.exec(raw);
  return match?.[1];
}

export function textOf(content) {
  if (typeof content === "string") return content;
  return (content ?? []).map((b) => (b.type === "text" ? b.text : b.type === "tool_result" ? textOf(b.content) : `<${b.type}>`)).join("");
}

// tool_result blocks of every user message of a request, in order: [{ id, isError, content }]
export function lastToolResults(body) {
  const messages = body?.messages ?? [];
  const out = [];
  for (const message of messages) {
    if (message.role !== "user" || typeof message.content === "string") continue;
    for (const block of message.content ?? []) if (block.type === "tool_result") out.push({ id: block.tool_use_id, isError: block.is_error === true, content: block.content });
  }
  return out;
}

export function allText(body) {
  return JSON.stringify(body?.messages ?? []);
}

// ---- processes -----------------------------------------------------------------------------

// Every claude process on the machine as { pid, ppid }, by one PowerShell call (win32) or ps (posix).
// Attribution is by parent pid: other claude.exe belong to other tools and are not ours to count.
export function listClaudeProcesses() {
  if (process.platform === "win32") {
    const run = spawnSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process -Filter \"Name='claude.exe'\" | Select-Object ProcessId,ParentProcessId | ConvertTo-Json -Compress"],
      { encoding: "utf-8", windowsHide: true, timeout: 20000 },
    );
    if (run.status !== 0) throw new Error(`process listing failed: ${run.stderr}`);
    const text = (run.stdout ?? "").trim();
    if (!text) return [];
    const parsed = JSON.parse(text);
    return (Array.isArray(parsed) ? parsed : [parsed]).map((p) => ({ pid: p.ProcessId, ppid: p.ParentProcessId }));
  }
  const run = spawnSync("ps", ["-A", "-o", "pid=,ppid=,comm="], { encoding: "utf-8", timeout: 20000 });
  if (run.status !== 0) throw new Error(`process listing failed: ${run.stderr}`);
  return run.stdout.split("\n").map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)).filter((m) => m && /(^|\/)claude$/.test(m[3].trim())).map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]) }));
}

export const claudeChildrenOf = (ppid) => listClaudeProcesses().filter((p) => p.ppid === ppid).map((p) => p.pid).sort((a, b) => a - b);

export function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === "EPERM"; }
}

// Waits until pid is gone; returns the elapsed ms, or undefined when it is still alive at maxMs.
export async function waitGone(pid, maxMs = 10000, stepMs = 100) {
  const start = Date.now();
  while (Date.now() - start <= maxMs) {
    if (!pidAlive(pid)) return Date.now() - start;
    await sleep(stepMs);
  }
  return undefined;
}

export const claudeResumeDirs = () => {
  try { return readdirSync(tmpdir()).filter((name) => name.startsWith("claude-resume-")); } catch { return []; }
};

// Every file under a directory as path -> "size:mtimeMs"; "dir" for directories.
export function snapshotTree(root) {
  const entries = new Map();
  const walk = (dir) => {
    let list;
    try { list = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of list) {
      const p = join(dir, e.name);
      if (e.isDirectory()) { entries.set(p, "dir"); walk(p); }
      else if (e.isFile()) { const s = statSync(p); entries.set(p, `${s.size}:${s.mtimeMs}`); }
    }
  };
  if (existsSync(root)) walk(root);
  return entries;
}

export const newEntries = (before, after) => [...after].filter(([p, sig]) => before.get(p) !== sig).map(([p]) => p);
