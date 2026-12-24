import {
	getCurrentSystemPrompt,
	normalizeContext,
	type AssistantMessageEvent,
	type Model,
	type SimpleStreamOptions,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { modelsCachePath, modelSpecsCachePath } from "../paths.ts";

const sdk = vi.hoisted(() => ({ query: vi.fn(), createSdkMcpServer: vi.fn() }));
vi.mock("@anthropic-ai/claude-agent-sdk", () => sdk);

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason: unknown) => void;
	const promise = new Promise<T>((yes, no) => {
		resolve = yes;
		reject = no;
	});
	return { promise, resolve, reject };
}

async function bounded<T>(promise: Promise<T>): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error("Barrier did not complete")), 1000);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

type Registration = Parameters<ExtensionAPI["registerProvider"]>[1];
let registration: Registration;
let root: string;
let previousAgent: string | undefined;
let previousFlatWait: string | undefined;
const event = { type: "message_start", message: { usage: { input_tokens: 37, output_tokens: 0 } } };
let close: ReturnType<typeof vi.fn>;
let interrupt: ReturnType<typeof vi.fn>;
let context: TranscriptContext;
const model: Model<"anthropic-messages"> = {
	id: "fixture",
	name: "Fixture",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "",
	reasoning: false,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1000,
	maxTokens: 100,
};
let refreshStopped: ReturnType<typeof deferred<void>>;
let calls: Array<{ options: Record<string, any>; prompt: AsyncIterable<any> }>;
let modelUsage: Record<string, { contextWindow: number; maxOutputTokens: number }>;
let streamEvents: Array<Record<string, unknown>>;
let contextUsage: ReturnType<typeof deferred<{ rawMaxTokens: number }>>;

beforeEach(async () => {
	vi.resetModules();
	sdk.query.mockReset();
	sdk.createSdkMcpServer.mockReset().mockImplementation((config) => config);
	root = mkdtempSync(path.join(tmpdir(), "claude-transcript-"));
	previousAgent = process.env.PI_CODING_AGENT_DIR;
	previousFlatWait = process.env.PI_CLAUDE_AGENT_SDK_FLAT_WAIT;
	process.env.PI_CODING_AGENT_DIR = root;
	process.env.PI_CLAUDE_AGENT_SDK_FLAT_WAIT = "off";
	expect(realpathSync(getAgentDir())).toBe(realpathSync(root));
	const relative = path.relative(realpathSync(tmpdir()), realpathSync(root));
	expect(relative.startsWith("..")).toBe(false);
	close = vi.fn();
	interrupt = vi.fn(() => new Promise<void>(() => {}));
	refreshStopped = deferred<void>();
	calls = [];
	modelUsage = {};
	streamEvents = [event];
	contextUsage = deferred<{ rawMaxTokens: number }>();
	contextUsage.resolve({ rawMaxTokens: 123456 });
	sdk.query.mockImplementation((args) => {
		if (!args.options.includePartialMessages) {
			return {
				supportedModels: async () => [{ value: "fixture", displayName: "Fixture" }],
				return: async () => {
					refreshStopped.resolve();
				},
			};
		}
		calls.push(args);
		return {
			close,
			interrupt,
			getContextUsage: () => contextUsage.promise,
			async *[Symbol.asyncIterator]() {
				for (const event of streamEvents) yield { type: "stream_event", event };
				yield { type: "result", subtype: "success", is_error: false, result: "ok", modelUsage };
			},
		};
	});
	const { createPiClaudeAgentExtension } = await import("../index.ts");
	createPiClaudeAgentExtension()({
		on: vi.fn(),
		registerProvider: (_id, config) => {
			registration = config;
		},
	} as ExtensionAPI);
	await bounded(refreshStopped.promise);
	await vi.waitFor(() => expect(registration.models?.[0].id).toBe("fixture"));
	context = normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 1 }] });
});

afterEach(async () => {
	await bounded(refreshStopped.promise);
	if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgent;
	if (previousFlatWait === undefined) delete process.env.PI_CLAUDE_AGENT_SDK_FLAT_WAIT;
	else process.env.PI_CLAUDE_AGENT_SDK_FLAT_WAIT = previousFlatWait;
});

