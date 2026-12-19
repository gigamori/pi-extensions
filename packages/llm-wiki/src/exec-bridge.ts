/**
 * exec-bridge: subprocess boundary to the Python common layer (bin/llmwiki).
 *
 * Single point where the TS pi extension calls `uv run --script <baseDir>/bin/llmwiki`
 * via node:child_process (execLlmwiki spawns `uv`); the createExecBridge factory
 * wraps that same executor with loud-once failure semantics.
 *
 * Design refs:
 *   §前提事実 fact 5 — subprocess choice (pi.exec / child_process both acceptable)
 *   §cc-individual→pi 写像表 exec-bridge row — baseDir封じ込め原則
 *   §確定決定 DEC-E(a) — resolver is called via subprocess every turn
 *   §activation 設計 F4 — loud-once failure semantics for createExecBridge factory
 */

import { spawn } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// ---------------------------------------------------------------------------
// baseDir resolution (T-layer封じ込め, DEC-E(a), §cc-individual→pi写像表)
// ---------------------------------------------------------------------------

/**
 * Resolve the package root directory from this module's URL.
 * `src/exec-bridge.ts` compiles to `dist/exec-bridge.js`, so dirname twice
 * gives the package root that contains `bin/llmwiki`.
 */
export function resolveBaseDir(): string {
	const thisFile = fileURLToPath(import.meta.url);
	// dist/exec-bridge.js → dist/ → <packageRoot>/
	return dirname(dirname(thisFile));
}

/**
 * Convert an MSYS / Git Bash absolute path (`/c/foo/bar`) to a native Windows
 * path (`C:/foo/bar`). We spawn `uv` with `shell: false`, so unlike a Git Bash
 * shell there is NO MSYS path munging — a `/c/...` argument would reach native
 * Python verbatim and `pathlib` resolves it against the current drive root
 * (`/c/foo` → `C:\c\foo`, a mangled path). Normalize path ARGUMENTS at the
 * boundary before they cross into the CLI. Non-MSYS paths and non-win32
 * platforms pass through unchanged; forward slashes are left as-is (Windows
 * `pathlib` accepts them).
 */
