import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeContext } from "@earendil-works/pi-ai";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";

type CapturedCall = { prompt: unknown; options: Record<string, any> };

const captured = vi.hoisted(() => ({ calls: [] as CapturedCall[] }));

vi.mock("@anthropic-ai/claude-agent-sdk", () => {
	const modelInfos = [
		{ value: "haiku", displayName: "Claude Haiku", description: "Claude Haiku", supportsEffort: false },
	];
	const makeQuery = () => {
		const resultMessage = { type: "result", subtype: "success", is_error: false, result: "ok", modelUsage: {} };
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

const ENV_KEYS = ["PI_CODING_AGENT_DIR", "CLAUDE_CODE_EXECUTABLE", "PI_CLAUDE_AGENT_SDK_RESIDENT"] as const;
const savedEnv: Record<string, string | undefined> = {};
const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
const host: { value: Record<string, unknown> } = { value: {} };

let agentDir: string;
let projectDir: string;
let index: typeof import("../index.ts");
let streamSimple: (model: unknown, context: unknown, options?: unknown) => { result(): Promise<unknown> };
let cwdSpy: MockInstance<typeof process.cwd>;

const model = { id: "haiku", api: "pi-claude-agent-sdk", provider: "pi-claude-agent-sdk" };
const PROJECT_BLOCK = { settingSources: ["project"], strictMcpConfig: false, promptCacheTtl: "1h", residentSession: "off" };

function writeBlock(file: string, block: Record<string, unknown>): void {
	mkdirSync(join(file, ".."), { recursive: true });
	writeFileSync(file, JSON.stringify(block));
}

const globalFile = () => join(agentDir, "extensions", "claude-agent-sdk", "config.json");
const projectFile = () => join(projectDir, CONFIG_DIR_NAME, "extensions", "claude-agent-sdk", "config.json");

function ctxOf(sessionId: string, cwd: string, trusted: boolean | "throws") {
	return {
		cwd,
		model: undefined,
		isProjectTrusted: () => {
			if (trusted === "throws") throw new Error("context is stale");
			return trusted;
		},
		sessionManager: { getSessionId: () => sessionId, getBranch: () => [] },
	};
}

function emit(event: "session_start" | "model_select" | "before_agent_start" | "session_shutdown", ctx: unknown) {
	const handler = handlers.get(event);
	if (!handler) throw new Error(`${event} was not registered`);
	return handler({ systemPrompt: "system", model: undefined, ...(event === "before_agent_start" && { messageType: "user" }) }, ctx);
}

async function mainCall(options?: Record<string, unknown>): Promise<CapturedCall> {
	const before = captured.calls.length;
	const context = normalizeContext({
		systemPrompt: "system nonce-trust",
		messages: [{ role: "user", content: "hello", timestamp: 0 }],
		tools: [],
	});
	await streamSimple(model, context, options).result();
	const calls = captured.calls
		.slice(before)
		.filter((call) => typeof call.options?.systemPrompt === "string" && call.options.systemPrompt !== "");
	expect(calls).toHaveLength(1);
	return calls[0]!;
}

beforeAll(async () => {
	for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
	agentDir = mkdtempSync(join(tmpdir(), "pi-provider-trust-agent-"));
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.CLAUDE_CODE_EXECUTABLE = join(agentDir, "claude-stub");
	process.env.PI_CLAUDE_AGENT_SDK_RESIDENT = "off";
	const registrations: Array<{ config: { streamSimple: typeof streamSimple } }> = [];
	const fakePi = {
		on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
			handlers.set(name, handler);
		},
		registerProvider: (_id: string, config: { streamSimple: typeof streamSimple }) => {
			registrations.push({ config });
		},
	};
	writeBlock(globalFile(), { entrypoint: "catalog-label" });
	index = await import("../index.ts");
	host.value = { entrypoint: "host-catalog-label" };
	index.createPiClaudeAgentExtension({ getProviderSettings: () => host.value })(fakePi as never);
	host.value = {};
	await vi.waitFor(() => expect(registrations.length).toBeGreaterThanOrEqual(1));
	streamSimple = registrations[0]!.config.streamSimple;
});

afterAll(() => {
	for (const key of ENV_KEYS) {
		if (savedEnv[key] === undefined) delete process.env[key];
		else process.env[key] = savedEnv[key];
	}
	rmSync(agentDir, { recursive: true, force: true });
});

beforeEach(() => {
	projectDir = mkdtempSync(join(tmpdir(), "pi-provider-trust-project-"));
	cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(join(projectDir, "elsewhere"));
	writeBlock(globalFile(), { promptCacheTtl: "5m" });
	writeBlock(projectFile(), PROJECT_BLOCK);
});

afterEach(() => {
	cwdSpy.mockRestore();
	rmSync(globalFile(), { force: true });
	rmSync(projectDir, { recursive: true, force: true });
});

describe("readProviderSettings", () => {
	const read = (over: Partial<Parameters<typeof index.readProviderSettings>[0]> = {}) =>
		index.readProviderSettings({
			cwd: projectDir,
			projectTrusted: true,
			agentDir,
			configDirName: CONFIG_DIR_NAME,
			...over,
		});

	it("lets a trusted project's valid values replace the global ones", () => {
		expect(read()).toMatchObject({ settingSources: ["project"], strictMcpConfig: false, promptCacheTtl: "1h", residentSession: "off" });
	});

	it("reads only the global block for an untrusted project, whatever the project file holds", () => {
		const settings = read({ projectTrusted: false });
		expect(settings.promptCacheTtl).toBe("5m");
		expect(settings.settingSources).toBeUndefined();
		expect(settings.strictMcpConfig).toBeUndefined();
		expect(settings.residentSession).toBeUndefined();
	});

	it("reads no project file without a working directory", () => {
		expect(read({ cwd: undefined }).promptCacheTtl).toBe("5m");
	});

	it("reads the given directory, never the process working directory", () => {
		const other = mkdtempSync(join(tmpdir(), "pi-provider-trust-other-"));
		try {
			expect(read({ cwd: other }).promptCacheTtl).toBe("5m");
		} finally {
			rmSync(other, { recursive: true, force: true });
		}
		cwdSpy.mockReturnValue(projectDir);
		expect(read({ cwd: join(projectDir, "elsewhere") }).promptCacheTtl).toBe("5m");
	});

	it("keeps a global value the trusted project file does not carry or carries invalid", () => {
		writeBlock(projectFile(), { promptCacheTtl: "2h" });
		expect(read().promptCacheTtl).toBe("5m");
	});

	it("keeps a global settingSources and strictMcpConfig the trusted project file does not carry", () => {
		writeBlock(globalFile(), { settingSources: ["user"], strictMcpConfig: false });
		writeBlock(projectFile(), { promptCacheTtl: "1h" });
		expect(read()).toEqual({ settingSources: ["user"], strictMcpConfig: false, promptCacheTtl: "1h" });
	});
});

describe("config.json layers", () => {
	const readWith = (over: Partial<Parameters<typeof index.readProviderSettings>[0]> = {}) => {
		const warnings: string[] = [];
		const settings = index.readProviderSettings(
			{ cwd: projectDir, projectTrusted: true, agentDir, configDirName: CONFIG_DIR_NAME, ...over },
			(message) => warnings.push(message),
		);
		return { settings, warnings };
	};
	const GLOBAL_VALUES = { settingSources: ["user"], strictMcpConfig: true, promptCacheTtl: "5m", residentSession: "on" };

	it("gives no value and no warning when neither file exists", () => {
		rmSync(globalFile(), { force: true });
		rmSync(projectFile(), { force: true });
		expect(readWith()).toEqual({ settings: {}, warnings: [] });
	});

	it("takes every value of the global file when only that file exists", () => {
		rmSync(projectFile(), { force: true });
		writeBlock(globalFile(), { ...GLOBAL_VALUES, entrypoint: "user-label" });
		expect(readWith()).toEqual({ settings: { ...GLOBAL_VALUES, entrypoint: "user-label" }, warnings: [] });
	});

	it("lets every workspace key of a trusted project replace the global value", () => {
		writeBlock(globalFile(), GLOBAL_VALUES);
		expect(readWith()).toEqual({ settings: PROJECT_BLOCK, warnings: [] });
	});

	it("neither reads nor warns about the project file of an untrusted project", () => {
		writeFileSync(projectFile(), "{not json");
		expect(readWith({ projectTrusted: false })).toEqual({ settings: { promptCacheTtl: "5m" }, warnings: [] });
		writeBlock(projectFile(), { ...PROJECT_BLOCK, entrypoint: "project-label" });
		expect(readWith({ projectTrusted: false })).toEqual({ settings: { promptCacheTtl: "5m" }, warnings: [] });
	});

	it("ignores a workspace entrypoint with a warning, and takes the same value from the global file", () => {
		writeBlock(projectFile(), { ...PROJECT_BLOCK, entrypoint: "project-label" });
		const fromProject = readWith();
		expect(fromProject.settings).toEqual(PROJECT_BLOCK);
		expect(fromProject.warnings).toHaveLength(1);
		expect(fromProject.warnings[0]).toContain("entrypoint");
		expect(fromProject.warnings[0]).toContain(projectFile());
		writeBlock(globalFile(), { promptCacheTtl: "5m", entrypoint: "project-label" });
		writeBlock(projectFile(), PROJECT_BLOCK);
		expect(readWith()).toEqual({ settings: { ...PROJECT_BLOCK, entrypoint: "project-label" }, warnings: [] });
	});

	it.each([
		["settingSources", ["user", "everything"]],
		["strictMcpConfig", "false"],
		["promptCacheTtl", "2h"],
		["residentSession", "ON"],
		["webTools", "OFF"],
	])("warns about an invalid workspace %s and keeps the global value", (key, value) => {
		writeBlock(globalFile(), GLOBAL_VALUES);
		writeBlock(projectFile(), { [key]: value });
		expect(readWith()).toEqual({ settings: GLOBAL_VALUES, warnings: [`invalid ${key} in ${projectFile()} — ignored`] });
	});

	it.each(["bad\nlabel", 42])("warns about an invalid global entrypoint %j and leaves it unset", (entrypoint) => {
		writeBlock(globalFile(), { promptCacheTtl: "5m", entrypoint });
		expect(readWith({ projectTrusted: false })).toEqual({
			settings: { promptCacheTtl: "5m" },
			warnings: [`invalid entrypoint in ${globalFile()} — ignored`],
		});
	});

	it.each(["{not json", "[]", "null", '"text"'])("skips a whole workspace file holding %s, with a warning", (raw) => {
		writeFileSync(projectFile(), raw);
		const { settings, warnings } = readWith();
		expect(settings).toEqual({ promptCacheTtl: "5m" });
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain(projectFile());
	});

	it("skips a whole global file with malformed JSON, with a warning, and still reads the workspace file", () => {
		writeFileSync(globalFile(), "{not json");
		const { settings, warnings } = readWith();
		expect(settings).toEqual(PROJECT_BLOCK);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain(globalFile());
	});

	it("reads neither settings.json block, global or project, and takes the same values from config.json", () => {
		const oldGlobal = join(agentDir, "settings.json");
		const oldProject = join(projectDir, CONFIG_DIR_NAME, "settings.json");
		rmSync(globalFile(), { force: true });
		rmSync(projectFile(), { force: true });
		try {
			writeBlock(oldGlobal, { claudeAgentSdkProvider: { promptCacheTtl: "5m", entrypoint: "old-label" } });
			writeBlock(oldProject, { claudeAgentSdkProvider: { residentSession: "off" } });
			expect(readWith()).toEqual({ settings: {}, warnings: [] });
			writeBlock(globalFile(), { promptCacheTtl: "5m", entrypoint: "old-label" });
			writeBlock(projectFile(), { residentSession: "off" });
			expect(readWith()).toEqual({
				settings: { promptCacheTtl: "5m", entrypoint: "old-label", residentSession: "off" },
				warnings: [],
			});
		} finally {
			rmSync(oldGlobal, { force: true });
		}
	});

	it("prints each config warning once however often the config is read", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			writeFileSync(globalFile(), "{once-per-message");
			index.loadProviderSettings();
			index.loadProviderSettings();
			const printed = warn.mock.calls.map((call) => String(call[0])).filter((line) => line.includes(globalFile()));
			expect(printed).toHaveLength(1);
		} finally {
			warn.mockRestore();
		}
	});
});

