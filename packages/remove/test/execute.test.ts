import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { norm } from "@gigamori/pi-child-session-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	type ExecuteDeps,
	executePlan,
	formatReport,
	reportFromUnexpectedError,
	reportHasProblems,
} from "../src/execute.js";
import { buildPlan, postOrder, type RemovalPlan } from "../src/plan.js";

const jsonl = (...entries: unknown[]) => `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`;

const header = (id: string) => ({ type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd: "/work" });

const lineage = (parentSessionPath: string, goal: string) => ({
	type: "custom",
	customType: "session-lineage",
	id: "lin00001",
	parentId: null,
	timestamp: "2026-01-01T00:00:01.000Z",
	data: { kind: "subagent", parentSessionPath, goal },
});

const put = (file: string, text: string) => {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, text);
};

const failingUnlink =
	(target: string, code = "EBUSY"): ExecuteDeps["unlink"] =>
	(path) => {
		if (norm(path) === norm(target)) throw Object.assign(new Error("injected failure"), { code });
		unlinkSync(path);
	};

let root: string;
let parentFile: string;
let c1: string;
let c2: string;
let g1: string;
let g2: string;
let unrelated: string;

function buildTree() {
	const subs = join(root, "subagents");
	parentFile = join(root, "T.jsonl");
	c1 = join(subs, "c1.jsonl");
	c2 = join(subs, "c2.jsonl");
	g1 = join(subs, "subagents", "g1.jsonl");
	g2 = join(subs, "subagents", "g2.jsonl");
	unrelated = join(root, "UNRELATED.jsonl");
	put(parentFile, jsonl(header("T")));
	put(c1, jsonl(header("c1"), lineage(parentFile, "one")));
	put(c2, jsonl(header("c2"), lineage(parentFile, "two")));
	put(g1, jsonl(header("g1"), lineage(c1, "under one")));
	put(g2, jsonl(header("g2"), lineage(c2, "under two")));
	put(unrelated, jsonl(header("U")));
}

const exists = (...paths: string[]) => paths.map((p) => existsSync(p));

const manualPlan = (nodes: { path: string; depth?: number }[]): RemovalPlan => {
	const root0 = { path: parentFile, depth: 0 };
	const children = nodes.map((n) => ({ path: n.path, parent: parentFile, depth: n.depth ?? 1 }));
	return { root: root0, children, order: [...children, root0], discrepancies: [], skipped: 0 };
};

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "remove-exec-"));
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("executePlan without any failure", () => {
	it("unlinks every node of the tree and nothing else", () => {
		buildTree();
		const plan = buildPlan(parentFile);
		expect(exists(parentFile, c1, c2, g1, g2, unrelated)).toEqual([true, true, true, true, true, true]);

		const report = executePlan(plan);

		expect(exists(parentFile, c1, c2, g1, g2)).toEqual([false, false, false, false, false]);
		expect(existsSync(unrelated)).toBe(true);
		expect(report.deleted).toHaveLength(5);
		expect(report.failed).toEqual([]);
		expect(report.kept).toEqual([]);
		expect(report.stillPresent).toEqual([]);
		expect(reportHasProblems(report)).toBe(false);
		expect(report.deleted[report.deleted.length - 1]).toBe(parentFile);
		expect(formatReport(report)).toBe("remove: deleted 5 session file(s).");
	});

	it("does not remove any directory", () => {
		buildTree();
		executePlan(buildPlan(parentFile));

		expect(existsSync(join(root, "subagents"))).toBe(true);
		expect(existsSync(join(root, "subagents", "subagents"))).toBe(true);
	});

	it("treats a file that is already gone as deleted", () => {
		buildTree();
		const plan = buildPlan(parentFile);
		unlinkSync(c2);

		const report = executePlan(plan);

		expect(report.deleted).toContain(c2);
		expect(report.failed).toEqual([]);
		expect(existsSync(parentFile)).toBe(false);
	});
});

