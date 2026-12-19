import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { llmWikiConfigPath, projectLlmWikiConfigPath, resolveLlmWikiConfig } from "./config.js";
import { DEFAULT_EXEC_TIMEOUT_MS } from "./exec-bridge.js";

let root: string;
let agentDir: string;
let cwd: string;
let warnings: string[];

const configDirName = ".pi";

function writeConfig(filePath: string, body: string): void {
	mkdirSync(join(filePath, ".."), { recursive: true });
	writeFileSync(filePath, body, "utf-8");
}

function writeGlobal(body: unknown): void {
	writeConfig(llmWikiConfigPath(agentDir), typeof body === "string" ? body : JSON.stringify(body));
}

function writeWorkspace(body: unknown): void {
	writeConfig(projectLlmWikiConfigPath(cwd, configDirName), typeof body === "string" ? body : JSON.stringify(body));
}

function resolve(projectTrusted: boolean): number {
	return resolveLlmWikiConfig({ agentDir, configDirName, cwd, projectTrusted }, (m) => warnings.push(m)).execTimeoutMs;
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "llm-wiki-config-"));
	agentDir = join(root, "agent");
	cwd = join(root, "work");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	warnings = [];
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("resolveLlmWikiConfig layers", () => {
	it("uses the default without a warning when no file exists", () => {
		expect(resolve(true)).toBe(DEFAULT_EXEC_TIMEOUT_MS);
		expect(warnings).toEqual([]);
	});

	it("reads the global file at <agentDir>/extensions/llm-wiki/config.json", () => {
		writeGlobal({ execTimeoutMs: 20000 });
		expect(llmWikiConfigPath(agentDir)).toBe(join(agentDir, "extensions", "llm-wiki", "config.json"));
		expect(resolve(false)).toBe(20000);
		expect(warnings).toEqual([]);
	});

	it("lets the workspace file of a trusted project replace the global value", () => {
		writeGlobal({ execTimeoutMs: 20000 });
		writeWorkspace({ execTimeoutMs: 1 });
		expect(projectLlmWikiConfigPath(cwd, configDirName)).toBe(
			join(cwd, ".pi", "extensions", "llm-wiki", "config.json"),
		);
		expect(resolve(true)).toBe(1);
	});

	it("uses the workspace value over the default when only the workspace file exists", () => {
		writeWorkspace({ execTimeoutMs: 30000 });
		expect(resolve(true)).toBe(30000);
	});

	it("does not read the workspace file of an untrusted project", () => {
		writeGlobal({ execTimeoutMs: 20000 });
		writeWorkspace({ execTimeoutMs: 1 });
		expect(resolve(false)).toBe(20000);
		writeWorkspace("{ not json");
		expect(resolve(false)).toBe(20000);
		expect(warnings, "an unread file produces no warning").toEqual([]);
	});

	it.each([
		["zero", 0],
		["a negative number", -5],
		["a string", "20000"],
		["null", null],
		["a boolean", true],
	])("warns and keeps the lower layer when the workspace value is %s", (_label, value) => {
		writeGlobal({ execTimeoutMs: 20000 });
		writeWorkspace({ execTimeoutMs: value });
		expect(resolve(true)).toBe(20000);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("invalid execTimeoutMs");
		expect(warnings[0]).toContain(projectLlmWikiConfigPath(cwd, configDirName));
	});

	it("warns and keeps the default when the global value is invalid", () => {
		writeGlobal({ execTimeoutMs: -1 });
		expect(resolve(false)).toBe(DEFAULT_EXEC_TIMEOUT_MS);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain(llmWikiConfigPath(agentDir));
	});

	it("warns and skips a layer that is not valid JSON", () => {
		writeGlobal({ execTimeoutMs: 20000 });
		writeWorkspace("{ not json");
		expect(resolve(true)).toBe(20000);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("failed to read");
		expect(warnings[0]).toContain(projectLlmWikiConfigPath(cwd, configDirName));
	});

	it("warns and skips a layer whose top level is not an object", () => {
		writeGlobal([{ execTimeoutMs: 20000 }]);
		expect(resolve(false)).toBe(DEFAULT_EXEC_TIMEOUT_MS);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("not a JSON object");
	});

	it("ignores keys it does not define without a warning", () => {
		writeGlobal({ execTimeoutMs: 20000, somethingElse: "x" });
		expect(resolve(false)).toBe(20000);
		expect(warnings).toEqual([]);
	});

	it("keeps the global value when the workspace file sets no execTimeoutMs", () => {
		writeGlobal({ execTimeoutMs: 20000 });
		writeWorkspace({});
		expect(resolve(true)).toBe(20000);
		expect(warnings).toEqual([]);
	});
});
