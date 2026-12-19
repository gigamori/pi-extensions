import { mkdirSync, mkdtempSync, promises as fsp, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createModelPromptsExtension,
	globToRegExp,
	mergeModelPromptFiles,
	parseModelPromptFile,
	ruleMatches,
} from "../src/model-prompts.js";

const errorOf = (content: string): string => {
	const result = parseModelPromptFile(content);
	if (result === null || !("error" in result)) throw new Error(`no error for: ${content}`);
	return result.error;
};

describe("globToRegExp / ruleMatches", () => {
	it("matches the whole value with * and ?, a slash included, and treats other characters literally", () => {
		expect(globToRegExp("claude-opus-*").test("claude-opus-4-5")).toBe(true);
		expect(globToRegExp("claude-opus-*").test("x-claude-opus-4")).toBe(false);
		expect(globToRegExp("*").test("org/model:free")).toBe(true);
		expect(globToRegExp("meta-llama/*").test("meta-llama/llama-4")).toBe(true);
		expect(globToRegExp("gpt-4?").test("gpt-4o")).toBe(true);
		expect(globToRegExp("gpt-4?").test("gpt-4")).toBe(false);
		expect(globToRegExp("gpt-4.1").test("gpt-4.1")).toBe(true);
		expect(globToRegExp("gpt-4.1").test("gpt-4x1")).toBe(false);
		expect(globToRegExp("a+(b)[c]{d}|e^$\\").test("a+(b)[c]{d}|e^$\\")).toBe(true);
	});

	it("is case-sensitive", () => {
		expect(globToRegExp("Claude-*").test("claude-opus")).toBe(false);
		expect(globToRegExp("claude-*").test("claude-opus")).toBe(true);
	});

	it("ORs the globs of one key, ANDs the two keys, and lets an absent key match anything", () => {
		const model = { provider: "anthropic", id: "claude-opus-4-5" };
		expect(ruleMatches({ provider: ["openai", "anthropic"], model: undefined }, model)).toBe(true);
		expect(ruleMatches({ provider: undefined, model: ["gpt-*", "claude-opus-*"] }, model)).toBe(
			true,
		);
		expect(ruleMatches({ provider: ["anthropic"], model: ["claude-opus-*"] }, model)).toBe(true);
		expect(ruleMatches({ provider: ["anthropic"], model: ["claude-sonnet-*"] }, model)).toBe(false);
		expect(ruleMatches({ provider: ["openai"], model: ["claude-opus-*"] }, model)).toBe(false);
	});
});

describe("parseModelPromptFile", () => {
	it("reads string and list keys and trims the body, CRLF included", () => {
		expect(
			parseModelPromptFile("---\r\nprovider: anthropic\r\nmodel: [a-*, b]\r\n---\r\n\r\nBody\r\n"),
		).toEqual({ provider: ["anthropic"], model: ["a-*", "b"], body: "Body" });
	});

	it("returns null for an empty body", () => {
		expect(parseModelPromptFile("---\nprovider: anthropic\n---\n  \n")).toBeNull();
	});

	it("rejects a file with neither key, with no frontmatter, with broken YAML or with a malformed key", () => {
		for (const content of [
			"---\ndescription: x\n---\nBody",
			"Body only",
			"---\nprovider: [unclosed\n---\nBody",
			"---\nprovider: []\n---\nBody",
			"---\nmodel: 5\n---\nBody",
			"---\nmodel: [a, 3]\n---\nBody",
			'---\nprovider: ""\n---\nBody',
			"---\n- a\n- b\n---\nBody",
		]) {
			const result = parseModelPromptFile(content);
			expect(result, content).not.toBeNull();
			expect(result && "error" in result, content).toBe(true);
		}
	});

	it("rejects a key that is written with a null or empty value, and says to leave the key out", () => {
		for (const content of [
			"---\nmodel:\n---\nBody",
			"---\nmodel: ~\n---\nBody",
			"---\nmodel: &x\n---\nBody",
			'---\nmodel: ""\n---\nBody',
			"---\nmodel: []\n---\nBody",
			"---\nprovider: anthropic\nmodel:\n---\nBody",
			"---\nprovider:\nmodel: gpt-*\n---\nBody",
		]) {
			expect(errorOf(content), content).toContain("leave the key out");
		}
	});

	it("still reads a file that leaves one key out", () => {
		expect(parseModelPromptFile("---\nprovider: anthropic\n---\nBody")).toEqual({
			provider: ["anthropic"],
			model: undefined,
			body: "Body",
		});
		expect(parseModelPromptFile("---\nmodel: gpt-*\n---\nBody")).toEqual({
			provider: undefined,
			model: ["gpt-*"],
			body: "Body",
		});
	});

	it("explains how to quote a glob when YAML cannot read it, and reads it once quoted", () => {
		for (const content of ["---\nmodel: *-mini\n---\nBody", "---\nmodel: [*opus*, x]\n---\nBody"]) {
			expect(errorOf(content), content).toContain('model: "*-mini"');
		}
		expect(parseModelPromptFile('---\nmodel: "*-mini"\n---\nBody')).toEqual({
			provider: undefined,
			model: ["*-mini"],
			body: "Body",
		});
		expect(parseModelPromptFile('---\nmodel: ["*opus*", x]\n---\nBody')).toEqual({
			provider: undefined,
			model: ["*opus*", "x"],
			body: "Body",
		});
	});

	it("gives no quoting advice for an error that is not about YAML", () => {
		expect(errorOf("---\ndescription: x\n---\nBody")).not.toContain("quote");
		expect(errorOf("Body only")).not.toContain("quote");
		expect(errorOf("---\nmodel: 5\n---\nBody")).not.toContain("quote");
	});
});

