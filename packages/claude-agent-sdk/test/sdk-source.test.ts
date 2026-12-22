import { contentText, normalizeContext } from "@earendil-works/pi-ai";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FALLBACK_MODEL_INFOS } from "../model-fallback.ts";
import { modelsCachePath } from "../paths.ts";
import { WEB_SEARCH_TOOL_NAME, WEB_TOOLS_PROTOCOL_VERSION, type WebToolsPrepareReply, type WebToolsPrepareRequest } from "../web-tools.ts";

type QueryArgs = { prompt: unknown; options: Record<string, any> };

const own = vi.hoisted(() => ({ calls: [] as QueryArgs[] }));

const PROVIDER = "pi-claude-agent-sdk";
const SOURCE_MESSAGE = "Claude Agent SDK 9.9.9 is downloading. Send the request again when it is done.";
const OWN_MODELS = [{ value: "own-model", displayName: "Own model", description: "Own model" }];
const HOST_MODELS = [{ value: "host-model", displayName: "Host model", description: "Host model" }];
const success = { type: "result", subtype: "success", is_error: false, result: "hello", stop_reason: "end_turn", modelUsage: {} };

function fakeQuery(models: unknown[], steps: unknown[]) {
	return {
		[Symbol.asyncIterator]() {
			let i = 0;
			return {
				next: async () => (i < steps.length ? { done: false, value: steps[i++] } : { done: true, value: undefined }),
				return: async () => ({ done: true, value: undefined }),
			};
		},
		getContextUsage: async () => ({}),
		interrupt: async () => {},
		close: () => {},
		return: async () => ({ done: true, value: undefined }),
		supportedModels: async () => models,
		initializationResult: async () => ({ models }),
	};
}

function webSteps(args: QueryArgs) {
	const tool = args.options.allowedTools[0];
	const input = JSON.parse(String(args.prompt).split("\n")[1]);
	return [
		{ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: "u1", name: tool, input }] } },
		{
			type: "user",
			parent_tool_use_id: null,
			message: { content: [{ type: "tool_result", tool_use_id: "u1", content: "raw" }] },
			tool_use_result: { query: input.query, results: [{ tool_use_id: "x", content: [{ title: "Hit", url: "https://example.com/hit" }] }] },
		},
		{ type: "result", subtype: "error_during_execution", is_error: true, usage: { input_tokens: 1 }, modelUsage: {} },
	];
}

function makeSdk(models: unknown[], calls: QueryArgs[]) {
	return {
		query: vi.fn((args: QueryArgs) => {
			calls.push(args);
			if (typeof args.prompt === "string") return fakeQuery(models, webSteps(args));
			return fakeQuery(models, [success]);
		}),
		createSdkMcpServer: vi.fn((config: { name: string }) => ({ type: "sdk", name: config.name, instance: {} })),
	};
}

vi.mock("@anthropic-ai/claude-agent-sdk", () => makeSdk(OWN_MODELS, own.calls));

type Registration = { id: string; config: { streamSimple: (model: unknown, context: unknown, options?: unknown) => any; models: Array<{ id: string }> } };

const ENV_KEYS = ["PI_CODING_AGENT_DIR", "CLAUDE_CODE_EXECUTABLE", "PI_CLAUDE_AGENT_SDK_RESIDENT", "PATH"] as const;
const savedEnv: Record<string, string | undefined> = {};
const cleanup: string[] = [];

let agentDir: string;
let registrations: Registration[];
let fakePi: { on: () => void; registerProvider: (id: string, config: Registration["config"]) => void; events: { on: () => void } };
let warnSpy: ReturnType<typeof vi.spyOn>;

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	cleanup.push(dir);
	return dir;
}

beforeEach(() => {
	for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
	agentDir = tempDir("pi-sdk-source-agent-");
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.CLAUDE_CODE_EXECUTABLE = join(agentDir, "claude-stub");
	process.env.PI_CLAUDE_AGENT_SDK_RESIDENT = "off";
	own.calls.length = 0;
	registrations = [];
	fakePi = {
		on: () => {},
		events: { on: () => {} },
		registerProvider: (id, config) => {
			registrations.push({ id, config });
		},
	};
	warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
	vi.resetModules();
});

