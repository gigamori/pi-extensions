import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { mapToolInput } from "../src/tool-input.js";

const IS_WIN32 = process.platform === "win32";
const CWD = IS_WIN32 ? "C:\\path\\to\\repo" : "/path/to/repo";
const CWD_A_MD = IS_WIN32 ? "C:\\path\\to\\repo\\a.md" : "/path/to/repo/a.md";
const CWD_NOTES_A_MD = IS_WIN32 ? "C:\\path\\to\\repo\\notes\\a.md" : "/path/to/repo/notes/a.md";
const CWD_SRC = IS_WIN32 ? "C:\\path\\to\\repo\\src" : "/path/to/repo/src";
const OTHER_B_MD = IS_WIN32 ? "C:\\other\\b.md" : "/other/b.md";

function readFilePath(path: unknown, cwd: string = CWD): unknown {
	return mapToolInput("read", { path }, cwd)?.input.file_path;
}

describe("mapToolInput", () => {
	it("maps read to Read with an absolute file_path", () => {
		expect(mapToolInput("read", { path: "a.md" }, CWD)).toEqual({ toolName: "Read", input: { file_path: CWD_A_MD } });
	});

	it("maps write to Write with an absolute file_path and content", () => {
		expect(mapToolInput("write", { path: "a.md", content: "hi" }, CWD)).toEqual({
			toolName: "Write",
			input: { file_path: CWD_A_MD, content: "hi" },
		});
	});

	it("maps edit to Edit with an absolute file_path only", () => {
		expect(mapToolInput("edit", { path: "a.md", edits: [] }, CWD)).toEqual({
			toolName: "Edit",
			input: { file_path: CWD_A_MD },
		});
	});

	it("maps bash to Bash with command", () => {
		expect(mapToolInput("bash", { command: "ls" }, CWD)).toEqual({ toolName: "Bash", input: { command: "ls" } });
	});

	it("maps grep to Grep with pattern and an absolute path", () => {
		expect(mapToolInput("grep", { pattern: "foo", path: "src" }, CWD)).toEqual({
			toolName: "Grep",
			input: { pattern: "foo", path: CWD_SRC },
		});
	});

	it("resolves a grep path the way the file tools do", () => {
		expect(mapToolInput("grep", { pattern: "foo", path: "@notes/a.md" }, CWD)?.input.path).toBe(CWD_NOTES_A_MD);
	});

	it("omits the path key when grep has no path", () => {
		const result = mapToolInput("grep", { pattern: "foo" }, CWD);
		expect(result).toEqual({ toolName: "Grep", input: { pattern: "foo" } });
		expect(Object.hasOwn(result?.input ?? {}, "path")).toBe(false);
	});

	it("does not map powershell", () => {
		expect(mapToolInput("powershell", { command: "ls" }, CWD)).toBeUndefined();
	});

	it("does not map an unmapped tool", () => {
		expect(mapToolInput("find", { pattern: "*.ts" }, CWD)).toBeUndefined();
	});
});

describe("mapToolInput file_path resolution", () => {
	it("resolves a relative path against the cwd", () => {
		expect(readFilePath("notes/a.md")).toBe(CWD_NOTES_A_MD);
	});

	it("keeps an absolute path", () => {
		expect(readFilePath(OTHER_B_MD)).toBe(OTHER_B_MD);
	});

	it("converts a Git Bash drive path on win32 only", () => {
		expect(readFilePath("/c/other/b.md")).toBe(IS_WIN32 ? OTHER_B_MD : "/c/other/b.md");
	});

	it("converts a WSL drive path on win32 only", () => {
		expect(readFilePath("/mnt/d/other/b.md")).toBe(IS_WIN32 ? "D:\\other\\b.md" : "/mnt/d/other/b.md");
	});

	it("expands a leading tilde to the home directory", () => {
		expect(readFilePath("~/notes/a.md")).toBe(join(homedir(), "notes", "a.md"));
	});

	it("strips a leading @", () => {
		expect(readFilePath("@notes/a.md")).toBe(CWD_NOTES_A_MD);
	});

	it("converts a file URL", () => {
		expect(readFilePath(IS_WIN32 ? "file:///C:/other/b.md" : "file:///other/b.md")).toBe(OTHER_B_MD);
	});

	it("replaces Unicode spaces with an ASCII space", () => {
		const expected = IS_WIN32 ? "C:\\path\\to\\repo\\notes\\a b.md" : "/path/to/repo/notes/a b.md";
		expect(readFilePath("notes/a\u3000b.md")).toBe(expected);
	});

	it("normalizes a Git Bash style cwd on win32 only", () => {
		expect(readFilePath("a.md", "/c/path/to/repo")).toBe(IS_WIN32 ? CWD_A_MD : "/c/path/to/repo/a.md");
	});

	it("passes a non-string path through unchanged", () => {
		expect(readFilePath(undefined)).toBeUndefined();
	});
});
