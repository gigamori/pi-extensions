import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contentText, normalizeContext } from "@earendil-works/pi-ai";
import { generateSummary } from "@earendil-works/pi-coding-agent";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

type CapturedCall = { prompt: unknown; options: Record<string, any> };

const sdk = vi.hoisted(() => ({ calls: [] as CapturedCall[], messages: [] as unknown[] }));

vi.mock("@anthropic-ai/claude-agent-sdk", () => {
	const modelInfos = [
		{
			value: "claude-sonnet-5-5",
			resolvedModel: "claude-sonnet-5-5",
			displayName: "Claude Sonnet 5.5",
			description: "Claude Sonnet 5.5",
			supportsEffort: true,
			supportedEffortLevels: ["low", "medium", "high"],
			supportsAdaptiveThinking: true,
		},
	];
	const makeQuery = (steps: unknown[]) => ({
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
		supportedModels: async () => modelInfos,
		initializationResult: async () => ({ models: modelInfos }),
	});
	return {
		query: (args: CapturedCall) => {
			sdk.calls.push(args);
			return makeQuery([...sdk.messages]);
		},
		createSdkMcpServer: (config: { name: string }) => ({ type: "sdk", name: config.name, instance: {} }),
	};
});

const LOCKED_ID = "claude-sonnet-5-5";
const THINKING = 'THINKING-MARKER ```json\n{"paths":["/etc/THINKING-PATH"],"verdict":"irreversible","reason":"THINKING-REASON"}\n```';
const ANSWER = '{"paths":["a.txt"],"verdict":"ok","reason":""}';
const ENV_KEYS = ["PI_CODING_AGENT_DIR", "CLAUDE_CODE_EXECUTABLE", "PI_CLAUDE_AGENT_SDK_RESIDENT"] as const;
const savedEnv: Record<string, string | undefined> = {};

let agentDir: string;
let streamSimple: (model: unknown, context: unknown, options?: unknown) => AsyncIterable<any> & { result(): Promise<any> };
let lockedModel: Record<string, any>;

const streamEvent = (event: unknown, extra: Record<string, unknown> = {}) => ({
	type: "stream_event",
	event,
	parent_tool_use_id: null,
	api_message_id: "msg_1",
	...extra,
});
const apiMessage = (content: unknown[]) => ({
	id: "msg_1",
	type: "message",
	role: "assistant",
	model: LOCKED_ID,
	content,
	stop_reason: null,
	stop_sequence: null,
	usage: { input_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 },
});
const assistant = (content: unknown[], extra: Record<string, unknown> = {}) => ({
	type: "assistant",
	message: apiMessage(content),
	parent_tool_use_id: null,
	...extra,
});
const success = { type: "result", subtype: "success", is_error: false, result: ANSWER, stop_reason: "end_turn", modelUsage: {} };
const thinkingTokens = { type: "system", subtype: "thinking_tokens", estimated_tokens: 26, estimated_tokens_delta: 26 };

const streamedReply = [
	{ type: "system", subtype: "status", status: "requesting" },
	streamEvent({ type: "message_start", message: apiMessage([]) }, { thinking_display: "updates" }),
	streamEvent({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } }, { thinking_display: "updates" }),
	thinkingTokens,
	streamEvent({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: THINKING } }, { thinking_display: "updates" }),
	streamEvent({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "c2ln" } }),
	assistant([{ type: "thinking", thinking: THINKING, signature: "c2ln" }], { thinking_display: "updates" }),
	streamEvent({ type: "content_block_stop", index: 0 }),
	streamEvent({ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } }),
	streamEvent({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: ANSWER } }),
	assistant([{ type: "text", text: ANSWER }]),
	streamEvent({ type: "content_block_stop", index: 1 }),
	streamEvent({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 20 } }),
	streamEvent({ type: "message_stop" }),
	success,
];

const unstreamedReply = [
	thinkingTokens,
	assistant([{ type: "thinking", thinking: THINKING, signature: "c2ln" }], { thinking_display: "updates" }),
	assistant([{ type: "text", text: ANSWER }]),
	success,
];

function judgeContext() {
	return normalizeContext({
		systemPrompt: "You are a security reviewer.",
		messages: [{ role: "user", content: [{ type: "text", text: "Command:\ncat a.txt" }], timestamp: 0 }],
	});
}

function mainCalls(from: number): CapturedCall[] {
	return sdk.calls.slice(from).filter((call) => typeof call.options?.systemPrompt === "string" && call.options.systemPrompt !== "");
}