describe("loadProviderSettings", () => {
	it("reads no project file without a scope", () => {
		expect(index.loadProviderSettings().promptCacheTtl).toBe("5m");
		expect(index.loadProviderSettings().settingSources).toBeUndefined();
	});

	it("reads the project file of a trusted scope and not of an untrusted one", () => {
		expect(index.loadProviderSettings({ cwd: projectDir, projectTrusted: true }).promptCacheTtl).toBe("1h");
		expect(index.loadProviderSettings({ cwd: projectDir, projectTrusted: false }).promptCacheTtl).toBe("5m");
	});
});

describe("Claude child entrypoint", () => {
	it("gives the host entrypoint precedence in the startup model catalog query", () => {
		const catalog = captured.calls.find((call) => call.options.systemPrompt === "");
		expect(catalog?.options.env?.CLAUDE_CODE_ENTRYPOINT).toBe("host-catalog-label");
	});

	it("uses the host entrypoint without changing the user's config file", async () => {
		writeBlock(globalFile(), { entrypoint: "cli-label" });
		try {
			host.value = { entrypoint: " studio-label " };
			expect((await mainCall()).options.env.CLAUDE_CODE_ENTRYPOINT).toBe("studio-label");
			host.value = { entrypoint: "" };
			expect((await mainCall()).options.env.CLAUDE_CODE_ENTRYPOINT).toBe("my-ps10");
			host.value = { entrypoint: "bad\nlabel" };
			expect((await mainCall()).options.env.CLAUDE_CODE_ENTRYPOINT).toBe("my-ps10");
		} finally {
			host.value = {};
		}
		expect((await mainCall()).options.env.CLAUDE_CODE_ENTRYPOINT).toBe("cli-label");
	});

	it("defaults to my-ps10 without mutating or replacing the inherited environment", async () => {
		vi.stubEnv("CLAUDE_CODE_ENTRYPOINT", "parent-label");
		vi.stubEnv("PI_TEST_INHERITED", "kept");
		try {
			expect((await mainCall()).options.env).toMatchObject({
				CLAUDE_CODE_ENTRYPOINT: "my-ps10",
				PI_TEST_INHERITED: "kept",
			});
			expect(process.env.CLAUDE_CODE_ENTRYPOINT).toBe("parent-label");
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("uses the user's entrypoint for model and Web queries, ignoring a trusted project's entrypoint", async () => {
		writeBlock(globalFile(), { entrypoint: " user-label " });
		writeBlock(projectFile(), { ...PROJECT_BLOCK, entrypoint: "project-label" });
		const ctx = ctxOf("entrypoint-test", projectDir, true);
		await emit("session_start", ctx);
		try {
			expect((await mainCall({ sessionId: "entrypoint-test" })).options.env.CLAUDE_CODE_ENTRYPOINT).toBe("user-label");
			const web = index.buildWebQueryBaseOptions({
				model: model as never, cwd: projectDir, projectTrusted: true, systemPrompt: "web", sessionKey: undefined,
			});
			expect(web.env?.CLAUDE_CODE_ENTRYPOINT).toBe("user-label");
		} finally {
			await emit("session_shutdown", ctx);
		}
	});

	it.each(["  ", "bad\nlabel", "bad\0label", 42])("defaults for rejected user value %j", async (entrypoint) => {
		writeBlock(globalFile(), { entrypoint });
		expect((await mainCall()).options.env.CLAUDE_CODE_ENTRYPOINT).toBe("my-ps10");
	});
});

describe("query options of a stream call", () => {
	const SESSION = "trust-session";
	const optionsOf = (call: CapturedCall) => ({
		settingSources: call.options.settingSources,
		strict: call.options.extraArgs?.["strict-mcp-config"] === null,
		ttl: call.options.env?.CLAUDE_CODE_PROMPT_CACHE_TTL,
	});
	const ISOLATED = { settingSources: [], strict: true, ttl: "5m" };
	const OPENED = { settingSources: ["project"], strict: false, ttl: "1h" };

	afterEach(() => {
		emit("session_shutdown", ctxOf(SESSION, projectDir, true));
	});

	it.each(["session_start", "model_select", "before_agent_start"] as const)(
		"hand the project's settingSources and strictMcpConfig to the CLI once %s recorded a trusted session",
		async (event) => {
			emit(event, ctxOf(SESSION, projectDir, true));
			expect(optionsOf(await mainCall({ sessionId: SESSION }))).toEqual(OPENED);
		},
	);

	it.each(["session_start", "model_select", "before_agent_start"] as const)(
		"keep the CLI isolated once %s recorded an untrusted session",
		async (event) => {
			emit(event, ctxOf(SESSION, projectDir, false));
			expect(optionsOf(await mainCall({ sessionId: SESSION }))).toEqual(ISOLATED);
		},
	);

	it("keep the CLI isolated for a session nothing recorded", async () => {
		expect(optionsOf(await mainCall({ sessionId: SESSION }))).toEqual(ISOLATED);
	});

	it("follow a trust change at the next before_agent_start", async () => {
		emit("before_agent_start", ctxOf(SESSION, projectDir, true));
		expect(optionsOf(await mainCall({ sessionId: SESSION }))).toEqual(OPENED);
		emit("before_agent_start", ctxOf(SESSION, projectDir, false));
		expect(optionsOf(await mainCall({ sessionId: SESSION }))).toEqual(ISOLATED);
		emit("before_agent_start", ctxOf(SESSION, projectDir, true));
		expect(optionsOf(await mainCall({ sessionId: SESSION }))).toEqual(OPENED);
	});

	it("treat a context that cannot answer the trust question as untrusted", async () => {
		emit("before_agent_start", ctxOf(SESSION, projectDir, "throws"));
		expect(optionsOf(await mainCall({ sessionId: SESSION }))).toEqual(ISOLATED);
	});

	it("forget the session at shutdown", async () => {
		emit("before_agent_start", ctxOf(SESSION, projectDir, true));
		emit("session_shutdown", ctxOf(SESSION, projectDir, true));
		expect(optionsOf(await mainCall({ sessionId: SESSION }))).toEqual(ISOLATED);
	});

	it("do not hand one session's trust to another", async () => {
		emit("before_agent_start", ctxOf(SESSION, projectDir, true));
		expect(optionsOf(await mainCall({ sessionId: "another-session" }))).toEqual(ISOLATED);
		emit("session_shutdown", ctxOf("another-session", projectDir, true));
	});

	it("ignore the project for a keyless summary call even when its session id is a trusted one", async () => {
		emit("before_agent_start", ctxOf(SESSION, projectDir, true));
		expect(optionsOf(await mainCall({ sessionId: SESSION, cacheRetention: "none" }))).toEqual(ISOLATED);
		expect(optionsOf(await mainCall({}))).toEqual(ISOLATED);
	});
});

describe("the CLI's working directory and project sources", () => {
	const SESSION = "scope-session";
	const OPEN_BLOCK = { settingSources: ["user", "project", "local"], strictMcpConfig: false, promptCacheTtl: "5m" };
	const sourcesOf = (call: CapturedCall) => ({
		settingSources: call.options.settingSources,
		strict: call.options.extraArgs?.["strict-mcp-config"] === null,
	});
	const CONFINED = { settingSources: ["user"], strict: true };
	const OPEN = { settingSources: ["user", "project", "local"], strict: false };

	afterEach(() => {
		host.value = {};
		emit("session_shutdown", ctxOf(SESSION, projectDir, true));
	});

	it.each([true, false])("run the CLI in the recorded session's directory (trusted: %s)", async (trusted) => {
		emit("before_agent_start", ctxOf(SESSION, projectDir, trusted));
		expect((await mainCall({ sessionId: SESSION })).options.cwd).toBe(projectDir);
	});

	it("run the CLI in the process directory for a session nothing recorded", async () => {
		expect((await mainCall({ sessionId: SESSION })).options.cwd).toBe(join(projectDir, "elsewhere"));
	});

	it("hand a trusted session the global project sources", async () => {
		rmSync(projectFile(), { force: true });
		writeBlock(globalFile(), OPEN_BLOCK);
		emit("before_agent_start", ctxOf(SESSION, projectDir, true));
		expect(sourcesOf(await mainCall({ sessionId: SESSION }))).toEqual(OPEN);
	});

	it.each(["untrusted", "unrecorded", "keyless"] as const)(
		"keep only the user source and the strict MCP config from global settings for a %s call",
		async (kind) => {
			writeBlock(globalFile(), OPEN_BLOCK);
			if (kind === "untrusted") emit("before_agent_start", ctxOf(SESSION, projectDir, false));
			if (kind === "keyless") emit("before_agent_start", ctxOf(SESSION, projectDir, true));
			const options = kind === "keyless" ? { sessionId: SESSION, cacheRetention: "none" } : { sessionId: SESSION };
			expect(sourcesOf(await mainCall(options))).toEqual(CONFINED);
		},
	);

	it("keep only the user source and the strict MCP config from the host for an untrusted session", async () => {
		host.value = { settingSources: ["user", "project", "local"], strictMcpConfig: false };
		emit("before_agent_start", ctxOf(SESSION, projectDir, false));
		expect(sourcesOf(await mainCall({ sessionId: SESSION }))).toEqual(CONFINED);
		emit("before_agent_start", ctxOf(SESSION, projectDir, true));
		expect(sourcesOf(await mainCall({ sessionId: SESSION }))).toEqual(OPEN);
	});

	it("keep only the user source and the strict MCP config in a Web query of an untrusted project", () => {
		writeBlock(globalFile(), OPEN_BLOCK);
		const options = index.buildWebQueryBaseOptions({
			model: model as never,
			cwd: projectDir,
			projectTrusted: false,
			systemPrompt: "web",
			sessionKey: "web-session",
		}) as Record<string, any>;
		expect(options.settingSources).toEqual(["user"]);
		expect(options.extraArgs).toEqual({ "strict-mcp-config": null });
	});
});

describe("Web query base options", () => {
	const base = (projectTrusted: boolean) =>
		index.buildWebQueryBaseOptions({
			model: model as never,
			cwd: projectDir,
			projectTrusted,
			systemPrompt: "web",
			sessionKey: "web-session",
		}) as Record<string, any>;

	it("hand the project's settingSources and strictMcpConfig to the CLI for a trusted project", () => {
		const options = base(true);
		expect(options.settingSources).toEqual(["project"]);
		expect(options.extraArgs).toBeUndefined();
	});

	it("keep the CLI isolated for an untrusted project", () => {
		const options = base(false);
		expect(options.settingSources).toEqual([]);
		expect(options.extraArgs).toEqual({ "strict-mcp-config": null });
	});
});