function run(options?: SimpleStreamOptions) {
	const events: AssistantMessageEvent[] = [];
	const stream = registration.streamSimple!(model, context, options);
	const completed = (async () => {
		for await (const item of stream) events.push(item);
		return events;
	})();
	return { events, completed };
}

it("replays canonical prompt sections and current tool definitions", async () => {
	const tool = { name: "read", description: "old", parameters: Type.Object({ old: Type.String() }) };
	context = normalizeContext({
		systemPrompt: "You are operating inside pi, a coding agent.",
		tools: [tool],
		messages: [
			{ role: "system", content: "append", sections: { keep: "before", drop: "removed" }, timestamp: 1 },
			{ role: "user", content: "hello", timestamp: 2 },
			{
				role: "system",
				content: "",
				sections: { keep: "after", drop: null },
				toolsRemoved: [{ name: "read" }],
				toolsAdded: [{ ...tool, description: "new", parameters: Type.Object({ value: Type.String() }) }],
				timestamp: 3,
			},
		],
	});
	await bounded(run().completed);
	expect(calls[0].options.systemPrompt).toBe(
		getCurrentSystemPrompt(context.messages).replace("operating inside pi,", "operating inside Claude,"),
	);
	const server = sdk.createSdkMcpServer.mock.calls[0][0];
	expect(server.tools.map((item: { name: string }) => item.name)).toEqual(["read"]);
	expect(server.tools[0].description).toBe("new");
	expect(Object.keys(server.tools[0].inputSchema)).toEqual(["value"]);
	expect(await server.tools[0].handler()).toMatchObject({ isError: true });
	expect(calls[0].options.tools).toEqual([]);
	expect(await calls[0].options.canUseTool()).toMatchObject({ behavior: "deny" });
	const prompt = [];
	for await (const item of calls[0].prompt) prompt.push(item);
	expect(JSON.stringify(prompt)).toContain("USER:");
	expect(JSON.stringify(prompt)).not.toContain("removed");
});

it("observes the parsed inner event before usage normalization", async () => {
	const entered = deferred<void>();
	const pending = deferred<void>();
	const observer = vi.fn((inner, observedModel) => {
		expect(inner).toBe(event);
		expect(observedModel).toBe(model);
		entered.resolve();
		return pending.promise;
	});
	const request = run({ onProviderStreamEvent: observer });
	try {
		await bounded(entered.promise);
		expect(request.events.find((item) => item.type === "start")?.partial.usage.input).toBe(0);
		expect(request.events.some((item) => item.type === "done")).toBe(false);
	} finally {
		pending.resolve();
		await bounded(request.completed);
	}
	expect(observer).toHaveBeenCalledTimes(1);
	expect(request.events.find((item) => item.type === "done")?.message.usage.input).toBe(37);
});

it("ends an aborted pending observer without callback or interrupt receipt", async () => {
	const entered = deferred<void>();
	const pending = deferred<void>();
	const controller = new AbortController();
	const request = run({
		signal: controller.signal,
		onProviderStreamEvent: () => {
			entered.resolve();
			return pending.promise;
		},
	});
	try {
		await bounded(entered.promise);
		controller.abort();
		await bounded(request.completed);
		expect(request.events.filter((item) => item.type === "error")).toHaveLength(1);
		expect(request.events.at(-1)).toMatchObject({
			type: "error",
			reason: "aborted",
			error: { content: [], usage: { input: 0 } },
		});
		expect(close).toHaveBeenCalledTimes(1);
	} finally {
		pending.resolve();
		await bounded(request.completed);
	}
	expect(request.events.filter((item) => item.type === "done")).toHaveLength(0);
	expect(existsSync(modelSpecsCachePath(root))).toBe(false);
});

it("skips query and observer for a pre-aborted request", async () => {
	const controller = new AbortController();
	controller.abort();
	const observer = vi.fn();
	const result = await bounded(run({ signal: controller.signal, onProviderStreamEvent: observer }).completed);
	expect(result).toHaveLength(1);
	expect(result[0]).toMatchObject({ type: "error", reason: "aborted" });
	expect(observer).not.toHaveBeenCalled();
	expect(calls).toHaveLength(0);
});

