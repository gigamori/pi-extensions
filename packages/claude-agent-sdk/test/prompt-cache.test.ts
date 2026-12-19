import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeContext } from "@earendil-works/pi-ai";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import * as layouts from "../verify/prompt-layouts.mjs";

type CapturedCall = { prompt: unknown; options: Record<string, any> };

const captured = vi.hoisted(() => ({ calls: [] as CapturedCall[] }));

vi.mock("@anthropic-ai/claude-agent-sdk", () => {
	const modelInfos = [
		{ value: "haiku", displayName: "Claude Haiku", description: "Claude Haiku", supportsEffort: false },
	];
	const makeQuery = () => {
		const resultMessage = {
			type: "result",
			subtype: "success",
			is_error: false,
			result: "ok",
			modelUsage: {},
		};
		return {
			[Symbol.asyncIterator]() {
				let delivered = false;
				return {
					next: async () => {
						if (delivered) return { done: true, value: undefined };
						delivered = true;
						return { done: false, value: resultMessage };
					},
				};
			},
			getContextUsage: async () => ({}),
			interrupt: async () => {},
			close: () => {},
			return: async () => ({ done: true, value: undefined }),
			supportedModels: async () => modelInfos,
			initializationResult: async () => ({ models: modelInfos }),
		};
	};
	return {
		query: (args: CapturedCall) => {
			captured.calls.push(args);
			return makeQuery();
		},
		createSdkMcpServer: (config: { name: string }) => ({ type: "sdk", name: config.name, instance: {} }),
	};
});

const TTL_ENV = "CLAUDE_CODE_PROMPT_CACHE_TTL";
const FORCE_ENV = "FORCE_PROMPT_CACHING_5M";
const RESIDENT_ENV = "PI_CLAUDE_AGENT_SDK_RESIDENT";
const FLAT_WAIT_ENV = "PI_CLAUDE_AGENT_SDK_FLAT_WAIT";
const ENV_KEYS = ["PI_CODING_AGENT_DIR", "CLAUDE_CODE_EXECUTABLE", TTL_ENV, FORCE_ENV, RESIDENT_ENV, FLAT_WAIT_ENV] as const;
const savedEnv: Record<string, string | undefined> = {};

let agentDir: string;
let buildPromptBlocks: typeof import("../index.ts").buildPromptBlocks;
let loadProviderSettings: typeof import("../index.ts").loadProviderSettings;
let isResidentSessionEnabled: typeof import("../index.ts").isResidentSessionEnabled;
let streamSimple: (model: unknown, context: unknown, options?: unknown) => { result(): Promise<unknown> };
const sessionHandlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();

function bindSession(sessionId: string, cwd: string, projectTrusted: boolean): void {
	const handler = sessionHandlers.get("before_agent_start");
	if (!handler) throw new Error("before_agent_start was not registered");
	handler(
		{ messageType: "user", systemPrompt: "system" },
		{ cwd, isProjectTrusted: () => projectTrusted, sessionManager: { getSessionId: () => sessionId } },
	);
}

const model = { id: "haiku", api: "pi-claude-agent-sdk", provider: "pi-claude-agent-sdk" };

function contextWith(systemPrompt: string) {
	return normalizeContext({
		systemPrompt,
		messages: [{ role: "user", content: "hello", timestamp: 0 }],
		tools: [],
	});
}

async function runAndCaptureMainCalls(systemPrompt: string, options?: Record<string, unknown>): Promise<CapturedCall[]> {
	const before = captured.calls.length;
	await streamSimple(model, contextWith(systemPrompt), options).result();
	return captured.calls
		.slice(before)
		.filter((call) => typeof call.options?.systemPrompt === "string" && call.options.systemPrompt !== "");
}

type Block = { type: string; text?: string; [key: string]: unknown };
type Scenario = {
	name: string;
	messages: any[];
	toolNameMap?: Array<[string, string]>;
	toolWatchNote?: string;
	blocks: Block[];
};
type Segment = { kind: "text"; text: string } | { kind: "image"; block: Block };

const fixture = JSON.parse(
	readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures", "prompt-blocks-baseline.json"), "utf-8"),
) as { scenarios: Scenario[] };
const scenarios = new Map(fixture.scenarios.map((s) => [s.name, s]));

function scenario(name: string): Scenario {
	const found = scenarios.get(name);
	if (!found) throw new Error(`missing fixture scenario ${name}`);
	return found;
}

function build(s: Scenario, messages: any[] = s.messages, note: string | undefined = s.toolWatchNote): Block[] {
	const toolNames = s.toolNameMap ? new Map(s.toolNameMap) : undefined;
	return buildPromptBlocks({ messages } as never, toolNames, note) as Block[];
}

function isBytePrefix(shorter: Block[], longer: Block[]): boolean {
	return (
		shorter.length <= longer.length && shorter.every((block, i) => JSON.stringify(block) === JSON.stringify(longer[i]))
	);
}

function flatText(blocks: Block[]): string {
	return blocks
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("");
}

function segments(blocks: Block[]): Segment[] {
	const out: Segment[] = [];
	for (const block of blocks) {
		if (block.type !== "text") {
			out.push({ kind: "image", block });
			continue;
		}
		if (!block.text) continue;
		const last = out[out.length - 1];
		if (last?.kind === "text") last.text += block.text;
		else out.push({ kind: "text", text: block.text });
	}
	return out;
}

