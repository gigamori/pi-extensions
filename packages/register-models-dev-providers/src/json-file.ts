/** Reading and replacing the extension's JSON files. */

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type JsonRead = { kind: "missing" } | { kind: "ok"; value: unknown } | { kind: "invalid"; reason: string };

/**
 * Reads and parses a file; a file that is not there is `missing`, not an error. A path
 * below something that is not a directory (ENOTDIR on Linux and macOS) is not there either.
 */
export function readJsonFile(path: string): JsonRead {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
		return { kind: "invalid", reason: error instanceof Error ? error.message : String(error) };
	}
	try {
		return { kind: "ok", value: JSON.parse(text) };
	} catch (error) {
		return { kind: "invalid", reason: error instanceof Error ? error.message : String(error) };
	}
}

/**
 * Writes the value next to the file and renames it over, so a reader never sees half a
 * file. Returns the reason when it fails (another process may hold the file open on Windows).
 */
export function writeJsonAtomic(path: string, value: unknown): string | undefined {
	const temporary = `${path}.${process.pid}.tmp`;
	try {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(temporary, `${JSON.stringify(value, null, "\t")}\n`);
		renameSync(temporary, path);
		return undefined;
	} catch (error) {
		try {
			rmSync(temporary, { force: true });
		} catch {
			// Best-effort: the write error returned below is the one to report.
		}
		return error instanceof Error ? error.message : String(error);
	}
}