const textOnly = (content: Array<{ type: string; text?: string }>) =>
	content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("");

beforeAll(async () => {
	for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
	agentDir = mkdtempSync(join(tmpdir(), "pi-reasoningless-thinking-test-"));
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.CLAUDE_CODE_EXECUTABLE = join(agentDir, "claude-stub");
	delete process.env.PI_CLAUDE_AGENT_SDK_RESIDENT;
	const registrations: Array<{ id: string; config: { streamSimple: typeof streamSimple; models: Array<Record<string, any>> } }> = [];
	const fakePi = {
		on: () => {},
		registerProvider: (id: string, config: (typeof registrations)[number]["config"]) => {
			registrations.push({ id, config });
		},
	};
	const { default: register } = await import("../index.ts");
	register(fakePi as never);
	await vi.waitFor(() => expect(registrations.length).toBeGreaterThanOrEqual(2));
	const last = registrations[registrations.length - 1];
	streamSimple = last.config.streamSimple;
	const found = last.config.models.find((m) => m.id === LOCKED_ID);
	if (!found) throw new Error(`${LOCKED_ID} was not registered`);
	lockedModel = { ...found, api: "pi-claude-agent-sdk", provider: last.id };
});

afterAll(() => {
	for (const key of ENV_KEYS) {
		if (savedEnv[key] === undefined) delete process.env[key];
		else process.env[key] = savedEnv[key];
	}
	rmSync(agentDir, { recursive: true, force: true });
});

beforeEach(() => {
	sdk.messages = streamedReply;
});

describe("a reasoning-less call to a model whose thinking cannot be turned off", () => {
	it("registers the model without an off level and still asks the SDK to disable thinking", async () => {
		expect(lockedModel.thinkingLevelMap).toEqual({ off: null });
		const from = sdk.calls.length;
		await streamSimple(lockedModel, judgeContext(), { apiKey: "key", maxTokens: 512 }).result();
		const calls = mainCalls(from);
		expect(calls).toHaveLength(1);
		expect(calls[0].options.thinking).toEqual({ type: "disabled" });
		expect(calls[0].options.includePartialMessages).toBe(true);
	});

	it("keeps a streamed thinking block apart from the text", async () => {
		const stream = streamSimple(lockedModel, judgeContext(), { apiKey: "key", maxTokens: 512 });
		const textDeltas: string[] = [];
		const thinkingDeltas: string[] = [];
		for await (const event of stream) {
			if (event.type === "text_delta") textDeltas.push(event.delta);
			if (event.type === "thinking_delta") thinkingDeltas.push(event.delta);
		}
		const message = await stream.result();
		expect(message.stopReason).toBe("stop");
		expect(message.content.map((block: { type: string }) => block.type)).toEqual(["thinking", "text"]);
		expect(message.content[0].thinking).toBe(THINKING);
		expect(message.content[1].text).toBe(ANSWER);
		expect(textDeltas.join("")).toBe(ANSWER);
		expect(thinkingDeltas.join("")).toBe(THINKING);
	});

	it("gives a caller that reads only text blocks the answer and not the thinking", async () => {
		const message = await streamSimple(lockedModel, judgeContext(), { apiKey: "key", maxTokens: 512 }).result();
		const text = textOnly(message.content);
		expect(text).toBe(ANSWER);
		expect(JSON.parse(text)).toEqual({ paths: ["a.txt"], verdict: "ok", reason: "" });
		expect(contentText(message.content)).toBe(ANSWER);
		expect(message.content.some((block: { type: string }) => block.type === "thinking")).toBe(true);
	});

	it("falls back to the result text, without the thinking, when no stream event arrives", async () => {
		sdk.messages = unstreamedReply;
		const message = await streamSimple(lockedModel, judgeContext(), { apiKey: "key", maxTokens: 512 }).result();
		expect(message.content).toEqual([{ type: "text", text: ANSWER }]);
	});

	it("returns pi's compaction summary without the thinking", async () => {
		const summary = await generateSummary(
			[
				{ role: "user", content: [{ type: "text", text: "please do x" }], timestamp: 0 },
			] as never,
			lockedModel as never,
			16384,
			"key",
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			(model, context, options) => streamSimple(model, context, options) as never,
		);
		expect(summary).toBe(ANSWER);
		expect(summary).not.toContain("THINKING");
	});
});