function sessionChain(): string[] {
	return [...scenarios.keys()].filter((name) => name.startsWith("agent-session/")).sort();
}

const PARALLEL_COUNTS = [1, 2, 7, 12, 20];

function parallelName(k: number, part: "base" | "next"): string {
	return `parallel/k=${String(k).padStart(2, "0")}/${part}`;
}

beforeAll(async () => {
	for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
	agentDir = mkdtempSync(join(tmpdir(), "pi-prompt-cache-test-"));
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.CLAUDE_CODE_EXECUTABLE = join(agentDir, "claude-stub");
	expect(resolve(getAgentDir())).toBe(resolve(agentDir));

	const registrations: Array<{ id: string; config: { streamSimple: typeof streamSimple } }> = [];
	const fakePi = {
		on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
			sessionHandlers.set(name, handler);
		},
		registerProvider: (id: string, config: { streamSimple: typeof streamSimple }) => {
			registrations.push({ id, config });
		},
	};
	const {
		default: register,
		buildPromptBlocks: build,
		loadProviderSettings: load,
		isResidentSessionEnabled: enabled,
	} = await import("../index.ts");
	buildPromptBlocks = build;
	loadProviderSettings = load;
	isResidentSessionEnabled = enabled;
	register(fakePi as never);
	await vi.waitFor(() => expect(registrations.length).toBeGreaterThanOrEqual(2));
	streamSimple = registrations[0].config.streamSimple;
});

afterAll(() => {
	for (const key of ENV_KEYS) {
		if (savedEnv[key] === undefined) delete process.env[key];
		else process.env[key] = savedEnv[key];
	}
	rmSync(agentDir, { recursive: true, force: true });
});

describe("query options passed by the provider", () => {
	it("titles the session after the pi session id and disables persistence", async () => {
		const nonce = "nonce-title-with-session";
		const calls = await runAndCaptureMainCalls(`system ${nonce}`, { sessionId: "abc-123" });
		expect(calls).toHaveLength(1);
		expect(calls[0].options.title).toBe("session:abc-123");
		expect(calls[0].options.persistSession).toBe(false);
	});

	it("reaches the request that carries the system prompt", async () => {
		const nonce = "nonce-system-prompt-capture";
		const calls = await runAndCaptureMainCalls(`system ${nonce}`, { sessionId: "abc-123" });
		expect(calls).toHaveLength(1);
		expect(calls[0].options.systemPrompt).toContain(nonce);
	});

	it("falls back to the constant title when the call has no session id", async () => {
		const withSession = await runAndCaptureMainCalls("system nonce-with-session", { sessionId: "abc-123" });
		const withoutSession = await runAndCaptureMainCalls("system nonce-without-session");
		expect(withoutSession).toHaveLength(1);
		expect(withoutSession[0].options.title).toBe("pi");
		expect(withoutSession[0].options.title).not.toBe(withSession[0].options.title);
		expect(withoutSession[0].options.persistSession).toBe(false);
	});
});

type SettingsBlock = Record<string, unknown> | null;
type TtlRun = {
	global?: SettingsBlock;
	project?: SettingsBlock;
	parent?: string;
	force?: Record<string, string>;
	trusted?: boolean;
	bound?: boolean;
};
type ChildEnv = Record<string, string | undefined>;

const ENV_ABSENT = "<absent>";

function forceKeysOf(env: Record<string, unknown>): string[] {
	return Object.keys(env).filter((key) => key.toUpperCase() === FORCE_ENV);
}

function clearForceEnv(): void {
	for (const key of forceKeysOf(process.env)) delete process.env[key];
}

function writeSettingsBlock(file: string, block: SettingsBlock): void {
	if (block === null) {
		rmSync(file, { force: true });
		return;
	}
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, JSON.stringify(block));
}

function globalConfigFile(): string {
	return join(agentDir, "extensions", "claude-agent-sdk", "config.json");
}

function projectConfigFile(projectDir: string): string {
	return join(projectDir, CONFIG_DIR_NAME, "extensions", "claude-agent-sdk", "config.json");
}

