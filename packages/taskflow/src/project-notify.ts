/**
 * project-notify: read `_projects/_state/<sessionId>.json`'s `project` field
 * for D-10's `onProjectResolved` (D-12). Replicates the CC hook's own
 * ancestor walk for STATE_DIR — `touched_capture.py`'s `_find_state_root`
 * (lines 137-170: walk from `start` upward, inclusive, for the nearest
 * ancestor holding `_projects/_state`; the caller falls back to `start`
 * itself when none qualifies).
 *
 * Read-only mode (`TASKFLOW_READONLY=1`, hooks/readonly.py): the hooks write
 * no state under `_projects/`, so this reads `TASKFLOW_STATE_DIR/<sessionId>.json`
 * instead and never looks at `_projects/_state`. The environment is the one
 * the hooks see: the process environment overlaid by the adapter's `env` option.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

const READONLY_ENV = "TASKFLOW_READONLY";
const STATE_DIR_ENV = "TASKFLOW_STATE_DIR";

/**
 * One variable as the hook process sees it: `process.env` overlaid by `env` (hook-runner.ts spawns with the same
 * merge). On Windows names are case-insensitive, so a differently cased key counts; the later source wins.
 */
function hookEnvValue(env: Record<string, string> | undefined, name: string): string | undefined {
	const sources: Record<string, string | undefined>[] = [process.env, env ?? {}];
	let value: string | undefined;
	for (const source of sources) {
		for (const [key, candidate] of Object.entries(source)) {
			const same = process.platform === "win32" ? key.toUpperCase() === name : key === name;
			if (same && candidate !== undefined) {
				value = candidate;
			}
		}
	}
	return value;
}

/** Mirrors `readonly.py::is_readonly`: only a value that is exactly `1` after trimming turns the mode on. */
export function isTaskflowReadonly(env?: Record<string, string>): boolean {
	return (hookEnvValue(env, READONLY_ENV) ?? "").trim() === "1";
}

/**
 * Mirrors `readonly.py::readonly_state_dir`: `TASKFLOW_STATE_DIR` as an absolute path (a relative one is resolved
 * against `cwd`, the hook's working directory), or `undefined` when it is unset, blank, or has a `_projects`
 * component after normalization (a session that keeps no state).
 */
export function taskflowReadonlyStateDir(cwd: string, env?: Record<string, string>): string | undefined {
	const raw = (hookEnvValue(env, STATE_DIR_ENV) ?? "").trim();
	if (raw === "") {
		return undefined;
	}
	const path = resolve(cwd, raw);
	const parts = path.toLowerCase().split(/[\\/]+/);
	return parts.includes("_projects") ? undefined : path;
}

/** Mirrors `_find_state_root`: nearest ancestor of `start` (inclusive) holding `_projects/_state`. */
export function findStateRoot(start: string): string | undefined {
	let dir = resolve(start);
	for (;;) {
		if (existsSync(join(dir, "_projects", "_state"))) {
			return dir;
		}
		const parent = dirname(dir);
		if (parent === dir) {
			return undefined;
		}
		dir = parent;
	}
}

/**
 * The `project` field's value, or `undefined` when the state file is
 * absent, unreadable, not JSON, not a plain object, or lacks a string
 * `project` key. An empty string (a session with no project set) is a real
 * CC value and is returned as-is, distinct from `undefined` — D-10 reads
 * `undefined` as "don't call onProjectResolved", so collapsing "" into it
 * here would be wrong.
 */
export function readProjectFromState(cwd: string, sessionId: string, env?: Record<string, string>): string | undefined {
	let stateFile: string;
	if (isTaskflowReadonly(env)) {
		const stateDir = taskflowReadonlyStateDir(cwd, env);
		if (stateDir === undefined) {
			return undefined;
		}
		stateFile = join(stateDir, `${sessionId}.json`);
		// A session id that would leave the state dir (a separator, `..`, an absolute path) reads nothing.
		const inside = relative(stateDir, stateFile);
		if (
			sessionId === "" ||
			inside.startsWith("..") ||
			isAbsolute(inside) ||
			inside.includes("/") ||
			inside.includes("\\")
		) {
			return undefined;
		}
	} else {
		const root = findStateRoot(cwd) ?? resolve(cwd);
		stateFile = join(root, "_projects", "_state", `${sessionId}.json`);
	}
	if (!existsSync(stateFile)) {
		return undefined;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(stateFile, "utf-8"));
	} catch {
		return undefined;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		return undefined;
	}
	const project = (parsed as Record<string, unknown>).project;
	return typeof project === "string" ? project : undefined;
}