describe("executePlan when the file vanishes between the check and the unlink", () => {
	it("treats ENOENT from unlink as deleted", () => {
		buildTree();
		const plan = buildPlan(parentFile);
		const raced: ExecuteDeps = {
			unlink: (path) => {
				unlinkSync(path);
				if (norm(path) === norm(c2)) throw Object.assign(new Error("already removed"), { code: "ENOENT" });
			},
			exists: existsSync,
		};

		const report = executePlan(plan, raced);

		expect(report.failed).toEqual([]);
		expect(report.deleted).toContain(c2);
		expect(existsSync(parentFile)).toBe(false);
	});
});

describe("executePlan guards before unlink", () => {
	it("refuses a path outside the session's subagents directory, a non-jsonl file, a directory and a file without a session header", () => {
		buildTree();
		const ok = join(root, "subagents", "ok.jsonl");
		const outside = join(mkdtempSync(join(tmpdir(), "remove-outside-")), "o.jsonl");
		const sameDirNoSubagents = join(root, "h1.jsonl");
		const notJsonl = join(root, "subagents", "note.txt");
		const directory = join(root, "subagents", "dir.jsonl");
		const noHeader = join(root, "subagents", "no-header.jsonl");
		put(ok, jsonl(header("ok")));
		put(outside, jsonl(header("o")));
		put(sameDirNoSubagents, jsonl(header("h1")));
		put(notJsonl, jsonl(header("note")));
		mkdirSync(directory, { recursive: true });
		put(noHeader, jsonl({ type: "custom", customType: "other" }));

		try {
			const report = executePlan(
				manualPlan([
					{ path: ok },
					{ path: outside },
					{ path: sameDirNoSubagents },
					{ path: notJsonl },
					{ path: directory },
					{ path: noHeader },
				]),
			);

			expect(existsSync(ok)).toBe(false);
			expect(exists(outside, sameDirNoSubagents, notJsonl, directory, noHeader)).toEqual([true, true, true, true, true]);
			const reasons = new Map(report.failed.map((f) => [f.path, f.reason]));
			expect(reasons.get(outside)).toContain("outside the subagents directory");
			expect(reasons.get(sameDirNoSubagents)).toContain("outside the subagents directory");
			expect(reasons.get(notJsonl)).toContain("not a .jsonl file");
			expect(reasons.get(directory)).toContain("not a regular file");
			expect(reasons.get(noHeader)).toContain("no longer a session header");
			expect(report.failed).toHaveLength(5);
			expect(report.deleted).toEqual([ok]);
			expect(existsSync(parentFile)).toBe(true);
			expect(report.kept.map((k) => k.path)).toEqual([parentFile]);
		} finally {
			rmSync(dirname(outside), { recursive: true, force: true });
		}
	});

	it("re-reads the header at deletion time and keeps a file that stopped being a session", () => {
		buildTree();
		const plan = buildPlan(parentFile);
		put(c1, "no longer a session\n");

		const report = executePlan(plan);

		expect(existsSync(c1)).toBe(true);
		expect(report.failed.map((f) => f.path)).toEqual([c1]);
		expect(report.failed[0].reason).toContain("no longer a session header");
		expect(exists(g1, g2, c2)).toEqual([false, false, false]);
		expect(existsSync(parentFile)).toBe(true);
	});

	it("refuses a session file whose header is gone and keeps the children it reached", () => {
		buildTree();
		const plan = buildPlan(parentFile);
		put(parentFile, "overwritten\n");

		const report = executePlan(plan);

		expect(existsSync(parentFile)).toBe(true);
		expect(report.failed.map((f) => f.path)).toEqual([parentFile]);
		expect(exists(c1, c2, g1, g2)).toEqual([false, false, false, false]);
	});
});