describe("promptCacheTtl setting", () => {
	let projectDir: string;
	let cwdSpy: MockInstance<typeof process.cwd>;

	beforeEach(() => {
		projectDir = mkdtempSync(join(tmpdir(), "pi-prompt-cache-cwd-"));
		cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(projectDir);
		delete process.env[TTL_ENV];
		clearForceEnv();
	});

	afterEach(() => {
		cwdSpy.mockRestore();
		rmSync(globalConfigFile(), { force: true });
		rmSync(projectDir, { recursive: true, force: true });
		clearForceEnv();
	});

	async function childEnvOfRun({
		global = null,
		project = null,
		parent,
		force = {},
		trusted = true,
		bound = true,
	}: TtlRun): Promise<ChildEnv> {
		expect(process.cwd()).toBe(projectDir);
		writeSettingsBlock(globalConfigFile(), global);
		writeSettingsBlock(projectConfigFile(projectDir), project);
		if (parent === undefined) delete process.env[TTL_ENV];
		else process.env[TTL_ENV] = parent;
		clearForceEnv();
		for (const [name, value] of Object.entries(force)) process.env[name] = value;
		if (bound) bindSession("ttl", projectDir, trusted);
		else sessionHandlers.get("session_shutdown")?.({}, { sessionManager: { getSessionId: () => "ttl" } });
		const calls = await runAndCaptureMainCalls("system nonce-prompt-cache-ttl", { sessionId: "ttl" });
		expect(calls).toHaveLength(1);
		return calls[0].options.env as ChildEnv;
	}

	async function ttlEnvOfRun(run: TtlRun): Promise<string> {
		const env = await childEnvOfRun(run);
		return Object.hasOwn(env, TTL_ENV) ? String(env[TTL_ENV]) : ENV_ABSENT;
	}

	it.each(["1h", "5m"])("sets the CLI TTL to %s", async (value) => {
		expect(await ttlEnvOfRun({ global: { promptCacheTtl: value } })).toBe(value);
	});

	it("adds no TTL variable for auto, for an unset key, and for each invalid value", async () => {
		const blocks: SettingsBlock[] = [
			null,
			{},
			{ strictMcpConfig: true },
			{ promptCacheTtl: "auto" },
			{ promptCacheTtl: "2h" },
			{ promptCacheTtl: "1H" },
			{ promptCacheTtl: "" },
			{ promptCacheTtl: 3600 },
			{ promptCacheTtl: true },
			{ promptCacheTtl: null },
			{ promptCacheTtl: ["1h"] },
		];
		for (const global of blocks) {
			expect(await ttlEnvOfRun({ global }), JSON.stringify(global)).toBe(ENV_ABSENT);
		}
	});

	it("keeps the parent environment value for auto, for an unset key, and for an invalid value", async () => {
		for (const global of [{ promptCacheTtl: "auto" }, {}, { promptCacheTtl: "2h" }, null] as SettingsBlock[]) {
			expect(await ttlEnvOfRun({ global, parent: "5m" }), JSON.stringify(global)).toBe("5m");
		}
	});

	it("lets 1h override a parent environment value of 5m", async () => {
		expect(await ttlEnvOfRun({ global: { promptCacheTtl: "1h" }, parent: "5m" })).toBe("1h");
	});

	it("lets 5m override a parent environment value of 1h", async () => {
		expect(await ttlEnvOfRun({ global: { promptCacheTtl: "5m" }, parent: "1h" })).toBe("5m");
	});

	it("drops the parent FORCE_PROMPT_CACHING_5M and sets the TTL to 1h for 1h", async () => {
		const env = await childEnvOfRun({ global: { promptCacheTtl: "1h" }, force: { [FORCE_ENV]: "1" } });
		expect(forceKeysOf(env)).toEqual([]);
		expect(env[TTL_ENV]).toBe("1h");
		expect(env.PI_CODING_AGENT_DIR).toBe(agentDir);
		expect(process.env[FORCE_ENV]).toBe("1");
	});

	it("drops a differently cased FORCE_PROMPT_CACHING_5M name for 1h", async () => {
		const force = { force_prompt_caching_5m: "1" };
		const kept = await childEnvOfRun({ global: { promptCacheTtl: "auto" }, force });
		expect(forceKeysOf(kept)).toHaveLength(1);
		const dropped = await childEnvOfRun({ global: { promptCacheTtl: "1h" }, force });
		expect(forceKeysOf(dropped)).toEqual([]);
	});

	it("keeps the parent FORCE_PROMPT_CACHING_5M and adds no TTL variable for auto", async () => {
		const env = await childEnvOfRun({ global: { promptCacheTtl: "auto" }, force: { [FORCE_ENV]: "1" } });
		expect(env[FORCE_ENV]).toBe("1");
		expect(Object.hasOwn(env, TTL_ENV)).toBe(false);
	});

	it("keeps the parent FORCE_PROMPT_CACHING_5M for 5m, for an unset key, and for an invalid value", async () => {
		for (const global of [{ promptCacheTtl: "5m" }, {}, { promptCacheTtl: "2h" }, null] as SettingsBlock[]) {
			const env = await childEnvOfRun({ global, force: { [FORCE_ENV]: "1" } });
			expect(env[FORCE_ENV], JSON.stringify(global)).toBe("1");
		}
	});

	it("keeps the global value when the project block does not carry the key", async () => {
		expect(await ttlEnvOfRun({ global: { promptCacheTtl: "5m" }, project: { strictMcpConfig: false } })).toBe("5m");
	});

	it("keeps the global value when the project value is invalid", async () => {
		expect(await ttlEnvOfRun({ global: { promptCacheTtl: "5m" }, project: { promptCacheTtl: "2h" } })).toBe("5m");
	});

	it("takes the project value when the project block carries a valid one", async () => {
		expect(await ttlEnvOfRun({ global: { promptCacheTtl: "5m" }, project: { promptCacheTtl: "1h" } })).toBe("1h");
		expect(await ttlEnvOfRun({ global: { promptCacheTtl: "1h" }, project: { promptCacheTtl: "auto" } })).toBe(ENV_ABSENT);
	});

	it("keeps the global value when the project is not trusted", async () => {
		const run = { global: { promptCacheTtl: "5m" }, project: { promptCacheTtl: "1h" } };
		expect(await ttlEnvOfRun({ ...run, trusted: false })).toBe("5m");
		expect(await ttlEnvOfRun({ ...run, trusted: true })).toBe("1h");
	});

	it("keeps the global value when no trusted session is recorded for the call", async () => {
		expect(
			await ttlEnvOfRun({ global: { promptCacheTtl: "5m" }, project: { promptCacheTtl: "1h" }, bound: false }),
		).toBe("5m");
	});
});

