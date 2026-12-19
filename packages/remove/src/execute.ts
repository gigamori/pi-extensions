/**
 * Execution of a deletion plan. Nothing in here throws: every filesystem
 * failure (lstat, read, unlink) is recorded in the report and the walk
 * continues.
 *
 * Order and the ancestor rule: nodes are processed descendants-first. When any
 * descendant of a node could not be deleted (a guard refused it, or unlink
 * failed), that node and all of its ancestors, the session itself included, are
 * kept. Discovery starts from the session and follows lineage downwards, so
 * removing an ancestor would leave the remaining descendants unreachable. The
 * kept session can be reopened with `/resume` and the command run again.
 *
 * Directories are never removed: `subagents/` is shared with other parents.
 */

import { closeSync, existsSync, lstatSync, openSync, readSync, unlinkSync } from "node:fs";
import { dirname, extname, isAbsolute, relative } from "node:path";
import { type ChildSessionNode, norm } from "@gigamori/pi-child-session-core";
import type { RemovalPlan } from "./plan.js";

const SUBAGENTS_DIRNAME = "subagents";
const HEAD_MAX_BYTES = 64 * 1024;

export interface RemovalReport {
	/** Files unlinked (or already gone) and confirmed absent afterwards. */
	deleted: string[];
	/** Files a guard refused or whose unlink failed. */
	failed: { path: string; reason: string }[];
	/** Files deliberately left because a descendant could not be deleted. */
	kept: { path: string; reason: string }[];
	/** Files reported as deleted that still exist on a final check. */
	stillPresent: string[];
}

/** The two filesystem effects the executor needs; replaceable so a failure can be injected. */
export interface ExecuteDeps {
	unlink(path: string): void;
	exists(path: string): boolean;
}

const realDeps: ExecuteDeps = {
	unlink: (path) => unlinkSync(path),
	exists: (path) => existsSync(path),
};

type Outcome = { ok: true } | { ok: false; reason: string };

const ok: Outcome = { ok: true };
const refuse = (reason: string): Outcome => ({ ok: false, reason });

function describeError(err: unknown): string {
	const code = (err as NodeJS.ErrnoException | undefined)?.code;
	const message = err instanceof Error ? err.message : String(err);
	return code ? `${code}: ${message}` : message;
}

function errorCode(err: unknown): string | undefined {
	return (err as NodeJS.ErrnoException | undefined)?.code;
}

/** A child must sit below `<session dir>/subagents/`, however deep. */
function isUnderSubagents(rootPath: string, childPath: string): boolean {
	const rel = relative(dirname(rootPath), childPath);
	if (rel === "" || isAbsolute(rel)) return false;
	const segments = rel.split(/[\\/]+/);
	if (segments.includes("..")) return false;
	return segments.slice(0, -1).includes(SUBAGENTS_DIRNAME);
}

function readFirstLine(path: string): string {
	const fd = openSync(path, "r");
	try {
		const buf = Buffer.alloc(HEAD_MAX_BYTES);
		const n = readSync(fd, buf, 0, HEAD_MAX_BYTES, 0);
		return buf.toString("utf8", 0, n).split("\n", 1)[0].replace(/\r$/, "");
	} finally {
		try {
			closeSync(fd);
		} catch {
			/* a failed close does not change what was read */
		}
	}
}

function isSessionHeader(line: string): boolean {
	try {
		const header = JSON.parse(line);
		return typeof header === "object" && header !== null && header.type === "session";
	} catch {
		return false;
	}
}

/** Guards, then unlink, for one file. A file that is already gone counts as deleted. */
function removeNode(node: ChildSessionNode, root: ChildSessionNode, deps: ExecuteDeps): Outcome {
	try {
		if (node.parent !== undefined && !isUnderSubagents(root.path, node.path)) {
			return refuse("outside the subagents directory of the session");
		}
		let isFile: boolean;
		try {
			isFile = lstatSync(node.path).isFile();
		} catch (err) {
			return errorCode(err) === "ENOENT" ? ok : refuse(`lstat failed: ${describeError(err)}`);
		}
		if (!isFile) return refuse("not a regular file");
		if (extname(node.path) !== ".jsonl") return refuse("not a .jsonl file");
		let firstLine: string;
		try {
			firstLine = readFirstLine(node.path);
		} catch (err) {
			return errorCode(err) === "ENOENT" ? ok : refuse(`header read failed: ${describeError(err)}`);
		}
		if (!isSessionHeader(firstLine)) return refuse("first line is no longer a session header");
		try {
			deps.unlink(node.path);
		} catch (err) {
			return errorCode(err) === "ENOENT" ? ok : refuse(`unlink failed: ${describeError(err)}`);
		}
		return ok;
	} catch (err) {
		return refuse(`unexpected error: ${describeError(err)}`);
	}
}

