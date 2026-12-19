import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, type TranscriptContext, cleanupSessionResources, getCurrentSystemPrompt, isContextOverflow, normalizeContext } from "@earendil-works/pi-ai";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { modelSpecsCachePath } from "../paths.ts";

type Msg = Record<string, any>;

const harness = vi.hoisted(() => {
	type Message = Record<string, any>;
	type QueryArgs = { prompt: AsyncIterable<any>; options: Record<string, any> };
	const state = {
		queries: [] as FakeQuery[],
		servers: [] as Array<{ name: string; tools: any[] }>,
		turns: [] as Message[][],
		interruptEmitsResult: true,
		contextUsage: {} as unknown,
	};

	class FakeQuery {
		args: QueryArgs;
		received: any[] = [];
		calls: string[] = [];
		turnOpen = false;
		parkedControllers: AbortController[] = [];
		private buffered: Message[] = [];
		private waiting: ((result: IteratorResult<Message>) => void) | undefined;
		private ended = false;
		private promptDone = false;
		private endWhenDrained = false;

		constructor(args: QueryArgs) {
			this.args = args;
			void this.readPrompt();
		}

		private async readPrompt(): Promise<void> {
			for await (const message of this.args.prompt) {
				this.received.push(message);
				this.turnOpen = true;
				const turn = state.turns.shift();
				if (turn) setTimeout(() => this.emit(...turn), 0);
			}
			this.promptDone = true;
			if (!this.turnOpen) this.endWhenDrained = true;
			this.wake();
		}

		private wake(): void {
			if (this.buffered.length === 0 && this.endWhenDrained) this.finish();
		}

		emit(...messages: Message[]): void {
			for (const message of messages) {
				if (message.type === "result") {
					this.turnOpen = false;
					if (this.promptDone) this.endWhenDrained = true;
				}
				const waiting = this.waiting;
				if (waiting) {
					this.waiting = undefined;
					waiting({ done: false, value: message });
				} else {
					this.buffered.push(message);
				}
			}
		}

		private finish(): void {
			this.ended = true;
			const waiting = this.waiting;
			this.waiting = undefined;
			waiting?.({ done: true, value: undefined });
		}

		[Symbol.asyncIterator]() {
			return this;
		}

		next(): Promise<IteratorResult<Message>> {
			if (this.buffered.length > 0) return Promise.resolve({ done: false, value: this.buffered.shift() as Message });
			if (this.ended || this.endWhenDrained) return Promise.resolve({ done: true, value: undefined });
			return new Promise((resolve) => {
				this.waiting = resolve;
			});
		}

		return(): Promise<IteratorResult<Message>> {
			this.calls.push("return");
			this.finish();
			return Promise.resolve({ done: true, value: undefined });
		}

		interrupt = async () => {
			this.calls.push("interrupt");
			for (const controller of this.parkedControllers) controller.abort();
			if (state.interruptEmitsResult) {
				this.emit({
					type: "result",
					subtype: "error_during_execution",
					is_error: true,
					errors: ["interrupted"],
				});
			}
		};

		close = () => {
			this.calls.push("close");
			this.finish();
		};

		getContextUsage = async () => {
			this.calls.push("getContextUsage");
			return state.contextUsage;
		};

		supportedModels = async () => [
			{ value: "haiku", displayName: "Claude Haiku", description: "Claude Haiku", supportsEffort: false },
		];

		initializationResult = async () => ({ models: await this.supportedModels() });
	}

	return { state, FakeQuery };
});

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
	query: (args: any) => {
		const fake = new harness.FakeQuery(args);
		harness.state.queries.push(fake);
		return fake;
	},
	createSdkMcpServer: (config: any) => {
		harness.state.servers.push(config);
		return { type: "sdk", name: config.name, instance: {} };
	},
}));

const RESIDENT_ENV = "PI_CLAUDE_AGENT_SDK_RESIDENT";
const STATS_ENV = "PI_CLAUDE_AGENT_SDK_RESIDENT_STATS";
const FLAT_WAIT_ENV = "PI_CLAUDE_AGENT_SDK_FLAT_WAIT";
const ENV_KEYS = ["PI_CODING_AGENT_DIR", "CLAUDE_CODE_EXECUTABLE", RESIDENT_ENV, STATS_ENV, FLAT_WAIT_ENV] as const;
const savedEnv: Record<string, string | undefined> = {};

const SYSTEM = "You are a helpful coding assistant.\nProject rules go here.\n";
const ADDENDUM = "\n\nMODE: execute. Follow the plan.";
const ADDENDUM_TWO = "\n\nMODE: plan. Do not edit files.";

const baseModel = {
	id: "test-model",
	api: "pi-claude-agent-sdk",
	provider: "pi-claude-agent-sdk",
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

const readTool = {
	name: "read",
	description: "Read a file",
	parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};
const bashTool = {
	name: "Bash",
	description: "Run a command",
	parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
};

let agentDir: string;
let projectDir: string;
let cwdSpy: MockInstance<typeof process.cwd>;
let sessionCounter = 0;
let streamSimple: (model: unknown, context: unknown, options?: unknown) => AsyncIterable<any> & { result(): Promise<any> };
let buildPromptBlocks: typeof import("../index.ts").buildPromptBlocks;
let residentSessionState: typeof import("../index.ts").residentSessionState;
let residentAnomalyKinds: typeof import("../index.ts").residentAnomalyKinds;
let teardownAllResidentSessions: typeof import("../index.ts").teardownAllResidentSessions;
let setResidentSessionLimit: typeof import("../index.ts").setResidentSessionLimit;
let createPiClaudeAgentExtension: typeof import("../index.ts").createPiClaudeAgentExtension;
let installResidentSessionCleanup: typeof import("../index.ts").installResidentSessionCleanup;
let RESIDENT_ADDENDUM_LABEL: string;
let RESULT_INLINE_LIMIT: number;
const piHandlers = new Map<string, (event: any, ctx: any) => unknown>();
const providerErrors: Array<{ phase: string; message: string }> = [];

function nextSessionId(): string {
	sessionCounter += 1;
	return `resident-test-${sessionCounter}`;
}

function setResident(value: "on" | "off" | null, extra: Record<string, unknown> = {}): void {
	const dir = join(agentDir, "extensions", "claude-agent-sdk");
	const file = join(dir, "config.json");
	if (value === null) {
		rmSync(file, { force: true });
		return;
	}
	mkdirSync(dir, { recursive: true });
	writeFileSync(file, JSON.stringify({ residentSession: value, ...extra }));
}

beforeAll(async () => {
	for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
	agentDir = mkdtempSync(join(tmpdir(), "pi-resident-session-test-"));
	projectDir = mkdtempSync(join(tmpdir(), "pi-resident-session-cwd-"));
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.CLAUDE_CODE_EXECUTABLE = join(agentDir, "claude-stub");
	delete process.env[RESIDENT_ENV];

	const registrations: Array<{ id: string; config: { streamSimple: typeof streamSimple } }> = [];
	const fakePi = {
		on: (event: string, handler: (event: any, ctx: any) => unknown) => {
			piHandlers.set(event, handler);
		},
		registerProvider: (id: string, config: { streamSimple: typeof streamSimple }) => {
			registrations.push({ id, config });
		},
	};
	const index = await import("../index.ts");
	buildPromptBlocks = index.buildPromptBlocks;
	residentSessionState = index.residentSessionState;
	residentAnomalyKinds = index.residentAnomalyKinds;
	teardownAllResidentSessions = index.teardownAllResidentSessions;
	setResidentSessionLimit = index.setResidentSessionLimit;
	createPiClaudeAgentExtension = index.createPiClaudeAgentExtension;
	installResidentSessionCleanup = index.installResidentSessionCleanup;
	RESIDENT_ADDENDUM_LABEL = index.RESIDENT_ADDENDUM_LABEL;
	RESULT_INLINE_LIMIT = index.RESULT_INLINE_LIMIT;
	createPiClaudeAgentExtension({ onProviderError: (info) => providerErrors.push(info) })(fakePi as never);
	await vi.waitFor(() => expect(registrations.length).toBeGreaterThanOrEqual(2));
	streamSimple = registrations[0].config.streamSimple;
	harness.state.queries.length = 0;
	harness.state.servers.length = 0;
});

afterAll(() => {
	for (const key of ENV_KEYS) {
		if (savedEnv[key] === undefined) delete process.env[key];
		else process.env[key] = savedEnv[key];
	}
	rmSync(agentDir, { recursive: true, force: true });
	rmSync(projectDir, { recursive: true, force: true });
});

beforeEach(() => {
	cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(projectDir);
	harness.state.queries.length = 0;
	harness.state.servers.length = 0;
	harness.state.turns.length = 0;
	harness.state.interruptEmitsResult = true;
	harness.state.contextUsage = {};
	providerErrors.length = 0;
	delete process.env[RESIDENT_ENV];
	delete process.env[STATS_ENV];
	delete process.env[FLAT_WAIT_ENV];
	setResident("on");
});

afterEach(async () => {
	vi.useRealTimers();
	await teardownAllResidentSessions();
	cwdSpy.mockRestore();
	setResident(null);
	setResidentSessionLimit();
});

function ev(event: Msg): Msg {
	return { type: "stream_event", event };
}

type Usage = { input?: number; cacheRead?: number; cacheWrite?: number; output?: number };

function startEvent(usage: Usage = {}): Msg {
	return ev({
		type: "message_start",
		message: {
			usage: {
				input_tokens: usage.input ?? 11,
				output_tokens: 1,
				cache_read_input_tokens: usage.cacheRead ?? 22,
				cache_creation_input_tokens: usage.cacheWrite ?? 33,
			},
		},
	});
}

function textResponse(text: string, usage: Usage = {}, stopReason = "end_turn"): Msg[] {
	return [
		startEvent(usage),
		ev({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
		ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }),
		ev({ type: "content_block_stop", index: 0 }),
		ev({ type: "message_delta", delta: { stop_reason: stopReason }, usage: { output_tokens: usage.output ?? 44 } }),
		ev({ type: "message_stop" }),
	];
}

function toolResponse(id: string, name: string, input: Record<string, unknown>, usage: Usage = {}): Msg[] {
	return [
		startEvent(usage),
		ev({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name, input: {} } }),
		ev({
			type: "content_block_delta",
			index: 0,
			delta: { type: "input_json_delta", partial_json: JSON.stringify(input) },
		}),
		ev({ type: "content_block_stop", index: 0 }),
		ev({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: usage.output ?? 44 } }),
		ev({ type: "message_stop" }),
	];
}

function resultOk(extra: Msg = {}): Msg {
	return {
		type: "result",
		subtype: "success",
		is_error: false,
		result: "ok",
		usage: { input_tokens: 9001, output_tokens: 9002, cache_read_input_tokens: 9003, cache_creation_input_tokens: 9004 },
		modelUsage: {},
		...extra,
	};
}

function turnOf(text: string, usage: Usage = {}): Msg[] {
	return [...textResponse(text, usage), resultOk()];
}

type ToolUse = { id: string; name: string; input: Record<string, unknown> };

function multiToolResponse(calls: ToolUse[], usage: Usage = {}): Msg[] {
	return [
		startEvent(usage),
		...calls.flatMap((call, index) => [
			ev({ type: "content_block_start", index, content_block: { type: "tool_use", id: call.id, name: `mcp__cc__${call.name}`, input: {} } }),
			ev({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(call.input) } }),
			ev({ type: "content_block_stop", index }),
		]),
		ev({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: usage.output ?? 44 } }),
		ev({ type: "message_stop" }),
	];
}

function toolResultMessage(id: string, name: string, content: unknown, isError = false): Msg {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: name,
		content: typeof content === "string" ? [{ type: "text", text: content }] : content,
		isError,
		timestamp: 2,
	};
}

function callTool(serverIndex: number, name: string, input: Record<string, unknown>, toolUseId?: string, extra: Msg = {}): Promise<Msg> {
	const tool = harness.state.servers[serverIndex].tools.find((candidate) => candidate.name === name);
	return tool.handler(input, { ...(toolUseId ? { _meta: { "claudecode/toolUseId": toolUseId } } : {}), ...extra });
}

function continueAfter(handlers: Array<Promise<unknown>>, query: { emit(...messages: Msg[]): void }, turn: Msg[]): void {
	void Promise.all(handlers).then(() => query.emit(...turn));
}

const READ_USE: ToolUse = { id: "toolu_a", name: "read", input: { path: "a.txt" } };

async function startToolTurn(
	calls: ToolUse[] = [READ_USE],
	systemPrompt = SYSTEM,
	sessionId = nextSessionId(),
): Promise<{ sessionId: string; query: (typeof harness.state.queries)[number]; first: AssistantMessage; messages: Msg[]; tools: Msg[] }> {
	const tools = [readTool, bashTool];
	harness.state.turns.push(multiToolResponse(calls));
	const first = await run(ctx([user("do it")], { tools, systemPrompt }), sessionId);
	return { sessionId, query: harness.state.queries[harness.state.queries.length - 1], first, messages: [user("do it"), wire(first)], tools };
}

function user(content: unknown): Msg {
	return { role: "user", content, timestamp: 1 };
}

function wire(message: AssistantMessage): Msg {
	return JSON.parse(JSON.stringify(message));
}

function ctx(messages: unknown[], extra: Record<string, unknown> = {}): TranscriptContext {
	return normalizeContext({ systemPrompt: SYSTEM, messages: messages as TranscriptContext["messages"], tools: [], ...extra });
}

async function run(
	context: TranscriptContext,
	sessionId: string,
	extra: Record<string, unknown> = {},
	model: Record<string, unknown> = baseModel,
): Promise<AssistantMessage> {
	return (await streamSimple(model, context, { sessionId, ...extra }).result()) as AssistantMessage;
}

async function settledWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
	return await Promise.race([promise.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms))]);
}

async function waitForReceived(index: number, count: number): Promise<void> {
	await vi.waitFor(() => expect(harness.state.queries[index]?.received.length).toBeGreaterThanOrEqual(count));
}

function lifecycle(query: { calls: string[] }): string[] {
	return query.calls.filter((call) => call !== "getContextUsage");
}

function blocksOf(message: Msg): Msg[] {
	return message.message.content as Msg[];
}

function textOf(blocks: Msg[]): string {
	return blocks.map((block) => (block.type === "text" ? block.text : `[${block.type}]`)).join("");
}

async function startSession(sessionId: string, systemPrompt = SYSTEM): Promise<{ first: AssistantMessage; messages: Msg[] }> {
	harness.state.turns.push(turnOf("first answer"));
	const first = await run(ctx([user("first question")], { systemPrompt }), sessionId);
	return { first, messages: [user("first question"), wire(first)] };
}

describe("resident calls", () => {
	it("serves consecutive turns of one session from a single query", async () => {
		const sessionId = nextSessionId();
		const { first, messages } = await startSession(sessionId);
		expect(first.stopReason).toBe("stop");
		harness.state.turns.push(turnOf("second answer"), turnOf("third answer"));
		const second = await run(ctx([...messages, user("second question")]), sessionId);
		const withSecond = [...messages, user("second question"), wire(second)];
		const third = await run(ctx([...withSecond, user("third question"), user("third addition")]), sessionId);
		expect(third.stopReason).toBe("stop");
		expect(harness.state.queries).toHaveLength(1);
		expect(harness.state.queries[0].received).toHaveLength(3);
		expect(residentSessionState(`session:${sessionId}`)).toBe("idle");
	});

	it("only replaces a resident query when the effective entrypoint changes", async () => {
		const sessionId = nextSessionId();
		const { messages } = await startSession(sessionId);
		const first = harness.state.queries[0];
		expect(first.args.options.env.CLAUDE_CODE_ENTRYPOINT).toBe("my-ps10");
		setResident("on", { entrypoint: "my-ps10" });
		harness.state.turns.push(turnOf("same label"), turnOf("different label"));
		const secondContext = [...messages, user("second question")];
		const second = await run(ctx(secondContext), sessionId);
		expect(second.stopReason).toBe("stop");
		expect(harness.state.queries).toHaveLength(1);

		setResident("on", { entrypoint: "other-label" });
		const third = await run(ctx([...secondContext, wire(second), user("third question")]), sessionId);
		expect(third.stopReason).toBe("stop");
		expect(first.calls).toContain("close");
		expect(harness.state.queries).toHaveLength(2);
		expect(harness.state.queries[1].args.options.env.CLAUDE_CODE_ENTRYPOINT).toBe("other-label");
	});

	it("sends the seed as the flattened prompt without client_composed, under the whole prompt as system", async () => {
		const sessionId = nextSessionId();
		await startSession(sessionId);
		const query = harness.state.queries[0];
		const seed = query.received[0];
		expect(blocksOf(seed)).toEqual(buildPromptBlocks({ messages: [user("first question")] } as never, new Map(), undefined));
		expect(blocksOf(seed)[0]).toEqual({ type: "text", text: "USER:\n" });
		expect(seed).not.toHaveProperty("client_composed");
		expect(query.args.options.systemPrompt).toBe(SYSTEM);
	});

	it("pushes exactly one client_composed message per later call, labelled like the flattened prompt", async () => {
		const sessionId = nextSessionId();
		const { messages } = await startSession(sessionId);
		harness.state.turns.push(turnOf("second answer"), turnOf("third answer"));
		const second = await run(ctx([...messages, user("/compact now")]), sessionId);
		const withSecond = [...messages, user("/compact now"), wire(second)];
		await run(ctx([...withSecond, user("third question"), user("third addition")]), sessionId);
		const received = harness.state.queries[0].received;
		expect(received).toHaveLength(3);
		expect(received[1].client_composed).toBe(true);
		expect(received[2].client_composed).toBe(true);
		for (const message of received.slice(1)) {
			expect(message).not.toHaveProperty("priority");
			expect(message).not.toHaveProperty("shouldQuery");
		}
		expect(blocksOf(received[1])).toEqual(buildPromptBlocks({ messages: [user("/compact now")] } as never, new Map(), undefined));
		expect(textOf(blocksOf(received[1])).startsWith("USER:\n/compact now")).toBe(true);
		expect(blocksOf(received[2])).toEqual(
			buildPromptBlocks({ messages: [user("third question"), user("third addition")] } as never, new Map(), undefined),
		);
		expect(textOf(blocksOf(received[2]))).toBe("USER:\nthird question\n\nUSER:\nthird addition");
	});

	it("starts a query for every call when the setting is off", async () => {
		setResident("off");
		const sessionId = nextSessionId();
		harness.state.turns.push(turnOf("a"), turnOf("b"), turnOf("c"));
		const first = await run(ctx([user("one")]), sessionId);
		const second = await run(ctx([user("one"), wire(first), user("two")]), sessionId);
		await run(ctx([user("one"), wire(first), user("two"), wire(second), user("three")]), sessionId);
		expect(harness.state.queries).toHaveLength(3);
		for (const query of harness.state.queries) expect(query.received).toHaveLength(1);
		expect(residentSessionState(`session:${sessionId}`)).toBeUndefined();
	});

	it("starts a query for every call when the kill switch is off", async () => {
		process.env[RESIDENT_ENV] = "off";
		const sessionId = nextSessionId();
		harness.state.turns.push(turnOf("a"), turnOf("b"));
		const first = await run(ctx([user("one")]), sessionId);
		await run(ctx([user("one"), wire(first), user("two")]), sessionId);
		expect(harness.state.queries).toHaveLength(2);
	});

	it("takes calls without a session id through the flatten path", async () => {
		harness.state.turns.push(turnOf("a"));
		await streamSimple(baseModel, ctx([user("one")]), {}).result();
		expect(harness.state.queries).toHaveLength(1);
		expect(isFlatQuery(harness.state.queries[0])).toBe(true);
	});

	it("takes a summary call with cacheRetention none through the flatten path and keeps no session for its id", async () => {
		const sessionId = nextSessionId();
		harness.state.turns.push(turnOf("summary"));
		await run(ctx([user("summarize this")], { systemPrompt: "You are a context summarization assistant." }), sessionId, {
			cacheRetention: "none",
		});
		expect(harness.state.queries).toHaveLength(1);
		const options = harness.state.queries[0].args.options;
		expect(isFlatQuery(harness.state.queries[0])).toBe(true);
		expect(options.title).toBe("pi");
		expect(residentSessionState(`session:${sessionId}`)).toBeUndefined();
	});

	it("starts a new session when an earlier message was edited", async () => {
		const sessionId = nextSessionId();
		const { messages } = await startSession(sessionId);
		harness.state.turns.push(turnOf("second answer"));
		const edited = [user("first question, edited"), messages[1], user("second question")];
		await run(ctx(edited), sessionId);
		expect(harness.state.queries).toHaveLength(2);
		expect(lifecycle(harness.state.queries[0])).toEqual(["interrupt", "close"]);
		expect(textOf(blocksOf(harness.state.queries[1].received[0]))).toContain("first question, edited");
	});
});

