import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createChildSessionManager } from "../src/lineage.js";
import { findChildSessions, findLineageDiscrepancies, norm } from "../src/lineage-scan.js";

const jsonl = (...entries: unknown[]) => `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`;

const header = (id: string, parentSession?: string) => ({
	type: "session",
	version: 3,
	id,
	timestamp: "2026-01-01T00:00:00.000Z",
	cwd: "/work",
	...(parentSession ? { parentSession } : {}),
});

const lineage = (parentSessionPath: string, kind: string, goal: string) => ({
	type: "custom",
	customType: "session-lineage",
	id: "lin00001",
	parentId: null,
	timestamp: "2026-01-01T00:00:01.000Z",
	data: { kind, parentSessionPath, goal },
});

const reference = (id: string, details: unknown) => ({
	type: "custom_message",
	id,
	parentId: null,
	timestamp: "2026-01-01T00:00:02.000Z",
	customType: "result",
	details,
});

const put = (file: string, text: string) => {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, text);
};

const altSpelling = (p: string) => (process.platform === "win32" ? p.replaceAll("\\", "/").toUpperCase() : p);

let root: string;
let parentFile: string;
let c1: string;
let c2: string;
let g1: string;
let x1: string;
let x2: string;
let f1: string;
let h1: string;
let broken: string;

function buildTree(parentEntries: unknown[] = []) {
	const subs = join(root, "subagents");
	const other = join(root, "OTHER.jsonl");
	parentFile = join(root, "T.jsonl");
	c1 = join(subs, "c1.jsonl");
	c2 = join(subs, "c2.jsonl");
	g1 = join(subs, "subagents", "g1.jsonl");
	x1 = join(subs, "x1.jsonl");
	x2 = join(subs, "subagents", "x2.jsonl");
	f1 = join(subs, "f1.jsonl");
	h1 = join(root, "h1.jsonl");
	broken = join(subs, "broken.jsonl");

	put(parentFile, jsonl(header("T"), ...parentEntries));
	put(c1, jsonl(header("c1", parentFile), lineage(parentFile, "subagent", "task one")));
	put(c2, jsonl(header("c2", parentFile), lineage(altSpelling(parentFile), "skill-fork", "task two")));
	put(g1, jsonl(header("g1", c1), lineage(c1, "subagent", "nested task")));
	put(x1, jsonl(header("x1", other), lineage(other, "subagent", "someone else")));
	put(x2, jsonl(header("x2", x1), lineage(x1, "subagent", "child of someone else")));
	put(f1, jsonl(header("f1", parentFile)));
	put(h1, jsonl(header("h1", parentFile), lineage(parentFile, "handoff", "continue elsewhere")));
	put(broken, "this is not json\n");
	put(join(subs, "notes.txt"), "not a session file\n");
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "lineage-scan-test-"));
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

const sortedKeys = (paths: string[]) => paths.map((p) => norm(p)).sort();

describe("findChildSessions", () => {
	it("returns exactly the children and grandchildren whose lineage names the scanned parent", () => {
		buildTree();
		const scan = findChildSessions(parentFile);

		expect(sortedKeys(scan.children.map((c) => c.path))).toEqual(sortedKeys([c1, c2, g1]));
		const byKey = new Map(scan.children.map((c) => [norm(c.path), c]));
		expect(byKey.get(norm(c1))).toMatchObject({ parent: parentFile, kind: "subagent", goal: "task one", depth: 1 });
		expect(byKey.get(norm(c2))).toMatchObject({ parent: parentFile, kind: "skill-fork", goal: "task two", depth: 1 });
		expect(byKey.get(norm(g1))).toMatchObject({ parent: c1, kind: "subagent", goal: "nested task", depth: 2 });
		expect(scan.root).toEqual({ path: parentFile, depth: 0 });
		expect(scan.skipped).toBe(1);
	});

	it("leaves out another parent's child and grandchild, a fork without lineage, and a handoff outside subagents", () => {
		buildTree();
		const found = sortedKeys(findChildSessions(parentFile).children.map((c) => c.path));

		expect(found).not.toContain(norm(x1));
		expect(found).not.toContain(norm(x2));
		expect(found).not.toContain(norm(f1));
		expect(found).not.toContain(norm(h1));
		expect(found).not.toContain(norm(broken));
		expect(found).toHaveLength(3);
	});

	it("scans the other parent's tree to its own children, so the match depends on the lineage path", () => {
		buildTree();
		const scan = findChildSessions(join(root, "OTHER.jsonl"));

		expect(sortedKeys(scan.children.map((c) => c.path))).toEqual(sortedKeys([x1, x2]));
	});

	it("returns no children when the parent has no subagents directory or the directory is empty", () => {
		put(join(root, "T.jsonl"), jsonl(header("T")));
		expect(findChildSessions(join(root, "T.jsonl"))).toEqual({
			root: { path: join(root, "T.jsonl"), depth: 0 },
			children: [],
			skipped: 0,
		});

		mkdirSync(join(root, "subagents"));
		expect(findChildSessions(join(root, "T.jsonl")).children).toEqual([]);
	});

	it("finds files written by createChildSessionManager through two levels", () => {
		const materialize = (sm: SessionManager) => {
			sm.appendMessage({ role: "user", content: [{ type: "text", text: "q" }], timestamp: Date.now() } as any);
			sm.appendMessage({ role: "assistant", content: [{ type: "text", text: "a" }], timestamp: Date.now() } as any);
		};
		const parent = SessionManager.create(process.cwd(), root);
		parent.newSession();
		materialize(parent);
		const parentPath = parent.getSessionFile()!;

		const child = createChildSessionManager({
			kind: "subagent",
			cwd: process.cwd(),
			goal: "written by the real writer",
			parent: parent as any,
		});
		materialize(child.sessionManager);
		const grandchild = createChildSessionManager({
			kind: "skill-fork",
			cwd: process.cwd(),
			goal: "grandchild goal",
			parent: child.sessionManager as any,
		});
		materialize(grandchild.sessionManager);

		const scan = findChildSessions(parentPath);

		expect(sortedKeys(scan.children.map((c) => c.path))).toEqual(
			sortedKeys([child.lineage!.childSessionPath, grandchild.lineage!.childSessionPath]),
		);
		expect(scan.children.find((c) => c.depth === 2)).toMatchObject({
			parent: child.lineage!.childSessionPath,
			kind: "skill-fork",
			goal: "grandchild goal",
		});
		expect(scan.skipped).toBe(0);
	});
});

