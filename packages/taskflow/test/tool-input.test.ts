import * as fs from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createReadToolDefinition, createWriteToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mapToolInput } from "../src/tool-input.js";

const IS_WIN32 = process.platform === "win32";
const CWD = IS_WIN32 ? "C:\\path\\to\\repo" : "/path/to/repo";
const CWD_A_MD = IS_WIN32 ? "C:\\path\\to\\repo\\a.md" : "/path/to/repo/a.md";
const CWD_NOTES_A_MD = IS_WIN32 ? "C:\\path\\to\\repo\\notes\\a.md" : "/path/to/repo/notes/a.md";
const CWD_AT_NOTES_A_MD = IS_WIN32 ? "C:\\path\\to\\repo\\@notes\\a.md" : "/path/to/repo/@notes/a.md";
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
		expect(mapToolInput("grep", { pattern: "foo", path: "@notes/a.md" }, CWD)?.input.path).toBe(CWD_AT_NOTES_A_MD);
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

	it("keeps a leading @", () => {
		expect(readFilePath("@notes/a.md")).toBe(CWD_AT_NOTES_A_MD);
	});

	it("converts a file URL", () => {
		expect(readFilePath(IS_WIN32 ? "file:///C:/other/b.md" : "file:///other/b.md")).toBe(OTHER_B_MD);
	});

	it("keeps Unicode spaces when no file exists under another spelling", () => {
		const expected = IS_WIN32 ? "C:\\path\\to\\repo\\notes\\a\u3000b.md" : "/path/to/repo/notes/a\u3000b.md";
		expect(readFilePath("notes/a\u3000b.md")).toBe(expected);
	});

	it("normalizes a Git Bash style cwd on win32 only", () => {
		expect(readFilePath("a.md", "/c/path/to/repo")).toBe(IS_WIN32 ? CWD_A_MD : "/c/path/to/repo/a.md");
	});

	it("passes a non-string path through unchanged", () => {
		expect(readFilePath(undefined)).toBeUndefined();
	});
});

describe("mapToolInput file_path against the file system", () => {
	let dir: string;

	function touch(name: string): string {
		const file = join(dir, name);
		fs.mkdirSync(join(file, ".."), { recursive: true });
		fs.writeFileSync(file, "x");
		return file;
	}

	function pathOf(tool: string, path: string): unknown {
		const input = tool === "write" ? { path, content: "" } : tool === "grep" ? { pattern: "x", path } : { path };
		const mapped = mapToolInput(tool, input, dir)?.input;
		return tool === "grep" ? mapped?.path : mapped?.file_path;
	}

	beforeAll(() => {
		dir = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "taskflow tool input ")));
		touch("ascii space.md");
		touch("both x.md");
		touch("both\u00A0x.md");
		touch("@at.md");
	});

	afterAll(() => {
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it.each(["read", "edit", "grep"])("%s opens the spelling that exists when the one as written does not", (tool) => {
		expect(pathOf(tool, "ascii\u3000space.md")).toBe(join(dir, "ascii space.md"));
	});

	it.each(["read", "edit", "grep"])("%s opens the path as written when it exists", (tool) => {
		expect(pathOf(tool, "both\u00A0x.md")).toBe(join(dir, "both\u00A0x.md"));
		expect(pathOf(tool, "@at.md")).toBe(join(dir, "@at.md"));
	});

	it.each(["read", "edit", "grep"])("%s does not find a file by dropping a leading @", (tool) => {
		expect(pathOf(tool, "@ascii space.md")).toBe(join(dir, "@ascii space.md"));
	});

	it("write creates the path as written even when another spelling exists", () => {
		expect(pathOf("write", "ascii\u3000space.md")).toBe(join(dir, "ascii\u3000space.md"));
		expect(pathOf("write", "@new.md")).toBe(join(dir, "@new.md"));
	});

	it("keeps the path as written when no spelling exists", () => {
		expect(pathOf("read", "absent\u3000file.md")).toBe(join(dir, "absent\u3000file.md"));
	});
});