describe("resident system prompt base and addendum", () => {
	function hintHandler(sessionId: string, systemPrompt: string): void {
		const handler = piHandlers.get("before_agent_start");
		expect(handler).toBeDefined();
		const result = handler?.({ messageType: "user", systemPrompt }, { sessionManager: { getSessionId: () => sessionId } });
		expect(result).toBeUndefined();
	}

	it("uses the recorded hint as the base and trails the seed with a labelled addendum", async () => {
		const sessionId = nextSessionId();
		hintHandler(sessionId, SYSTEM);
		harness.state.turns.push(turnOf("a"));
		await run(ctx([user("question")], { systemPrompt: SYSTEM + ADDENDUM }), sessionId);
		const query = harness.state.queries[0];
		expect(query.args.options.systemPrompt).toBe(SYSTEM);
		const blocks = blocksOf(query.received[0]);
		const plain = buildPromptBlocks({ messages: [user("question")] } as never, new Map(), undefined);
		expect(blocks.slice(0, plain.length)).toEqual(plain);
		expect(blocks).toHaveLength(plain.length + 1);
		expect(blocks[0]).toEqual({ type: "text", text: "USER:\n" });
		const trailing = blocks[blocks.length - 1];
		expect(trailing.text).toContain(RESIDENT_ADDENDUM_LABEL);
		expect(trailing.text).toContain("MODE: execute. Follow the plan.");
	});

	it("uses the whole prompt as the base and sends no addendum without a hint", async () => {
		const sessionId = nextSessionId();
		harness.state.turns.push(turnOf("a"));
		await run(ctx([user("question")], { systemPrompt: SYSTEM + ADDENDUM }), sessionId);
		const query = harness.state.queries[0];
		expect(query.args.options.systemPrompt).toBe(SYSTEM + ADDENDUM);
		expect(textOf(blocksOf(query.received[0]))).not.toContain(RESIDENT_ADDENDUM_LABEL);
	});

	it("records no hint while the setting is off and drops it on session shutdown", async () => {
		const offId = nextSessionId();
		setResident("off");
		hintHandler(offId, SYSTEM);
		setResident("on");
		harness.state.turns.push(turnOf("a"));
		await run(ctx([user("question")], { systemPrompt: SYSTEM + ADDENDUM }), offId);
		expect(harness.state.queries[0].args.options.systemPrompt).toBe(SYSTEM + ADDENDUM);

		const shutdownId = nextSessionId();
		hintHandler(shutdownId, SYSTEM);
		piHandlers.get("session_shutdown")?.({ reason: "quit" }, { sessionManager: { getSessionId: () => shutdownId } });
		harness.state.turns.push(turnOf("b"));
		await run(ctx([user("question")], { systemPrompt: SYSTEM + ADDENDUM }), shutdownId);
		expect(harness.state.queries[1].args.options.systemPrompt).toBe(SYSTEM + ADDENDUM);
	});

	it("leads a delta that starts a new run with the addendum, and adds none when there is none", async () => {
		const sessionId = nextSessionId();
		hintHandler(sessionId, SYSTEM);
		harness.state.turns.push(turnOf("a"), turnOf("b"), turnOf("c"));
		const first = await run(ctx([user("one")], { systemPrompt: SYSTEM }), sessionId);
		const m1 = [user("one"), wire(first)];
		const second = await run(ctx([...m1, user("two")], { systemPrompt: SYSTEM + ADDENDUM }), sessionId);
		const m2 = [...m1, user("two"), wire(second)];
		await run(ctx([...m2, user("three")], { systemPrompt: SYSTEM + ADDENDUM_TWO }), sessionId);
		const received = harness.state.queries[0].received;
		expect(harness.state.queries).toHaveLength(1);
		const plain = (text: string) => buildPromptBlocks({ messages: [user(text)] } as never, new Map(), undefined);
		expect(blocksOf(received[1]).slice(1)).toEqual(plain("two"));
		expect(blocksOf(received[1])[0].text).toContain(RESIDENT_ADDENDUM_LABEL);
		expect(blocksOf(received[1])[0].text).toContain("MODE: execute");
		expect(blocksOf(received[2])[0].text).toContain("MODE: plan");
		expect(blocksOf(received[2]).slice(1)).toEqual(plain("three"));
	});

	describe("inside a tool loop", () => {
		async function toolTurnWithAddendum() {
			const sessionId = nextSessionId();
			hintHandler(sessionId, SYSTEM);
			return await startToolTurn([READ_USE], SYSTEM + ADDENDUM, sessionId);
		}

		it("pushes nothing for tool results alone while the prompt is unchanged, and again for the next run", async () => {
			const { sessionId, query, first, messages, tools } = await toolTurnWithAddendum();
			const parked = callTool(0, "read", { path: "a.txt" }, "toolu_a");
			continueAfter([parked], query, turnOf("done"));
			const results = [...messages, toolResultMessage("toolu_a", "read", "file body")];
			const second = await run(ctx(results, { tools, systemPrompt: SYSTEM + ADDENDUM }), sessionId);
			expect(first.stopReason).toBe("toolUse");
			expect(query.received).toHaveLength(1);
			harness.state.turns.push(turnOf("welcome"));
			await run(ctx([...results, wire(second), user("thanks")], { tools, systemPrompt: SYSTEM + ADDENDUM }), sessionId);
			expect(query.received).toHaveLength(2);
			expect(blocksOf(query.received[1])[0].text).toContain(RESIDENT_ADDENDUM_LABEL);
			expect(blocksOf(query.received[1])[0].text).toContain("MODE: execute");
		});

		it("does not repeat the addendum in a steering delta whose prompt is unchanged", async () => {
			const { sessionId, query, messages, tools } = await toolTurnWithAddendum();
			const parked = callTool(0, "read", { path: "a.txt" }, "toolu_a");
			harness.state.turns.push(turnOf("noted"));
			await run(
				ctx([...messages, toolResultMessage("toolu_a", "read", "file body"), user("more")], {
					tools,
					systemPrompt: SYSTEM + ADDENDUM,
				}),
				sessionId,
			);
			await parked;
			expect(query.received).toHaveLength(2);
			expect(textOf(blocksOf(query.received[1]))).toBe("USER:\nmore");
		});

		it("leads a steering delta with the addendum when the prompt changed", async () => {
			const { sessionId, query, messages, tools } = await toolTurnWithAddendum();
			const parked = callTool(0, "read", { path: "a.txt" }, "toolu_a");
			harness.state.turns.push(turnOf("noted"));
			await run(
				ctx([...messages, toolResultMessage("toolu_a", "read", "file body"), user("more")], {
					tools,
					systemPrompt: SYSTEM + ADDENDUM_TWO,
				}),
				sessionId,
			);
			await parked;
			const blocks = blocksOf(query.received[1]);
			expect(blocks[0].text).toContain(RESIDENT_ADDENDUM_LABEL);
			expect(blocks[0].text).toContain("MODE: plan");
			expect(blocks.slice(1)).toEqual(buildPromptBlocks({ messages: [user("more")] } as never, new Map(), undefined));
		});

		it("pushes the addendum alone, with no empty block, for tool results alone when the prompt changed", async () => {
			const { sessionId, query, messages, tools } = await toolTurnWithAddendum();
			const parked = callTool(0, "read", { path: "a.txt" }, "toolu_a");
			harness.state.turns.push(turnOf("noted"));
			await run(
				ctx([...messages, toolResultMessage("toolu_a", "read", "file body")], { tools, systemPrompt: SYSTEM + ADDENDUM_TWO }),
				sessionId,
			);
			await parked;
			expect(query.received).toHaveLength(2);
			const blocks = blocksOf(query.received[1]);
			expect(blocks).toHaveLength(1);
			expect(blocks[0].text).toBe(`${RESIDENT_ADDENDUM_LABEL}
${ADDENDUM_TWO.trim()}`);
			expect(query.received[1].client_composed).toBe(true);
		});
	});

	it("starts a new session when the base itself changes", async () => {
		const sessionId = nextSessionId();
		const { messages } = await startSession(sessionId);
		harness.state.turns.push(turnOf("b"));
		const changed = SYSTEM.replace("helpful", "careful");
		await run(ctx([...messages, user("two")], { systemPrompt: changed }), sessionId);
		expect(harness.state.queries).toHaveLength(2);
		expect(harness.state.queries[1].args.options.systemPrompt).toBe(changed);
		expect(lifecycle(harness.state.queries[0])).toEqual(["interrupt", "close"]);
	});
});

describe("resident query options", () => {
	it("sets the resident options and leaves the flatten options for off", async () => {
		const tools = [readTool, bashTool];
		const residentId = nextSessionId();
		harness.state.turns.push(turnOf("a"));
		await run(ctx([user("one")], { tools }), residentId);
		const resident = harness.state.queries[0].args.options;
		expect(resident.allowedTools).toEqual(["mcp__cc__read", "mcp__cc__Bash"]);
		expect(resident.permissionMode).toBe("dontAsk");
		expect(resident).not.toHaveProperty("canUseTool");
		expect(resident.settings).toEqual({ autoCompactEnabled: false });
		expect(resident.persistSession).toBe(false);
		expect(resident.title).toBe(`session:${residentId}`);
		expect(resident.tools).toEqual([]);
		const residentTools = harness.state.servers[0].tools;
		expect(residentTools.map((tool) => tool.name)).toEqual(["read", "Bash"]);
		for (const tool of residentTools) {
			expect(tool._meta["anthropic/maxResultSizeChars"]).toBeGreaterThan(500_000);
			expect(tool).not.toHaveProperty("annotations");
			expect(tool.annotations?.readOnlyHint).toBeUndefined();
		}

		setResident("off");
		harness.state.turns.push(turnOf("b"));
		await run(ctx([user("one")], { tools }), nextSessionId());
		const flatten = harness.state.queries[1].args.options;
		expect(flatten).not.toHaveProperty("canUseTool");
		expect(flatten.allowedTools).toEqual(["mcp__cc__read", "mcp__cc__Bash"]);
		expect(flatten).not.toHaveProperty("settings");
		expect(flatten.permissionMode).toBe("dontAsk");
		for (const tool of harness.state.servers[1].tools) {
			expect(tool).not.toHaveProperty("_meta");
			expect(tool).not.toHaveProperty("annotations");
		}
		const denied = await harness.state.servers[1].tools[0].handler({}, {});
		expect(denied.isError).toBe(true);
	});

	it("runs the resident CLI in the recorded session's directory, not the process's", async () => {
		const sessionId = nextSessionId();
		const sessionDir = join(projectDir, "session-cwd");
		piHandlers.get("before_agent_start")?.(
			{ messageType: "user", systemPrompt: SYSTEM },
			{ cwd: sessionDir, isProjectTrusted: () => true, sessionManager: { getSessionId: () => sessionId } },
		);
		harness.state.turns.push(turnOf("a"));
		await run(ctx([user("one")]), sessionId);
		expect(harness.state.queries[0].args.options.cwd).toBe(sessionDir);
	});

	it("gives the resident session no server when there are no tools", async () => {
		harness.state.turns.push(turnOf("a"));
		await run(ctx([user("one")]), nextSessionId());
		const options = harness.state.queries[0].args.options;
		expect(options.allowedTools).toEqual([]);
		expect(options).not.toHaveProperty("mcpServers");
		expect(harness.state.servers).toHaveLength(0);
	});

	it("parks a tool handler without a signal until the session is closed and only then releases it", async () => {
		const sessionId = nextSessionId();
		harness.state.turns.push(toolResponse("toolu_park", "mcp__cc__read", { path: "a.txt" }));
		await run(ctx([user("one")], { tools: [readTool] }), sessionId);
		const query = harness.state.queries[0];
		const log: string[] = [];
		const handler = harness.state.servers[0].tools[0].handler;
		const parked = handler({ path: "a.txt" }, { _meta: { "claudecode/toolUseId": "toolu_park" } }).then((result: Msg) => {
			log.push(lifecycle(query).join(","));
			return result;
		});
		expect(await settledWithin(parked, 50)).toBe(false);
		expect(query.calls).not.toContain("close");
		await teardownAllResidentSessions();
		const released = await parked;
		expect(released.isError).toBe(true);
		expect(lifecycle(query)).toEqual(["interrupt", "close"]);
		expect(log).toEqual(["interrupt,close"]);
		const lateHandler = await handler({ path: "b.txt" }, {});
		expect(lateHandler.isError).toBe(true);
	});

	it("releases a parked handler through its own signal once the interrupt has aborted it, before the close", async () => {
		const sessionId = nextSessionId();
		harness.state.turns.push(toolResponse("toolu_signal", "mcp__cc__read", { path: "a.txt" }));
		await run(ctx([user("one")], { tools: [readTool] }), sessionId);
		const query = harness.state.queries[0];
		const controller = new AbortController();
		query.parkedControllers.push(controller);
		const log: string[] = [];
		const parked = harness.state.servers[0].tools[0]
			.handler({ path: "a.txt" }, { signal: controller.signal, _meta: { "claudecode/toolUseId": "toolu_signal" } })
			.then((result: Msg) => {
				log.push(lifecycle(query).join(","));
				return result;
			});
		expect(await settledWithin(parked, 50)).toBe(false);
		expect(lifecycle(query)).toEqual([]);
		await teardownAllResidentSessions();
		const released = await parked;
		expect(released.isError).toBe(true);
		expect(log).toEqual(["interrupt"]);
		expect(lifecycle(query)).toEqual(["interrupt", "close"]);
	});

	it("answers a handler whose signal is already aborted without parking it", async () => {
		const sessionId = nextSessionId();
		harness.state.turns.push(toolResponse("toolu_dead", "mcp__cc__read", { path: "a.txt" }));
		await run(ctx([user("one")], { tools: [readTool] }), sessionId);
		const controller = new AbortController();
		controller.abort();
		const result = await harness.state.servers[0].tools[0].handler({ path: "a.txt" }, { signal: controller.signal });
		expect(result.isError).toBe(true);
	});
});