describe("norm", () => {
	it("treats case and separator differences as the same path on win32", () => {
		expect(norm("C:\\Users\\X\\sessions\\a.jsonl", "win32")).toBe(norm("c:/users/x/SESSIONS/A.JSONL", "win32"));
	});

	it("removes dot segments", () => {
		expect(norm("C:\\a\\..\\b\\.\\c.jsonl", "win32")).toBe(norm("c:/b/c.jsonl", "win32"));
		expect(norm("/a/../b/c.jsonl", "linux")).toBe("/b/c.jsonl");
	});

	it("keeps different file names apart", () => {
		expect(norm("C:\\s\\a.jsonl", "win32")).not.toBe(norm("C:\\s\\b.jsonl", "win32"));
		expect(norm("C:\\s\\a.jsonl", "win32")).not.toBe(norm("C:\\t\\a.jsonl", "win32"));
	});

	it("keeps case significant outside win32", () => {
		expect(norm("/a/B.jsonl", "linux")).not.toBe(norm("/a/b.jsonl", "linux"));
	});
});

describe("findLineageDiscrepancies", () => {
	it("reports a referenced missing file and an existing file the scan did not return, without changing the children", () => {
		const subs = join(root, "subagents");
		const gone = join(subs, "gone.jsonl");
		const refs = [
			reference("r1", { results: [{ sessionLineage: { kind: "subagent", childSessionId: "c1", childSessionPath: join(subs, "c1.jsonl") } }] }),
			reference("r2", { childSessionPath: gone }),
			reference("r3", { nested: [{ deeper: { childSessionPath: join(subs, "x1.jsonl") } }] }),
			reference("r4", { childSessionPath: gone }),
		];
		buildTree(refs);
		const scan = findChildSessions(parentFile);
		const before = sortedKeys(scan.children.map((c) => c.path));

		const discrepancies = findLineageDiscrepancies(parentFile, scan.children);

		expect(discrepancies).toHaveLength(2);
		expect(discrepancies).toContainEqual({ kind: "referenced-missing", path: gone });
		expect(discrepancies).toContainEqual({ kind: "exists-not-child", path: x1 });
		expect(sortedKeys(scan.children.map((c) => c.path))).toEqual(before);
		expect(before).toEqual(sortedKeys([c1, c2, g1]));
	});

	it("reports nothing when every referenced file is a scanned child or nothing is referenced", () => {
		const subs = join(root, "subagents");
		buildTree([
			reference("r1", { childSessionPath: join(subs, "c1.jsonl") }),
			reference("r2", { childSessionPath: join(subs, "c2.jsonl") }),
			reference("r3", { childSessionPath: join(subs, "subagents", "g1.jsonl") }),
		]);
		const scan = findChildSessions(parentFile);
		expect(findLineageDiscrepancies(parentFile, scan.children)).toEqual([]);

		put(parentFile, jsonl(header("T")));
		expect(findLineageDiscrepancies(parentFile, scan.children)).toEqual([]);
	});

	it("ignores unparseable lines and non-string values under the reference key", () => {
		buildTree();
		put(
			parentFile,
			`${jsonl(header("T"), reference("r1", { childSessionPath: { not: "a string" } }))}garbage line\n`,
		);
		expect(findLineageDiscrepancies(parentFile, [])).toEqual([]);
	});
});
