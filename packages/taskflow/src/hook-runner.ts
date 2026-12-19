/**
 * hook-runner: spawn a vendored CC hook script and collect its stdout (§3).
 *
 * Pure and stateless — no `pi` handle, no session state. Same split as
 * llm-wiki's exec-bridge.ts: this is the `execLlmwiki` half (spawn, timeout,
 * collect); the loud-once `pi.sendMessage` half (the `createExecBridge`
 * equivalent) belongs where `pi` is available, in handlers.ts (S3).
 */

import { type ChildProcess, spawn } from "node:child_process";

export type TaskflowLogLevel = "info" | "warn" | "error";
export type TaskflowLogFn = (level: TaskflowLogLevel, message: string) => void;

/** Raw result of a hook run, before hook-stdout.ts's context/deny/block discrimination. */
export type HookOutput = { kind: "none" } | { kind: "text"; text: string } | { kind: "json"; value: unknown };

/**
 * D-4: a timed-out hook. Callers treat it as no output and keep hooks
 * enabled; a spawn failure rejects with a plain `Error` instead.
 */
export class HookTimeoutError extends Error {}

export interface RunHookOptions {
	/** Working directory for the spawned process. */
	cwd: string;
	/** Absolute vendor root; `scriptRel` resolves against this (paths.ts supplies it in S3). */
	vendorRoot: string;
	/** Required — S3's options.ts resolves the actual default/override value (D-4). */
	timeoutMs: number;
	/** Extra env vars merged over `process.env` (D-3, D-11). */
	env?: Record<string, string>;
	/** Observability sink (D-15). Defaults to a no-op. */
	log?: TaskflowLogFn;
	/**
	 * Reject a timeout only once the killed process has closed (or {@link KILL_GRACE_MS} has passed), not as soon as the
	 * kill is issued. For a caller that removes the hook's working directory afterwards: on Windows a directory cannot
	 * be removed while a process still runs in it. Default false: reject at once.
	 */
	awaitExitAfterKill?: boolean;
	/** Test seam (§9): override the launcher. Defaults to D-3's `uv run --no-project python`. */
	command?: string;
	commandArgs?: string[];
}

/** Upper bound on the wait `awaitExitAfterKill` adds to a timeout. */
export const KILL_GRACE_MS = 5_000;

const DEFAULT_COMMAND = "uv";
const DEFAULT_COMMAND_ARGS: readonly string[] = ["run", "--no-project", "python"];

/**
 * MSYS absolute path (`/c/foo`) → native Windows path (`C:/foo`). We spawn
 * with `shell: false`, so there is no shell to do this munging for us
 * (same rationale and shape as llm-wiki's exec-bridge.ts toNativePath).
 */
export function toNativePath(p: string): string {
	if (process.platform === "win32") {
		const m = /^\/([A-Za-z])\//.exec(p);
		if (m) {
			return `${m[1].toUpperCase()}:/${p.slice(3)}`;
		}
	}
	return p;
}

/** D-4 kill: win32 needs a PID-scoped tree kill; `proc.kill()` alone leaves the Python child behind. */
function killProcessTree(proc: ChildProcess, log: TaskflowLogFn): void {
	if (process.platform === "win32" && typeof proc.pid === "number") {
		try {
			const killer = spawn("taskkill", ["/T", "/F", "/PID", String(proc.pid)], { shell: false });
			// §3: a taskkill that fails to start is logged; an unlistened 'error' would be uncaught.
			killer.on("error", (err) => {
				log("warn", `taskkill for PID ${proc.pid} failed to start: ${err.message}`);
			});
		} catch {
			// Best-effort: the process may already be gone.
		}
		return;
	}
	try {
		proc.kill();
	} catch {
		// Best-effort: the process may already be gone.
	}
}

/** §3: trim → empty is `none`; non-empty tries JSON.parse; failure is `text`. */
function parseStdout(stdout: string): HookOutput {
	const trimmed = stdout.trim();
	if (trimmed === "") {
		return { kind: "none" };
	}
	try {
		return { kind: "json", value: JSON.parse(trimmed) };
	} catch {
		return { kind: "text", text: trimmed };
	}
}