it("attaches abort before invoking a synchronously aborting observer", async () => {
	const controller = new AbortController();
	const added = vi.spyOn(controller.signal, "addEventListener");
	const removed = vi.spyOn(controller.signal, "removeEventListener");
	const result = await bounded(
		run({
			signal: controller.signal,
			onProviderStreamEvent: () => {
				expect(added.mock.calls.filter(([name]) => name === "abort")).toHaveLength(2);
				controller.abort();
			},
		}).completed,
	);
	expect(result.at(-1)).toMatchObject({ type: "error", reason: "aborted", error: { usage: { input: 0 } } });
	expect(close).toHaveBeenCalledTimes(1);
	expect(removed.mock.calls.filter(([name]) => name === "abort")).toHaveLength(2);
});

it.each(["throw", "reject"])("routes observer %s to one error terminal", async (mode) => {
	const result = await bounded(
		run({
			onProviderStreamEvent: () => {
				if (mode === "throw") throw new Error("observer failed");
				return Promise.reject(new Error("observer failed"));
			},
		}).completed,
	);
	expect(result.filter((item) => item.type === "error")).toHaveLength(1);
	expect(result.at(-1)).toMatchObject({
		type: "error",
		reason: "error",
		error: { errorMessage: "observer failed", usage: { input: 0 } },
	});
	expect(close).toHaveBeenCalledTimes(1);
	expect(existsSync(modelSpecsCachePath(root))).toBe(false);
});

it.each(["resolve", "reject"])("keeps late observer %s inert after abort", async (mode) => {
	const entered = deferred<void>();
	const pending = deferred<void>();
	const controller = new AbortController();
	const request = run({
		signal: controller.signal,
		onProviderStreamEvent: () => {
			entered.resolve();
			return pending.promise;
		},
	});
	await bounded(entered.promise);
	controller.abort();
	await bounded(request.completed);
	const snapshot = JSON.stringify(request.events);
	if (mode === "reject") pending.reject(new Error("late observer failure"));
	else pending.resolve();
	await new Promise((resolve) => setImmediate(resolve));
	expect(JSON.stringify(request.events)).toBe(snapshot);
	expect(close).toHaveBeenCalledTimes(1);
	expect(existsSync(modelSpecsCachePath(root))).toBe(false);
});

it("makes abort win an observer settlement race", async () => {
	const controller = new AbortController();
	const result = await bounded(
		run({
			signal: controller.signal,
			onProviderStreamEvent: () => {
				const settled = Promise.resolve();
				queueMicrotask(() => controller.abort());
				return settled;
			},
		}).completed,
	);
	expect(result.at(-1)).toMatchObject({ type: "error", reason: "aborted", error: { usage: { input: 0 } } });
	expect(existsSync(modelSpecsCachePath(root))).toBe(false);
});

it("deduplicates close across abort, interrupt rejection and finally", async () => {
	const controller = new AbortController();
	interrupt.mockImplementation(() => Promise.reject(new Error("interrupt failed")));
	const result = await bounded(
		run({
			signal: controller.signal,
			onProviderStreamEvent: () => {
				controller.abort();
			},
		}).completed,
	);
	await new Promise((resolve) => setImmediate(resolve));
	expect(result.filter((item) => item.type === "error")).toHaveLength(1);
	expect(close).toHaveBeenCalledTimes(1);
});

it("reports close failure without a second terminal or unhandled rejection", async () => {
	const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
	close.mockImplementation(() => {
		throw new Error("close failed");
	});
	try {
		const result = await bounded(run().completed);
		expect(result.filter((item) => item.type === "done")).toHaveLength(1);
		expect(warning).toHaveBeenCalledWith(expect.stringContaining("query close failed: close failed"));
		expect(close).toHaveBeenCalledTimes(1);
	} finally {
		warning.mockRestore();
	}
});