describe("mapToolInput file_path matches the file pi's tools open and create", () => {
	let dir: string;

	function touch(name: string): string {
		const file = join(dir, name);
		fs.mkdirSync(join(file, ".."), { recursive: true });
		fs.writeFileSync(file, "x");
		return file;
	}

	async function openedByRead(spelling: string): Promise<string | undefined> {
		let opened: string | undefined;
		const tool = createReadToolDefinition(dir, {
			operations: {
				readFile: async (absolutePath: string) => {
					opened = absolutePath;
					return Buffer.alloc(0);
				},
				access: (absolutePath: string) => fs.promises.access(absolutePath),
			},
		});
		await tool.execute("probe", { path: spelling }, undefined, undefined, undefined).catch(() => {});
		return opened;
	}

	async function createdByWrite(spelling: string): Promise<string | undefined> {
		let created: string | undefined;
		const tool = createWriteToolDefinition(dir, {
			operations: {
				mkdir: async () => {},
				writeFile: async (absolutePath: string) => {
					created = absolutePath;
				},
			},
		});
		await tool.execute("probe", { path: spelling, content: "" }, undefined, undefined, undefined);
		return created;
	}

	beforeAll(() => {
		dir = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "taskflow tool parity ")));
		touch("plain.md");
		touch("@at.md");
		touch("ascii space.md");
		touch("both x.md");
		touch("both\u00A0x.md");
		touch("cafe\u0301.md");
		touch("it\u2019s.md");
		touch("shot\u202FAM.png");
		touch("sub dir/inner.md");
	});

	afterAll(() => {
		fs.rmSync(dir, { recursive: true, force: true });
	});

	const readSpellings: Array<[string, () => string]> = [
		["a plain name", () => "plain.md"],
		["a leading @ on an existing name", () => "@at.md"],
		["an ideographic space for an ASCII one", () => "ascii\u3000space.md"],
		["a no-break space where both spellings exist", () => "both\u00A0x.md"],
		["an ASCII space where both spellings exist", () => "both x.md"],
		["a composed accent for a decomposed one", () => "caf\u00e9.md"],
		["a straight apostrophe for a curly one", () => "it's.md"],
		["a plain space before PM for a narrow no-break space", () => "shot AM.png"],
		["an absolute path", () => join(dir, "plain.md")],
		["an absolute path with an ideographic space", () => join(dir, "ascii\u3000space.md")],
		["a file URL", () => pathToFileURL(join(dir, "plain.md")).href],
		["a nested path with an ideographic space", () => "sub\u3000dir/inner.md"],
	];

	it.each(readSpellings)("read: %s", async (_label, spelling) => {
		const opened = await openedByRead(spelling());
		expect(opened).toBeDefined();
		expect(mapToolInput("read", { path: spelling() }, dir)?.input.file_path).toBe(opened);
	});

	it("read: a leading @ is not dropped, so nothing is opened and the path maps as written", async () => {
		expect(await openedByRead("@absent.md")).toBeUndefined();
		expect(mapToolInput("read", { path: "@absent.md" }, dir)?.input.file_path).toBe(join(dir, "@absent.md"));
		expect(await openedByRead("@plain.md")).toBeUndefined();
		expect(mapToolInput("read", { path: "@plain.md" }, dir)?.input.file_path).toBe(join(dir, "@plain.md"));
	});

	const writeSpellings: Array<[string, () => string]> = [
		["a plain name", () => "new.md"],
		["a leading @", () => "@new.md"],
		["an ideographic space where an ASCII-space file exists", () => "ascii\u3000space.md"],
		["a no-break space where both spellings exist", () => "both\u00A0x.md"],
		["an absolute path", () => join(dir, "new.md")],
		["a file URL", () => pathToFileURL(join(dir, "new.md")).href],
	];

	it.each(writeSpellings)("write: %s", async (_label, spelling) => {
		const created = await createdByWrite(spelling());
		expect(created).toBeDefined();
		expect(mapToolInput("write", { path: spelling(), content: "" }, dir)?.input.file_path).toBe(created);
	});
});