/** Runs the plan. Never throws. */
export function executePlan(plan: RemovalPlan, deps: ExecuteDeps = realDeps): RemovalReport {
	const report: RemovalReport = { deleted: [], failed: [], kept: [], stillPresent: [] };
	const blockedBy = new Map<string, string>();

	for (const node of plan.order) {
		let blocker = blockedBy.get(norm(node.path));
		if (blocker !== undefined) {
			report.kept.push({ path: node.path, reason: `undeleted descendant: ${blocker}` });
		} else {
			const outcome = removeNode(node, plan.root, deps);
			if (outcome.ok) {
				report.deleted.push(node.path);
			} else {
				report.failed.push({ path: node.path, reason: outcome.reason });
				blocker = node.path;
			}
		}
		if (blocker !== undefined && node.parent !== undefined) {
			const parentKey = norm(node.parent);
			if (!blockedBy.has(parentKey)) blockedBy.set(parentKey, blocker);
		}
	}

	const present: string[] = [];
	for (const path of report.deleted) {
		let exists = false;
		try {
			exists = deps.exists(path);
		} catch {
			exists = true;
		}
		if (exists) present.push(path);
	}
	if (present.length > 0) {
		report.stillPresent = present;
		report.deleted = report.deleted.filter((p) => !present.includes(p));
	}
	return report;
}

/**
 * Report for an exception that escaped `executePlan` (which is written not to
 * throw). The state is unknown, so it is read back from the disk: what is gone
 * is `deleted`, what remains is `kept`.
 */
export function reportFromUnexpectedError(plan: RemovalPlan, err: unknown): RemovalReport {
	const report: RemovalReport = { deleted: [], failed: [], kept: [], stillPresent: [] };
	report.failed.push({ path: plan.root.path, reason: `unexpected error: ${describeError(err)}` });
	for (const node of plan.order) {
		if (existsSync(node.path)) {
			report.kept.push({
				path: node.path,
				reason: "state unknown after an unexpected error; the file still exists",
			});
		} else {
			report.deleted.push(node.path);
		}
	}
	return report;
}

export function reportHasProblems(report: RemovalReport): boolean {
	return report.failed.length > 0 || report.kept.length > 0 || report.stillPresent.length > 0;
}

/**
 * Text for the final notification. The first line is the outcome in counts, with no path: a notification is cut
 * to one line when collapsed.
 */
export function formatReport(report: RemovalReport): string {
	const lines: string[] = [];
	if (reportHasProblems(report)) {
		const counts = [`deleted ${report.deleted.length} session file(s)`];
		if (report.failed.length > 0) counts.push(`failed ${report.failed.length}`);
		if (report.kept.length > 0) counts.push(`kept ${report.kept.length}`);
		if (report.stillPresent.length > 0) counts.push(`still present ${report.stillPresent.length}`);
		lines.push(`remove: ${counts.join(", ")}. Finished with problems.`);
	} else {
		lines.push(`remove: deleted ${report.deleted.length} session file(s).`);
	}
	if (report.failed.length > 0) {
		lines.push(`Not deleted, failed (${report.failed.length}):`);
		for (const f of report.failed) lines.push(`  - ${f.path}: ${f.reason}`);
	}
	if (report.kept.length > 0) {
		lines.push(`Kept (${report.kept.length}):`);
		for (const k of report.kept) lines.push(`  - ${k.path}: ${k.reason}`);
	}
	if (report.stillPresent.length > 0) {
		lines.push(`Still present after deletion (${report.stillPresent.length}):`);
		for (const p of report.stillPresent) lines.push(`  - ${p}`);
	}
	if (report.kept.length > 0) {
		lines.push("The kept sessions can be opened with /resume; run /remove there again after fixing the cause.");
	}
	return lines.join("\n");
}