afterEach(() => {
	warnSpy.mockRestore();
	for (const key of ENV_KEYS) {
		if (savedEnv[key] === undefined) delete process.env[key];
		else process.env[key] = savedEnv[key];
	}
	for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function loadIndex() {
	return await import("../index.ts");
}

function unavailable(message = SOURCE_MESSAGE): Error {
	return Object.assign(new Error(message), { code: "CLAUDE_AGENT_SDK_UNAVAILABLE" });
}

type Source = import("../index.ts").ClaudeAgentSdkSource;

function hostSource(sdk: ReturnType<typeof makeSdk>, packageDir = "/host/sdk", version = "9.9.9") {
	const load = vi.fn(async (_options?: { wait?: boolean }) => ({ sdk: sdk as never, packageDir }));
	const source: Source = { version, load };
	return { source, load };
}

function sdkModel() {
	return { id: "claude-sonnet-5-5", api: PROVIDER, provider: PROVIDER };
}

function userContext() {
	return normalizeContext({
		systemPrompt: "You are a helper.",
		messages: [{ role: "user", content: [{ type: "text", text: "Say hello" }], timestamp: 0 }],
	});
}

function ask() {
	const last = registrations[registrations.length - 1];
	return last.config.streamSimple(sdkModel(), userContext(), { apiKey: "none" }).result();
}

const mainCalls = (calls: QueryArgs[]) => calls.filter((call) => call.options?.systemPrompt !== "");
const catalogCalls = (calls: QueryArgs[]) => calls.filter((call) => call.options?.systemPrompt === "");
const modelIds = (registration: Registration) => registration.config.models.map((m) => m.id);
const fallbackIds = FALLBACK_MODEL_INFOS.map((info) => info.value);

function writeModelsCache(sdkVersion: string, models: unknown[]) {
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(modelsCachePath(agentDir), JSON.stringify({ sdkVersion, models }));
}

function sdkPackageWithBinary(): { packageDir: string; binary: string } {
	const packageDir = tempDir("pi-sdk-source-pkg-");
	const ext = process.platform === "win32" ? ".exe" : "";
	const name = process.platform === "linux" ? `claude-agent-sdk-linux-${process.arch}-musl` : `claude-agent-sdk-${process.platform}-${process.arch}`;
	const binaryDir = join(packageDir, "node_modules", "@anthropic-ai", name);
	mkdirSync(binaryDir, { recursive: true });
	writeFileSync(join(binaryDir, "package.json"), JSON.stringify({ name: `@anthropic-ai/${name}`, version: "0.0.0" }));
	const binary = join(binaryDir, `claude${ext}`);
	writeFileSync(binary, "");
	return { packageDir, binary };
}

describe("without a host source", () => {
	it("registers the bootstrap list at once and refreshes it from the package's own SDK", async () => {
		const index = await loadIndex();
		index.default(fakePi as never);
		expect(registrations).toHaveLength(1);
		expect(modelIds(registrations[0])).toEqual(fallbackIds);
		await vi.waitFor(() => expect(registrations).toHaveLength(2));
		expect(modelIds(registrations[1])).toEqual(["own-model"]);
		expect(catalogCalls(own.calls)).toHaveLength(1);
	});

	it("serves a request through the package's own SDK", async () => {
		const index = await loadIndex();
		index.createPiClaudeAgentExtension()(fakePi as never);
		await vi.waitFor(() => expect(registrations).toHaveLength(2));
		const message = await ask();
		expect(message.stopReason).toBe("stop");
		expect(contentText(message.content)).toBe("hello");
		expect(mainCalls(own.calls)).toHaveLength(1);
		expect(mainCalls(own.calls)[0].options.pathToClaudeCodeExecutable).toBe(process.env.CLAUDE_CODE_EXECUTABLE);
	});

	it("keys the models cache by the version of the SDK it imports", async () => {
		const index = await loadIndex();
		index.default(fakePi as never);
		await vi.waitFor(() => expect(registrations).toHaveLength(2));
		const cache = JSON.parse(readFileSync(modelsCachePath(agentDir), "utf-8"));
		expect(cache.sdkVersion).toMatch(/^\d+\.\d+\.\d+/);
		expect(cache.models).toEqual(OWN_MODELS);
	});
});

describe("with a host source", () => {
	it("serves the refresh and a request from the source, not from the package's own SDK", async () => {
		delete process.env.CLAUDE_CODE_EXECUTABLE;
		const { packageDir, binary } = sdkPackageWithBinary();
		const calls: QueryArgs[] = [];
		const { source, load } = hostSource(makeSdk(HOST_MODELS, calls), packageDir);
		const index = await loadIndex();
		const errors: unknown[] = [];
		index.createPiClaudeAgentExtension({ claudeAgentSdk: source, onProviderError: (info) => errors.push(info) })(fakePi as never);
		expect(modelIds(registrations[0])).toEqual(fallbackIds);
		await vi.waitFor(() => expect(registrations).toHaveLength(2));
		expect(modelIds(registrations[1])).toEqual(["host-model"]);
		expect(load).toHaveBeenCalledTimes(1);
		expect(load).toHaveBeenCalledWith({ wait: true });
		expect(JSON.parse(readFileSync(modelsCachePath(agentDir), "utf-8")).sdkVersion).toBe("9.9.9");
		expect(catalogCalls(calls)[0].options.pathToClaudeCodeExecutable).toBe(realpathSync(binary));

		const message = await ask();
		expect(message.stopReason).toBe("stop");
		expect(contentText(message.content)).toBe("hello");
		expect(mainCalls(calls)).toHaveLength(1);
		expect(mainCalls(calls)[0].options.pathToClaudeCodeExecutable).toBe(realpathSync(binary));
		expect(load).toHaveBeenCalledTimes(1);
		expect(own.calls).toEqual([]);
		expect(errors).toEqual([]);
	});

	it("registers the bootstrap list from the models cache of the source's version while the SDK is not there", async () => {
		writeModelsCache("9.9.9", HOST_MODELS);
		const pending = new Promise<never>(() => {});
		const source: Source = { version: "9.9.9", load: vi.fn(() => pending) };
		const index = await loadIndex();
		index.createPiClaudeAgentExtension({ claudeAgentSdk: source })(fakePi as never);
		expect(registrations).toHaveLength(1);
		expect(modelIds(registrations[0])).toEqual(["host-model"]);
		expect(source.load).toHaveBeenCalledWith({ wait: true });
	});

	it("ignores a models cache written for another SDK version and registers the fallback list", async () => {
		writeModelsCache("0.0.1", HOST_MODELS);
		const source: Source = { version: "9.9.9", load: vi.fn(() => new Promise<never>(() => {})) };
		const index = await loadIndex();
		index.createPiClaudeAgentExtension({ claudeAgentSdk: source })(fakePi as never);
		expect(modelIds(registrations[0])).toEqual(fallbackIds);
	});

	it("runs a Web tool call through the source's SDK", async () => {
		const calls: QueryArgs[] = [];
		const { source } = hostSource(makeSdk(HOST_MODELS, calls));
		const index = await loadIndex();
		const { reply, execute } = await preparedWebSearch(index, source);
		expect(reply.ok).toBe(true);
		const result = await execute();
		expect(result.isError).toBeUndefined();
		expect(result.content[0].text).toContain("Hit — https://example.com/hit");
		expect(calls.filter((call) => typeof call.prompt === "string")).toHaveLength(1);
		expect(own.calls).toEqual([]);
	});
});

describe("when the host's SDK is unavailable", () => {
	it("ends a request at once with the source's message and does not call the host's error handler", async () => {
		const calls: QueryArgs[] = [];
		const sdk = makeSdk(HOST_MODELS, calls);
		const load = vi.fn(async (options?: { wait?: boolean }) => {
			if (options?.wait) return new Promise<never>(() => {});
			throw unavailable();
		});
		const index = await loadIndex();
		const errors: unknown[] = [];
		index.createPiClaudeAgentExtension({ claudeAgentSdk: { version: "9.9.9", load: load as never }, onProviderError: (info) => errors.push(info) })(fakePi as never);
		const message = await ask();
		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toBe(SOURCE_MESSAGE);
		expect(errors).toEqual([]);
		expect(load).toHaveBeenLastCalledWith(undefined);
		expect(calls).toEqual([]);
		expect(sdk.query).not.toHaveBeenCalled();
	});

	it("reports another load failure of the source to the host", async () => {
		const load = vi.fn(async () => {
			throw new Error("disk full");
		});
		const index = await loadIndex();
		const errors: Array<{ phase: string; message: string }> = [];
		index.createPiClaudeAgentExtension({ claudeAgentSdk: { version: "9.9.9", load: load as never }, onProviderError: (info) => errors.push(info) })(fakePi as never);
		await vi.waitFor(() => expect(errors).toHaveLength(1));
		const message = await ask();
		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toBe("disk full");
		expect(errors.map((info) => info.phase)).toEqual(["models-fetch", "stream"]);
	});

	it("leaves the refresh to a later registration without calling the host's error handler, then refreshes", async () => {
		const calls: QueryArgs[] = [];
		const sdk = makeSdk(HOST_MODELS, calls);
		const load = vi
			.fn()
			.mockRejectedValueOnce(unavailable())
			.mockResolvedValue({ sdk: sdk as never, packageDir: "/host/sdk" });
		const index = await loadIndex();
		const errors: unknown[] = [];
		const factory = index.createPiClaudeAgentExtension({ claudeAgentSdk: { version: "9.9.9", load }, onProviderError: (info) => errors.push(info) });
		factory(fakePi as never);
		await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(errors).toEqual([]);
		expect(registrations).toHaveLength(1);
		expect(catalogCalls(calls)).toHaveLength(0);

		factory(fakePi as never);
		await vi.waitFor(() => expect(registrations.map(modelIds)).toEqual([fallbackIds, fallbackIds, ["host-model"]]));
		expect(load).toHaveBeenCalledTimes(2);
		expect(load).toHaveBeenLastCalledWith({ wait: true });
		expect(errors).toEqual([]);
	});

	it("answers a Web tool call with a failed result carrying the source's message, and does not throw", async () => {
		const load = vi.fn(async () => {
			throw unavailable();
		});
		const index = await loadIndex();
		const { execute } = await preparedWebSearch(index, { version: "9.9.9", load: load as never });
		const result = await execute();
		expect(result.isError).toBe(true);
		expect(result.details.failure).toBe("sdk-error");
		expect(JSON.stringify(result.content)).toContain(SOURCE_MESSAGE);
		expect(load).toHaveBeenLastCalledWith(undefined);
	});
});

describe("resolveClaudeCodeExecutable", () => {
	it("returns CLAUDE_CODE_EXECUTABLE when it is set", async () => {
		const { resolveClaudeCodeExecutable } = await loadIndex();
		process.env.CLAUDE_CODE_EXECUTABLE = "/custom/claude";
		expect(resolveClaudeCodeExecutable("/anywhere")).toBe("/custom/claude");
	});

	it("resolves the platform binary from the package directory it is given", async () => {
		const { resolveClaudeCodeExecutable } = await loadIndex();
		delete process.env.CLAUDE_CODE_EXECUTABLE;
		const { packageDir, binary } = sdkPackageWithBinary();
		expect(realpathSync(resolveClaudeCodeExecutable(packageDir))).toBe(realpathSync(binary));
	});
});

async function preparedWebSearch(index: typeof import("../index.ts"), source: Source) {
	let receiver: ((request: WebToolsPrepareRequest) => void) | undefined;
	index.createPiClaudeAgentExtension({ claudeAgentSdk: source, webToolsPrepareHandle: { bind: (r) => (receiver = r) } })(fakePi as never);
	const manager = { getSessionId: () => "sid" };
	const cwd = tempDir("pi-sdk-source-cwd-");
	let reply: WebToolsPrepareReply | undefined;
	receiver!({
		version: WEB_TOOLS_PROTOCOL_VERSION,
		servicesToken: "svc-1",
		requestToken: "req-1",
		sessionManager: manager,
		role: "parent",
		cwd,
		projectTrusted: true,
		collisionNames: [],
		readCandidateNames: () => [],
		reply: (r) => (reply = r),
	});
	const definitions = reply!.definitions as Array<{ name: string; execute: (...args: any[]) => Promise<any> }>;
	const search = definitions.find((d) => d.name === WEB_SEARCH_TOOL_NAME)!;
	const model = { id: "claude-sonnet-5-5", provider: PROVIDER, api: PROVIDER };
	const byName = new Map(definitions.map((d) => [d.name, d]));
	reply!.attach!({
		getAllTools: () => definitions.map((d) => ({ name: d.name, description: "", parameters: {}, exposure: "direct", sourceInfo: {} })) as never,
		getToolDefinition: (name: string) => byName.get(name) as never,
		getActiveToolNames: () => ["read"],
		setActiveToolsByName: () => {},
		getSessionId: () => "sid",
		getModel: () => model as never,
	});
	const ctx = {
		cwd,
		model,
		hasUI: true,
		ui: { confirm: async () => true },
		sessionManager: manager,
		isProjectTrusted: () => true,
	};
	return { reply: reply!, execute: () => search.execute("c1", { query: "pi news" }, undefined, undefined, ctx) };
}
