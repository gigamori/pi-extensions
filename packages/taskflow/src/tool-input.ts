/**
 * tool-input: Pi tool name + input → CC `tool_name` + `tool_input` (§4.1).
 *
 * Takes primitives rather than Pi's ToolCallEvent/ToolResultEvent types on
 * purpose: both share the same `toolName: string` / `input: Record<string,
 * unknown>` shape (core/extensions/types.ts ToolCallEventBase /
 * ToolResultEventBase), so this stays free of Pi imports and the caller
 * (handlers.ts, S3) is the one holding the real event and `ctx.cwd`.
 */

import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface CcToolInput {
	toolName: string;
	input: Record<string, unknown>;
}

/** Pi utils/paths.ts `normalizeWindowsShellPath`: Git Bash / MSYS `/c/…`, WSL `/mnt/c/…`, Cygwin `/cygdrive/c/…`. */
const WINDOWS_SHELL_DRIVE_PATH = /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i;
const FILE_URL = /^file:\/\//;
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
 * Pi's path rules for its file tools (coding-agent v1.11.0) are not exported from the package root
 * (exports "." and "./rpc-entry"), so they are replicated: utils/paths.ts normalizePath (above) and
 * core/tools/path-utils.ts resolveToCwd, readCandidates, spellings, urlForms, forms, variants, isAbsence
 * and resolveReadPath. CC's `file_path` is the file pi's tool opens or creates: `write` creates the
 * path as written (`resolveToCwd`), `read`, `edit` and `grep` open the first candidate that names an
 * entry, the path as written first (`resolveReadPath`). Follow pi if its procedure changes.
 */
function resolveToCwd(filePath: string, cwd: string): string {
	const normalized = normalizePath(filePath);
	return isAbsolute(normalized) ? resolve(normalized) : resolve(normalizePath(cwd), normalized);
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const NARROW_NO_BREAK_SPACE = "\u202F";

/** Pi path-utils.ts `variants`: `filePath` and the spellings macOS gives names a model types otherwise. */
function variants(filePath: string): string[] {
	const decomposed = filePath.normalize("NFD");
	return [
		filePath,
		filePath.replace(/ (AM|PM)\./gi, `${NARROW_NO_BREAK_SPACE}$1.`),
		decomposed,
		filePath.replace(/'/g, "\u2019"),
		decomposed.replace(/'/g, "\u2019"),
	];
}

/** Pi path-utils.ts `forms`: `path`'s variants, then those of `path` with its Unicode spaces as plain ones. */
function forms(path: string): string[] {
	return [...variants(path), ...variants(path.replace(UNICODE_SPACES, " "))];
}

/** Pi path-utils.ts `urlForms`: the changed spellings of file URL `href`, name by name; none if malformed. */
function urlForms(href: string): string[] {
	let url: URL;
	let names: string[][];
	try {
		url = new URL(href);
		names = url.pathname.split("/").map((name) => forms(decodeURIComponent(name)));
	} catch {
		return [];
	}
	const changed = new Set<string>();
	for (let form = 1; form < names[0].length; form++) {
		if (names.every((name) => name[form] === name[0])) {
			continue;
		}
		const varied = new URL(url);
		varied.pathname = names.map((name) => encodeURIComponent(name[form]).replace(/%3A/gi, ":")).join("/");
		changed.add(varied.href);
	}
	return [...changed];
}

/** Pi path-utils.ts `spellings`: `filePath`'s spellings in the order tried, the path as written first. */
function spellings(filePath: string): string[] {
	return filePath.startsWith("file://") ? [filePath, ...urlForms(filePath)] : forms(filePath);
}

/** Pi path-utils.ts `readCandidates`: where `filePath` may name an existing entry, in order, deduplicated. */
function readCandidates(filePath: string, cwd: string): string[] {
	return [...new Set(spellings(filePath).map((spelling) => resolveToCwd(spelling, cwd)))];
}

/** Pi path-utils.ts `isAbsence`: a rejection with code `ENOENT`. */
function isAbsence(error: unknown): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

/**
 * Pi path-utils.ts `resolveReadPath`: the first candidate that names a local entry by `lstat`, else the
 * path as written. A candidate whose `lstat` fails for another reason than absence counts as found, as
 * pi's tool lookup stops there too.
 */
function resolveReadPath(filePath: string, cwd: string): string {
	const candidates = readCandidates(filePath, cwd);
	const found = candidates.find((candidate) => {
		try {
			lstatSync(candidate);
			return true;
		} catch (error) {
			return !isAbsence(error);
		}
	});
	return found ?? candidates[0];
}

/**
 * §4.1: CC's `file_path` is absolute; `create` marks a tool that creates the path as written. The notes
 * scan gate checks a Grep's `path` on disk; a non-string `path` (malformed input) passes through
 * unchanged.
 */
function absolutePath(path: unknown, cwd: string, create = false): unknown {
	if (typeof path !== "string") {
		return path;
	}
	return create ? resolveToCwd(path, cwd) : resolveReadPath(path, cwd);
}

/** Returns undefined for `powershell` and any tool CC has no counterpart for — no hook runs then. */
export function mapToolInput(piToolName: string, input: Record<string, unknown>, cwd: string): CcToolInput | undefined {
	switch (piToolName) {
		case "read":
			return { toolName: "Read", input: { file_path: absolutePath(input.path, cwd) } };
		case "write":
			return {
				toolName: "Write",
				input: { file_path: absolutePath(input.path, cwd, true), content: input.content },
			};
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