describe("residentSession setting", () => {
	let projectDir: string;
	let cwdSpy: MockInstance<typeof process.cwd>;

	beforeEach(() => {
		projectDir = mkdtempSync(join(tmpdir(), "pi-resident-cwd-"));
		cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(projectDir);
		delete process.env[RESIDENT_ENV];
		delete process.env[FLAT_WAIT_ENV];
	});

	afterEach(() => {
		cwdSpy.mockRestore();
		rmSync(globalConfigFile(), { force: true });
		rmSync(projectDir, { recursive: true, force: true });
		delete process.env[RESIDENT_ENV];
	});

	type ResidentRun = { global?: SettingsBlock; project?: SettingsBlock };

	function writeSettings({ global = null, project = null }: ResidentRun): void {
		expect(process.cwd()).toBe(projectDir);
		writeSettingsBlock(globalConfigFile(), global);
		writeSettingsBlock(projectConfigFile(projectDir), project);
	}

	function residentOf(run: ResidentRun): string {
		writeSettings(run);
		const settings = loadProviderSettings({ cwd: projectDir, projectTrusted: true });
		return Object.hasOwn(settings, "residentSession") ? String(settings.residentSession) : ENV_ABSENT;
	}

	function enabledOf(run: ResidentRun, env?: Record<string, string>): boolean {
		writeSettings(run);
		const scope = { cwd: projectDir, projectTrusted: true };
		return env === undefined
			? isResidentSessionEnabled(loadProviderSettings(scope))
			: isResidentSessionEnabled(loadProviderSettings(scope), env);
	}

	it.each(["on", "off"])("reads %s", (value) => {
		expect(residentOf({ global: { residentSession: value } })).toBe(value);
	});

	it("returns no key for an unset key and for each invalid value", () => {
		const blocks: SettingsBlock[] = [
			null,
			{},
			{ strictMcpConfig: true },
			{ residentSession: "ON" },
			{ residentSession: "On" },
			{ residentSession: "true" },
			{ residentSession: "" },
			{ residentSession: true },
			{ residentSession: false },
			{ residentSession: 1 },
			{ residentSession: null },
			{ residentSession: ["on"] },
		];
		for (const global of blocks) {
			expect(residentOf({ global }), JSON.stringify(global)).toBe(ENV_ABSENT);
		}
	});

	it("is on unless the setting is off", () => {
		const blocks: SettingsBlock[] = [null, {}, { residentSession: "on" }, { residentSession: "ON" }, { residentSession: true }];
		for (const global of blocks) {
			expect(enabledOf({ global }), JSON.stringify(global)).toBe(true);
		}
		expect(enabledOf({ global: { residentSession: "off" } })).toBe(false);
	});

	it("keeps the global value when the project block does not carry the key", () => {
		expect(residentOf({ global: { residentSession: "on" }, project: { strictMcpConfig: false } })).toBe("on");
		expect(enabledOf({ global: { residentSession: "on" }, project: { strictMcpConfig: false } })).toBe(true);
	});

	it("keeps the global value when the project value is invalid", () => {
		expect(residentOf({ global: { residentSession: "on" }, project: { residentSession: "ON" } })).toBe("on");
		expect(residentOf({ global: { residentSession: "off" }, project: { residentSession: true } })).toBe("off");
	});

	it("takes the project value when the project block carries a valid one", () => {
		expect(residentOf({ global: { residentSession: "on" }, project: { residentSession: "off" } })).toBe("off");
		expect(residentOf({ global: { residentSession: "off" }, project: { residentSession: "on" } })).toBe("on");
		expect(enabledOf({ global: { residentSession: "on" }, project: { residentSession: "off" } })).toBe(false);
		expect(enabledOf({ global: { residentSession: "off" }, project: { residentSession: "on" } })).toBe(true);
	});

	it("lets the kill switch override on", () => {
		const run = { global: { residentSession: "on" } };
		expect(enabledOf(run, {})).toBe(true);
		expect(enabledOf(run, { [RESIDENT_ENV]: "off" })).toBe(false);
		expect(enabledOf({ ...run, project: { residentSession: "on" } }, { [RESIDENT_ENV]: "off" })).toBe(false);
	});

	it("ignores every kill switch value other than off", () => {
		for (const value of ["on", "", "0", "false", "1", "OFF", "Off", " off", "off "]) {
			expect(enabledOf({ global: { residentSession: "on" } }, { [RESIDENT_ENV]: value }), JSON.stringify(value)).toBe(true);
		}
	});

	it("keeps the mode off with the setting off whatever the kill switch says", () => {
		expect(enabledOf({ global: { residentSession: "off" } }, { [RESIDENT_ENV]: "on" })).toBe(false);
		expect(enabledOf({ global: null }, { [RESIDENT_ENV]: "on" })).toBe(true);
		expect(enabledOf({ global: null }, { [RESIDENT_ENV]: "off" })).toBe(false);
	});

	it("reads the kill switch from the process environment on every call", () => {
		const run = { global: { residentSession: "on" } };
		expect(enabledOf(run)).toBe(true);
		process.env[RESIDENT_ENV] = "off";
		expect(enabledOf(run)).toBe(false);
		process.env[RESIDENT_ENV] = "on";
		expect(enabledOf(run)).toBe(true);
		process.env[RESIDENT_ENV] = "off";
		expect(enabledOf(run)).toBe(false);
		delete process.env[RESIDENT_ENV];
		expect(enabledOf(run)).toBe(true);
	});

	describe("calls", () => {
		async function callShape(call: CapturedCall): Promise<string> {
			const messages: unknown[] = [];
			for await (const message of call.prompt as AsyncIterable<unknown>) messages.push(message);
			return JSON.stringify({ options: call.options, prompt: messages }, (_key, value) =>
				typeof value === "function" ? "<function>" : value,
			);
		}

		async function runTwice(run: ResidentRun): Promise<CapturedCall[]> {
			writeSettings(run);
			const first = await runAndCaptureMainCalls("system nonce-resident-inert", { sessionId: "resident-inert" });
			const second = await runAndCaptureMainCalls("system nonce-resident-inert", { sessionId: "resident-inert" });
			return [...first, ...second];
		}

		it("keep the flatten query options and a single prompt message for off", async () => {
			const off = await runTwice({ global: { residentSession: "off" } });
			expect(off).toHaveLength(2);
			for (const call of off) {
				expect(call.options).not.toHaveProperty("canUseTool");
				expect(call.options.permissionMode).toBe("dontAsk");
				expect(call.options.allowedTools).toEqual([]);
				expect(call.options).not.toHaveProperty("settings");
			}
			const shapes = await Promise.all(off.map(callShape));
			expect(shapes[1]).toEqual(shapes[0]);
			expect((JSON.parse(shapes[0]) as { prompt: unknown[] }).prompt).toHaveLength(1);
		});

		it("take the flatten path for on with the kill switch", async () => {
			process.env[RESIDENT_ENV] = "off";
			const killed = await runTwice({ global: { residentSession: "on" } });
			expect(killed).toHaveLength(2);
			for (const call of killed) {
				expect(call.options).not.toHaveProperty("canUseTool");
				expect(call.options.allowedTools).toEqual([]);
				expect(call.options).not.toHaveProperty("settings");
			}
			const shapes = await Promise.all(killed.map(callShape));
			expect((JSON.parse(shapes[0]) as { prompt: unknown[] }).prompt).toHaveLength(1);
		});

		it("differ when an unrelated setting differs, so the comparison can fail", async () => {
			const off = await runTwice({ global: { residentSession: "off" } });
			const other = await runTwice({ global: { residentSession: "off", promptCacheTtl: "1h" } });
			expect(await Promise.all(other.map(callShape))).not.toEqual(await Promise.all(off.map(callShape)));
		});
	});
});