export function toNativePath(p: string): string {
	if (process.platform === "win32") {
		const m = /^\/([A-Za-z])\//.exec(p);
		if (m) return `${m[1].toUpperCase()}:/${p.slice(3)}`;
	}
	return p;
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface ExecResult {
	stdout: string;
	stderr: string;
	exitCode: number;
}

export class ExecBridgeError extends Error {
	constructor(
		message: string,
		public readonly cause?: unknown,
	) {
		super(message);
		this.name = "ExecBridgeError";
	}
}

/**
 * Default subprocess timeout (F5, theme5 (f)). Matches taskflow v2's
 * `timeout_ms: 15000` (default-config.yaml). The manifest default
 * `pi.llmWiki.execTimeoutMs` MUST stay in sync with this constant (T6 一致原則).
 */
export const DEFAULT_EXEC_TIMEOUT_MS = 15000;

/**
 * Validate a caller-supplied timeout. A non-finite or non-positive value (a
 * fail-open manifest hole) is clamped back to the default rather than trusted.
 */
export function resolveExecTimeout(v: number | undefined): number {
	return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : DEFAULT_EXEC_TIMEOUT_MS;
}

// ---------------------------------------------------------------------------
// Core executor
// ---------------------------------------------------------------------------

/**
 * Call `uv run --script <baseDir>/bin/llmwiki <verb> [...args]` via
 * node:child_process.spawn.
 *
 * Exit codes (cli.py exit-code contract, theme1 i:39):
 *   0 = success → returns ExecResult
 *   2 = verb-specific SENTINEL (state notice, NOT a failure): NO-WIKI / NO-MARKER
 *       / NOT-A-WIKI / REFUSED → returns ExecResult so callers consume it as data
 *   other non-zero → throws ExecBridgeError. In particular 64 (EX_USAGE) is a
 *       usage / protocol error (bad args, unknown verb, contract drift from an
 *       upstream re-copy); routing it through the reject path means such a drift
 *       surfaces via F4 loud-once instead of masquerading as a NO-WIKI sentinel.
 *       The error message carries stdout first, then stderr: a REJECTED write
 *       gate prints `REJECTED <gate> <reason>` on stdout and exits 1 with a
 *       traceback on stderr, so a stderr-only message would lose the gate.
 *
 * @param verb  CLI verb (e.g. "resolve-root", "toggle")
 * @param args  Additional CLI arguments
 * @param opts  Optional stdin string and working directory
 */
export async function execLlmwiki(
	verb: string,
	args: string[],
	opts?: { stdin?: string; cwd?: string; timeoutMs?: number },
): Promise<ExecResult> {
	const baseDir = resolveBaseDir();
	const binPath = `${baseDir}/bin/llmwiki`;
	const spawnArgs = ["run", "--script", binPath, verb, ...args];
	const timeoutMs = resolveExecTimeout(opts?.timeoutMs);

	return new Promise<ExecResult>((resolve, reject) => {
		let proc: ReturnType<typeof spawn>;
		try {
			proc = spawn("uv", spawnArgs, {
				cwd: opts?.cwd,
				shell: false,
				stdio: ["pipe", "pipe", "pipe"],
				// Force UTF-8 stdio on Windows where the default locale (cp932) would
				// corrupt Japanese text piped through llmwiki CLI verbs (S1 fix, DEC-E).
				env: { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" },
			});
		} catch (err) {
			reject(new ExecBridgeError(`Failed to spawn uv: ${err instanceof Error ? err.message : String(err)}`, err));
			return;
		}

		let stdout = "";
		let stderr = "";

		// Timeout guard (F5, theme5 (f)): a hung subprocess would block
		// before_agent_start indefinitely. Kill on timeout and reject so the reject
		// path (F4 loud-once for the createExecBridge caller) surfaces it.
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			// Reject IMMEDIATELY here, not from the 'close' handler: on Windows
			// killing `uv` does not kill the Python child it spawned, and a hung
			// child that keeps the inherited stdio pipes open delays 'close'
			// indefinitely — exactly the blocked-turn scenario this timeout exists
			// to end. Later settle attempts from 'close'/'error' are no-ops
			// (the promise is already settled).
			reject(new ExecBridgeError(`llmwiki ${verb} timed out after ${timeoutMs}ms`));
			try {
				proc.kill();
			} catch {
				// process may have already exited between the timer firing and kill()
			}
		}, timeoutMs);

		proc.stdout?.on("data", (chunk: Buffer) => {
			stdout += chunk.toString();
		});
		proc.stderr?.on("data", (chunk: Buffer) => {
			stderr += chunk.toString();
		});

		if (opts?.stdin !== undefined) {
			proc.stdin?.write(opts.stdin);
			proc.stdin?.end();
		} else {
			proc.stdin?.end();
		}

		proc.on("error", (err) => {
			clearTimeout(timer);
			reject(new ExecBridgeError(`uv process error (verb=${verb}): ${err.message}`, err));
		});

		proc.on("close", (code) => {
			clearTimeout(timer);
			if (timedOut) {
				// Already rejected at timer fire; nothing left to settle.
				return;
			}
			const exitCode = code ?? 1;
			if (exitCode === 0 || exitCode === 2) {
				resolve({ stdout, stderr, exitCode });
			} else {
				const detail = [stdout.trim(), stderr.trim()].filter((part) => part !== "").join("\n");
				reject(new ExecBridgeError(`llmwiki ${verb} exited with code ${exitCode}: ${detail}`));
			}
		});
	});
}

// ---------------------------------------------------------------------------
// Convenience wrappers
// ---------------------------------------------------------------------------

/**
 * Run `resolve-root [--sid <sid>]` and return `{ root, scope }` or null
 * (null = NO-WIKI or error). Output format: one value per line — root on line
 * 1, scope on line 2 (cli.py _resolve_root). This replaced a single
 * `"<root>\t<scope>"` line on 2026-08-07; the tab form is gone, so a stdout
 * carrying only one line is a protocol violation, not a legacy shape to
 * tolerate. Passing `sid` threads the session id to the resolver's
 * pj scope so concurrent sessions on different projects resolve their OWN wiki
 * (theme1 i:63); omitting it skips the pj scope, so the resolution falls through to the workspace, cwd and child scopes.
 * `timeoutMs` omitted → DEFAULT_EXEC_TIMEOUT_MS (M2: the configured value must
 * reach every spawn, not just the bridge-routed ones).
 */