describe("flattened tool turn", () => {
	const BASH_USE: ToolUse = { id: "toolu_b", name: "Bash", input: { command: "ls" } };

	beforeEach(() => {
		setResident("off");
	});

	function pause(ms: number): Promise<void> {
		return new Promise((resolve) => setTimeout(resolve, ms));
	}

	async function flatToolTurn(calls: ToolUse[] = [READ_USE], extra: Record<string, unknown> = {}): Promise<{ message: AssistantMessage; query: FakeQuery }> {
		harness.state.turns.push(multiToolResponse(calls));
		const message = await run(ctx([user("do it")], { tools: [readTool, bashTool] }), nextSessionId(), extra);
		return { message, query: lastQuery() };
	}

	function releasedWith(query: FakeQuery, handler: Promise<Msg>, log: string[]): Promise<Msg> {
		return handler.then((result) => {
			log.push(lifecycle(query).join(","));
			return result;
		});
	}

	it("allows the pi tools and sets no canUseTool, so the CLI reaches the handler", async () => {
		const { message, query } = await flatToolTurn();
		expect(message.stopReason).toBe("toolUse");
		expect(message.content).toEqual([{ type: "toolCall", id: "toolu_a", name: "read", arguments: { path: "a.txt" } }]);
		const options = query.args.options;
		expect(options.allowedTools).toEqual(["mcp__cc__read", "mcp__cc__Bash"]);
		expect(options).not.toHaveProperty("canUseTool");
		expect(options).not.toHaveProperty("settings");
		expect(options.permissionMode).toBe("dontAsk");
		for (const tool of harness.state.servers[0].tools) expect(tool).not.toHaveProperty("_meta");
		await callTool(0, "read", { path: "a.txt" }, "toolu_a");
	});

	it("ends the pi call at message_stop, then waits for the handler call before it interrupts, and closes after the interrupt's result", async () => {
		const { message, query } = await flatToolTurn();
		expect(message.stopReason).toBe("toolUse");
		await pause(100);
		expect(lifecycle(query)).toEqual([]);
		const log: string[] = [];
		const released = await releasedWith(query, callTool(0, "read", { path: "a.txt" }, "toolu_a"), log);
		expect(released.isError).toBe(true);
		expect(log).toEqual(["interrupt,close"]);
		expect(lifecycle(query)).toEqual(["interrupt", "close"]);
		expect(query.calls).not.toContain("return");
		expect(providerErrors).toEqual([]);
	});

	it("releases a parked handler through its own signal once the interrupt has aborted it, before the close", async () => {
		const { query } = await flatToolTurn();
		const controller = new AbortController();
		query.parkedControllers.push(controller);
		const log: string[] = [];
		const released = await releasedWith(query, callTool(0, "read", { path: "a.txt" }, "toolu_a", { signal: controller.signal }), log);
		expect(released.isError).toBe(true);
		expect(log).toEqual(["interrupt"]);
		await vi.waitFor(() => expect(lifecycle(query)).toEqual(["interrupt", "close"]));
	});

	it("waits up to the deadline for the interrupt's result before closing", async () => {
		harness.state.interruptEmitsResult = false;
		const { query } = await flatToolTurn();
		const handler = callTool(0, "read", { path: "a.txt" }, "toolu_a");
		await vi.waitFor(() => expect(lifecycle(query)).toEqual(["interrupt"]));
		await pause(1000);
		expect(lifecycle(query)).toEqual(["interrupt"]);
		expect(await settledWithin(handler, 10)).toBe(false);
		await vi.waitFor(() => expect(lifecycle(query)).toEqual(["interrupt", "close"]), { timeout: 4000 });
		expect((await handler).isError).toBe(true);
	});

	it("interrupts and closes without a handler call once the wait for it has run out", async () => {
		const { query } = await flatToolTurn();
		await pause(1000);
		expect(lifecycle(query)).toEqual([]);
		await vi.waitFor(() => expect(lifecycle(query)).toEqual(["interrupt", "close"]), { timeout: 4000 });
	});

	it("waits for the first handler only when the response asks for two tools, and refuses a handler call after the close at once", async () => {
		const { message, query } = await flatToolTurn([READ_USE, BASH_USE]);
		expect(message.content.map((block) => (block as { id?: string }).id)).toEqual(["toolu_a", "toolu_b"]);
		const first = callTool(0, "read", { path: "a.txt" }, "toolu_a");
		await vi.waitFor(() => expect(lifecycle(query)).toEqual(["interrupt", "close"]), { timeout: 1000 });
		expect((await first).isError).toBe(true);
		const late = callTool(0, "Bash", { command: "ls" }, "toolu_b");
		expect(await settledWithin(late, 50)).toBe(true);
		expect((await late).isError).toBe(true);
	});

	it("parks a handler call that comes in before the events of its own response were read", async () => {
		const stream = streamSimple(baseModel, ctx([user("do it")], { tools: [readTool, bashTool] }), { sessionId: nextSessionId() });
		await waitForReceived(0, 1);
		const query = harness.state.queries[0];
		const early = callTool(0, "read", { path: "a.txt" }, "toolu_a");
		expect(await settledWithin(early, 50)).toBe(false);
		query.emit(...multiToolResponse([READ_USE]));
		expect(((await stream.result()) as AssistantMessage).stopReason).toBe("toolUse");
		await vi.waitFor(() => expect(lifecycle(query)).toEqual(["interrupt", "close"]), { timeout: 1000 });
		expect((await early).isError).toBe(true);
	});

	it("ignores an abort of the pi call that comes after its end", async () => {
		const controller = new AbortController();
		const { message, query } = await flatToolTurn([READ_USE], { signal: controller.signal });
		expect(message.stopReason).toBe("toolUse");
		controller.abort();
		await pause(50);
		expect(lifecycle(query)).toEqual([]);
		await callTool(0, "read", { path: "a.txt" }, "toolu_a");
		await vi.waitFor(() => expect(lifecycle(query)).toEqual(["interrupt", "close"]));
	});

	it("only closes a flattened turn that asks for no tool", async () => {
		harness.state.turns.push(turnOf("plain"));
		const message = await run(ctx([user("one")], { tools: [readTool] }), nextSessionId());
		expect(message.stopReason).toBe("stop");
		await pause(50);
		expect(lifecycle(lastQuery())).toEqual(["close"]);
	});

	it("keeps the early break, the close and the refusing stub when the switch is off", async () => {
		process.env[FLAT_WAIT_ENV] = "off";
		const { message, query } = await flatToolTurn();
		expect(message.stopReason).toBe("toolUse");
		expect(lifecycle(query)).toEqual(["return", "close"]);
		const options = query.args.options;
		expect(typeof options.canUseTool).toBe("function");
		expect(options).not.toHaveProperty("allowedTools");
		expect(options).not.toHaveProperty("settings");
		const stub = callTool(0, "read", { path: "a.txt" }, "toolu_a");
		expect(await settledWithin(stub, 50)).toBe(true);
		expect((await stub).isError).toBe(true);
		await pause(100);
		expect(lifecycle(query)).toEqual(["return", "close"]);
	});

	it("reads the switch on every call and ignores any value but off", async () => {
		process.env[FLAT_WAIT_ENV] = "false";
		const fixed = await flatToolTurn();
		await pause(50);
		expect(lifecycle(fixed.query)).toEqual([]);
		await callTool(0, "read", { path: "a.txt" }, "toolu_a");
		await vi.waitFor(() => expect(lifecycle(fixed.query)).toEqual(["interrupt", "close"]));
		process.env[FLAT_WAIT_ENV] = "off";
		const restored = await flatToolTurn();
		expect(lifecycle(restored.query)).toEqual(["return", "close"]);
	});
});

describe("resident call boundaries and usage", () => {
	it("ends a tool_use response at message_stop without closing or returning the iterator", async () => {
		const sessionId = nextSessionId();
		harness.state.turns.push(toolResponse("toolu_1", "mcp__cc__read", { path: "a.txt" }, { input: 101, cacheRead: 202, cacheWrite: 303, output: 404 }));
		const stream = streamSimple(baseModel, ctx([user("read it")], { tools: [readTool] }), { sessionId });
		expect(await settledWithin(stream.result(), 1000)).toBe(true);
		const message = (await stream.result()) as AssistantMessage;
		const query = harness.state.queries[0];
		expect(message.stopReason).toBe("toolUse");
		expect(message.content).toEqual([{ type: "toolCall", id: "toolu_1", name: "read", arguments: { path: "a.txt" } }]);
		expect(query.calls).not.toContain("close");
		expect(query.calls).not.toContain("return");
		expect(query.calls).not.toContain("interrupt");
		expect(residentSessionState(`session:${sessionId}`)).toBe("awaitingTools");
		expect(message.usage).toMatchObject({ input: 101, cacheRead: 202, cacheWrite: 303, output: 404 });
	});

	it("keeps the call open after message_stop of an end_turn response until the result", async () => {
		const sessionId = nextSessionId();
		const stream = streamSimple(baseModel, ctx([user("one")]), { sessionId });
		await waitForReceived(0, 1);
		const query = harness.state.queries[0];
		query.emit(...textResponse("answer", { input: 5, cacheRead: 6, cacheWrite: 7, output: 8 }));
		expect(await settledWithin(stream.result(), 100)).toBe(false);
		expect(residentSessionState(`session:${sessionId}`)).toBe("inCall");
		query.emit(resultOk());
		const message = (await stream.result()) as AssistantMessage;
		expect(message.stopReason).toBe("stop");
		expect(message.content).toEqual([{ type: "text", text: "answer" }]);
		expect(residentSessionState(`session:${sessionId}`)).toBe("idle");
		expect(query.calls).not.toContain("close");
		expect(query.calls).not.toContain("return");
	});

	it("reports the usage of the call's own request, not the turn's result usage", async () => {
		const sessionId = nextSessionId();
		harness.state.turns.push(turnOf("answer", { input: 5, cacheRead: 6, cacheWrite: 7, output: 8 }));
		const message = await run(ctx([user("one")]), sessionId);
		expect(message.usage).toMatchObject({ input: 5, cacheRead: 6, cacheWrite: 7, output: 8, totalTokens: 26 });
		expect(message.usage.input).not.toBe(9001);
		expect(message.usage.cacheRead).not.toBe(9003);
	});

	it("takes the usage of the last request when the CLI re-requests inside a call, and closes the session after it", async () => {
		const sessionId = nextSessionId();
		harness.state.turns.push([
			...textResponse("partial", { input: 1, cacheRead: 2, cacheWrite: 3, output: 4 }),
			...textResponse("retried", { input: 50, cacheRead: 60, cacheWrite: 70, output: 80 }),
			resultOk(),
		]);
		const message = await run(ctx([user("one")]), sessionId);
		expect(message.usage).toMatchObject({ input: 50, cacheRead: 60, cacheWrite: 70, output: 80 });
		expect(residentSessionState(`session:${sessionId}`)).toBeUndefined();
		await vi.waitFor(() => expect(harness.state.queries[0].calls).toContain("close"));
	});

	it.each([
		["max_tokens", "length"],
		["refusal", "stop"],
	])("closes the session after a %s response", async (rawStopReason, stopReason) => {
		const sessionId = nextSessionId();
		harness.state.turns.push([...textResponse("cut", {}, rawStopReason), resultOk()]);
		const message = await run(ctx([user("one")]), sessionId);
		expect(message.stopReason).toBe(stopReason);
		expect(residentSessionState(`session:${sessionId}`)).toBeUndefined();
		await vi.waitFor(() => expect(lifecycle(harness.state.queries[0])).toEqual(["interrupt", "close"]));
	});

	it("reports length for a response cut off while it was asking for a tool", async () => {
		const sessionId = nextSessionId();
		const response = toolResponse("toolu_cut", "mcp__cc__read", { path: "a" });
		response[4] = ev({ type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 3 } });
		harness.state.turns.push(response);
		const message = await run(ctx([user("one")], { tools: [readTool] }), sessionId);
		expect(message.stopReason).toBe("length");
		expect(residentSessionState(`session:${sessionId}`)).toBeUndefined();
	});
});

describe("resident errors", () => {
	it("passes the CLI's local prompt-too-long refusal to pi unchanged, with the session already gone", async () => {
		const sessionId = nextSessionId();
		harness.state.turns.push([
			{ type: "result", subtype: "success", is_error: true, result: "Prompt is too long", modelUsage: {} },
		]);
		const stream = streamSimple(baseModel, ctx([user("one")]), { sessionId });
		const events: Array<{ type: string; reason?: string; sessionState?: string }> = [];
		for await (const event of stream) {
			events.push({ type: event.type, reason: event.reason, sessionState: residentSessionState(`session:${sessionId}`) });
		}
		const message = (await stream.result()) as AssistantMessage;
		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toBe("Subprocess failed: Prompt is too long");
		expect(isContextOverflow(message)).toBe(true);
		const last = events[events.length - 1];
		expect(last).toMatchObject({ type: "error", reason: "error" });
		expect(last.sessionState).toBeUndefined();
		expect(providerErrors).toEqual([{ phase: "stream", message: "Subprocess failed: Prompt is too long" }]);
		await vi.waitFor(() => expect(harness.state.queries[0].calls).toContain("close"));
	});

	it("starts a fresh seeded session for the call that follows an error", async () => {
		const sessionId = nextSessionId();
		harness.state.turns.push(
			[{ type: "result", subtype: "success", is_error: true, result: "Prompt is too long", modelUsage: {} }],
			turnOf("recovered"),
		);
		const failed = await run(ctx([user("one")]), sessionId);
		expect(failed.stopReason).toBe("error");
		const recovered = await run(ctx([user("one")]), sessionId);
		expect(recovered.stopReason).toBe("stop");
		expect(harness.state.queries).toHaveLength(2);
		expect(harness.state.queries[1].received).toHaveLength(1);
		expect(residentSessionState(`session:${sessionId}`)).toBe("idle");
	});

	it("keeps a result error that is not a success subtype as the same failure text", async () => {
		harness.state.turns.push([
			{ type: "result", subtype: "error_max_turns", is_error: true, errors: ["a", "b"], modelUsage: {} },
		]);
		const message = await run(ctx([user("one")]), nextSessionId());
		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toBe("Subprocess failed: a; b");
	});

	it("reports an error when the CLI stream ends before the call finishes", async () => {
		const sessionId = nextSessionId();
		const stream = streamSimple(baseModel, ctx([user("one")]), { sessionId });
		await waitForReceived(0, 1);
		harness.state.queries[0].close();
		const message = (await stream.result()) as AssistantMessage;
		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toContain("ended before the call finished");
		expect(residentSessionState(`session:${sessionId}`)).toBeUndefined();
	});
});

describe("resident abort", () => {
	it("closes the session in order and reports aborted when the signal fires during a response", async () => {
		const sessionId = nextSessionId();
		const controller = new AbortController();
		const stream = streamSimple(baseModel, ctx([user("one")]), { sessionId, signal: controller.signal });
		await waitForReceived(0, 1);
		const query = harness.state.queries[0];
		query.emit(startEvent());
		const abortedAt = performance.now();
		controller.abort();
		const message = (await stream.result()) as AssistantMessage;
		expect(performance.now() - abortedAt).toBeLessThan(1000);
		expect(message.stopReason).toBe("aborted");
		expect(query.calls.indexOf("interrupt")).toBeGreaterThanOrEqual(0);
		expect(query.calls.indexOf("interrupt")).toBeLessThan(query.calls.indexOf("close"));
		expect(residentSessionState(`session:${sessionId}`)).toBeUndefined();
		expect(providerErrors).toEqual([]);
	});

	it("closes an existing session and starts nothing when the call arrives already aborted", async () => {
		const sessionId = nextSessionId();
		const { messages } = await startSession(sessionId);
		const controller = new AbortController();
		controller.abort();
		const message = (await streamSimple(baseModel, ctx([...messages, user("two")]), { sessionId, signal: controller.signal }).result()) as AssistantMessage;
		expect(message.stopReason).toBe("aborted");
		expect(harness.state.queries).toHaveLength(1);
		expect(harness.state.queries[0].calls).toContain("close");
		expect(residentSessionState(`session:${sessionId}`)).toBeUndefined();
	});

	it("waits up to the deadline for the interrupt's result before closing an idle session", async () => {
		const sessionId = nextSessionId();
		await startSession(sessionId);
		harness.state.interruptEmitsResult = false;
		vi.useFakeTimers();
		const query = harness.state.queries[0];
		const closing = teardownAllResidentSessions();
		await vi.advanceTimersByTimeAsync(1500);
		expect(lifecycle(query)).toEqual(["interrupt"]);
		await vi.advanceTimersByTimeAsync(600);
		await closing;
		expect(lifecycle(query)).toEqual(["interrupt", "close"]);
	});
});