it("writes changed successful refresh and measured specs inside the guarded state", async () => {
	modelUsage = { "fixture-wire": { contextWindow: 654321, maxOutputTokens: 9876 } };
	const modelsCache = JSON.parse(readFileSync(modelsCachePath(root), "utf8"));
	expect(modelsCache.models).toEqual([{ value: "fixture", displayName: "Fixture" }]);
	expect(typeof modelsCache.sdkVersion).toBe("string");
	expect(existsSync(modelSpecsCachePath(root))).toBe(false);
	const result = await bounded(run().completed);
	expect(result.at(-1)).toMatchObject({ type: "done" });
	const specs = JSON.parse(readFileSync(modelSpecsCachePath(root), "utf8"));
	expect(specs.fixture).toMatchObject({ contextWindow: 123456, source: "getContextUsage" });
	expect(specs["fixture-wire"]).toMatchObject({ contextWindow: 654321, maxOutputTokens: 9876, source: "modelUsage" });
	expect(realpathSync(path.dirname(modelSpecsCachePath(root)))).toBe(realpathSync(root));
	expect(() => expect({}).toEqual(specs)).toThrow();
	expect(close).toHaveBeenCalledTimes(1);
});

it("writes a refreshed model list into the agent dir it was read from after the env has moved", async () => {
	const elsewhere = mkdtempSync(path.join(tmpdir(), "claude-transcript-elsewhere-"));
	try {
		const listed = deferred<Array<{ value: string; displayName: string }>>();
		const stopped = deferred<void>();
		sdk.query.mockImplementation(() => ({
			supportedModels: () => listed.promise,
			return: async () => {
				stopped.resolve();
			},
		}));
		vi.resetModules();
		const { createPiClaudeAgentExtension } = await import("../index.ts");
		let latest: Registration | undefined;
		createPiClaudeAgentExtension()({
			on: vi.fn(),
			registerProvider: (_id, config) => {
				latest = config;
			},
		} as ExtensionAPI);
		process.env.PI_CODING_AGENT_DIR = elsewhere;
		listed.resolve([{ value: "late", displayName: "Late" }]);
		await bounded(stopped.promise);
		await vi.waitFor(() => expect(latest?.models?.[0].id).toBe("late"));
		expect(JSON.parse(readFileSync(modelsCachePath(root), "utf8")).models).toEqual([{ value: "late", displayName: "Late" }]);
		expect(readdirSync(elsewhere)).toEqual([]);
	} finally {
		rmSync(elsewhere, { recursive: true, force: true });
	}
});

it("registers the refreshed list again after the cache file was replaced, without a second refresh", async () => {
	const cachePath = modelsCachePath(root);
	const { sdkVersion } = JSON.parse(readFileSync(cachePath, "utf8"));
	writeFileSync(cachePath, JSON.stringify({ sdkVersion, models: [{ value: "replaced", displayName: "Replaced" }] }));
	const queries = sdk.query.mock.calls.length;
	const { createPiClaudeAgentExtension } = await import("../index.ts");
	let later: Registration | undefined;
	createPiClaudeAgentExtension()({
		on: vi.fn(),
		registerProvider: (_id, config) => {
			later = config;
		},
	} as ExtensionAPI);
	expect(later?.models?.map((m) => m.id)).toEqual(["fixture"]);
	expect(sdk.query.mock.calls.length).toBe(queries);
});

it("registers the cache of another agent dir, not the list refreshed for this one", async () => {
	const elsewhere = mkdtempSync(path.join(tmpdir(), "claude-transcript-elsewhere-"));
	try {
		const { sdkVersion } = JSON.parse(readFileSync(modelsCachePath(root), "utf8"));
		writeFileSync(modelsCachePath(elsewhere), JSON.stringify({ sdkVersion, models: [{ value: "other", displayName: "Other" }] }));
		process.env.PI_CODING_AGENT_DIR = elsewhere;
		const { createPiClaudeAgentExtension } = await import("../index.ts");
		let later: Registration | undefined;
		createPiClaudeAgentExtension()({
			on: vi.fn(),
			registerProvider: (_id, config) => {
				later = config;
			},
		} as ExtensionAPI);
		expect(later?.models?.map((m) => m.id)).toEqual(["other"]);
	} finally {
		rmSync(elsewhere, { recursive: true, force: true });
	}
});