describe("host provider settings", () => {
	let projectDir: string;
	let cwdSpy: MockInstance<typeof process.cwd>;
	let hostSettings: Record<string, unknown> = {};

	beforeAll(async () => {
		const { createPiClaudeAgentExtension } = await import("../index.ts");
		createPiClaudeAgentExtension({ getProviderSettings: () => hostSettings as never });
	});

	beforeEach(() => {
		projectDir = mkdtempSync(join(tmpdir(), "pi-host-settings-cwd-"));
		cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(projectDir);
	});

	afterEach(() => {
		hostSettings = {};
		cwdSpy.mockRestore();
		rmSync(globalConfigFile(), { force: true });
		rmSync(projectDir, { recursive: true, force: true });
	});

	it("replaces each config.json value with the host's valid value", () => {
		writeSettingsBlock(globalConfigFile(), {
			residentSession: "on",
			promptCacheTtl: "5m",
			settingSources: ["user"],
			strictMcpConfig: false,
		});
		hostSettings = { residentSession: "off", promptCacheTtl: "1h", settingSources: [], strictMcpConfig: true };
		expect(loadProviderSettings()).toEqual(hostSettings);
	});

	it("keeps the config.json value when the host value is absent or invalid", () => {
		writeSettingsBlock(globalConfigFile(), { residentSession: "off", promptCacheTtl: "5m" });
		hostSettings = { residentSession: "ON", promptCacheTtl: undefined };
		const settings = loadProviderSettings();
		expect(settings.residentSession).toBe("off");
		expect(settings.promptCacheTtl).toBe("5m");
	});
});