describe("resident tool results", () => {
	it("hands pi's result to the handler the CLI is waiting in, found by its tool_use id", async () => {
		const { sessionId, query, messages, tools } = await startToolTurn();
		const parked = callTool(0, "read", { path: "a.txt" }, "toolu_a");
		expect(await settledWithin(parked, 50)).toBe(false);
		continueAfter([parked], query, turnOf("done reading"));
		const second = await run(ctx([...messages, toolResultMessage("toolu_a", "read", "file body")], { tools }), sessionId);
		expect(await parked).toStrictEqual({ content: [{ type: "text", text: "file body" }] });
		expect(second.stopReason).toBe("stop");
		expect(second.content).toEqual([{ type: "text", text: "done reading" }]);
		expect(harness.state.queries).toHaveLength(1);
		expect(query.received).toHaveLength(1);
		expect(lifecycle(query)).toEqual([]);
		expect(residentSessionState(`session:${sessionId}`)).toBe("idle");
	});

	it("returns a result that arrived before the CLI called its handler at once, without parking", async () => {
		const { sessionId, query, messages, tools } = await startToolTurn();
		const secondRun = run(ctx([...messages, toolResultMessage("toolu_a", "read", "early body")], { tools }), sessionId);
		await vi.waitFor(() => expect(residentSessionState(`session:${sessionId}`)).toBe("inCall"));
		const handled = callTool(0, "read", { path: "a.txt" }, "toolu_a");
		expect(await settledWithin(handled, 50)).toBe(true);
		expect(await handled).toStrictEqual({ content: [{ type: "text", text: "early body" }] });
		query.emit(...turnOf("done reading"));
		expect((await secondRun).stopReason).toBe("stop");
		expect(lifecycle(query)).toEqual([]);
	});

	it("matches handlers to results by order and tool name when the CLI passes no tool_use id", async () => {
		const { sessionId, query, messages, tools } = await startToolTurn([
			{ id: "toolu_1", name: "read", input: { path: "a" } },
			{ id: "toolu_2", name: "Bash", input: { command: "ls" } },
		]);
		const readCall = callTool(0, "read", { path: "a" });
		expect(await settledWithin(readCall, 50)).toBe(false);
		const secondRun = run(
			ctx(
				[...messages, toolResultMessage("toolu_1", "read", "read body"), toolResultMessage("toolu_2", "Bash", "bash body")],
				{ tools },
			),
			sessionId,
		);
		expect(await readCall).toStrictEqual({ content: [{ type: "text", text: "read body" }] });
		const bashCall = callTool(0, "Bash", { command: "ls" });
		expect(await bashCall).toStrictEqual({ content: [{ type: "text", text: "bash body" }] });
		query.emit(...turnOf("done"));
		expect((await secondRun).stopReason).toBe("stop");
		expect(residentAnomalyKinds(`session:${sessionId}`)).toEqual([]);
		expect(lifecycle(query)).toEqual([]);
	});

	it("gives each handler the result of its own tool_use id when the CLI calls them out of order", async () => {
		const { sessionId, query, messages, tools } = await startToolTurn([
			{ id: "toolu_1", name: "read", input: { path: "a" } },
			{ id: "toolu_2", name: "read", input: { path: "b" } },
		]);
		const second = callTool(0, "read", { path: "b" }, "toolu_2");
		expect(await settledWithin(second, 50)).toBe(false);
		const secondRun = run(
			ctx(
				[...messages, toolResultMessage("toolu_1", "read", "body one"), toolResultMessage("toolu_2", "read", "body two")],
				{ tools },
			),
			sessionId,
		);
		expect(await second).toStrictEqual({ content: [{ type: "text", text: "body two" }] });
		const first = callTool(0, "read", { path: "a" }, "toolu_1");
		expect(await first).toStrictEqual({ content: [{ type: "text", text: "body one" }] });
		query.emit(...turnOf("done"));
		expect((await secondRun).stopReason).toBe("stop");
		expect(residentAnomalyKinds(`session:${sessionId}`)).toEqual([]);
	});

	it("treats a second handler call for an id that was already answered as an anomaly", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const { sessionId, query, messages, tools } = await startToolTurn();
		const parked = callTool(0, "read", { path: "a.txt" }, "toolu_a");
		continueAfter([parked], query, turnOf("done"));
		await run(ctx([...messages, toolResultMessage("toolu_a", "read", "file body")], { tools }), sessionId);
		await parked;
		const again = await callTool(0, "read", { path: "a.txt" }, "toolu_a");
		expect(again.isError).toBe(true);
		expect(residentAnomalyKinds(`session:${sessionId}`)).toEqual(["handler-unmatched"]);
		expect(lifecycle(query)).toEqual(["interrupt", "close"]);
		warn.mockRestore();
	});

	it("falls back to order and tool name when the id the CLI passes is not one of the response's", async () => {
		const { sessionId, query, messages, tools } = await startToolTurn();
		const parked = callTool(0, "read", { path: "a.txt" }, "toolu_not_ours");
		expect(await settledWithin(parked, 50)).toBe(false);
		continueAfter([parked], query, turnOf("done"));
		await run(ctx([...messages, toolResultMessage("toolu_a", "read", "file body")], { tools }), sessionId);
		expect(await parked).toStrictEqual({ content: [{ type: "text", text: "file body" }] });
		expect(residentAnomalyKinds(`session:${sessionId}`)).toEqual([]);
	});

	it("closes the session and records an anomaly when a handler call matches by neither id nor order and name", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const { sessionId, query, messages, tools } = await startToolTurn();
		const stray = await callTool(0, "Bash", { command: "ls" }, "toolu_unknown");
		expect(stray.isError).toBe(true);
		expect(lifecycle(query)).toEqual(["interrupt", "close"]);
		expect(residentAnomalyKinds(`session:${sessionId}`)).toEqual(["handler-unmatched"]);
		expect(residentSessionState(`session:${sessionId}`)).toBeUndefined();
		expect(warn).toHaveBeenCalledTimes(1);
		harness.state.turns.push(turnOf("seeded again"));
		const next = await run(ctx([...messages, toolResultMessage("toolu_a", "read", "file body")], { tools }), sessionId);
		expect(next.stopReason).toBe("stop");
		expect(harness.state.queries).toHaveLength(2);
		expect(textOf(blocksOf(harness.state.queries[1].received[0]))).toContain("file body");
		warn.mockRestore();
	});

	it("closes the session when the CLI calls a handler for a tool the response did not ask for, by order alone", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const { sessionId, query } = await startToolTurn();
		const stray = await callTool(0, "Bash", { command: "ls" });
		expect(stray.isError).toBe(true);
		expect(lifecycle(query)).toEqual(["interrupt", "close"]);
		expect(residentAnomalyKinds(`session:${sessionId}`)).toEqual(["handler-unmatched"]);
		warn.mockRestore();
	});

	it("fails the call in progress when a handler call cannot be matched while it runs", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const { sessionId, query, messages, tools } = await startToolTurn();
		const secondRun = run(ctx([...messages, toolResultMessage("toolu_a", "read", "file body")], { tools }), sessionId);
		await vi.waitFor(() => expect(residentSessionState(`session:${sessionId}`)).toBe("inCall"));
		const stray = await callTool(0, "Bash", { command: "ls" }, "toolu_unknown");
		const failed = await secondRun;
		expect(stray.isError).toBe(true);
		expect(failed.stopReason).toBe("error");
		expect(failed.errorMessage).toBe("Claude Code session closed");
		expect(providerErrors).toEqual([{ phase: "stream", message: "Claude Code session closed" }]);
		expect(lifecycle(query)).toEqual(["interrupt", "close"]);
		expect(residentAnomalyKinds(`session:${sessionId}`)).toEqual(["handler-unmatched"]);
		warn.mockRestore();
	});

	it("parks a handler call that comes in before the events of its own response were read", async () => {
		const sessionId = nextSessionId();
		const tools = [readTool, bashTool];
		const stream = streamSimple(baseModel, ctx([user("do it")], { tools }), { sessionId });
		await waitForReceived(0, 1);
		const query = harness.state.queries[0];
		query.emit(...multiToolResponse([READ_USE]));
		const early = callTool(0, "read", { path: "a.txt" });
		const first = (await stream.result()) as AssistantMessage;
		expect(first.stopReason).toBe("toolUse");
		expect(await settledWithin(early, 50)).toBe(false);
		expect(residentAnomalyKinds(`session:${sessionId}`)).toEqual([]);
		continueAfter([early], query, turnOf("done"));
		await run(ctx([user("do it"), wire(first), toolResultMessage("toolu_a", "read", "late body")], { tools }), sessionId);
		expect(await early).toStrictEqual({ content: [{ type: "text", text: "late body" }] });
		expect(lifecycle(query)).toEqual([]);
	});

	const picture = { type: "image", data: "AAAABBBB", mimeType: "image/png" };
	it.each([
		["a text block", [{ type: "text", text: "plain" }], false, { content: [{ type: "text", text: "plain" }] }],
		[
			"text and image blocks in their order",
			[{ type: "text", text: "one" }, picture, { type: "text", text: "two" }],
			false,
			{ content: [{ type: "text", text: "one" }, picture, { type: "text", text: "two" }] },
		],
		["no content as one empty text block", [], false, { content: [{ type: "text", text: "" }] }],
		["an error result", [{ type: "text", text: "boom" }], true, { content: [{ type: "text", text: "boom" }], isError: true }],
		[
			"an error result with an image",
			[{ type: "text", text: "boom" }, picture],
			true,
			{ content: [{ type: "text", text: "boom" }, picture], isError: true },
		],
	])("converts %s", async (_name, content, isError, expected) => {
		const { sessionId, query, messages, tools } = await startToolTurn();
		const parked = callTool(0, "read", { path: "a.txt" }, "toolu_a");
		continueAfter([parked], query, turnOf("done"));
		await run(ctx([...messages, toolResultMessage("toolu_a", "read", content, isError)], { tools }), sessionId);
		expect(await parked).toStrictEqual(expected);
	});

	it("pushes a user message that follows the tool results before it releases the handler", async () => {
		const { sessionId, query, messages, tools } = await startToolTurn();
		const seen: number[] = [];
		const parked = callTool(0, "read", { path: "a.txt" }, "toolu_a").then((result) => {
			seen.push(query.received.length);
			return result;
		});
		harness.state.turns.push(turnOf("noted"));
		const second = await run(
			ctx([...messages, toolResultMessage("toolu_a", "read", "file body"), user("also check b.txt")], { tools }),
			sessionId,
		);
		await parked;
		expect(seen).toEqual([2]);
		expect(query.received).toHaveLength(2);
		expect(query.received[1].client_composed).toBe(true);
		expect(textOf(blocksOf(query.received[1]))).toBe("USER:\nalso check b.txt");
		expect(second.stopReason).toBe("stop");
		expect(harness.state.queries).toHaveLength(1);
		expect(lifecycle(query)).toEqual([]);
	});

	it("keeps one query across a tool loop that asks for tools twice and the user turn after it", async () => {
		const { sessionId, query, first, messages, tools } = await startToolTurn();
		const parkedRead = callTool(0, "read", { path: "a.txt" }, "toolu_a");
		continueAfter(
			[parkedRead],
			query,
			multiToolResponse([{ id: "toolu_b", name: "Bash", input: { command: "ls" } }]),
		);
		const second = await run(ctx([...messages, toolResultMessage("toolu_a", "read", "file body")], { tools }), sessionId);
		expect(second.stopReason).toBe("toolUse");
		expect(residentSessionState(`session:${sessionId}`)).toBe("awaitingTools");
		const parkedBash = callTool(0, "Bash", { command: "ls" }, "toolu_b");
		expect(await settledWithin(parkedBash, 50)).toBe(false);
		continueAfter([parkedBash], query, turnOf("all done"));
		const withSecond = [...messages, toolResultMessage("toolu_a", "read", "file body"), wire(second)];
		const third = await run(ctx([...withSecond, toolResultMessage("toolu_b", "Bash", "listing")], { tools }), sessionId);
		expect(third.stopReason).toBe("stop");
		expect(await parkedBash).toStrictEqual({ content: [{ type: "text", text: "listing" }] });
		harness.state.turns.push(turnOf("welcome"));
		const fourth = await run(
			ctx([...withSecond, toolResultMessage("toolu_b", "Bash", "listing"), wire(third), user("thanks")], { tools }),
			sessionId,
		);
		expect(fourth.stopReason).toBe("stop");
		expect(first.stopReason).toBe("toolUse");
		expect(harness.state.queries).toHaveLength(1);
		expect(query.received).toHaveLength(2);
		expect(textOf(blocksOf(query.received[1]))).toBe("USER:\nthanks");
		expect(lifecycle(query)).toEqual([]);
	});

	it("closes the session and seeds a new one when a result is above the inline limit", async () => {
		const { sessionId, query, messages, tools } = await startToolTurn();
		const parked = callTool(0, "read", { path: "a.txt" }, "toolu_a");
		harness.state.turns.push(turnOf("summarised"));
		const big = "x".repeat(RESULT_INLINE_LIMIT + 1);
		const second = await run(ctx([...messages, toolResultMessage("toolu_a", "read", big)], { tools }), sessionId);
		const released = await parked;
		expect(second.stopReason).toBe("stop");
		expect(released.isError).toBe(true);
		expect(JSON.stringify(released)).not.toContain("xxxx");
		expect(lifecycle(query)).toEqual(["interrupt", "close"]);
		expect(harness.state.queries).toHaveLength(2);
		expect(harness.state.queries[1].received).toHaveLength(1);
		expect(textOf(blocksOf(harness.state.queries[1].received[0]))).toContain(big);
	});

	it("keeps the inline limit below the size at which the CLI replaces a result", () => {
		expect(RESULT_INLINE_LIMIT).toBeGreaterThan(0);
		expect(RESULT_INLINE_LIMIT).toBeLessThan(500_000);
	});

	it("hands over a result of exactly the inline limit as it is", async () => {
		const { sessionId, query, messages, tools } = await startToolTurn();
		const parked = callTool(0, "read", { path: "a.txt" }, "toolu_a");
		continueAfter([parked], query, turnOf("done"));
		const exact = "y".repeat(RESULT_INLINE_LIMIT);
		await run(ctx([...messages, toolResultMessage("toolu_a", "read", exact)], { tools }), sessionId);
		expect(await parked).toStrictEqual({ content: [{ type: "text", text: exact }] });
		expect(harness.state.queries).toHaveLength(1);
	});

	it("closes the session and seeds a new one when only some of the results arrive", async () => {
		const { sessionId, query, messages, tools } = await startToolTurn([
			{ id: "toolu_1", name: "read", input: { path: "a" } },
			{ id: "toolu_2", name: "Bash", input: { command: "ls" } },
		]);
		const parked = callTool(0, "read", { path: "a" }, "toolu_1");
		harness.state.turns.push(turnOf("recovered"));
		const second = await run(ctx([...messages, toolResultMessage("toolu_1", "read", "read body")], { tools }), sessionId);
		const released = await parked;
		expect(second.stopReason).toBe("stop");
		expect(released.isError).toBe(true);
		expect(JSON.stringify(released)).not.toContain("read body");
		expect(lifecycle(query)).toEqual(["interrupt", "close"]);
		expect(harness.state.queries).toHaveLength(2);
	});

	it("refuses a handler call after an abort closed the session, though pi's result for it had arrived", async () => {
		const { sessionId, messages, tools } = await startToolTurn();
		const controller = new AbortController();
		const secondRun = run(ctx([...messages, toolResultMessage("toolu_a", "read", "file body")], { tools }), sessionId, {
			signal: controller.signal,
		});
		await vi.waitFor(() => expect(residentSessionState(`session:${sessionId}`)).toBe("inCall"));
		controller.abort();
		expect((await secondRun).stopReason).toBe("aborted");
		const late = await callTool(0, "read", { path: "a.txt" }, "toolu_a");
		expect(late.isError).toBe(true);
		expect(JSON.stringify(late)).not.toContain("file body");
	});
});

describe("resident concurrency", () => {
	it("sends a second call of a session that is in progress through the flatten path and leaves the session alone", async () => {
		const sessionId = nextSessionId();
		const firstStream = streamSimple(baseModel, ctx([user("one")]), { sessionId });
		await waitForReceived(0, 1);
		expect(residentSessionState(`session:${sessionId}`)).toBe("inCall");
		harness.state.turns.push(turnOf("flattened"));
		const other = await run(ctx([user("one"), user("side question")]), sessionId);
		expect(other.stopReason).toBe("stop");
		expect(harness.state.queries).toHaveLength(2);
		expect(isFlatQuery(harness.state.queries[1])).toBe(true);
		expect(residentSessionState(`session:${sessionId}`)).toBe("inCall");
		expect(harness.state.queries[0].calls).not.toContain("interrupt");
		harness.state.queries[0].emit(...turnOf("first answer"));
		expect(((await firstStream.result()) as AssistantMessage).stopReason).toBe("stop");
		expect(residentSessionState(`session:${sessionId}`)).toBe("idle");
	});
});

describe("resident context window measurement", () => {
	function modelNamed(id: string): Record<string, unknown> {
		return { ...baseModel, id };
	}

	function committedWindow(id: string): number | undefined {
		const file = modelSpecsCachePath(getAgentDir());
		if (!existsSync(file)) return undefined;
		return (JSON.parse(readFileSync(file, "utf-8")) as Record<string, { contextWindow?: number }>)[id]?.contextWindow;
	}

	it("measures once per session at creation and commits after the first successful call", async () => {
		const id = "probe-model-commit";
		harness.state.contextUsage = { rawMaxTokens: 123456 };
		const sessionId = nextSessionId();
		harness.state.turns.push(turnOf("a"), turnOf("b"), turnOf("c"));
		const first = await run(ctx([user("one")]), sessionId, {}, modelNamed(id));
		expect(harness.state.queries[0].calls.filter((call) => call === "getContextUsage")).toHaveLength(1);
		expect(committedWindow(id)).toBe(123456);
		const m1 = [user("one"), wire(first)];
		const second = await run(ctx([...m1, user("two")]), sessionId, {}, modelNamed(id));
		await run(ctx([...m1, user("two"), wire(second), user("three")]), sessionId, {}, modelNamed(id));
		expect(harness.state.queries).toHaveLength(1);
		expect(harness.state.queries[0].calls.filter((call) => call === "getContextUsage")).toHaveLength(1);
	});

	it("commits nothing when the first call fails and measures again for the next session", async () => {
		const id = "probe-model-fail";
		harness.state.contextUsage = { rawMaxTokens: 654321 };
		const sessionId = nextSessionId();
		harness.state.turns.push(
			[{ type: "result", subtype: "success", is_error: true, result: "boom", modelUsage: {} }],
			turnOf("a"),
		);
		const failed = await run(ctx([user("one")]), sessionId, {}, modelNamed(id));
		expect(failed.stopReason).toBe("error");
		expect(committedWindow(id)).toBeUndefined();
		await run(ctx([user("one")]), sessionId, {}, modelNamed(id));
		expect(harness.state.queries[1].calls.filter((call) => call === "getContextUsage")).toHaveLength(1);
		expect(committedWindow(id)).toBe(654321);
	});
});

type FakeQuery = (typeof harness.state.queries)[number];

function isFlatQuery(query: FakeQuery): boolean {
	return !("settings" in query.args.options);
}

function lastQuery(): FakeQuery {
	return harness.state.queries[harness.state.queries.length - 1];
}

function sessionKeyOf(sessionId: string): string {
	return `session:${sessionId}`;
}

async function fire(eventName: string, sessionId: string): Promise<void> {
	const handler = piHandlers.get(eventName);
	expect(handler).toBeDefined();
	await handler?.(
		{ type: eventName, reason: "quit" },
		{ sessionManager: { getSessionId: () => sessionId, getBranch: () => [] } },
	);
}

function fakeTimers(): void {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
}