describe("executePlan keeps the ancestors of an undeleted descendant", () => {
	it("keeps the grandchild's parent and the session, and still deletes the sibling branch", () => {
		buildTree();
		const plan = buildPlan(parentFile);

		const report = executePlan(plan, { unlink: failingUnlink(g1), exists: existsSync });

		expect(exists(g1, c1, parentFile)).toEqual([true, true, true]);
		expect(exists(g2, c2)).toEqual([false, false]);
		expect(existsSync(unrelated)).toBe(true);
		expect(report.failed).toHaveLength(1);
		expect(report.failed[0].path).toBe(g1);
		expect(report.failed[0].reason).toContain("EBUSY");
		expect(report.kept.map((k) => k.path)).toEqual([c1, parentFile]);
		for (const kept of report.kept) expect(kept.reason).toContain(g1);
		expect(report.deleted).toEqual([g2, c2]);
		expect(reportHasProblems(report)).toBe(true);
		const text = formatReport(report);
		const lines = text.split("\n");
		expect(lines[0]).toBe("remove: deleted 2 session file(s), failed 1, kept 2. Finished with problems.");
		expect(lines.slice(1).join("\n")).toContain(g1);
		expect(text).toContain("/resume");
	});

	it("keeps only the chain above the failure when a direct child fails", () => {
		buildTree();
		const plan = buildPlan(parentFile);

		const report = executePlan(plan, { unlink: failingUnlink(c2, "EPERM"), exists: existsSync });

		expect(exists(c2, parentFile)).toEqual([true, true]);
		expect(exists(g1, c1, g2)).toEqual([false, false, false]);
		expect(report.failed.map((f) => f.path)).toEqual([c2]);
		expect(report.kept.map((k) => k.path)).toEqual([parentFile]);
		expect(report.deleted).toEqual([g1, c1, g2]);
	});

	it("records a failure that is not an Error object instead of throwing", () => {
		buildTree();
		const plan = buildPlan(parentFile);
		const deps: ExecuteDeps = {
			unlink: (path) => {
				if (norm(path) === norm(g2)) throw "plain string failure";
				unlinkSync(path);
			},
			exists: existsSync,
		};

		const report = executePlan(plan, deps);

		expect(report.failed).toHaveLength(1);
		expect(report.failed[0].reason).toContain("plain string failure");
		expect(existsSync(g2)).toBe(true);
	});
});

describe("executePlan final check", () => {
	it("reports a path that still exists after being unlinked", () => {
		buildTree();
		const plan = buildPlan(parentFile);

		const report = executePlan(plan, {
			unlink: unlinkSync,
			exists: (path) => norm(path) === norm(c2) || existsSync(path),
		});

		expect(report.stillPresent).toEqual([c2]);
		expect(report.deleted).not.toContain(c2);
		expect(report.deleted).toHaveLength(4);
		expect(reportHasProblems(report)).toBe(true);
		const text = formatReport(report);
		expect(text.split("\n")[0]).toBe(
			"remove: deleted 4 session file(s), still present 1. Finished with problems.",
		);
		expect(text).toContain("Still present after deletion (1)");
	});
});

describe("reportFromUnexpectedError", () => {
	it("reads the state back from disk and carries the error text", () => {
		buildTree();
		const plan = buildPlan(parentFile);
		unlinkSync(g1);

		const report = reportFromUnexpectedError(plan, new Error("boom"));

		expect(report.deleted).toEqual([g1]);
		expect(report.kept.map((k) => k.path).sort()).toEqual([c1, c2, g2, parentFile].sort());
		expect(report.failed[0].reason).toContain("boom");
		expect(reportHasProblems(report)).toBe(true);
		expect(formatReport(report).split("\n")[0]).toBe(
			"remove: deleted 1 session file(s), failed 1, kept 4. Finished with problems.",
		);
	});
});

describe("postOrder", () => {
	it("puts every node after its descendants and the session last", () => {
		buildTree();
		const plan = buildPlan(parentFile);

		expect(plan.order.map((n) => n.path)).toEqual([g1, c1, g2, c2, parentFile]);
	});

	it("handles a very deep chain without overflowing the stack", () => {
		const depth = 5000;
		const rootNode = { path: join(root, "T.jsonl"), depth: 0 };
		const nodes = [] as { path: string; parent: string; depth: number }[];
		let parent = rootNode.path;
		for (let i = 1; i <= depth; i++) {
			const path = join(root, "subagents", `n${i}.jsonl`);
			nodes.push({ path, parent, depth: i });
			parent = path;
		}

		const order = postOrder(rootNode, nodes);

		expect(order).toHaveLength(depth + 1);
		expect(order[0].path).toBe(nodes[depth - 1].path);
		expect(order[depth]).toBe(rootNode);
	});
});