export async function resolveRoot(
	cwd: string,
	timeoutMs?: number,
	sid?: string,
): Promise<{ root: string; scope: string } | null> {
	let result: ExecResult;
	try {
		const args = sid ? ["--sid", sid] : [];
		result = await execLlmwiki("resolve-root", args, { cwd, timeoutMs });
	} catch {
		return null;
	}
	if (result.exitCode === 2) {
		return null;
	}
	// stdout: "<root>\n<scope>\n". Split on the FIRST newline only and trim
	// each side rather than trimming the whole buffer and splitting on every
	// newline: a root is a path, and a path may legitimately contain neither
	// a newline nor a tab, but the scope must not absorb a stray trailing
	// line if the CLI ever gains one.
	//
	// The per-side trim() is load-bearing, not cosmetic: Python's print()
	// writes "\r\n" on Windows, so line 1 arrives as "<root>\r". Dropping the
	// trim would hand every caller a root with a trailing CR — a path that
	// fails to resolve for reasons nothing in the error would explain.
	const newlineIdx = result.stdout.indexOf("\n");
	if (newlineIdx === -1) {
		return null;
	}
	const root = result.stdout.slice(0, newlineIdx).trim();
	const scope = result.stdout.slice(newlineIdx + 1).trim();
	if (root === "" || scope === "") {
		return null;
	}
	return { root, scope };
}

/**
 * Run `toggle get <root> <sid>` and return "on" or "off".
 * Defaults to "on" on error (wiki active by default).
 */
export async function toggleGet(root: string, sid: string, timeoutMs?: number): Promise<"on" | "off"> {
	let result: ExecResult;
	try {
		result = await execLlmwiki("toggle", ["get", root, sid], { timeoutMs });
	} catch {
		return "on";
	}
	const value = result.stdout.trim();
	return value === "off" ? "off" : "on";
}

/**
 * Run `toggle set <root> <sid> <state>`.
 * Silently ignores errors (non-critical state persistence).
 */
export async function toggleSet(root: string, sid: string, state: "on" | "off", timeoutMs?: number): Promise<void> {
	try {
		await execLlmwiki("toggle", ["set", root, sid, state], { timeoutMs });
	} catch {
		// non-critical — toggle state loss is acceptable
	}
}

// ---------------------------------------------------------------------------
// Loud-once failure factory (F4, §activation 設計)
// ---------------------------------------------------------------------------

/**
 * Factory that wraps execLlmwiki with per-session loud-once failure semantics (F4).
 *
 * After the first spawn failure or unexpected exit code in a session, emits one
 * warning (via pi.sendMessage or console.warn) and returns null silently for all
 * subsequent calls. This prevents silent failure (wiki dying unnoticed) while
 * avoiding repeated warnings on every turn.
 *
 * Usage: create once per session (e.g. in session_start handler), reuse across turns.
 */
export function createExecBridge(
	pi: ExtensionAPI,
	execTimeoutMs?: number,
): {
	exec: (verb: string, args: string[], opts?: { stdin?: string; cwd?: string }) => Promise<ExecResult | null>;
} {
	let hasFailed = false;

	return {
		async exec(verb: string, args: string[], opts?: { stdin?: string; cwd?: string }): Promise<ExecResult | null> {
			if (hasFailed) {
				return null;
			}
			try {
				return await execLlmwiki(verb, args, { ...opts, timeoutMs: execTimeoutMs });
			} catch (err) {
				hasFailed = true;
				const message =
					err instanceof ExecBridgeError
						? err.message
						: `llmwiki exec-bridge failure (verb=${verb}): ${err instanceof Error ? err.message : String(err)}`;
				// Emit loud-once warning via pi.sendMessage (display:true so user sees it).
				// Fall back to console.warn if sendMessage is unavailable.
				try {
					pi.sendMessage(
						{
							customType: "llm-wiki-exec-bridge-error",
							content: `[llm-wiki] ${message}. Wiki integration disabled for this session.`,
							display: true,
						},
						{},
					);
				} catch {
					console.warn(`[llm-wiki] ${message}. Wiki integration disabled for this session.`);
				}
				return null;
			}
		},
	};
}