async function pumpFake<T>(promise: Promise<T>): Promise<T> {
	let settled = false;
	void promise.then(
		() => {
			settled = true;
		},
		() => {
			settled = true;
		},
	);
	for (let i = 0; i < 300 && !settled; i++) await vi.advanceTimersByTimeAsync(1);
	return promise;
}

const DENIED_TEXT = "Tool execution is unavailable in this environment.";

type Scene = {
	sessionId: string;
	query: FakeQuery;
	messages: Msg[];
	tools: Msg[];
	serverIndex: number;
	parked: Promise<Msg>;
	atRelease: string[];
};

async function awaitingSession(sessionId = nextSessionId(), systemPrompt = SYSTEM): Promise<Scene> {
	const serverIndex = harness.state.servers.length;
	const started = await startToolTurn([READ_USE], systemPrompt, sessionId);
	const atRelease: string[] = [];
	const parked = callTool(serverIndex, "read", { path: "a.txt" }, "toolu_a").then((result: Msg) => {
		atRelease.push(lifecycle(started.query).join(","));
		return result;
	});
	return { sessionId, query: started.query, messages: started.messages, tools: started.tools, serverIndex, parked, atRelease };
}

async function idleSession(sessionId = nextSessionId()): Promise<{ sessionId: string; query: FakeQuery; messages: Msg[] }> {
	const { messages } = await startSession(sessionId);
	return { sessionId, query: lastQuery(), messages };
}

class Thread {
	sessionId = nextSessionId();
	messages: Msg[] = [user("opening")];
	private edits = 0;

	async answer(model: Record<string, unknown> = baseModel): Promise<AssistantMessage> {
		harness.state.turns.push(turnOf("reply"));
		const reply = await run(ctx([...this.messages]), this.sessionId, {}, model);
		this.messages.push(wire(reply));
		return reply;
	}

	async next(model: Record<string, unknown> = baseModel): Promise<AssistantMessage> {
		this.messages.push(user(`question ${this.messages.length}`));
		return this.answer(model);
	}

	async edited(model: Record<string, unknown> = baseModel): Promise<AssistantMessage> {
		this.edits += 1;
		this.messages[0] = user(`opening, edited ${this.edits}`);
		return this.next(model);
	}
}

function withWarnings(): { spy: () => MockInstance } {
	let spy: MockInstance | undefined;
	beforeEach(() => {
		spy = vi.spyOn(console, "warn").mockImplementation(() => {});
	});
	afterEach(() => {
		spy?.mockRestore();
	});
	return { spy: () => spy as MockInstance };
}