describe("prompt block prefix stability", () => {
	it("keeps each request's blocks as a prefix of the next request's blocks across an agent session", () => {
		const names = sessionChain();
		expect(names.length).toBeGreaterThanOrEqual(8);
		for (let i = 1; i < names.length; i++) {
			const earlier = build(scenario(names[i - 1]));
			const later = build(scenario(names[i]));
			expect(later.length, `${names[i - 1]} -> ${names[i]}`).toBeGreaterThan(earlier.length);
			expect(isBytePrefix(earlier, later), `${names[i - 1]} -> ${names[i]}`).toBe(true);
		}
	});

	it.each(PARALLEL_COUNTS)("keeps the blocks before a turn of %i parallel tool results as a prefix", (k) => {
		const earlier = build(scenario(parallelName(k, "base")));
		const later = build(scenario(parallelName(k, "next")));
		expect(isBytePrefix(earlier, later)).toBe(true);
	});

	it("keeps the blocks without the tool-watch note as a prefix of the blocks with it", () => {
		const s = scenario("tool-watch-note");
		const without = build(s, s.messages, "");
		const withNote = build(s);
		expect(isBytePrefix(without, withNote)).toBe(true);
		const added = withNote.slice(without.length);
		expect(added).toHaveLength(2);
		expect(added[0].text).toBe("\n\nRECOVERED TOOL RESULTS:\n");
		expect(added[1].text).toBe(s.toolWatchNote?.trim());
	});

	it("keeps the blocks as a prefix when a user message follows tool results", () => {
		const steering = [
			{ role: "user", content: "Actually, stop.", timestamp: 1000 },
			{
				role: "user",
				content: [
					{ type: "text", text: "look" },
					{ type: "image", data: "IIII", mimeType: "image/png" },
				],
				timestamp: 1001,
			},
		];
		for (const name of ["agent-session/06", "agent-session/25"]) {
			const s = scenario(name);
			const earlier = build(s);
			for (const message of steering) {
				expect(isBytePrefix(earlier, build(s, [...s.messages, message])), name).toBe(true);
			}
		}
	});

	it("keeps the blocks as a prefix when the earlier context ends in an assistant message", () => {
		const s = scenario("agent-session/27");
		expect(s.messages[25].role).toBe("assistant");
		const earlier = build(s, s.messages.slice(0, 26));
		expect(isBytePrefix(earlier, build(s))).toBe(true);
	});

	it("detects a changed character in an earlier message", () => {
		const names = sessionChain();
		const earlier = build(scenario(names[names.length - 2]));
		const laterScenario = scenario(names[names.length - 1]);
		expect(isBytePrefix(earlier, build(laterScenario))).toBe(true);

		const userChanged = structuredClone(laterScenario.messages);
		userChanged[0].content = `X${String(userChanged[0].content).slice(1)}`;
		expect(isBytePrefix(earlier, build(laterScenario, userChanged))).toBe(false);

		const toolResultChanged = structuredClone(laterScenario.messages);
		toolResultChanged[2].content[0].text = "line1\nline3";
		expect(isBytePrefix(earlier, build(laterScenario, toolResultChanged))).toBe(false);
	});

	it("ignores a changed character that sits after the earlier request's last message", () => {
		const names = sessionChain();
		const earlierScenario = scenario(names[names.length - 2]);
		const laterScenario = scenario(names[names.length - 1]);
		const tailChanged = structuredClone(laterScenario.messages);
		const last = tailChanged[tailChanged.length - 1];
		last.content = `${String(last.content)}!`;
		expect(tailChanged.length).toBeGreaterThan(earlierScenario.messages.length);
		expect(isBytePrefix(build(earlierScenario), build(laterScenario, tailChanged))).toBe(true);
	});
});

describe("blocks added per turn of parallel tool results", () => {
	it.each(PARALLEL_COUNTS)("adds at most two blocks for %i parallel text tool results", (k) => {
		const growth = build(scenario(parallelName(k, "next"))).length - build(scenario(parallelName(k, "base"))).length;
		expect(growth).toBeLessThanOrEqual(2);
		expect(growth).toBe(1);
	});

	it.each(PARALLEL_COUNTS)("reports the previous layout's growth for %i parallel tool results as over two", (k) => {
		const growth = scenario(parallelName(k, "next")).blocks.length - scenario(parallelName(k, "base")).blocks.length;
		expect(growth).toBe(2 + 2 * k);
		expect(growth).toBeGreaterThan(2);
		if (k >= 12) expect(growth).toBeGreaterThan(20);
	});
});

