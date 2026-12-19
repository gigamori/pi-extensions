import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { globalConfigPath, projectConfigPath } from "../paths.ts";
import {
	readWebToolsFromConfigFile,
	readWebToolsSetting,
	type WebToolsMode,
	type WebToolsSettingInput,
} from "../web-tools.ts";

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query: vi.fn(), createSdkMcpServer: vi.fn() }));

type Case = { name: string; global: unknown; project: unknown; projectTrusted: boolean; expected: WebToolsMode };
const fixture = JSON.parse(readFileSync(path.join(__dirname, "fixtures", "web-tools-settings-cases.json"), "utf-8")) as { cases: Case[] };
const CONFIG_DIR = ".pi";

type Reader = (input: WebToolsSettingInput) => WebToolsMode;

function writeSettings(file: string, value: unknown): void {
	if (value === null || value === undefined) return;
	mkdirSync(path.dirname(file), { recursive: true });
	writeFileSync(file, typeof value === "string" && value.startsWith("__raw__:") ? value.slice("__raw__:".length) : JSON.stringify(value));
}

function setUpCase(c: Case): WebToolsSettingInput {
	const root = mkdtempSync(path.join(tmpdir(), "pi-web-tools-settings-"));
	const agentDir = path.join(root, "agent");
	const cwd = path.join(root, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	writeSettings(globalConfigPath(agentDir), c.global);
	writeSettings(projectConfigPath(cwd, CONFIG_DIR), c.project);
	return { cwd, projectTrusted: c.projectTrusted, agentDir, configDirName: CONFIG_DIR };
}

function failingCases(reader: Reader): string[] {
	return fixture.cases.filter((c) => reader(setUpCase(c)) !== c.expected).map((c) => c.name);
}

function cwdArmFails(reader: Reader): boolean {
	const root = mkdtempSync(path.join(tmpdir(), "pi-web-tools-cwd-"));
	const agentDir = path.join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
	writeSettings(globalConfigPath(agentDir), { webTools: "auto" });
	const a = path.join(root, "a");
	const b = path.join(root, "b");
	writeSettings(projectConfigPath(a, CONFIG_DIR), { webTools: "confirm" });
	writeSettings(projectConfigPath(b, CONFIG_DIR), { webTools: "off" });
	const ra = reader({ cwd: a, projectTrusted: true, agentDir, configDirName: CONFIG_DIR });
	const rb = reader({ cwd: b, projectTrusted: true, agentDir, configDirName: CONFIG_DIR });
	return ra !== "confirm" || rb !== "off";
}

function rawConfig(file: string): Record<string, unknown> | undefined {
	try {
		return JSON.parse(readFileSync(file, "utf-8"));
	} catch {
		return undefined;
	}
}

const projectOwnKeyMutant: Reader = (input) => {
	const merged: Record<string, unknown> = {
		...(rawConfig(globalConfigPath(input.agentDir)) ?? {}),
		...(input.projectTrusted ? { webTools: rawConfig(projectConfigPath(input.cwd, input.configDirName))?.webTools } : {}),
	};
	const value = merged.webTools;
	return value === "auto" || value === "confirm" || value === "off" ? value : "auto";
};
const trustIgnoredMutant: Reader = (input) => readWebToolsSetting({ ...input, projectTrusted: true });
const processCwdMutant: Reader = (input) => readWebToolsSetting({ ...input, cwd: process.cwd() });

describe("webTools reader", () => {
	it("gives the expected mode for every shared fixture case", () => {
		expect(fixture.cases.length).toBeGreaterThanOrEqual(11);
		expect(failingCases(readWebToolsSetting)).toEqual([]);
	});

	it("reads each cwd's own project value", () => {
		expect(cwdArmFails(readWebToolsSetting)).toBe(false);
	});

	it("returns only valid values from the top level of one file", () => {
		const root = mkdtempSync(path.join(tmpdir(), "pi-web-tools-file-"));
		const file = path.join(root, "config.json");
		expect(readWebToolsFromConfigFile(file)).toBeUndefined();
		writeFileSync(file, JSON.stringify({ webTools: "confirm" }));
		expect(readWebToolsFromConfigFile(file)).toBe("confirm");
		writeFileSync(file, JSON.stringify({ webTools: "maybe" }));
		expect(readWebToolsFromConfigFile(file)).toBeUndefined();
		writeFileSync(file, "null");
		expect(readWebToolsFromConfigFile(file)).toBeUndefined();
		writeFileSync(file, JSON.stringify({ claudeAgentSdkProvider: { webTools: "confirm" } }));
		expect(readWebToolsFromConfigFile(file)).toBeUndefined();
	});

	it("does not use a value in settings.json, global or project, and uses the same value in config.json", () => {
		const root = mkdtempSync(path.join(tmpdir(), "pi-web-tools-old-"));
		const agentDir = path.join(root, "agent");
		const cwd = path.join(root, "project");
		writeSettings(path.join(agentDir, "settings.json"), { claudeAgentSdkProvider: { webTools: "off" } });
		writeSettings(path.join(cwd, CONFIG_DIR, "settings.json"), { claudeAgentSdkProvider: { webTools: "confirm" } });
		const input = { cwd, projectTrusted: true, agentDir, configDirName: CONFIG_DIR };
		expect(readWebToolsSetting(input)).toBe("auto");
		writeSettings(globalConfigPath(agentDir), { webTools: "off" });
		expect(readWebToolsSetting(input)).toBe("off");
		writeSettings(projectConfigPath(cwd, CONFIG_DIR), { webTools: "confirm" });
		expect(readWebToolsSetting(input)).toBe("confirm");
	});

	describe("control arms: the predicates turn red on the targeted defect", () => {
		it("a reader that lets a missing/invalid project key erase the global value fails", () => {
			const failing = failingCases(projectOwnKeyMutant);
			expect(failing, "control: a reader that merges the project's own webTools key even when it is missing or invalid must fail these cases").toContain(
				"invalid trusted project value keeps global off",
			);
			expect(failing).toContain("trusted project block without webTools keeps global off");
		});

		it("a reader that ignores trust fails the untrusted arms", () => {
			const failing = failingCases(trustIgnoredMutant);
			expect(failing, "control: a reader that ignores trust must fail these cases").toContain("untrusted project auto does not replace global off");
			expect(failing).toContain("untrusted project off has no effect");
		});

		it("a reader that reads process.cwd() fails the cwd arm", () => {
			expect(cwdArmFails(processCwdMutant), "control: a reader that uses process.cwd() instead of the given cwd must fail the cwd arm").toBe(true);
		});
	});
});

describe("index readWebToolsMode (provider wiring of the reader)", { timeout: 30000 }, () => {
	let previousAgent: string | undefined;
	let agentDir: string;
	beforeEach(() => {
		previousAgent = process.env.PI_CODING_AGENT_DIR;
		agentDir = mkdtempSync(path.join(tmpdir(), "pi-web-tools-agent-"));
		process.env.PI_CODING_AGENT_DIR = agentDir;
	});
	afterEach(() => {
		if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgent;
	});

	it("uses pi's agent dir and the .pi project dir, with trust", async () => {
		const { readWebToolsMode } = await import("../index.ts");
		const cwd = mkdtempSync(path.join(tmpdir(), "pi-web-tools-cwd-"));
		writeSettings(globalConfigPath(agentDir), { webTools: "off" });
		writeSettings(projectConfigPath(cwd, ".pi"), { webTools: "confirm" });
		expect(readWebToolsMode(cwd, true)).toBe("confirm");
		expect(readWebToolsMode(cwd, false)).toBe("off");
	});

	it("a valid host value replaces the config.json resolution; an absent or invalid one leaves it", async () => {
		vi.resetModules();
		const { createPiClaudeAgentExtension, readWebToolsMode } = await import("../index.ts");
		let host: Record<string, unknown> = {};
		createPiClaudeAgentExtension({ getProviderSettings: () => host as never });
		const cwd = mkdtempSync(path.join(tmpdir(), "pi-web-tools-cwd-"));
		writeSettings(globalConfigPath(agentDir), { webTools: "off" });
		writeSettings(projectConfigPath(cwd, ".pi"), { webTools: "confirm" });

		host = { webTools: "auto" };
		expect(readWebToolsMode(cwd, true)).toBe("auto");
		expect(readWebToolsMode(cwd, false)).toBe("auto");
		host = { webTools: "off" };
		expect(readWebToolsMode(cwd, true)).toBe("off");

		host = { webTools: "maybe" };
		expect(readWebToolsMode(cwd, true)).toBe("confirm");
		expect(readWebToolsMode(cwd, false)).toBe("off");
		host = {};
		expect(readWebToolsMode(cwd, true)).toBe("confirm");
		expect(readWebToolsMode(cwd, false)).toBe("off");
		vi.resetModules();
	});

	it("loadProviderSettings never carries webTools, from the host or from config.json", async () => {
		vi.resetModules();
		const { createPiClaudeAgentExtension, loadProviderSettings } = await import("../index.ts");
		createPiClaudeAgentExtension({ getProviderSettings: () => ({ webTools: "off" }) });
		writeSettings(globalConfigPath(agentDir), { webTools: "confirm" });
		expect(loadProviderSettings()).not.toHaveProperty("webTools");
		vi.resetModules();
	});
});