const errorResult = (text: string): Msg => ({ type: "result", subtype: "success", is_error: true, result: text, modelUsage: {} });
const COMPACT_BOUNDARY: Msg = { type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto", pre_tokens: 1 } };
const CONVERSATION_RESET: Msg = { type: "conversation_reset", new_conversation_id: "c", uuid: "u", session_id: "s" };

describe("resident teardown", () => {
	withWarnings();

	const triggers: Array<[string, (scene: Scene) => Promise<void>]> = [
		["the pi session shutting down", async (scene) => fire("session_shutdown", scene.sessionId)],
		["the branch moving", async (scene) => fire("session_tree", scene.sessionId)],
		["a compaction", async (scene) => fire("session_compact", scene.sessionId)],
		[
			"the resources of the pi session being released",
			async (scene) => {
				cleanupSessionResources(scene.sessionId);
			},
		],
		[
			"the setting switching off",
			async (scene) => {
				setResident("off");
				harness.state.turns.push(turnOf("flat"));
				await run(ctx([...scene.messages, toolResultMessage("toolu_a", "read", "x")], { tools: scene.tools }), scene.sessionId);
				expect(isFlatQuery(lastQuery())).toBe(true);
			},
		],
		[
			"a model change",
			async (scene) => {
				harness.state.turns.push(turnOf("again"));
				const model = { ...baseModel, id: "other-model" };
				await run(ctx([...scene.messages, toolResultMessage("toolu_a", "read", "x")], { tools: scene.tools }), scene.sessionId, {}, model);
			},
		],
		[
			"an edited earlier message",
			async (scene) => {
				harness.state.turns.push(turnOf("again"));
				const edited = [user("do it, edited"), scene.messages[1], toolResultMessage("toolu_a", "read", "x")];
				await run(ctx(edited, { tools: scene.tools }), scene.sessionId);
			},
		],
		[
			"a result above the inline limit",
			async (scene) => {
				harness.state.turns.push(turnOf("again"));
				const big = toolResultMessage("toolu_a", "read", "x".repeat(RESULT_INLINE_LIMIT + 1));
				await run(ctx([...scene.messages, big], { tools: scene.tools }), scene.sessionId);
			},
		],
		[
			"a handler call that matches nothing",
			async (scene) => {
				await callTool(scene.serverIndex, "Bash", { command: "ls" }, "toolu_unknown");
			},
		],
	];

	it.each(triggers)("closes a session waiting for tools in order, without answering its handler, on %s", async (_name, trigger) => {
		const scene = await awaitingSession();
		await trigger(scene);
		const released = await scene.parked;
		expect(released.isError).toBe(true);
		expect(released.content[0].text).toBe(DENIED_TEXT);
		expect(lifecycle(scene.query)).toEqual(["interrupt", "close"]);
		expect(scene.atRelease).toEqual(["interrupt,close"]);
	});

	it("closes an idle session in order on shutdown, tree move and compaction alike", async () => {
		for (const eventName of ["session_shutdown", "session_tree", "session_compact"]) {
			const { sessionId, query } = await idleSession();
			await fire(eventName, sessionId);
			expect(lifecycle(query)).toEqual(["interrupt", "close"]);
			expect(residentSessionState(sessionKeyOf(sessionId))).toBeUndefined();
		}
	});

	it("starts the next call of a closed key from a new seeded session", async () => {
		const { sessionId, messages } = await idleSession();
		await fire("session_compact", sessionId);
		harness.state.turns.push(turnOf("after"));
		await run(ctx([...messages, user("next")]), sessionId);
		expect(harness.state.queries).toHaveLength(2);
		expect(isFlatQuery(lastQuery())).toBe(false);
		expect(lastQuery().received).toHaveLength(1);
		expect(residentSessionState(sessionKeyOf(sessionId))).toBe("idle");
	});

	it("closes in order when the CLI answers with an error", async () => {
		harness.state.turns.push([errorResult("boom")]);
		await run(ctx([user("one")]), nextSessionId());
		await vi.waitFor(() => expect(lifecycle(harness.state.queries[0])).toEqual(["interrupt", "close"]));
	});

	it("leaves the closing of a switched-off key's session to its next call and spares other keys", async () => {
		const first = await idleSession();
		const second = await idleSession();
		setResident("off");
		harness.state.turns.push(turnOf("flat"));
		await run(ctx([...first.messages, user("next")]), first.sessionId);
		expect(lifecycle(first.query)).toEqual(["interrupt", "close"]);
		expect(lifecycle(second.query)).toEqual([]);
		expect(residentSessionState(sessionKeyOf(second.sessionId))).toBe("idle");
	});

	it("closes the key's session too when the kill switch turns the mode off", async () => {
		const { sessionId, query, messages } = await idleSession();
		process.env[RESIDENT_ENV] = "off";
		harness.state.turns.push(turnOf("flat"));
		await run(ctx([...messages, user("next")]), sessionId);
		expect(lifecycle(query)).toEqual(["interrupt", "close"]);
		expect(isFlatQuery(lastQuery())).toBe(true);
	});

	it("leaves a session in a call alone when the setting is switched off for a second call of its key", async () => {
		const sessionId = nextSessionId();
		const firstStream = streamSimple(baseModel, ctx([user("one")]), { sessionId });
		await waitForReceived(0, 1);
		setResident("off");
		harness.state.turns.push(turnOf("flattened"));
		await run(ctx([user("one"), user("side question")]), sessionId);
		expect(lifecycle(harness.state.queries[0])).toEqual([]);
		expect(residentSessionState(sessionKeyOf(sessionId))).toBe("inCall");
		harness.state.queries[0].emit(...turnOf("first done"));
		expect(((await firstStream.result()) as AssistantMessage).stopReason).toBe("stop");
	});

	it("closes only with close at process exit and finds the sessions it has to close", async () => {
		const { query } = await idleSession();
		const hook = process.listeners("exit").find((listener) => listener.name === "closeResidentSessionsOnExit");
		expect(hook).toBeDefined();
		(hook as () => void)();
		expect(lifecycle(query)).toEqual(["close"]);
	});
});

describe("resident session limit", () => {
	withWarnings();

	it("closes the idle session used longest ago when a session beyond the limit is needed", async () => {
		const sessions = [await idleSession(), await idleSession(), await idleSession(), await idleSession()];
		harness.state.turns.push(turnOf("again"));
		await run(ctx([...sessions[0].messages, user("again")]), sessions[0].sessionId);
		const fifth = await idleSession();
		expect(lifecycle(sessions[1].query)).toEqual(["interrupt", "close"]);
		expect(residentSessionState(sessionKeyOf(sessions[1].sessionId))).toBeUndefined();
		for (const keep of [sessions[0], sessions[2], sessions[3], fifth]) {
			expect(lifecycle(keep.query)).toEqual([]);
			expect(residentSessionState(sessionKeyOf(keep.sessionId))).toBe("idle");
		}
	});

	it("takes the one used longest ago even when the clock does not move", async () => {
		const now = vi.spyOn(Date, "now").mockReturnValue(7_000_000_000_000);
		try {
			const sessions = [await idleSession(), await idleSession(), await idleSession(), await idleSession()];
			harness.state.turns.push(turnOf("again"));
			await run(ctx([...sessions[0].messages, user("again")]), sessions[0].sessionId);
			await idleSession();
			expect(lifecycle(sessions[1].query)).toEqual(["interrupt", "close"]);
			expect(lifecycle(sessions[0].query)).toEqual([]);
		} finally {
			now.mockRestore();
		}
	});

	it("never takes a session waiting for tools, however long ago it was used", async () => {
		const waiting = await awaitingSession();
		const idle = [await idleSession(), await idleSession(), await idleSession()];
		const fifth = await idleSession();
		expect(residentSessionState(sessionKeyOf(waiting.sessionId))).toBe("awaitingTools");
		expect(lifecycle(waiting.query)).toEqual([]);
		expect(lifecycle(idle[0].query)).toEqual(["interrupt", "close"]);
		expect(residentSessionState(sessionKeyOf(fifth.sessionId))).toBe("idle");
		expect(await settledWithin(waiting.parked, 30)).toBe(false);
	});

	it("serves a call from the flatten path when every session is in use", async () => {
		const waiting = [await awaitingSession(), await awaitingSession(), await awaitingSession(), await awaitingSession()];
		const queriesBefore = harness.state.queries.length;
		harness.state.turns.push(turnOf("flat"));
		const message = await run(ctx([user("one more")]), nextSessionId());
		expect(message.stopReason).toBe("stop");
		expect(harness.state.queries).toHaveLength(queriesBefore + 1);
		expect(isFlatQuery(lastQuery())).toBe(true);
		for (const scene of waiting) {
			expect(residentSessionState(sessionKeyOf(scene.sessionId))).toBe("awaitingTools");
			expect(lifecycle(scene.query)).toEqual([]);
		}
	});

	it("takes the idle session of a limit of one and passes over the waiting one", async () => {
		setResidentSessionLimit(1);
		const idle = await idleSession();
		harness.state.turns.push(turnOf("second"));
		await run(ctx([user("other key")]), nextSessionId());
		expect(lifecycle(idle.query)).toEqual(["interrupt", "close"]);
		expect(isFlatQuery(lastQuery())).toBe(false);

		await teardownAllResidentSessions();
		const waiting = await awaitingSession();
		const count = harness.state.queries.length;
		harness.state.turns.push(turnOf("flat"));
		await run(ctx([user("another key")]), nextSessionId());
		expect(harness.state.queries).toHaveLength(count + 1);
		expect(isFlatQuery(lastQuery())).toBe(true);
		expect(lifecycle(waiting.query)).toEqual([]);
		expect(residentSessionState(sessionKeyOf(waiting.sessionId))).toBe("awaitingTools");
	});

	it("keeps a session of a call in progress out of the choice", async () => {
		setResidentSessionLimit(1);
		const sessionId = nextSessionId();
		const stream = streamSimple(baseModel, ctx([user("one")]), { sessionId });
		await waitForReceived(0, 1);
		harness.state.turns.push(turnOf("flat"));
		await run(ctx([user("other key")]), nextSessionId());
		expect(isFlatQuery(lastQuery())).toBe(true);
		expect(lifecycle(harness.state.queries[0])).toEqual([]);
		harness.state.queries[0].emit(...turnOf("done"));
		expect(((await stream.result()) as AssistantMessage).stopReason).toBe("stop");
	});
});

describe("resident idle timeout", () => {
	withWarnings();

	const MARGIN = 10;

	async function idleUnderFakeTimers(sessionId: string): Promise<{ query: FakeQuery; messages: Msg[] }> {
		fakeTimers();
		harness.state.turns.push(turnOf("first answer"));
		const first = await pumpFake(run(ctx([user("first question")]), sessionId));
		return { query: lastQuery(), messages: [user("first question"), wire(first)] };
	}

	it.each([
		["5m", { promptCacheTtl: "5m" }, 5 * 60_000],
		["1h", { promptCacheTtl: "1h" }, 60 * 60_000],
		["auto", { promptCacheTtl: "auto" }, 60 * 60_000],
		["unset", {}, 60 * 60_000],
	])("closes an idle session after the time that fits a cache TTL of %s", async (_name, settings, ms) => {
		setResident("on", settings);
		const sessionId = nextSessionId();
		const { query } = await idleUnderFakeTimers(sessionId);
		await vi.advanceTimersByTimeAsync(ms - MARGIN);
		expect(residentSessionState(sessionKeyOf(sessionId))).toBe("idle");
		expect(lifecycle(query)).toEqual([]);
		await vi.advanceTimersByTimeAsync(2 * MARGIN);
		await vi.advanceTimersByTimeAsync(20);
		expect(residentSessionState(sessionKeyOf(sessionId))).toBeUndefined();
		expect(lifecycle(query)).toEqual(["interrupt", "close"]);
	});

	it("closes a session waiting for tools after the idle time, without answering its handler", async () => {
		setResident("on", { promptCacheTtl: "5m" });
		fakeTimers();
		const sessionId = nextSessionId();
		harness.state.turns.push(multiToolResponse([READ_USE]));
		await pumpFake(run(ctx([user("do it")], { tools: [readTool, bashTool] }), sessionId));
		const query = lastQuery();
		const parked = callTool(0, "read", { path: "a.txt" }, "toolu_a");
		await vi.advanceTimersByTimeAsync(5 * 60_000 - MARGIN);
		expect(residentSessionState(sessionKeyOf(sessionId))).toBe("awaitingTools");
		await vi.advanceTimersByTimeAsync(2 * MARGIN);
		await vi.advanceTimersByTimeAsync(20);
		const released = await parked;
		expect(released.isError).toBe(true);
		expect(lifecycle(query)).toEqual(["interrupt", "close"]);
	});

	it("starts the idle time again with each call", async () => {
		setResident("on", { promptCacheTtl: "5m" });
		const sessionId = nextSessionId();
		const { messages } = await idleUnderFakeTimers(sessionId);
		await vi.advanceTimersByTimeAsync(4 * 60_000);
		harness.state.turns.push(turnOf("second answer"));
		await pumpFake(run(ctx([...messages, user("second question")]), sessionId));
		await vi.advanceTimersByTimeAsync(5 * 60_000 - 1_000);
		expect(residentSessionState(sessionKeyOf(sessionId))).toBe("idle");
		await vi.advanceTimersByTimeAsync(2_000);
		await vi.advanceTimersByTimeAsync(20);
		expect(residentSessionState(sessionKeyOf(sessionId))).toBeUndefined();
		expect(harness.state.queries).toHaveLength(1);
	});

	it("does not close a session while a call is in progress and counts the time again when it ends", async () => {
		setResident("on", { promptCacheTtl: "5m" });
		const sessionId = nextSessionId();
		const { query, messages } = await idleUnderFakeTimers(sessionId);
		await vi.advanceTimersByTimeAsync(60_000);
		const stream = streamSimple(baseModel, ctx([...messages, user("second question")]), { sessionId });
		while (query.received.length < 2) await vi.advanceTimersByTimeAsync(1);
		await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
		expect(residentSessionState(sessionKeyOf(sessionId))).toBe("inCall");
		expect(lifecycle(query)).toEqual([]);
		query.emit(...turnOf("done"));
		await pumpFake(stream.result());
		expect(residentSessionState(sessionKeyOf(sessionId))).toBe("idle");
		await vi.advanceTimersByTimeAsync(5 * 60_000 + MARGIN);
		await vi.advanceTimersByTimeAsync(20);
		expect(residentSessionState(sessionKeyOf(sessionId))).toBeUndefined();
	});
});

describe("resident stop rules", () => {
	const warnings = withWarnings();

	it("stops a key whose last six calls hold three fallbacks that point at a wrong judgment", async () => {
		const thread = new Thread();
		await thread.answer();
		await thread.next();
		await thread.edited();
		await thread.next();
		await thread.edited();
		await thread.next();
		expect(isFlatQuery(lastQuery())).toBe(false);
		const before = harness.state.queries.length;
		await thread.edited();
		expect(harness.state.queries).toHaveLength(before + 1);
		expect(isFlatQuery(lastQuery())).toBe(true);
		expect(residentSessionState(sessionKeyOf(thread.sessionId))).toBeUndefined();
		await thread.next();
		expect(isFlatQuery(lastQuery())).toBe(true);
		const stopped = warnings.spy().mock.calls.filter((call) => String(call[0]).includes("mode stopped"));
		expect(stopped).toHaveLength(1);
	});

	it("keeps a key running when one of the same six calls is a configuration change instead", async () => {
		const thread = new Thread();
		await thread.answer();
		await thread.next();
		await thread.edited();
		await thread.next();
		await thread.edited();
		await thread.next();
		await thread.next({ ...baseModel, id: "switched-model" });
		expect(isFlatQuery(lastQuery())).toBe(false);
		expect(residentSessionState(sessionKeyOf(thread.sessionId))).toBe("idle");
		const stopped = warnings.spy().mock.calls.filter((call) => String(call[0]).includes("mode stopped"));
		expect(stopped).toHaveLength(0);
	});

	it("does not stop a key for configuration changes however often they come", async () => {
		const thread = new Thread();
		for (let i = 0; i < 8; i++) await thread.next({ ...baseModel, id: `switch-${i}` });
		expect(harness.state.queries).toHaveLength(8);
		for (const query of harness.state.queries) expect(isFlatQuery(query)).toBe(false);
		expect(residentSessionState(sessionKeyOf(thread.sessionId))).toBe("idle");
	});

	it("lets a counted fallback age out once six later events have passed", async () => {
		const thread = new Thread();
		await thread.answer();
		await thread.edited();
		for (let i = 0; i < 6; i++) await thread.next();
		await thread.edited();
		await thread.edited();
		expect(isFlatQuery(lastQuery())).toBe(false);
		expect(residentSessionState(sessionKeyOf(thread.sessionId))).toBe("idle");
	});

	it("counts a new session after a close as one of the six events", async () => {
		const thread = new Thread();
		await thread.answer();
		await thread.edited();
		for (let i = 0; i < 5; i++) {
			await fire("session_compact", thread.sessionId);
			await thread.next();
		}
		await thread.edited();
		await thread.edited();
		expect(isFlatQuery(lastQuery())).toBe(false);
		expect(residentSessionState(sessionKeyOf(thread.sessionId))).toBe("idle");
	});

	it("forgets what it counted about a key when the pi session ends", async () => {
		const thread = new Thread();
		await thread.answer();
		await thread.edited();
		await thread.edited();
		await thread.edited();
		expect(isFlatQuery(lastQuery())).toBe(true);
		await fire("session_shutdown", thread.sessionId);
		await thread.next();
		expect(isFlatQuery(lastQuery())).toBe(false);
		expect(residentSessionState(sessionKeyOf(thread.sessionId))).toBe("idle");
	});

	it("stops a key after two anomalies and records each kind", async () => {
		const thread = new Thread();
		await thread.answer();
		const first = lastQuery();
		first.emit(startEvent());
		await vi.waitFor(() => expect(lifecycle(first)).toEqual(["interrupt", "close"]));
		expect(residentSessionState(sessionKeyOf(thread.sessionId))).toBeUndefined();
		await thread.next();
		expect(isFlatQuery(lastQuery())).toBe(false);
		const second = lastQuery();
		second.emit(startEvent());
		await vi.waitFor(() => expect(lifecycle(second)).toEqual(["interrupt", "close"]));
		expect(residentAnomalyKinds(sessionKeyOf(thread.sessionId))).toEqual(["request-outside-call", "request-outside-call"]);
		await thread.next();
		expect(isFlatQuery(lastQuery())).toBe(true);
	});

	it("counts an anomaly among the events that stop a key", async () => {
		const thread = new Thread();
		await thread.answer();
		lastQuery().emit(startEvent());
		await vi.waitFor(() => expect(residentSessionState(sessionKeyOf(thread.sessionId))).toBeUndefined());
		await thread.next();
		await thread.edited();
		expect(isFlatQuery(lastQuery())).toBe(false);
		await thread.edited();
		expect(isFlatQuery(lastQuery())).toBe(true);
		expect(residentAnomalyKinds(sessionKeyOf(thread.sessionId))).toEqual(["request-outside-call"]);
	});

	it("keeps a key running after one anomaly", async () => {
		const thread = new Thread();
		await thread.answer();
		lastQuery().emit(startEvent());
		await vi.waitFor(() => expect(residentSessionState(sessionKeyOf(thread.sessionId))).toBeUndefined());
		await thread.next();
		await thread.next();
		expect(isFlatQuery(lastQuery())).toBe(false);
		expect(harness.state.queries).toHaveLength(2);
	});

	it("closes the session and records an anomaly when the CLI reports a compaction or a reset between calls", async () => {
		for (const [message, kind] of [
			[COMPACT_BOUNDARY, "compact-boundary"],
			[CONVERSATION_RESET, "conversation-reset"],
		] as const) {
			const { sessionId, query } = await idleSession();
			query.emit(message);
			await vi.waitFor(() => expect(lifecycle(query)).toEqual(["interrupt", "close"]));
			expect(residentAnomalyKinds(sessionKeyOf(sessionId))).toEqual([kind]);
			expect(residentSessionState(sessionKeyOf(sessionId))).toBeUndefined();
		}
	});

	it("lets a call finish and closes the session after it when the CLI reports a compaction during it", async () => {
		const sessionId = nextSessionId();
		harness.state.turns.push([COMPACT_BOUNDARY, ...turnOf("answer")]);
		const message = await run(ctx([user("one")]), sessionId);
		expect(message.stopReason).toBe("stop");
		expect(message.content[0]).toMatchObject({ type: "text", text: "answer" });
		await vi.waitFor(() => expect(lifecycle(harness.state.queries[0])).toEqual(["interrupt", "close"]));
		expect(residentAnomalyKinds(sessionKeyOf(sessionId))).toEqual(["compact-boundary"]);
		expect(residentSessionState(sessionKeyOf(sessionId))).toBeUndefined();
	});

	it("lets a call finish when the anomaly that stops its key comes during it", async () => {
		const thread = new Thread();
		await thread.answer();
		lastQuery().emit(startEvent());
		await vi.waitFor(() => expect(residentSessionState(sessionKeyOf(thread.sessionId))).toBeUndefined());
		harness.state.turns.push([COMPACT_BOUNDARY, ...turnOf("finished anyway")]);
		thread.messages.push(user("question"));
		const message = await run(ctx([...thread.messages]), thread.sessionId);
		expect(message.stopReason).toBe("stop");
		expect(message.content[0]).toMatchObject({ type: "text", text: "finished anyway" });
		expect(providerErrors).toEqual([]);
		await vi.waitFor(() => expect(lifecycle(lastQuery())).toEqual(["interrupt", "close"]));
		thread.messages.push(wire(message), user("later"));
		harness.state.turns.push(turnOf("flat"));
		await run(ctx([...thread.messages]), thread.sessionId);
		expect(isFlatQuery(lastQuery())).toBe(true);
	});

	it("records an anomaly when the CLI sends a second request inside one call", async () => {
		const sessionId = nextSessionId();
		harness.state.turns.push([...textResponse("partial"), ...textResponse("retried"), resultOk()]);
		await run(ctx([user("one")]), sessionId);
		expect(residentAnomalyKinds(sessionKeyOf(sessionId))).toEqual(["repeated-request"]);
	});

	async function failByStreamEnd(sessionId: string, messages: Msg[]): Promise<AssistantMessage> {
		const index = harness.state.queries.length;
		const stream = streamSimple(baseModel, ctx(messages), { sessionId });
		await waitForReceived(index, 1);
		harness.state.queries[index].close();
		return (await stream.result()) as AssistantMessage;
	}

	it("stops a key after two calls in a row that ended because the CLI stream ended", async () => {
		const sessionId = nextSessionId();
		const messages = [user("one")];
		expect((await failByStreamEnd(sessionId, messages)).stopReason).toBe("error");
		expect((await failByStreamEnd(sessionId, messages)).stopReason).toBe("error");
		harness.state.turns.push(turnOf("flat"));
		await run(ctx(messages), sessionId);
		expect(isFlatQuery(lastQuery())).toBe(true);
	});

	it("keeps a key running when a call between two stream failures succeeded", async () => {
		const sessionId = nextSessionId();
		const messages = [user("one")];
		await failByStreamEnd(sessionId, messages);
		harness.state.turns.push(turnOf("fine"));
		await run(ctx(messages), sessionId);
		await teardownAllResidentSessions();
		await failByStreamEnd(sessionId, messages);
		harness.state.turns.push(turnOf("still resident"));
		await run(ctx(messages), sessionId);
		expect(isFlatQuery(lastQuery())).toBe(false);
	});

	it("does not stop a key for errors the CLI reports in a result, however many in a row", async () => {
		const sessionId = nextSessionId();
		const messages = [user("one")];
		for (let i = 0; i < 4; i++) {
			harness.state.turns.push([errorResult("Prompt is too long")]);
			expect((await run(ctx(messages), sessionId)).stopReason).toBe("error");
		}
		harness.state.turns.push(turnOf("fine"));
		await run(ctx(messages), sessionId);
		expect(isFlatQuery(lastQuery())).toBe(false);
	});
});

describe("resident rejected thinking binding", () => {
	withWarnings();

	const REJECTION = 'API Error: 400 {"type":"error","error":{"message":"thinking block signature is invalid"}}';

	it("tries once more on a new seeded session when nothing had been streamed, without a second start event", async () => {
		const sessionId = nextSessionId();
		harness.state.turns.push([errorResult(REJECTION)], turnOf("after the retry"));
		const stream = streamSimple(baseModel, ctx([user("one")]), { sessionId });
		const types: string[] = [];
		for await (const event of stream) types.push(event.type);
		const message = (await stream.result()) as AssistantMessage;
		expect(message.stopReason).toBe("stop");
		expect(message.content[0]).toMatchObject({ type: "text", text: "after the retry" });
		expect(types.filter((type) => type === "start")).toHaveLength(1);
		expect(types[types.length - 1]).toBe("done");
		expect(harness.state.queries).toHaveLength(2);
		expect(lifecycle(harness.state.queries[0])).toEqual(["interrupt", "close"]);
		expect(harness.state.queries[1].received).toHaveLength(1);
		expect(harness.state.queries[1].received[0].client_composed).toBeUndefined();
		expect(providerErrors).toEqual([]);
		expect(residentSessionState(sessionKeyOf(sessionId))).toBe("idle");
	});

	it("retries an extended session on a new seed that holds the whole context", async () => {
		const { sessionId, messages } = await idleSession();
		harness.state.turns.push([errorResult(REJECTION)], turnOf("after the retry"));
		const message = await run(ctx([...messages, user("second question")]), sessionId);
		expect(message.stopReason).toBe("stop");
		expect(lifecycle(harness.state.queries[0])).toEqual(["interrupt", "close"]);
		expect(harness.state.queries).toHaveLength(2);
		expect(textOf(blocksOf(harness.state.queries[1].received[0]))).toContain("first question");
		expect(textOf(blocksOf(harness.state.queries[1].received[0]))).toContain("second question");
	});

	it("returns the error and stops the key when the retry fails too", async () => {
		const sessionId = nextSessionId();
		harness.state.turns.push([errorResult(REJECTION)], [errorResult(REJECTION)]);
		const message = await run(ctx([user("one")]), sessionId);
		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toContain("400");
		expect(harness.state.queries).toHaveLength(2);
		expect(providerErrors).toHaveLength(1);
		harness.state.turns.push(turnOf("flat"));
		await run(ctx([user("one")]), sessionId);
		expect(isFlatQuery(lastQuery())).toBe(true);
	});

	it("does not retry once something was streamed, and stops the key", async () => {
		const sessionId = nextSessionId();
		harness.state.turns.push([...textResponse("partial"), errorResult(REJECTION)]);
		const message = await run(ctx([user("one")]), sessionId);
		expect(message.stopReason).toBe("error");
		expect(harness.state.queries).toHaveLength(1);
		harness.state.turns.push(turnOf("flat"));
		await run(ctx([user("one")]), sessionId);
		expect(isFlatQuery(lastQuery())).toBe(true);
	});

	it("does not retry once the CLI's request had started streaming, even before any content", async () => {
		const sessionId = nextSessionId();
		harness.state.turns.push([startEvent(), errorResult(REJECTION)]);
		const message = await run(ctx([user("one")]), sessionId);
		expect(message.stopReason).toBe("error");
		expect(harness.state.queries).toHaveLength(1);
	});

	it("does not retry a 400 that names none of the binding words, and keeps the key running", async () => {
		const sessionId = nextSessionId();
		harness.state.turns.push([errorResult("API Error: 400 messages: text content blocks must be non-empty")]);
		const message = await run(ctx([user("one")]), sessionId);
		expect(message.stopReason).toBe("error");
		expect(harness.state.queries).toHaveLength(1);
		harness.state.turns.push(turnOf("fine"));
		await run(ctx([user("one")]), sessionId);
		expect(isFlatQuery(lastQuery())).toBe(false);
	});

	it("does not retry an error without a 400 that mentions a signature", async () => {
		harness.state.turns.push([errorResult("overloaded: signature of the queue")]);
		const message = await run(ctx([user("one")]), nextSessionId());
		expect(message.stopReason).toBe("error");
		expect(harness.state.queries).toHaveLength(1);
	});
});

describe("resident event log", () => {
	const warnings = withWarnings();
	const NONCE = "nonce-7f3a91c2d4";
	let logFile: string;

	beforeEach(() => {
		logFile = join(agentDir, `events-${sessionCounter}.jsonl`);
		rmSync(logFile, { force: true });
	});

	function lines(): Array<Record<string, unknown>> {
		if (!existsSync(logFile)) return [];
		return readFileSync(logFile, "utf-8")
			.split("\n")
			.filter((line) => line.length > 0)
			.map((line) => JSON.parse(line) as Record<string, unknown>);
	}

	function hintFor(sessionId: string, systemPrompt: string): void {
		piHandlers.get("before_agent_start")?.({ messageType: "user", systemPrompt }, { sessionManager: { getSessionId: () => sessionId } });
	}

	async function scenario(): Promise<string> {
		const sessionId = nextSessionId();
		const tools = [readTool, bashTool];
		hintFor(sessionId, SYSTEM);
		harness.state.turns.push(
			multiToolResponse([{ id: "toolu_n", name: "read", input: { path: `${NONCE}.txt` } }]),
			turnOf("again"),
			turnOf("edited"),
		);
		const withAddendum = `${SYSTEM}\n\nMODE: ${NONCE}`;
		const first = await run(ctx([user(`question ${NONCE}`)], { tools, systemPrompt: withAddendum }), sessionId);
		const parked = callTool(harness.state.servers.length - 1, "read", { path: `${NONCE}.txt` }, "toolu_n");
		continueAfter([parked], lastQuery(), turnOf("noted"));
		const m1 = [user(`question ${NONCE}`), wire(first), toolResultMessage("toolu_n", "read", `body ${NONCE}`)];
		const second = await run(ctx(m1, { tools, systemPrompt: withAddendum }), sessionId);
		await parked;
		const m2 = [...m1, wire(second), user(`follow up ${NONCE}`)];
		const third = await run(ctx(m2, { tools, systemPrompt: `Changed base ${NONCE}\n` }), sessionId);
		const m3 = [user(`rewritten ${NONCE}`), ...m2.slice(1), wire(third), user("last")];
		await run(ctx(m3, { tools, systemPrompt: `Changed base ${NONCE}\n` }), sessionId);
		return sessionId;
	}

	it("writes one line per event with the fixed fields and no content", async () => {
		process.env[STATS_ENV] = logFile;
		const sessionId = await scenario();
		const written = lines();
		expect(written.length).toBeGreaterThan(0);
		const digest = createHash("sha256").update(sessionKeyOf(sessionId)).digest("hex").slice(0, 12);
		for (const entry of written) {
			expect(Object.keys(entry).sort()).toEqual(["event", "key", "model", "reason", "t"]);
			expect(entry.key).toBe(digest);
			expect(entry.model).toBe("test-model");
			expect(Number.isNaN(Date.parse(String(entry.t)))).toBe(false);
		}
		const pairs = written.map((entry) => `${entry.event}:${entry.reason}`);
		expect(pairs).toContain("session-new:new");
		expect(pairs).toContain("base:hint");
		expect(pairs.some((pair) => /^addendum:length:\d+$/.test(pair))).toBe(true);
		expect(pairs).toContain("extend:tool-results");
		expect(pairs).toContain("fallback:config:systemPrompt");
		expect(pairs).toContain("session-new:after-fallback");
		expect(pairs).toContain("fallback:edit");
		expect(pairs).toContain("teardown:fallback");
		expect(readFileSync(logFile, "utf-8")).not.toContain(NONCE);
	});

	it("records each kind of stop, anomaly and teardown trigger it meets", async () => {
		process.env[STATS_ENV] = logFile;
		const thread = new Thread();
		await thread.answer();
		lastQuery().emit(startEvent());
		await vi.waitFor(() => expect(lifecycle(harness.state.queries[0])).toEqual(["interrupt", "close"]));
		await thread.next();
		lastQuery().emit(startEvent());
		await vi.waitFor(() => expect(lifecycle(harness.state.queries[1])).toEqual(["interrupt", "close"]));
		await fire("session_shutdown", thread.sessionId);
		const pairs = lines().map((entry) => `${entry.event}:${entry.reason}`);
		expect(pairs.filter((pair) => pair === "anomaly:request-outside-call")).toHaveLength(2);
		expect(pairs).toContain("stop:anomaly");
		expect(pairs.filter((pair) => pair === "teardown:anomaly")).toHaveLength(2);
	});

	it("records how each tool handler call was matched to its tool_use", async () => {
		process.env[STATS_ENV] = logFile;
		const matches = (sessionId: string) => {
			const digest = createHash("sha256").update(sessionKeyOf(sessionId)).digest("hex").slice(0, 12);
			return lines()
				.filter((entry) => entry.key === digest && entry.event === "handler-match")
				.map((entry) => entry.reason);
		};

		const byId = await startToolTurn();
		const parkedById = callTool(harness.state.servers.length - 1, "read", { path: "a.txt" }, "toolu_a");
		continueAfter([parkedById], byId.query, turnOf("done"));
		await run(ctx([...byId.messages, toolResultMessage("toolu_a", "read", "body")], { tools: byId.tools }), byId.sessionId);
		await parkedById;
		expect(matches(byId.sessionId)).toEqual(["id"]);

		const byOrder = await startToolTurn([
			{ id: "toolu_1", name: "read", input: { path: "a" } },
			{ id: "toolu_2", name: "Bash", input: { command: "ls" } },
		]);
		const server = harness.state.servers.length - 1;
		const readCall = callTool(server, "read", { path: "a" });
		const secondRun = run(
			ctx(
				[...byOrder.messages, toolResultMessage("toolu_1", "read", "read body"), toolResultMessage("toolu_2", "Bash", "bash body")],
				{ tools: byOrder.tools },
			),
			byOrder.sessionId,
		);
		await readCall;
		await callTool(server, "Bash", { command: "ls" });
		byOrder.query.emit(...turnOf("done"));
		await secondRun;
		expect(matches(byOrder.sessionId)).toEqual(["order:no-id", "order:no-id"]);

		const otherId = await startToolTurn();
		const parkedOther = callTool(harness.state.servers.length - 1, "read", { path: "a.txt" }, "toolu_not_ours");
		continueAfter([parkedOther], otherId.query, turnOf("done"));
		await run(ctx([...otherId.messages, toolResultMessage("toolu_a", "read", "body")], { tools: otherId.tools }), otherId.sessionId);
		await parkedOther;
		expect(matches(otherId.sessionId)).toEqual(["order:id-not-in-round"]);
		expect(readFileSync(logFile, "utf-8")).not.toContain("toolu_");
	});

	it("writes nothing while the variable is not set", async () => {
		process.env[STATS_ENV] = logFile;
		const thread = new Thread();
		await thread.answer();
		const count = lines().length;
		expect(count).toBeGreaterThan(0);
		delete process.env[STATS_ENV];
		const snapshot = () =>
			[agentDir, projectDir].map((dir) => readdirSync(dir).sort().map((name) => [name, statSync(join(dir, name)).size]));
		const before = snapshot();
		await thread.next();
		await thread.edited();
		expect(lines()).toHaveLength(count);
		expect(snapshot()).toEqual(before);
	});

	it("keeps serving calls when the file cannot be written and warns once", async () => {
		process.env[STATS_ENV] = join(agentDir, "no-such-directory", "events.jsonl");
		const thread = new Thread();
		const first = await thread.answer();
		const second = await thread.next();
		expect(first.stopReason).toBe("stop");
		expect(second.stopReason).toBe("stop");
		expect(harness.state.queries).toHaveLength(1);
		const logWarnings = warnings.spy().mock.calls.filter((call) => String(call[0]).includes("event log"));
		expect(logWarnings).toHaveLength(1);
	});
});

describe("resident shutdown during a call", () => {
	withWarnings();

	it("ends a call in progress as aborted, not as a provider error, and closes in order", async () => {
		const sessionId = nextSessionId();
		const stream = streamSimple(baseModel, ctx([user("one")]), { sessionId });
		await waitForReceived(0, 1);
		harness.state.queries[0].emit(startEvent());
		await fire("session_shutdown", sessionId);
		const message = (await stream.result()) as AssistantMessage;
		expect(message.stopReason).toBe("aborted");
		expect(providerErrors).toEqual([]);
		expect(lifecycle(harness.state.queries[0])).toEqual(["interrupt", "close"]);
		expect(residentSessionState(sessionKeyOf(sessionId))).toBeUndefined();
	});
});

describe("resident counted fallbacks", () => {
	withWarnings();

	it("counts a result above the inline limit and a delta of the wrong shape as well as an edit", async () => {
		const logFile = join(agentDir, "counted.jsonl");
		rmSync(logFile, { force: true });
		process.env[STATS_ENV] = logFile;
		const sessionId = nextSessionId();
		const tools = [readTool, bashTool];
		const started = await startToolTurn([READ_USE], SYSTEM, sessionId);
		const big = toolResultMessage("toolu_a", "read", "x".repeat(RESULT_INLINE_LIMIT + 1));
		harness.state.turns.push(turnOf("after the big result"));
		const second = await run(ctx([...started.messages, big], { tools }), sessionId);
		const afterSecond = [...started.messages, big, wire(second)];
		harness.state.turns.push(turnOf("after the odd delta"));
		const stray = wire(second);
		const third = await run(ctx([...afterSecond, stray], { tools }), sessionId);
		expect(isFlatQuery(lastQuery())).toBe(false);
		expect(harness.state.queries).toHaveLength(3);
		const afterThird = [...afterSecond, stray, wire(third), user("and then")];
		harness.state.turns.push(turnOf("flattened"));
		const fourth = await run(ctx([user("changed opening"), ...afterThird.slice(1)], { tools }), sessionId);
		expect(fourth.stopReason).toBe("stop");
		expect(harness.state.queries).toHaveLength(4);
		expect(isFlatQuery(lastQuery())).toBe(true);
		expect(residentSessionState(sessionKeyOf(sessionId))).toBeUndefined();
		const fallbacks = readFileSync(logFile, "utf-8")
			.split("\n")
			.filter((line) => line.length > 0)
			.map((line) => JSON.parse(line) as Record<string, string>)
			.filter((entry) => entry.event === "fallback")
			.map((entry) => entry.reason);
		expect(fallbacks).toEqual(["oversize", "delta-shape", "edit"]);
	});
});

describe("resident calls after pi ended the previous call itself", () => {
	const warnings = withWarnings();
	const logFile = () => join(agentDir, "interrupted.jsonl");

	function piFailure(content: unknown[] = [], extra: Msg = {}): Msg {
		return {
			role: "assistant",
			content,
			api: "pi-claude-agent-sdk",
			provider: "pi-claude-agent-sdk",
			model: "test-model",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "error",
			errorMessage: "This operation was aborted",
			timestamp: 3,
			...extra,
		};
	}

	function enableLog(): void {
		rmSync(logFile(), { force: true });
		process.env[STATS_ENV] = logFile();
	}

	function logged(event: string): string[] {
		if (!existsSync(logFile())) return [];
		return readFileSync(logFile(), "utf-8")
			.split("\n")
			.filter((line) => line.length > 0)
			.map((line) => JSON.parse(line) as Record<string, string>)
			.filter((entry) => entry.event === event)
			.map((entry) => entry.reason);
	}

	function stoppedWarnings(): number {
		return warnings.spy().mock.calls.filter((call) => String(call[0]).includes("mode stopped")).length;
	}

	async function failureRound(thread: Thread, failure: Msg): Promise<AssistantMessage> {
		thread.messages.push(failure);
		return thread.next();
	}

	it("serves the call after an aborted tool from a new session and records the fallback as interrupted", async () => {
		enableLog();
		const scene = await awaitingSession();
		harness.state.turns.push(turnOf("after the abort"));
		const aborted = toolResultMessage("toolu_a", "read", "Command aborted", true);
		const messages = [...scene.messages, aborted, piFailure(), user("next prompt")];
		const message = await run(ctx(messages, { tools: scene.tools }), scene.sessionId);
		expect(message.stopReason).toBe("stop");
		expect(harness.state.queries).toHaveLength(2);
		expect(lastQuery()).not.toBe(scene.query);
		expect(isFlatQuery(lastQuery())).toBe(false);
		expect(textOf(blocksOf(lastQuery().received[0]))).toContain("next prompt");
		expect(lifecycle(scene.query)).toEqual(["interrupt", "close"]);
		expect((await scene.parked).isError).toBe(true);
		expect(logged("fallback")).toEqual(["interrupted"]);
		expect(logged("session-new")).toEqual(["new", "after-fallback"]);
		expect(logged("teardown")).toEqual(["fallback"]);
		expect(residentSessionState(sessionKeyOf(scene.sessionId))).toBe("idle");
		expect(providerErrors).toEqual([]);
	});

	it("serves the call from a new session when the abort left only some of the tool results", async () => {
		enableLog();
		const sessionId = nextSessionId();
		const started = await startToolTurn([READ_USE, { id: "toolu_b", name: "read", input: { path: "b.txt" } }], SYSTEM, sessionId);
		harness.state.turns.push(turnOf("after the abort"));
		const aborted = toolResultMessage("toolu_a", "read", "Command aborted", true);
		const messages = [...started.messages, aborted, piFailure(), user("next prompt")];
		const message = await run(ctx(messages, { tools: started.tools }), sessionId);
		expect(message.stopReason).toBe("stop");
		expect(harness.state.queries).toHaveLength(2);
		expect(isFlatQuery(lastQuery())).toBe(false);
		expect(lifecycle(started.query)).toEqual(["interrupt", "close"]);
		expect(logged("fallback")).toEqual(["interrupted"]);
		expect(residentSessionState(sessionKeyOf(sessionId))).toBe("idle");
	});

	it("serves the call from a new session when the failure follows an idle session", async () => {
		enableLog();
		const thread = new Thread();
		await thread.answer();
		const first = lastQuery();
		await failureRound(thread, piFailure());
		expect(harness.state.queries).toHaveLength(2);
		expect(isFlatQuery(lastQuery())).toBe(false);
		expect(lifecycle(first)).toEqual(["interrupt", "close"]);
		expect(logged("fallback")).toEqual(["interrupted"]);
		expect(residentSessionState(sessionKeyOf(thread.sessionId))).toBe("idle");
	});

	it("serves the call from a new session when the failure is the run failure pi records after an abort", async () => {
		enableLog();
		const thread = new Thread();
		await thread.answer();
		await failureRound(thread, piFailure([{ type: "text", text: "" }], { stopReason: "aborted", errorMessage: undefined }));
		expect(harness.state.queries).toHaveLength(2);
		expect(isFlatQuery(lastQuery())).toBe(false);
		expect(logged("fallback")).toEqual(["interrupted"]);
	});

	it("extends the next call of the new session as usual", async () => {
		enableLog();
		const thread = new Thread();
		await thread.answer();
		await failureRound(thread, piFailure());
		const second = lastQuery();
		await thread.next();
		expect(harness.state.queries).toHaveLength(2);
		expect(second.received).toHaveLength(2);
		expect(logged("fallback")).toEqual(["interrupted"]);
		expect(logged("extend")).toEqual(["user"]);
	});

	it("does not stop a key for any number of interrupted calls", async () => {
		enableLog();
		const thread = new Thread();
		await thread.answer();
		for (let i = 0; i < 6; i++) {
			await failureRound(thread, piFailure());
			expect(isFlatQuery(lastQuery())).toBe(false);
		}
		expect(residentSessionState(sessionKeyOf(thread.sessionId))).toBe("idle");
		expect(stoppedWarnings()).toBe(0);
		expect(logged("fallback")).toEqual(Array(6).fill("interrupted"));
		expect(logged("stop")).toEqual([]);
	});

	it("keeps counting the other fallbacks around interrupted calls", async () => {
		enableLog();
		const thread = new Thread();
		await thread.answer();
		await thread.edited();
		await thread.edited();
		for (let i = 0; i < 3; i++) await failureRound(thread, piFailure());
		expect(isFlatQuery(lastQuery())).toBe(false);
		expect(stoppedWarnings()).toBe(0);
		await thread.edited();
		expect(isFlatQuery(lastQuery())).toBe(true);
		expect(stoppedWarnings()).toBe(1);
		expect(logged("fallback")).toEqual(["edit", "edit", "interrupted", "interrupted", "interrupted", "edit"]);
		expect(logged("stop")).toEqual(["churn"]);
	});

	it("still counts a failure that carries text as a delta of the wrong shape and stops the key on the third", async () => {
		enableLog();
		const thread = new Thread();
		await thread.answer();
		const partial = () => piFailure([{ type: "text", text: "partial" }]);
		await failureRound(thread, partial());
		await failureRound(thread, partial());
		expect(isFlatQuery(lastQuery())).toBe(false);
		expect(stoppedWarnings()).toBe(0);
		await failureRound(thread, partial());
		expect(isFlatQuery(lastQuery())).toBe(true);
		expect(stoppedWarnings()).toBe(1);
		expect(logged("fallback")).toEqual(["delta-shape", "delta-shape", "delta-shape"]);
		expect(logged("stop")).toEqual(["churn"]);
	});
});

describe("resident session cleanup when pi releases a session", () => {
	withWarnings();

	it("closes the session of the given id in order and leaves the other sessions alone", async () => {
		const target = await idleSession();
		const other = await idleSession();
		cleanupSessionResources(target.sessionId);
		expect(residentSessionState(sessionKeyOf(target.sessionId))).toBeUndefined();
		await vi.waitFor(() => expect(lifecycle(target.query)).toEqual(["interrupt", "close"]));
		expect(lifecycle(other.query)).toEqual([]);
		expect(residentSessionState(sessionKeyOf(other.sessionId))).toBe("idle");
		cleanupSessionResources(other.sessionId);
		await vi.waitFor(() => expect(lifecycle(other.query)).toEqual(["interrupt", "close"]));
	});

	it.each([[undefined], [""]])("closes no session when the id is %j", async (id) => {
		const first = await idleSession();
		const second = await idleSession();
		cleanupSessionResources(id);
		expect(lifecycle(first.query)).toEqual([]);
		expect(lifecycle(second.query)).toEqual([]);
		expect(residentSessionState(sessionKeyOf(first.sessionId))).toBe("idle");
		expect(residentSessionState(sessionKeyOf(second.sessionId))).toBe("idle");
	});

	it("closes no session when the id belongs to no resident session", async () => {
		const { query, sessionId } = await idleSession();
		cleanupSessionResources(nextSessionId());
		expect(lifecycle(query)).toEqual([]);
		expect(residentSessionState(sessionKeyOf(sessionId))).toBe("idle");
	});

	it("ends a call in progress as aborted, not as a provider error, and closes in order", async () => {
		const sessionId = nextSessionId();
		const stream = streamSimple(baseModel, ctx([user("one")]), { sessionId });
		await waitForReceived(0, 1);
		harness.state.queries[0].emit(startEvent());
		cleanupSessionResources(sessionId);
		const message = (await stream.result()) as AssistantMessage;
		expect(message.stopReason).toBe("aborted");
		expect(providerErrors).toEqual([]);
		await vi.waitFor(() => expect(lifecycle(harness.state.queries[0])).toEqual(["interrupt", "close"]));
		expect(residentSessionState(sessionKeyOf(sessionId))).toBeUndefined();
	});

	it("puts the cleanup in child-session-core's process-wide set at load, and it closes by id", async () => {
		const hub = (globalThis as Record<symbol, unknown>)[Symbol.for("@gigamori/pi-child-session-core:session-cleanups")];
		expect(hub).toBeInstanceOf(Set);
		const cleanups = [...(hub as Set<(sessionId?: string) => void>)];
		expect(cleanups.length).toBeGreaterThan(0);
		const target = await idleSession();
		const other = await idleSession();
		for (const cleanup of cleanups) cleanup(undefined);
		expect(lifecycle(target.query)).toEqual([]);
		for (const cleanup of cleanups) cleanup(target.sessionId);
		expect(residentSessionState(sessionKeyOf(target.sessionId))).toBeUndefined();
		await vi.waitFor(() => expect(lifecycle(target.query)).toEqual(["interrupt", "close"]));
		expect(lifecycle(other.query)).toEqual([]);
		expect(residentSessionState(sessionKeyOf(other.sessionId))).toBe("idle");
		cleanupSessionResources(other.sessionId);
		await vi.waitFor(() => expect(lifecycle(other.query)).toEqual(["interrupt", "close"]));
	});

	it("registers nothing with pi-ai and does not throw when pi-ai has no such export", () => {
		expect(() => installResidentSessionCleanup({})).not.toThrow();
	});

	it("does not throw when pi-ai fails to register the cleanup", () => {
		const failing = {
			registerSessionResourceCleanup: () => {
				throw new TypeError("registry not initialized");
			},
		};
		expect(() => installResidentSessionCleanup(failing)).not.toThrow();
	});

	it("hands the registration a cleanup that closes by id and ignores an unspecified id", async () => {
		let handed: ((sessionId?: string) => void) | undefined;
		installResidentSessionCleanup({
			registerSessionResourceCleanup: (cleanup) => {
				handed = cleanup;
				return () => {};
			},
		});
		expect(handed).toBeTypeOf("function");
		const { query, sessionId } = await idleSession();
		handed?.(undefined);
		expect(lifecycle(query)).toEqual([]);
		handed?.(sessionId);
		await vi.waitFor(() => expect(lifecycle(query)).toEqual(["interrupt", "close"]));
	});
});

describe("canonical resident integration", () => {
	it("releases an unsettled observer on session cleanup without aborting its signal", async () => {
		const sessionId = nextSessionId();
		const controller = new AbortController();
		const added = vi.spyOn(controller.signal, "addEventListener");
		const removed = vi.spyOn(controller.signal, "removeEventListener");
		let entered!: () => void;
		const ready = new Promise<void>((resolve) => { entered = resolve; });
		let rejectObserver!: (error: Error) => void;
		const stream = streamSimple(baseModel, ctx([user("one")]), {
			sessionId, signal: controller.signal,
			onProviderStreamEvent: () => {
				entered();
				return new Promise<void>((_, reject) => { rejectObserver = reject; });
			},
		});
		await waitForReceived(0, 1);
		harness.state.queries[0].emit(startEvent());
		await ready;
		cleanupSessionResources(sessionId);
		expect((await stream.result()).stopReason).toBe("aborted");
		await new Promise<void>((done) => setImmediate(done));
		expect(controller.signal.aborted).toBe(false);
		expect(lifecycle(harness.state.queries[0])).toEqual(["interrupt", "close"]);
		try {
			expect(removed.mock.calls.filter(([name]) => name === "abort")).toHaveLength(added.mock.calls.filter(([name]) => name === "abort").length);
			expect(providerErrors).toEqual([]);
		} finally {
			rejectObserver(new Error("late cleanup rejection"));
			await new Promise<void>((done) => setImmediate(done));
		}
	});

	it.each(["synchronous", "settlement race"])("makes %s observer abort terminal without normalizing or saving specs", async (mode) => {
		const controller = new AbortController();
		const specFile = modelSpecsCachePath(agentDir);
		const before = existsSync(specFile) ? readFileSync(specFile, "utf8") : undefined;
		harness.state.contextUsage = { rawMaxTokens: 456789 };
		harness.state.turns.push(turnOf("must not normalize"));
		const added = vi.spyOn(controller.signal, "addEventListener");
		const removed = vi.spyOn(controller.signal, "removeEventListener");
		const events: any[] = [];
		const stream = streamSimple({ ...baseModel, id: `observer-abort-${mode}` }, ctx([user("one")]), {
			sessionId: nextSessionId(), signal: controller.signal,
			onProviderStreamEvent: () => {
				expect(added.mock.calls.filter(([name]) => name === "abort").length).toBeGreaterThanOrEqual(2);
				if (mode === "synchronous") controller.abort(); else queueMicrotask(() => controller.abort());
				return Promise.resolve();
			},
		});
		for await (const event of stream) events.push(event);
		expect(events.filter((event) => event.type === "error")).toHaveLength(1);
		expect(events.at(-1)).toMatchObject({ type: "error", reason: "aborted", error: { content: [], usage: { input: 0 } } });
		expect(harness.state.queries[0].calls.filter((call) => call === "close")).toHaveLength(1);
		expect(harness.state.queries[0].calls.indexOf("interrupt")).toBeLessThan(harness.state.queries[0].calls.indexOf("close"));
		expect(removed.mock.calls.filter(([name]) => name === "abort")).toHaveLength(added.mock.calls.filter(([name]) => name === "abort").length);
		expect(harness.state.queries[0].calls).toContain("getContextUsage");
		await new Promise<void>((done) => setImmediate(done));
		expect(existsSync(specFile) ? readFileSync(specFile, "utf8") : undefined).toBe(before);
	});

	it("replays section updates, null deletions and tool replacement into new sessions", async () => {
		const sessionId = nextSessionId();
		let context = normalizeContext({
			systemPrompt: SYSTEM,
			tools: [readTool],
			messages: [{ role: "system", content: "", sections: { keep: "before", drop: "removed" }, timestamp: 1 }, user("one")],
		});
		harness.state.turns.push(turnOf("first"));
		const first = await run(context, sessionId);
		expect(harness.state.queries[0].args.options.systemPrompt).toBe(getCurrentSystemPrompt(context.messages));
		expect(harness.state.servers[0].tools.map((tool) => tool.name)).toEqual(["read"]);
		context = normalizeContext({ messages: [...context.messages, first, { role: "system", content: "", sections: { keep: "after", drop: null }, timestamp: 2 }, user("two")] });
		harness.state.turns.push(turnOf("second"));
		const second = await run(context, sessionId);
		expect(harness.state.queries[1].args.options.systemPrompt).toBe(getCurrentSystemPrompt(context.messages));
		expect(harness.state.queries[1].args.options.systemPrompt).not.toContain("removed");
		context = normalizeContext({ messages: [...context.messages, second, { role: "system", content: "", sections: { keep: null }, toolsRemoved: [{ name: "read" }], toolsAdded: [{ ...readTool, description: "replacement", parameters: { type: "object", properties: { value: { type: "string" } } } }], timestamp: 3 }, user("three")] });
		harness.state.turns.push(turnOf("third"));
		await run(context, sessionId);
		expect(harness.state.queries).toHaveLength(3);
		expect(harness.state.queries[2].args.options.systemPrompt).toBe(SYSTEM);
		expect(harness.state.servers[2].tools[0].description).toBe("replacement");
		expect(Object.keys(harness.state.servers[2].tools[0].inputSchema)).toEqual(["value"]);
		expect(harness.state.queries.every((query) => query.args.options.tools.length === 0)).toBe(true);
		expect(textOf(blocksOf(harness.state.queries[2].received[0]))).not.toContain("replacement");
	});

	it("keeps unchanged canonical authority out of the conversation ledger and delta", async () => {
		const sessionId = nextSessionId();
		const context = ctx([user("one")]);
		harness.state.turns.push(turnOf("first"));
		const first = await run(context, sessionId);
		harness.state.turns.push(turnOf("second"));
		await run(normalizeContext({ messages: [...context.messages, first, { role: "system", content: "", timestamp: 2 }, user("two")] }), sessionId);
		expect(harness.state.queries).toHaveLength(1);
		expect(harness.state.queries[0].received).toHaveLength(2);
		expect(textOf(blocksOf(harness.state.queries[0].received[1]))).toBe("USER:\ntwo");
	});

	it.each(["resolve", "reject"])("aborts a pending observer and ignores late %s", async (settlement) => {
		const controller = new AbortController();
		let enter!: () => void;
		const entered = new Promise<void>((resolve) => { enter = resolve; });
		let resolve!: () => void;
		let reject!: (error: Error) => void;
		const pending = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
		harness.state.turns.push(turnOf("must not normalize"));
		const events: any[] = [];
		const stream = streamSimple(baseModel, ctx([user("one")]), {
			sessionId: nextSessionId(), signal: controller.signal,
			onProviderStreamEvent: (event: Msg, model: unknown) => {
				expect(event.type).toBe("message_start");
				expect(model).toBe(baseModel);
				enter();
				return pending;
			},
		});
		const completed = (async () => { for await (const event of stream) events.push(event); })();
		try {
			expect(await settledWithin(entered, 500)).toBe(true);
			expect(events.find((event) => event.type === "start")?.partial.usage.input).toBe(0);
			harness.state.interruptEmitsResult = false;
			harness.state.queries[0].interrupt = () => { harness.state.queries[0].calls.push("interrupt"); return new Promise<void>(() => {}); };
			controller.abort();
			expect(await settledWithin(completed, 500)).toBe(true);
			expect(events.filter((event) => event.type === "error")).toHaveLength(1);
			expect(events.at(-1)).toMatchObject({ type: "error", reason: "aborted", error: { content: [], usage: { input: 0 } } });
			expect(harness.state.queries[0].calls.filter((call) => call === "close")).toHaveLength(1);
			const before = JSON.stringify(events);
			if (settlement === "reject") reject(new Error("late observer")); else resolve();
			await new Promise<void>((done) => setImmediate(done));
			expect(JSON.stringify(events)).toBe(before);
			expect(events.some((event) => event.type === "done")).toBe(false);
		} finally {
			controller.abort();
			resolve();
			await completed;
		}
	});

	it.each(["throw", "reject"])("routes observer %s to a single error without normalization", async (mode) => {
		harness.state.turns.push(turnOf("must not normalize"));
		const events: any[] = [];
		const stream = streamSimple(baseModel, ctx([user("one")]), {
			sessionId: nextSessionId(),
			onProviderStreamEvent: () => { if (mode === "throw") throw new Error("observer failed"); return Promise.reject(new Error("observer failed")); },
		});
		for await (const event of stream) events.push(event);
		expect(events.filter((event) => event.type === "error")).toHaveLength(1);
		expect(events.at(-1)).toMatchObject({ type: "error", reason: "error", error: { content: [], usage: { input: 0 }, errorMessage: "observer failed" } });
		await vi.waitFor(() => expect(harness.state.queries[0].calls.filter((call) => call === "close")).toHaveLength(1));
	});
});

describe("claude rate limit diagnostics", () => {
	const REJECTED_INFO = {
		status: "rejected",
		resetsAt: 1789172400,
		rateLimitType: "five_hour",
		unifiedWindows: { five_hour: { utilization: 1 } },
	};
	const FAILED_RESULT: Msg = {
		type: "result",
		subtype: "success",
		is_error: true,
		result: "You've hit your 5-hour limit",
		modelUsage: {},
	};

	function rateLimitEvent(info: unknown): Msg {
		return { type: "rate_limit_event", rate_limit_info: info, uuid: "u", session_id: "s" };
	}

	function limitDiagnostics(message: AssistantMessage): any[] {
		return (message.diagnostics ?? []).filter((diagnostic) => diagnostic.type === "claude_rate_limit");
	}

	async function settleOutside(): Promise<void> {
		for (let i = 0; i < 5; i++) await new Promise<void>((done) => setImmediate(done));
	}

	describe.each([
		["flatten path", "off"],
		["resident path", "on"],
	] as const)("on the %s", (_name, mode) => {
		beforeEach(() => {
			setResident(mode);
		});

		it("attaches the rejected info to the failed message and leaves the failure text unchanged", async () => {
			harness.state.turns.push([rateLimitEvent(REJECTED_INFO), FAILED_RESULT]);
			const before = Date.now();
			const message = await run(ctx([user("one")]), nextSessionId());
			expect(message.stopReason).toBe("error");
			expect(message.errorMessage).toBe("Subprocess failed: You've hit your 5-hour limit");
			const found = limitDiagnostics(message);
			expect(found).toHaveLength(1);
			expect(found[0]).toEqual({
				type: "claude_rate_limit",
				timestamp: expect.any(Number),
				details: { rateLimitInfo: REJECTED_INFO, receivedAt: expect.any(Number) },
			});
			expect(found[0]).not.toHaveProperty("error");
			expect(found[0].details.receivedAt).toBeGreaterThanOrEqual(before);
			expect(found[0].timestamp).toBeGreaterThanOrEqual(found[0].details.receivedAt);
			expect(message.diagnostics).toHaveLength(1);
		});

		it("copies the info instead of sharing the SDK's object", async () => {
			const info = { ...REJECTED_INFO, unifiedWindows: { five_hour: { utilization: 1 } } };
			harness.state.turns.push([rateLimitEvent(info), FAILED_RESULT]);
			const message = await run(ctx([user("one")]), nextSessionId());
			const attached = limitDiagnostics(message)[0].details.rateLimitInfo;
			expect(attached).toEqual(info);
			expect(attached).not.toBe(info);
			expect(attached.unifiedWindows).not.toBe(info.unifiedWindows);
		});

		it.each(["allowed", "allowed_warning"])("attaches nothing when the info is %s", async (status) => {
			harness.state.turns.push([rateLimitEvent({ ...REJECTED_INFO, status }), FAILED_RESULT]);
			const message = await run(ctx([user("one")]), nextSessionId());
			expect(message.stopReason).toBe("error");
			expect(message.diagnostics).toBeUndefined();
		});

		it("attaches nothing when no rate_limit_event arrived", async () => {
			harness.state.turns.push([FAILED_RESULT]);
			const message = await run(ctx([user("one")]), nextSessionId());
			expect(message.stopReason).toBe("error");
			expect(message.diagnostics).toBeUndefined();
		});

		it("attaches nothing when the call succeeds after a rejected event", async () => {
			harness.state.turns.push([rateLimitEvent(REJECTED_INFO), ...turnOf("fine")]);
			const message = await run(ctx([user("one")]), nextSessionId());
			expect(message.stopReason).toBe("stop");
			expect(message.diagnostics).toBeUndefined();
		});

		it.each([
			["a string", "rejected"],
			["null", null],
			["an array", [REJECTED_INFO]],
			["a missing value", undefined],
		])("ignores an event whose info is %s", async (_label, info) => {
			harness.state.turns.push([rateLimitEvent(info), FAILED_RESULT]);
			const message = await run(ctx([user("one")]), nextSessionId());
			expect(message.stopReason).toBe("error");
			expect(message.diagnostics).toBeUndefined();
		});

		it("ignores a malformed event without dropping an earlier rejected one", async () => {
			harness.state.turns.push([rateLimitEvent(REJECTED_INFO), rateLimitEvent(null), FAILED_RESULT]);
			const message = await run(ctx([user("one")]), nextSessionId());
			expect(limitDiagnostics(message)).toHaveLength(1);
		});

		it("lets the latest event win: rejected then allowed attaches nothing", async () => {
			harness.state.turns.push([rateLimitEvent(REJECTED_INFO), rateLimitEvent({ status: "allowed" }), FAILED_RESULT]);
			const message = await run(ctx([user("one")]), nextSessionId());
			expect(message.stopReason).toBe("error");
			expect(message.diagnostics).toBeUndefined();
		});

		it("lets the latest event win: allowed then rejected attaches the rejected info", async () => {
			harness.state.turns.push([rateLimitEvent({ status: "allowed" }), rateLimitEvent(REJECTED_INFO), FAILED_RESULT]);
			const message = await run(ctx([user("one")]), nextSessionId());
			const found = limitDiagnostics(message);
			expect(found).toHaveLength(1);
			expect(found[0].details.rateLimitInfo).toEqual(REJECTED_INFO);
		});

		it("adds no stream event for a rate_limit_event", async () => {
			const collect = async (turn: Msg[]) => {
				harness.state.turns.push(turn);
				const types: string[] = [];
				for await (const event of streamSimple(baseModel, ctx([user("one")]), { sessionId: nextSessionId() })) {
					types.push(event.type);
				}
				return types;
			};
			const withEvent = await collect([rateLimitEvent({ status: "allowed" }), ...turnOf("plain")]);
			const without = await collect(turnOf("plain"));
			expect(withEvent).toEqual(without);
			expect(withEvent[0]).toBe("start");
			expect(withEvent.at(-1)).toBe("done");
		});

		it("does not carry a rejected info from a failed call into the next call", async () => {
			const sessionId = nextSessionId();
			harness.state.turns.push([rateLimitEvent(REJECTED_INFO), FAILED_RESULT], [FAILED_RESULT]);
			const first = await run(ctx([user("one")]), sessionId);
			expect(limitDiagnostics(first)).toHaveLength(1);
			const second = await run(ctx([user("one")]), sessionId);
			expect(second.stopReason).toBe("error");
			expect(second.diagnostics).toBeUndefined();
		});
	});

	describe("on the resident path, for an event outside a call", () => {
		it("attaches an info that arrived between calls to the next call's failure", async () => {
			const sessionId = nextSessionId();
			const { first, messages } = await startSession(sessionId);
			expect(first.stopReason).toBe("stop");
			harness.state.queries[0].emit(rateLimitEvent(REJECTED_INFO));
			await settleOutside();
			harness.state.turns.push([FAILED_RESULT]);
			const failed = await run(ctx([...messages, user("two")]), sessionId);
			expect(failed.stopReason).toBe("error");
			expect(harness.state.queries).toHaveLength(1);
			const found = limitDiagnostics(failed);
			expect(found).toHaveLength(1);
			expect(found[0].details.rateLimitInfo).toEqual(REJECTED_INFO);
			expect(failed.errorMessage).toBe("Subprocess failed: You've hit your 5-hour limit");
		});

		it("consumes the outside info in the next call and does not carry it to the one after", async () => {
			const sessionId = nextSessionId();
			const { messages } = await startSession(sessionId);
			harness.state.queries[0].emit(rateLimitEvent(REJECTED_INFO));
			await settleOutside();
			harness.state.turns.push(turnOf("second answer"));
			const second = await run(ctx([...messages, user("two")]), sessionId);
			expect(second.stopReason).toBe("stop");
			expect(second.diagnostics).toBeUndefined();
			harness.state.turns.push([FAILED_RESULT]);
			const third = await run(ctx([...messages, user("two"), wire(second), user("three")]), sessionId);
			expect(third.stopReason).toBe("error");
			expect(harness.state.queries).toHaveLength(1);
			expect(third.diagnostics).toBeUndefined();
		});

		it("lets an in-call allowed event override the outside rejected info", async () => {
			const sessionId = nextSessionId();
			const { messages } = await startSession(sessionId);
			harness.state.queries[0].emit(rateLimitEvent(REJECTED_INFO));
			await settleOutside();
			harness.state.turns.push([rateLimitEvent({ status: "allowed" }), FAILED_RESULT]);
			const failed = await run(ctx([...messages, user("two")]), sessionId);
			expect(failed.stopReason).toBe("error");
			expect(failed.diagnostics).toBeUndefined();
		});

		it("lets an in-call rejected event override the outside allowed info", async () => {
			const sessionId = nextSessionId();
			const { messages } = await startSession(sessionId);
			harness.state.queries[0].emit(rateLimitEvent({ status: "allowed" }));
			await settleOutside();
			harness.state.turns.push([rateLimitEvent(REJECTED_INFO), FAILED_RESULT]);
			const failed = await run(ctx([...messages, user("two")]), sessionId);
			expect(limitDiagnostics(failed)).toHaveLength(1);
		});

		it("lets a later outside event replace an earlier one", async () => {
			const sessionId = nextSessionId();
			const { messages } = await startSession(sessionId);
			harness.state.queries[0].emit(rateLimitEvent(REJECTED_INFO));
			harness.state.queries[0].emit(rateLimitEvent({ status: "allowed" }));
			await settleOutside();
			harness.state.turns.push([FAILED_RESULT]);
			const failed = await run(ctx([...messages, user("two")]), sessionId);
			expect(failed.stopReason).toBe("error");
			expect(failed.diagnostics).toBeUndefined();
		});

		it("ignores a malformed outside event without dropping an earlier rejected one", async () => {
			const sessionId = nextSessionId();
			const { messages } = await startSession(sessionId);
			harness.state.queries[0].emit(rateLimitEvent(REJECTED_INFO));
			harness.state.queries[0].emit(rateLimitEvent("rejected"));
			await settleOutside();
			harness.state.turns.push([FAILED_RESULT]);
			const failed = await run(ctx([...messages, user("two")]), sessionId);
			expect(limitDiagnostics(failed)).toHaveLength(1);
		});

		it("leaves the session idle with no anomaly after an outside event", async () => {
			const sessionId = nextSessionId();
			await startSession(sessionId);
			harness.state.queries[0].emit(rateLimitEvent(REJECTED_INFO));
			await settleOutside();
			expect(residentSessionState(`session:${sessionId}`)).toBe("idle");
			expect(residentAnomalyKinds(`session:${sessionId}`)).toEqual([]);
		});
	});
});