describe("mergeModelPromptFiles", () => {
	const files = (dir: string, ...names: string[]) =>
		new Map(names.map((name) => [name, `${dir}/${name}`] as [string, string]));

	it("lets a project file replace a global file whose name differs only in case, and keeps other names", () => {
		expect(
			mergeModelPromptFiles(files("g", "Opus.md", "common.md"), files("p", "opus.md", "extra.md")),
		).toEqual([
			["common.md", "g/common.md"],
			["extra.md", "p/extra.md"],
			["opus.md", "p/opus.md"],
		]);
		expect(mergeModelPromptFiles(files("g", "opus.md"), files("p", "OPUS.MD"))).toEqual([
			["OPUS.MD", "p/OPUS.MD"],
		]);
	});

	it("replaces every global file that matches, and never folds files of the same side together", () => {
		expect(mergeModelPromptFiles(files("g", "Opus.md", "opus.md"), files("p", "OPUS.md"))).toEqual([
			["OPUS.md", "p/OPUS.md"],
		]);
		expect(mergeModelPromptFiles(files("g", "Opus.md", "opus.md"), files("p"))).toEqual([
			["Opus.md", "g/Opus.md"],
			["opus.md", "g/opus.md"],
		]);
		expect(mergeModelPromptFiles(files("g"), files("p", "Opus.md", "opus.md"))).toEqual([
			["Opus.md", "p/Opus.md"],
			["opus.md", "p/opus.md"],
		]);
	});

	it("orders the files by name in code units, an upper-case name before a lower-case one", () => {
		expect(
			mergeModelPromptFiles(files("g", "b.md", "B.md", "a.md"), files("p", "Z.md", "10-x.md")).map(
				([name]) => name,
			),
		).toEqual(["10-x.md", "B.md", "Z.md", "a.md", "b.md"]);
	});
});

