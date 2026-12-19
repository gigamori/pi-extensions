/**
 * tool-input: Pi tool name + input → CC `tool_name` + `tool_input` (§4.1).
 *
 * Takes primitives rather than Pi's ToolCallEvent/ToolResultEvent types on
 * purpose: both share the same `toolName: string` / `input: Record<string,
 * unknown>` shape (core/extensions/types.ts ToolCallEventBase /
 * ToolResultEventBase), so this stays free of Pi imports and the caller
 * (handlers.ts, S3) is the one holding the real event and `ctx.cwd`.
 */

import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface CcToolInput {
	toolName: string;
	input: Record<string, unknown>;
}

/** Pi utils/paths.ts `UNICODE_SPACES`. */
const UNICODE_SPACES = /[  -   　]/g;
/** Pi utils/paths.ts `normalizeWindowsShellPath`: Git Bash / MSYS `/c/…`, WSL `/mnt/c/…`, Cygwin `/cygdrive/c/…`. */
const WINDOWS_SHELL_DRIVE_PATH = /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i;
const FILE_URL = /^file:\/\//;
const AT_PREFIX = "@";
const HOME = "~";

/** Pi utils/paths.ts `normalizeWindowsShellPath`. */
function normalizeWindowsShellPath(filePath: string): string {
	if (!filePath.startsWith("/") || filePath.startsWith("//") || filePath.includes("\\")) {
		return filePath;
	}
	const match = WINDOWS_SHELL_DRIVE_PATH.exec(filePath);
	if (!match) {
		return filePath;
	}
	const suffix = match[2]?.replaceAll("/", "\\");
	return `${match[1].toUpperCase()}:\\${suffix ?? ""}`;
}

/** Pi utils/paths.ts `normalizePath` with its default options: shell drive paths (win32), `~`, `file://`. */
function normalizePath(input: string): string {
	const normalized = process.platform === "win32" ? normalizeWindowsShellPath(input) : input;
	if (normalized === HOME) {
		return homedir();
	}
	if (normalized.startsWith(`${HOME}/`) || (process.platform === "win32" && normalized.startsWith(`${HOME}\\`))) {
		return join(homedir(), normalized.slice(HOME.length + 1));
	}
	if (FILE_URL.test(normalized)) {
		return fileURLToPath(normalized);
	}
	return normalized;
}

/**
 * §4.1 `abs()`: Pi's `resolveToCwd` (core/tools/path-utils.ts), the resolution
 * Pi's read/write/edit tools apply to `path` — Unicode spaces to ASCII, a
 * leading `@` dropped, then `normalizePath`, and a relative result resolved
 * against the likewise-normalized cwd. Pi does not export it from its package
 * root, so it is replicated here; follow Pi if its procedure changes.
 */
function resolveToCwd(filePath: string, cwd: string): string {
	let normalized = filePath.replace(UNICODE_SPACES, " ");
	if (normalized.startsWith(AT_PREFIX)) {
		normalized = normalized.slice(AT_PREFIX.length);
	}
	normalized = normalizePath(normalized);
	return isAbsolute(normalized) ? resolve(normalized) : resolve(normalizePath(cwd), normalized);
}

/**
 * §4.1: CC's `file_path` is absolute, and the notes scan gate checks a Grep's
 * `path` on disk; a non-string `path` (malformed input) passes through unchanged.
 */
function absolutePath(path: unknown, cwd: string): unknown {
	return typeof path === "string" ? resolveToCwd(path, cwd) : path;
}

/** Returns undefined for `powershell` and any tool CC has no counterpart for — no hook runs then. */
export function mapToolInput(piToolName: string, input: Record<string, unknown>, cwd: string): CcToolInput | undefined {
	switch (piToolName) {
		case "read":
			return { toolName: "Read", input: { file_path: absolutePath(input.path, cwd) } };
		case "write":
			return { toolName: "Write", input: { file_path: absolutePath(input.path, cwd), content: input.content } };
		case "edit":
			return { toolName: "Edit", input: { file_path: absolutePath(input.path, cwd) } };
		case "bash":
			return { toolName: "Bash", input: { command: input.command } };
		case "grep": {
			const mapped: Record<string, unknown> = { pattern: input.pattern };
			if (input.path !== undefined) {
				mapped.path = absolutePath(input.path, cwd);
			}
			return { toolName: "Grep", input: mapped };
		}
		default:
			return undefined;
	}
}