describe("prompt text and image positions", () => {
	it("matches the baseline text and image positions for every baseline scenario", () => {
		expect(fixture.scenarios.length).toBeGreaterThanOrEqual(30);
		const mismatches: string[] = [];
		for (const s of fixture.scenarios) {
			const blocks = build(s);
			if (flatText(blocks) !== flatText(s.blocks)) mismatches.push(`${s.name}: concatenated text`);
			if (JSON.stringify(segments(blocks)) !== JSON.stringify(segments(s.blocks))) {
				mismatches.push(`${s.name}: text and image segments`);
			}
		}
		expect(mismatches).toEqual([]);
	});

	it("leaves contexts without assistant or tool result messages byte-identical to the baseline", () => {
		const userOnly = fixture.scenarios.filter(
			(s) => !s.messages.some((m) => m.role === "assistant" || m.role === "toolResult"),
		);
		expect(userOnly.length).toBeGreaterThanOrEqual(9);
		for (const s of userOnly) expect(build(s), s.name).toEqual(s.blocks);
	});

	it("uses fewer blocks than the baseline for contexts that carry two or more assistant or tool result messages", () => {
		const withRuns = fixture.scenarios.filter(
			(s) => s.messages.filter((m) => m.role === "assistant" || m.role === "toolResult").length >= 2,
		);
		expect(withRuns.length).toBeGreaterThanOrEqual(20);
		for (const s of withRuns) expect(build(s).length, s.name).toBeLessThan(s.blocks.length);
	});

	it("puts an assistant message and its tool results in one text block", () => {
		const blocks = build(scenario("parallel/k=02/next"));
		expect(blocks.every((block) => block.type === "text")).toBe(true);
		expect(blocks.map((block) => block.text)).toEqual([
			"USER:\n",
			"Start.",
			"\n\nASSISTANT:\nFirst.\nHistorical tool call (non-executable): bash args={\"command\":\"pwd\"}\n\nTOOL RESULT (historical bash, id=q0):\n/path/to/dir",
			"\n\nASSISTANT:\nParallel.\nHistorical tool call (non-executable): bash args={\"command\":\"echo 0\"}\nHistorical tool call (non-executable): bash args={\"command\":\"echo 1\"}\n\nTOOL RESULT (historical bash, id=r0):\nout 0\n\nTOOL RESULT (historical bash, id=r1):\nout 1",
		]);
	});

	it("starts a run at a tool result that follows a user message", () => {
		const blocks = build(scenario("orphan/tool-result-after-user"));
		expect(blocks.map((block) => block.text)).toEqual([
			"USER:\n",
			"hi",
			"\n\nTOOL RESULT (historical bash, id=o2):\norphan after user\n\nTOOL RESULT (historical bash, id=o3):\nsecond",
			"\n\nUSER:\n",
			"next",
		]);
	});

	it("keeps images as their own blocks in the baseline order", () => {
		const s = scenario("agent-session/06");
		const images = (blocks: Block[]) => blocks.filter((block) => block.type === "image");
		expect(images(s.blocks)).toHaveLength(1);
		expect(images(build(s))).toEqual(images(s.blocks));
	});

	it("detects a changed character, a dropped separator and a moved image", () => {
		const s = scenario("agent-session/06");
		const current = build(s);
		expect(flatText(current)).toBe(flatText(s.blocks));
		expect(segments(current)).toEqual(segments(s.blocks));

		const withTextBlock = (needle: string, mutate: (text: string) => string): Block[] => {
			const copy = structuredClone(current);
			const target = copy.find((block) => block.type === "text" && block.text?.includes(needle));
			target!.text = mutate(target!.text!);
			return copy;
		};

		const charChanged = withTextBlock("match:", (text) => text.replace("match:", "matcH:"));
		expect(flatText(charChanged)).not.toBe(flatText(s.blocks));
		expect(segments(charChanged)).not.toEqual(segments(s.blocks));

		const separatorDropped = withTextBlock("\n\nTOOL RESULT", (text) => text.replace("\n\nTOOL RESULT", "\nTOOL RESULT"));
		expect(flatText(separatorDropped)).not.toBe(flatText(s.blocks));
		expect(segments(separatorDropped)).not.toEqual(segments(s.blocks));

		const imageIndex = current.findIndex((block) => block.type === "image");
		const imageMoved = [...current.slice(0, imageIndex), ...current.slice(imageIndex + 1), current[imageIndex]];
		expect(flatText(imageMoved)).toBe(flatText(s.blocks));
		expect(segments(imageMoved)).not.toEqual(segments(s.blocks));
	});
});

describe("a resume prompt after a request that failed", () => {
	const start = { role: "user", content: "Do the task.", timestamp: 0 };
	const failed = {
		role: "assistant",
		content: [],
		stopReason: "error",
		errorMessage: "Subprocess failed: You've hit your session limit \u00b7 resets 10pm (Asia/Tokyo)",
		api: "pi-claude-agent-sdk",
		provider: "pi-claude-agent-sdk",
		model: "haiku",
		timestamp: 1,
	};
	const resumeText =
		"[usage-limit-resume 3f9a01c2] The previous request failed because the provider usage limit was reached. The limit has reset. Continue the task from where it stopped.";
	const resume = { role: "user", content: [{ type: "text", text: resumeText }], timestamp: 2 };

	it("renders the failed assistant with no content as an empty ASSISTANT: heading before the resume", () => {
		const blocks = buildPromptBlocks({ messages: [start, failed, resume] } as never, undefined) as Block[];
		expect(blocks.every((block) => block.type === "text")).toBe(true);
		expect(blocks.map((block) => block.text)).toEqual([
			"USER:\n",
			"Do the task.",
			"\n\nASSISTANT:\n",
			"\n\nUSER:\n",
			resumeText,
		]);
	});

	it("has no empty ASSISTANT: heading when the context holds no failed assistant", () => {
		const blocks = buildPromptBlocks({ messages: [start, resume] } as never, undefined) as Block[];
		expect(flatText(blocks)).not.toContain("ASSISTANT:");
		expect(blocks.map((block) => block.text)).toEqual(["USER:\n", "Do the task.", "\n\nUSER:\n", resumeText]);
	});
});