describe("createModelPromptsExtension", () => {
	let root: string;
	let agentDir: string;
	let cwd: string;
	let logs: string[];
	let notices: Array<{ message: string; type: string | undefined }>;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "model-prompts-"));
		agentDir = join(root, "agent");
		cwd = join(root, "project");
		mkdirSync(cwd, { recursive: true });
		logs = [];
		notices = [];
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
		vi.restoreAllMocks();
	});

	const globalFile = (name: string, content: string) => {
		mkdirSync(join(agentDir, "model-prompts"), { recursive: true });
		const file = join(agentDir, "model-prompts", name);
		writeFileSync(file, content);
		return file;
	};
	const projectFile = (name: string, content: string) => {
		mkdirSync(join(cwd, ".pi", "model-prompts"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "model-prompts", name), content);
	};
	const file = (front: string, body: string) => `---\n${front}\n---\n${body}\n`;

	function handler(exploreProject?: boolean) {
		const handlers: Record<string, any> = {};
		createModelPromptsExtension({
			agentDir,
			log: (m) => logs.push(m),
			...(exploreProject === undefined ? {} : { exploreProject }),
		})({
			on: (event: string, fn: unknown) => {
				handlers[event] = fn;
			},
		} as any);
		return (
			model: { provider: string; id: string } | undefined,
			opts: { trusted?: boolean; hasUI?: boolean } = {},
		): Promise<{ systemPrompt?: string } | undefined> =>
			handlers.before_agent_start(
				{ type: "before_agent_start", systemPrompt: "BASE", messageType: "user", prompt: "go" },
				{
					model,
					cwd,
					isProjectTrusted: () => opts.trusted ?? true,
					hasUI: opts.hasUI ?? false,
					ui: {
						notify: (message: string, type?: string) => notices.push({ message, type }),
					},
				},
			);
	}

	const readdirModelPromptsCalls = (): string[] =>
		vi.mocked(fsp.readdir).mock.calls.map((call) => String(call[0]));

	const OPUS = { provider: "anthropic", id: "claude-opus-4-5" };
	const GPT = { provider: "openai", id: "gpt-5" };

	it("appends the body of a matching file after a blank line and adds nothing for another model", async () => {
		globalFile("opus.md", file("provider: anthropic\nmodel: claude-opus-*", "OPUS-RULES"));
		const run = handler();
		expect(await run(OPUS)).toEqual({ systemPrompt: "BASE\n\nOPUS-RULES" });
		expect(await run(GPT)).toBeUndefined();
	});

	it("adds nothing without a model, and nothing when no directory exists, without a warning", async () => {
		const run = handler();
		expect(await run(OPUS)).toBeUndefined();
		globalFile("any.md", file("provider: '*'", "ANY"));
		expect(await run(undefined)).toBeUndefined();
		expect(logs).toEqual([]);
	});

	it("joins every matching body in file-name order and skips files that are not .md", async () => {
		globalFile("20-b.md", file("provider: anthropic", "B"));
		globalFile("10-a.md", file("model: claude-*", "A"));
		globalFile("30-other.md", file("provider: openai", "OTHER"));
		globalFile("05-note.txt", file("provider: anthropic", "TXT"));
		expect(await handler()(OPUS)).toEqual({ systemPrompt: "BASE\n\nA\n\nB" });
	});

	it("lets a project file replace the global one of the same name and add its own, when trusted", async () => {
		globalFile("opus.md", file("provider: anthropic", "GLOBAL-OPUS"));
		globalFile("common.md", file("provider: anthropic", "GLOBAL-COMMON"));
		projectFile("opus.md", file("provider: anthropic", "PROJECT-OPUS"));
		projectFile("extra.md", file("provider: anthropic", "PROJECT-EXTRA"));
		expect(await handler(true)(OPUS)).toEqual({
			systemPrompt: "BASE\n\nGLOBAL-COMMON\n\nPROJECT-EXTRA\n\nPROJECT-OPUS",
		});
	});

	it("does not read the project directory in an untrusted project, while the global files still apply", async () => {
		globalFile("opus.md", file("provider: anthropic", "GLOBAL-OPUS"));
		projectFile("opus.md", file("provider: anthropic", "PROJECT-OPUS"));
		projectFile("extra.md", file("provider: anthropic", "PROJECT-EXTRA"));
		expect(await handler(true)(OPUS, { trusted: false })).toEqual({
			systemPrompt: "BASE\n\nGLOBAL-OPUS",
		});
	});

	it("skips an unusable file, keeps the others, and warns once per file version", async () => {
		const broken = globalFile("a-broken.md", file("description: no keys", "X"));
		globalFile("b-good.md", file("provider: anthropic", "GOOD"));
		const run = handler();
		expect(await run(OPUS)).toEqual({ systemPrompt: "BASE\n\nGOOD" });
		expect(await run(OPUS)).toEqual({ systemPrompt: "BASE\n\nGOOD" });
		expect(logs).toHaveLength(1);
		expect(logs[0]).toContain("a-broken.md");
		writeFileSync(broken, file("provider: [unclosed", "X"));
		utimesSync(broken, new Date(2001, 0, 1), new Date(2001, 0, 1));
		expect(await run(OPUS)).toEqual({ systemPrompt: "BASE\n\nGOOD" });
		expect(logs).toHaveLength(2);
	});

	it("reads the files again on every run, so an edit applies to the next run", async () => {
		const f = globalFile("opus.md", file("provider: anthropic", "FIRST"));
		const run = handler();
		expect(await run(OPUS)).toEqual({ systemPrompt: "BASE\n\nFIRST" });
		writeFileSync(f, file("provider: anthropic", "SECOND"));
		expect(await run(OPUS)).toEqual({ systemPrompt: "BASE\n\nSECOND" });
		writeFileSync(f, file("provider: openai", "SECOND"));
		expect(await run(OPUS)).toBeUndefined();
	});

	it("lets a project file replace a global file whose name differs only in case, and keeps the global one when untrusted", async () => {
		globalFile("Opus.md", file("provider: anthropic", "GLOBAL-OPUS"));
		projectFile("opus.md", file("provider: anthropic", "PROJECT-OPUS"));
		expect(await handler(true)(OPUS)).toEqual({ systemPrompt: "BASE\n\nPROJECT-OPUS" });
		expect(await handler(true)(OPUS, { trusted: false })).toEqual({
			systemPrompt: "BASE\n\nGLOBAL-OPUS",
		});
	});

	it("skips a file with a key written without a value instead of treating the key as left out", async () => {
		globalFile("10-empty.md", file("provider: anthropic\nmodel:", "EMPTY"));
		globalFile("20-ok.md", file("provider: anthropic", "OK"));
		expect(await handler()(OPUS)).toEqual({ systemPrompt: "BASE\n\nOK" });
		expect(logs).toHaveLength(1);
		expect(logs[0]).toContain("10-empty.md");
		expect(logs[0]).toContain("leave the key out");
	});

	it("puts the quoting advice into the warning for a glob that YAML cannot read", async () => {
		globalFile("a-star.md", file("model: *-mini", "X"));
		globalFile("b-ok.md", file("model: '*-mini'", "QUOTED"));
		expect(await handler()({ provider: "openai", id: "gpt-5-mini" })).toEqual({
			systemPrompt: "BASE\n\nQUOTED",
		});
		expect(logs).toHaveLength(1);
		expect(logs[0]).toContain("a-star.md");
		expect(logs[0]).toContain('model: "*-mini"');
	});

	it("shows a warning as a notification in a session with a UI, once across extension instances", async () => {
		const broken = globalFile("a-broken.md", file("description: no keys", "X"));
		const run = handler();
		await run(OPUS, { hasUI: true });
		await run(OPUS, { hasUI: true });
		await handler()(OPUS, { hasUI: true });
		expect(notices).toHaveLength(1);
		expect(notices[0]!.type).toBe("warning");
		expect(notices[0]!.message).toBe(logs[0]);
		expect(notices[0]!.message).toContain("[model-prompts]");
		expect(notices[0]!.message).toContain("a-broken.md");
		expect(logs).toHaveLength(1);
		writeFileSync(broken, file("provider: [unclosed", "X"));
		utimesSync(broken, new Date(2002, 0, 1), new Date(2002, 0, 1));
		await run(OPUS, { hasUI: true });
		expect(notices).toHaveLength(2);
		expect(logs).toHaveLength(2);
	});

	it("does not notify without a UI, and notifies a later session with a UI about a warning logged first", async () => {
		globalFile("a-broken.md", file("description: no keys", "X"));
		await handler()(OPUS);
		await handler()(OPUS, { hasUI: false });
		expect(logs).toHaveLength(1);
		expect(notices).toEqual([]);
		await handler()(OPUS, { hasUI: true });
		expect(notices).toHaveLength(1);
		expect(logs).toHaveLength(1);
		await handler()(OPUS);
		expect(notices).toHaveLength(1);
		expect(logs).toHaveLength(1);
	});

	it("reads the project directory through readdir exactly once per run when project exploration is on and trusted", async () => {
		globalFile("opus.md", file("provider: anthropic", "GLOBAL-OPUS"));
		projectFile("extra.md", file("provider: anthropic", "PROJECT-EXTRA"));
		const readdirSpy = vi.spyOn(fsp, "readdir");
		const run = handler(true);
		expect(await run(OPUS, { trusted: true })).toEqual({
			systemPrompt: "BASE\n\nPROJECT-EXTRA\n\nGLOBAL-OPUS",
		});
		const projectCalls = readdirModelPromptsCalls().filter((dir) => dir.includes(".pi"));
		expect(projectCalls).toEqual([join(cwd, ".pi", "model-prompts")]);
		await run(OPUS, { trusted: true });
		expect(
			readdirModelPromptsCalls().filter((dir) => dir.includes(".pi")),
		).toHaveLength(2);
		expect(readdirSpy.mock.calls.every((call) => String(call[0]).includes("model-prompts"))).toBe(
			true,
		);
	});

	it("performs no project exploration at all in a project the host does not trust", async () => {
		globalFile("opus.md", file("provider: anthropic", "GLOBAL-OPUS"));
		projectFile("extra.md", file("provider: anthropic", "PROJECT-EXTRA"));
		vi.spyOn(fsp, "readdir");
		const run = handler(true);
		expect(await run(OPUS, { trusted: false })).toEqual({ systemPrompt: "BASE\n\nGLOBAL-OPUS" });
		expect(readdirModelPromptsCalls().filter((dir) => dir.includes(".pi"))).toEqual([]);
		expect(readdirModelPromptsCalls()).toHaveLength(1);
	});

	it("performs no project exploration at all when project exploration is left off, even in a trusted project", async () => {
		globalFile("opus.md", file("provider: anthropic", "GLOBAL-OPUS"));
		projectFile("extra.md", file("provider: anthropic", "PROJECT-EXTRA"));
		vi.spyOn(fsp, "readdir");
		const run = handler(false);
		expect(await run(OPUS, { trusted: true })).toEqual({ systemPrompt: "BASE\n\nGLOBAL-OPUS" });
		expect(readdirModelPromptsCalls().filter((dir) => dir.includes(".pi"))).toEqual([]);
		expect(logs).toEqual([]);
	});
});
