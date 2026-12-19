/**
 * Child session discovery by lineage (read side of the `session-lineage` entry).
 *
 * From a parent session file, each parent's `<dir>/subagents/` is read one
 * level at a time; a file is a child when its own `session-lineage` entry names
 * that parent (compared on a normalized path). Grandchildren are found when the
 * child becomes the parent of the next loop turn (`subagents/subagents/`).
 *
 * Deliberate limits:
 * - Only `subagents/` is searched. A `/handoff` target also carries a
 *   `session-lineage` entry but lives in the ordinary session directory, so it
 *   is not a child here.
 * - The header `parentSession` is never consulted: `/fork` sets it too, and
 *   treating forks as children would delete a conversation the user continues.
 * - `kind` does not filter, so a kind added later under `subagents/` is found.
 * - The scan is deterministic file reading. No model is involved and nothing is
 *   indexed: each parent re-reads the head of every sibling file.
 *
 * Nothing here writes or deletes.
 */

import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
import { dirname, join, posix, resolve, win32 } from "node:path";
import { LINEAGE_CUSTOM_TYPE, LINEAGE_PARENT_PATH_KEY } from "./lineage.js";

const SUBAGENTS_DIRNAME = "subagents";
const HEAD_MAX_LINES = 8;
const HEAD_MAX_BYTES = 64 * 1024;

/** Key under which consumers persist the child file path in their details (`SessionLineage`). */
const REFERENCE_KEY = "childSessionPath";

export interface ChildSessionNode {
	path: string;
	/** Path of the parent node as scanned; undefined for the root. */
	parent?: string;
	/** `kind` recorded in the child's lineage entry; a string because the file content is not trusted. */
	kind?: string;
	goal?: string;
	/** 0 for the root, 1 for a child, 2 for a grandchild, and so on. */
	depth: number;
}

export interface ChildSessionScan {
	root: ChildSessionNode;
	/** Breadth-first discovery order. */
	children: ChildSessionNode[];
	/** `.jsonl` files in a scanned directory that could not be classified (unreadable, or no session header). */
	skipped: number;
}

export type LineageDiscrepancyKind = "referenced-missing" | "exists-not-child";

export interface LineageDiscrepancy {
	kind: LineageDiscrepancyKind;
	path: string;
}

/**
 * Comparison key for a session path. `resolve` removes `.`/`..`; on win32 the
 * separators become `\` and the case is folded. The platform argument exists
 * so the win32 rule can be exercised on any host.
 */
export function norm(p: string, platform: NodeJS.Platform = process.platform): string {
	if (platform === "win32") return win32.resolve(p).toLowerCase();
	return posix.resolve(p);
}

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseJson(line: string): unknown {
	try {
		return JSON.parse(line);
	} catch {
		return undefined;
	}
}

function readHeadLines(file: string): string[] | undefined {
	let fd: number | undefined;
	try {
		fd = openSync(file, "r");
		const buf = Buffer.alloc(HEAD_MAX_BYTES);
		const n = readSync(fd, buf, 0, HEAD_MAX_BYTES, 0);
		return buf
			.toString("utf8", 0, n)
			.split("\n")
			.slice(0, HEAD_MAX_LINES)
			.map((l) => l.replace(/\r$/, ""));
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				/* a failed close does not change what was read */
			}
		}
	}
}

/** `.jsonl` file names in `dir`. A missing directory is an empty list; any other failure throws (the caller must not mistake it for "no children"). */
function listJsonl(dir: string): string[] {
	try {
		return readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return [];
		throw err;
	}
}

/** Data of the first lineage entry among the head lines after the header; `{}` when the entry has no object data. */
function firstLineageData(headLines: readonly string[]): Record<string, unknown> | undefined {
	for (const line of headLines.slice(1)) {
		const entry = parseJson(line);
		if (isRecord(entry) && entry.type === "custom" && entry.customType === LINEAGE_CUSTOM_TYPE) {
			return isRecord(entry.data) ? entry.data : {};
		}
	}
	return undefined;
}

/** Children and grandchildren of the session file `rootPath`, found through lineage entries. Throws when a `subagents/` directory exists but cannot be listed. */
export function findChildSessions(rootPath: string): ChildSessionScan {
	const root: ChildSessionNode = { path: rootPath, depth: 0 };
	const children: ChildSessionNode[] = [];
	let skipped = 0;
	const seen = new Set<string>([norm(rootPath)]);
	const queue: ChildSessionNode[] = [root];

	for (let parent = queue.shift(); parent; parent = queue.shift()) {
		const parentKey = norm(parent.path);
		const dir = join(dirname(parent.path), SUBAGENTS_DIRNAME);
		for (const name of listJsonl(dir)) {
			const file = join(dir, name);
			let isFile: boolean;
			try {
				isFile = lstatSync(file).isFile();
			} catch {
				skipped++;
				continue;
			}
			if (!isFile) continue;

			const head = readHeadLines(file);
			if (!head) {
				skipped++;
				continue;
			}
			const header = parseJson(head[0] ?? "");
			if (!isRecord(header) || header.type !== "session") {
				skipped++;
				continue;
			}

			const data = firstLineageData(head);
			if (!data) continue;
			const parentPath = data[LINEAGE_PARENT_PATH_KEY];
			if (typeof parentPath !== "string" || norm(parentPath) !== parentKey) continue;
			const key = norm(file);
			if (seen.has(key)) continue;

			const node: ChildSessionNode = {
				path: file,
				parent: parent.path,
				kind: typeof data.kind === "string" ? data.kind : undefined,
				goal: typeof data.goal === "string" ? data.goal : undefined,
				depth: parent.depth + 1,
			};
			seen.add(key);
			children.push(node);
			queue.push(node);
		}
	}
	return { root, children, skipped };
}

function collectReferences(value: unknown, into: Map<string, string>): void {
	const stack: unknown[] = [value];
	while (stack.length > 0) {
		const v = stack.pop();
		if (Array.isArray(v)) {
			for (const item of v) stack.push(item);
		} else if (isRecord(v)) {
			for (const [k, item] of Object.entries(v)) {
				if (k === REFERENCE_KEY && typeof item === "string") {
					const key = norm(item);
					if (!into.has(key)) into.set(key, item);
				} else {
					stack.push(item);
				}
			}
		}
	}
}

/**
 * Cross-check of the lineage scan against what the parent file itself says.
 * Every `childSessionPath` string anywhere in the parent's entries is compared
 * with the scanned children: a path absent from disk is `referenced-missing`;
 * a path present on disk that the scan did not return is `exists-not-child`.
 * This only reports; it never adds to the set of children. The shape of each
 * consumer's details is deliberately not interpreted, only the key is looked up.
 * Throws when the parent file cannot be read.
 */
export function findLineageDiscrepancies(
	rootPath: string,
	children: readonly ChildSessionNode[],
): LineageDiscrepancy[] {
	const references = new Map<string, string>();
	for (const line of readFileSync(rootPath, "utf8").split("\n")) {
		if (line.trim() === "") continue;
		const entry = parseJson(line);
		if (entry !== undefined) collectReferences(entry, references);
	}
	const known = new Set(children.map((c) => norm(c.path)));
	const out: LineageDiscrepancy[] = [];
	for (const [key, raw] of references) {
		if (known.has(key)) continue;
		out.push({ kind: existsSync(resolve(raw)) ? "exists-not-child" : "referenced-missing", path: raw });
	}
	return out;
}