/**
 * Run one vendored hook script and resolve with its parsed stdout.
 *
 * Exit code is ignored — §3's stated fidelity difference from real CC (which
 * treats exit code 2 as a blocking error). Only a timeout (`HookTimeoutError`)
 * or a spawn failure rejects; every other completion resolves. There is no
 * abort signal (§3): a user abort neither kills a running hook, whose vendor
 * writes are not atomic, nor fails it.
 */
export function runHook(scriptRel: string, stdin: unknown, opts: RunHookOptions): Promise<HookOutput> {
	const log: TaskflowLogFn = opts.log ?? (() => {});
	const scriptAbsPath = toNativePath(`${opts.vendorRoot}/${scriptRel}`);
	const nativeCwd = toNativePath(opts.cwd);
	const command = opts.command ?? DEFAULT_COMMAND;
	const args = [...(opts.commandArgs ?? DEFAULT_COMMAND_ARGS), scriptAbsPath];

	return new Promise<HookOutput>((resolve, reject) => {
		let proc: ChildProcess;
		try {
			proc = spawn(command, args, {
				cwd: nativeCwd,
				shell: false,
				stdio: ["pipe", "pipe", "pipe"],
				// D-3: PYTHONDONTWRITEBYTECODE keeps `__pycache__/` (its .pyc files embed
				// this machine's absolute paths) out of vendor/.
				env: {
					...process.env,
					PYTHONUTF8: "1",
					PYTHONIOENCODING: "utf-8",
					PYTHONDONTWRITEBYTECODE: "1",
					...opts.env,
				},
			});
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			log("warn", `${scriptRel} failed to spawn: ${message}`);
			reject(new Error(`failed to spawn ${command} for ${scriptRel}: ${message}`));
			return;
		}

		let settled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const startedAt = Date.now();
		// §3: keep raw bytes and decode once after `close`; decoding per chunk turns
		// a multi-byte character split across two chunks into U+FFFD.
		const stdoutChunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];

		const cleanup = (): void => {
			if (timer !== undefined) {
				clearTimeout(timer);
			}
		};

		const settleReject = (message: string, error: Error, waitForExit = false): void => {
			if (settled) {
				return;
			}
			settled = true;
			cleanup();
			log("warn", message);
			killProcessTree(proc, log);
			if (!waitForExit || !opts.awaitExitAfterKill) {
				reject(error);
				return;
			}
			const grace = setTimeout(finish, KILL_GRACE_MS);
			function finish(): void {
				clearTimeout(grace);
				reject(error);
			}
			proc.once("close", finish);
		};

		timer = setTimeout(() => {
			settleReject(
				`${scriptRel} timed out after ${opts.timeoutMs}ms`,
				new HookTimeoutError(`${scriptRel} timed out after ${opts.timeoutMs}ms`),
				true,
			);
		}, opts.timeoutMs);

		proc.stdout?.on("data", (chunk: Buffer) => {
			stdoutChunks.push(chunk);
		});
		proc.stderr?.on("data", (chunk: Buffer) => {
			stderrChunks.push(chunk);
		});

		proc.on("error", (err) => {
			settleReject(
				`${scriptRel} process error: ${err.message}`,
				new Error(`${scriptRel} process error: ${err.message}`),
			);
		});

		proc.on("close", (code) => {
			if (settled) {
				return;
			}
			settled = true;
			cleanup();

			const elapsedMs = Date.now() - startedAt;
			const stdout = Buffer.concat(stdoutChunks).toString("utf-8");
			const stderr = Buffer.concat(stderrChunks).toString("utf-8");
			const output = parseStdout(stdout);

			log("info", `${scriptRel} exited ${code ?? "null"} in ${elapsedMs}ms (stdout: ${output.kind})`);
			if (stderr.trim() !== "") {
				log("warn", `${scriptRel} stderr: ${stderr.trim()}`);
			}

			resolve(output);
		});

		// §3: a hook that exits without reading stdin fails this write (EPIPE / EOF).
		// Unlistened, that error is uncaught, and Pi's interactive mode exits on it.
		proc.stdin?.on("error", (err) => {
			log("info", `${scriptRel} stdin was not fully written: ${err.message}`);
		});
		proc.stdin?.write(JSON.stringify(stdin));
		proc.stdin?.end();
	});
}