describe("billed run helpers", () => {
	const namesOf = (s: Scenario) => (s.toolNameMap ? new Map(s.toolNameMap) : undefined);

	it("reproduces the recorded pre-change output in every scenario", () => {
		expect(fixture.scenarios.length).toBeGreaterThan(0);
		for (const s of fixture.scenarios) {
			expect(layouts.buildBlocksOld({ messages: s.messages }, namesOf(s), s.toolWatchNote), s.name).toEqual(s.blocks);
		}
	});

	it("reproduces the shipped output in every scenario and in every history of the billed run", () => {
		for (const s of fixture.scenarios) {
			expect(layouts.buildBlocksNew({ messages: s.messages }, namesOf(s), s.toolWatchNote), s.name).toEqual(build(s));
		}
		for (const context of [...layouts.hTurnContexts(), layouts.hWarmupContext()]) {
			expect(layouts.buildBlocksNew(context, undefined)).toEqual(buildPromptBlocks(context as never, undefined));
		}
	});

	it("tells the shipped layout from the pre-change layout on the parallel turn", () => {
		const s = scenario(parallelName(12, "next"));
		expect(layouts.buildBlocksOld({ messages: s.messages }, namesOf(s))).toEqual(s.blocks);
		expect(layouts.buildBlocksNew({ messages: s.messages }, namesOf(s))).not.toEqual(s.blocks);
		const [first, second] = layouts.hTurnContexts();
		const shippedAdded = buildPromptBlocks(second as never, undefined).length - buildPromptBlocks(first as never, undefined).length;
		const oldAdded = layouts.buildBlocksOld(second).length - layouts.buildBlocksOld(first).length;
		expect(shippedAdded).toBeLessThanOrEqual(2);
		expect(oldAdded).toBeGreaterThan(20);
	});

	it("applies the read-back rule to the recorded billed series", () => {
		const verdicts = layouts.RECORDED_SERIES.map((series: { turns: unknown }) => layouts.incrementalReads(series.turns));
		expect(verdicts).toEqual([
			[true, true],
			[false, false],
			[true, true],
			[false, true],
			[false, true],
			[false, false],
		]);
	});

	it("builds the warm-up and turn 1 as the same blocks in both layouts, and starts the warm-up apart from turn 1", () => {
		const warmup = layouts.hWarmupContext();
		const [first] = layouts.hTurnContexts();
		for (const context of [warmup, first]) {
			expect(layouts.buildBlocksNew(context)).toEqual(layouts.buildBlocksOld(context));
		}
		const warmupBlocks = layouts.buildBlocksNew(warmup);
		const firstBlocks = layouts.buildBlocksNew(first);
		expect(warmupBlocks).toHaveLength(2);
		expect(warmupBlocks[1].text.slice(0, 16)).not.toBe(firstBlocks[1].text.slice(0, 16));
		for (const block of [...warmupBlocks, ...firstBlocks]) expect(block.text.startsWith("/")).toBe(false);
		expect(layouts.hWarmupContext()).toEqual(warmup);
	});

	it("tells the recorded 28-token difference in turn 1 from the 1-token differences in later turns", () => {
		for (const pair of layouts.RECORDED_TURN_TOTAL_PAIRS) {
			expect(layouts.turn1Agrees(pair.a, pair.b), pair.name).toBe(pair.agree);
			expect(layouts.turn1Agrees(pair.b, pair.a), pair.name).toBe(pair.agree);
		}
		const [turn1] = layouts.RECORDED_TURN_TOTAL_PAIRS;
		expect(layouts.turnTotal(turn1.a)).toBe(3321);
		expect(layouts.turnTotal(turn1.b)).toBe(3349);
	});

	it("accepts a difference up to the tolerance and rejects one more, counting input as well as cache tokens", () => {
		const base = { input: 3, cacheRead: 0, cacheWrite: 3000 };
		const tolerance = layouts.TURN1_TOTAL_TOLERANCE;
		expect(layouts.turn1Agrees(base, { ...base, cacheWrite: base.cacheWrite + tolerance })).toBe(true);
		expect(layouts.turn1Agrees(base, { ...base, cacheWrite: base.cacheWrite + tolerance + 1 })).toBe(false);
		expect(layouts.turn1Agrees(base, { input: 3, cacheRead: 100, cacheWrite: 2900 + tolerance })).toBe(true);
		expect(layouts.turn1Agrees(base, { ...base, input: base.input + tolerance + 1 })).toBe(false);
		expect(layouts.turn1Agrees({ cacheRead: 0, cacheWrite: 3000 }, { input: 0, cacheRead: 0, cacheWrite: 3000 })).toBe(true);
	});

	it("changes its verdict when the ratio is raised or the previous turn wrote nothing", () => {
		const resident = layouts.RECORDED_SERIES[2].turns;
		expect(layouts.incrementalReads(resident, 1)).toEqual([false, true]);
		expect(layouts.incrementalReads(resident)).toEqual([true, true]);
		expect(layouts.incrementalRead({ cacheRead: 0, cacheWrite: 0 }, { cacheRead: 0, cacheWrite: 10 })).toBe(false);
		expect(layouts.incrementalRead({ cacheRead: 10000, cacheWrite: 100 }, { cacheRead: 150, cacheWrite: 0 })).toBe(false);
		expect(layouts.incrementalRead({ cacheRead: 10000, cacheWrite: 100 }, { cacheRead: 9100, cacheWrite: 0 })).toBe(true);
	});
});
