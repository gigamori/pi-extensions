// pi extension: tools-yaml-dispatcher
//
// Reads a tools.yaml file (resolution order: <cwd>/<configDirName>/tools.yaml,
// then <agentDir>/tools.yaml) and registers each entry as a pi tool. On tool
// invocation, spawns entry.command in a shell, pipes JSON-encoded params to
// stdin, captures stdout, and returns the (possibly tail-truncated) text as
// the tool result. Non-zero exit, spawn errors, and aborts are signaled by
// throwing so pi marks the result with isError.
//
// cwd resolution: the factory resolves against `opts.cwd` when a host supplies
// one (pi-studio threads its session cwd = primary workspace root), else
// `process.cwd()`. The bare default export keeps `process.cwd()` for pi CLI
// compatibility. `<cwd>/<configDirName>/tools.yaml` is PROJECT scope
// (workspace-controlled); `<agentDir>/tools.yaml` is GLOBAL scope (user). Both
// scopes load.

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  CONFIG_DIR_NAME,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  formatSize,
  getAgentDir,
  truncateTail,
} from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { parse as parseYaml } from "yaml";
import {
  resolveToolsYamlPath,
  type ToolsYamlDispatcherOptions,
} from "./resolve.ts";

export {
  resolveToolsYamlPath,
  type ToolsYamlDispatcherOptions,
  type ToolsYamlScope,
} from "./resolve.ts";

interface ToolsYamlEntry {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  command: string;
  enabled?: boolean;
}

const SIGTERM_GRACE_MS = 2000;
const LOG_PREFIX = "[tools-yaml-dispatcher]";

function loadEntries(yamlPath: string): ToolsYamlEntry[] {
  const raw = fs.readFileSync(yamlPath, "utf-8");
  const parsed = parseYaml(raw);
  if (!Array.isArray(parsed)) {
    throw new Error(`tools.yaml at ${yamlPath} must be a top-level array`);
  }
  const entries: ToolsYamlEntry[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    const e = item as Partial<ToolsYamlEntry>;
    if (typeof e.name !== "string" || !e.name) {
      console.warn(`${LOG_PREFIX} skipping entry with missing 'name'`);
      continue;
    }
    if (typeof e.command !== "string" || !e.command) {
      console.warn(`${LOG_PREFIX} skipping entry '${e.name}' with missing 'command'`);
      continue;
    }
    entries.push({
      name: e.name,
      description: typeof e.description === "string" ? e.description : "",
      input_schema:
        (e.input_schema as Record<string, unknown>) ?? {
          type: "object",
          properties: {},
        },
      command: e.command,
      enabled: e.enabled !== false,
    });
  }
  return entries;
}

interface ChildResult {
  stdout: string;
  stderr: string;
  code: number;
}

function runChildProcess(
  command: string,
  inputJson: string,
  signal: AbortSignal | undefined,
): Promise<ChildResult> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("aborted"));
      return;
    }
    const child = spawn(command, [], { shell: true });
    let stdout = "";
    let stderr = "";
    let killTimer: NodeJS.Timeout | null = null;
    let aborted = false;
    let settled = false;

    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      if (signal) signal.removeEventListener("abort", onAbort);
      fn();
    };

    const onAbort = (): void => {
      aborted = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // already exited
      }
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // already exited
        }
      }, SIGTERM_GRACE_MS);
    };

    child.stdout.on("data", (b: Buffer) => {
      stdout += b.toString("utf-8");
    });
    child.stderr.on("data", (b: Buffer) => {
      stderr += b.toString("utf-8");
    });
    child.on("error", (err) => {
      settle(() => reject(new Error(`spawn failed: ${err.message}`)));
    });
    child.on("close", (code) => {
      settle(() => {
        if (aborted) {
          reject(new Error("aborted"));
          return;
        }
        resolve({ stdout, stderr, code: code ?? 0 });
      });
    });

    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    child.stdin.write(inputJson, "utf-8", (err) => {
      if (err) {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        settle(() => reject(new Error(`stdin write failed: ${err.message}`)));
        return;
      }
      child.stdin.end();
    });
  });
}