it("writes measured specs into the agent dir they were loaded from after the env has moved", async () => {
	const elsewhere = mkdtempSync(path.join(tmpdir(), "claude-transcript-elsewhere-"));
	try {
		modelUsage = { "fixture-wire": { contextWindow: 654321, maxOutputTokens: 9876 } };
		process.env.PI_CODING_AGENT_DIR = elsewhere;
		const result = await bounded(run().completed);
		expect(result.at(-1)).toMatchObject({ type: "done" });
		const specs = JSON.parse(readFileSync(modelSpecsCachePath(root), "utf8"));
		expect(specs.fixture).toMatchObject({ contextWindow: 123456, source: "getContextUsage" });
		expect(specs["fixture-wire"]).toMatchObject({ contextWindow: 654321, maxOutputTokens: 9876, source: "modelUsage" });
		expect(readdirSync(elsewhere)).toEqual([]);
	} finally {
		rmSync(elsewhere, { recursive: true, force: true });
	}
});

it("preserves tool proposals, JSON arguments and pi name mapping", async () => {
	context = normalizeContext({
		tools: [{ name: "read", description: "Read", parameters: Type.Object({ value: Type.String() }) }],
		messages: [{ role: "user", content: "hello", timestamp: 1 }],
	});
	streamEvents = [
		{
			type: "content_block_start",
			index: 0,
			content_block: { type: "tool_use", id: "call", name: "mcp__cc__read", input: {} },
		},
		{
			type: "content_block_delta",
			index: 0,
			delta: { type: "input_json_delta", partial_json: '{"value":"日本語","nested":{"ok":true},"list":[1,null]}' },
		},
		{ type: "content_block_stop", index: 0 },
		{ type: "message_stop" },
	];
	const observer = vi.fn();
	const result = await bounded(run({ onProviderStreamEvent: observer }).completed);
	expect(observer).toHaveBeenCalledTimes(4);
	expect(result.find((item) => item.type === "toolcall_end")?.toolCall).toMatchObject({
		id: "call",
		name: "read",
		arguments: { value: "日本語", nested: { ok: true }, list: [1, null] },
	});
	expect(result.at(-1)).toMatchObject({ type: "done", reason: "toolUse" });
});

it("keeps history framing, images and recovered tool results outside the system prompt", async () => {
	const { hydrateToolWatchStateFromEntries } = await import("../index.ts");
	hydrateToolWatchStateFromEntries("session:history", [
		{
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: "missing",
				toolName: "read",
				content: [{ type: "text", text: "recovered result" }],
				timestamp: 1,
			},
		},
	]);
	context = normalizeContext({
		systemPrompt: "system-only",
		tools: [{ name: "read", description: "Read", parameters: Type.Object({}) }],
		messages: [
			{ role: "user", content: [{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" }], timestamp: 1 },
			{
				role: "assistant",
				content: [
					{ type: "toolCall", id: "paired", name: "read", arguments: {} },
					{ type: "toolCall", id: "missing", name: "read", arguments: {} },
				],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: 2,
			},
			{
				role: "toolResult",
				toolCallId: "paired",
				toolName: "read",
				content: [{ type: "text", text: "paired result" }],
				isError: false,
				timestamp: 3,
			},
		],
	});
	await bounded(run({ sessionId: "history" }).completed);
	const prompt = [];
	for await (const item of calls[0].prompt) prompt.push(item);
	const text = JSON.stringify(prompt);
	expect(text).toContain("USER:");
	expect(text).toContain("ASSISTANT:");
	expect(text).toContain("Historical tool call (non-executable): mcp__cc__read");
	expect(text).toContain("paired result");
	expect(text).toContain("recovered result");
	expect(text).toContain('"data":"aW1hZ2U="');
	expect(text).not.toContain("system-only");
	expect(calls[0].options.systemPrompt).toBe("system-only");
});

it("does not persist a context probe that settles after abort", async () => {
	contextUsage = deferred<{ rawMaxTokens: number }>();
	const controller = new AbortController();
	await bounded(run({ signal: controller.signal, onProviderStreamEvent: () => controller.abort() }).completed);
	contextUsage.resolve({ rawMaxTokens: 456789 });
	await new Promise((resolve) => setImmediate(resolve));
	expect(existsSync(modelSpecsCachePath(root))).toBe(false);
});
