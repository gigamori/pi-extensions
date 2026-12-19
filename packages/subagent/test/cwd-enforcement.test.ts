import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resolveEnforcedCwd, CwdRejected } from "../src/subagent.js";

describe("resolveEnforcedCwd", () => {
	let root: string;

	beforeAll(() => {
		root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pi-cwd-")));
	});

	afterAll(() => {
		try {
			fs.rmSync(root, { recursive: true, force: true });
		} catch {
		}
	});

	it("1: single cwd '/' is rejected", () => {
		expect(() => resolveEnforcedCwd("/", root)).toThrow(CwdRejected);
	});

	it("2a: cwd '..' is rejected", () => {
		expect(() => resolveEnforcedCwd("..", root)).toThrow(CwdRejected);
	});

	it("2b: absolute path outside the root is rejected", () => {
		const outside = path.resolve(root, "..", "pi-cwd-outside-xyz");
		expect(() => resolveEnforcedCwd(outside, root)).toThrow(CwdRejected);
	});

	it("3: undefined cwd resolves to the session root", () => {
		expect(resolveEnforcedCwd(undefined, root)).toBe(root);
	});

	it("4a: cwd equal to root (absolute) is accepted", () => {
		expect(resolveEnforcedCwd(root, root)).toBe(root);
	});

	it("4b: cwd '.' resolves to the root and is accepted", () => {
		expect(resolveEnforcedCwd(".", root)).toBe(root);
	});

	it("4c: cwd with trailing separator is accepted (normalized)", () => {
		expect(resolveEnforcedCwd(root + path.sep, root)).toBe(root);
	});

	it("4d: a subdirectory of root is rejected (only the exact root is allowed)", () => {
		const sub = path.join(root, "sub");
		fs.mkdirSync(sub, { recursive: true });
		expect(() => resolveEnforcedCwd(sub, root)).toThrow(CwdRejected);
	});

	it("7a: Windows case difference does not cause a false reject", () => {
		if (process.platform !== "win32") return;
		const upper = root.toUpperCase();
		expect(resolveEnforcedCwd(upper, root)).toBe(root);
	});

	it("7b: a symlink pointing at the root is accepted (realpath on both sides)", () => {
		const link = path.join(path.dirname(root), `pi-cwd-link-${path.basename(root)}`);
		try {
			fs.symlinkSync(root, link, "dir");
		} catch {
			return;
		}
		try {
			expect(resolveEnforcedCwd(link, root)).toBe(root);
		} finally {
			try {
				fs.unlinkSync(link);
			} catch {
			}
		}
	});
});