function maybeTruncateAndAttachTempFile(stdout: string): string {
  const t = truncateTail(stdout, {
    maxBytes: DEFAULT_MAX_BYTES,
    maxLines: DEFAULT_MAX_LINES,
  });
  if (!t.truncated) return t.content;
  const tempPath = path.join(
    os.tmpdir(),
    `pi-tools-yaml-${process.pid}-${Date.now()}.txt`,
  );
  try {
    fs.writeFileSync(tempPath, stdout, "utf-8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return (
      t.content +
      `\n\n[Output truncated: ${t.outputLines} of ${t.totalLines} lines ` +
      `(${formatSize(t.outputBytes)} of ${formatSize(t.totalBytes)}). ` +
      `Failed to save full output: ${msg}]`
    );
  }
  return (
    t.content +
    `\n\n[Output truncated: ${t.outputLines} of ${t.totalLines} lines ` +
    `(${formatSize(t.outputBytes)} of ${formatSize(t.totalBytes)}). ` +
    `Full output saved to: ${tempPath}]`
  );
}

function loadAndRegister(pi: ExtensionAPI, opts: ToolsYamlDispatcherOptions | undefined): void {
  const cwd = opts?.cwd ?? process.cwd();
  const agentDir = getAgentDir();
  const { yamlPath, scope } = resolveToolsYamlPath(cwd, agentDir, CONFIG_DIR_NAME, opts?.trustProjectScope ?? true);
  if (!yamlPath) {
    console.warn(
      `${LOG_PREFIX} no tools.yaml found at ${path.join(cwd, CONFIG_DIR_NAME, "tools.yaml")} or ${path.join(agentDir, "tools.yaml")}; registering 0 tools`,
    );
    return;
  }

  let entries: ToolsYamlEntry[];
  try {
    entries = loadEntries(yamlPath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`${LOG_PREFIX} failed to load ${yamlPath}: ${msg}`);
    return;
  }

  let registered = 0;
  for (const entry of entries) {
    if (entry.enabled === false) continue;
    registered++;
    pi.registerTool({
      name: entry.name,
      label: entry.name,
      description: entry.description,
      parameters: Type.Unsafe<unknown>(entry.input_schema),
      async execute(_toolCallId, params, signal) {
        const inputJson = JSON.stringify(params ?? {});
        const { stdout, stderr, code } = await runChildProcess(
          entry.command,
          inputJson,
          signal,
        );
        if (code !== 0) {
          throw new Error(
            `tool '${entry.name}' exited with code ${code}\n` +
              `--- stderr ---\n${stderr}\n--- stdout ---\n${stdout}`,
          );
        }
        const text = maybeTruncateAndAttachTempFile(stdout);
        return {
          content: [{ type: "text", text }],
          details: { command: entry.command, exitCode: code },
        };
      },
    });
  }

  console.info(
    `${LOG_PREFIX} registered ${registered} of ${entries.length} tools from ${yamlPath} (scope: ${scope})`,
  );
}

/**
 * Host-facing factory. pi-studio passes `{ cwd: sessionCwd }` so the dispatcher
 * resolves against the primary workspace root. Mirrors the `createXxx` factory
 * convention used by llm-wiki (`createLlmWiki`) and skill-fork
 * (`createSkillForkExtension`).
 */
export function createToolsYamlDispatcherExtension(
  opts?: ToolsYamlDispatcherOptions,
): (pi: ExtensionAPI) => void {
  return (pi: ExtensionAPI): void => loadAndRegister(pi, opts);
}

// Bare default export: pi CLI compatibility. Resolves against process.cwd()
// (behavior unchanged from before the factory split).
export default function (pi: ExtensionAPI): void {
  loadAndRegister(pi, undefined);
}
