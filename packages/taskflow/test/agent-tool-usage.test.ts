import type { Usage } from "@earendil-works/pi-ai";
import type { UsageRecord } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { type AgentToolConfig, registerAgentTool } from "../src/agent-tool.js";
import { resolvePaths } from "../src/paths.js";

interface AttemptBehavior {
	messages: unknown[];
	error?: Error;
}

const harness = vi.hoisted(() => ({
	behaviors: {} as Record<string, AttemptBehavior>,
	models: [] as unknown[],
}));

vi.mock("../../child-session-core/dist/services.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../child-session-core/dist/services.js")>();
	return { ...actual, terminateChildSession: async () => {} };
});

vi.mock("@gigamori/pi-child-session-core", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@gigamori/pi-child-session-core")>();
	const { SessionManager } = await vi.importActual<typeof import("@earendil-works/pi-coding-agent")>(
		"@earendil-works/pi-coding-agent",
	);
	return {
		...actual,
		createChildSessionManager: () => ({ sessionManager: SessionManager.inMemory() }),
		getChildServices: async () => ({}),
		applyToolClamp: () => undefined,
		terminateChildSession: async () => {},
		releaseChildServices: () => {},
	};
});

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
	return {
		...actual,
		createAgentSessionFromServices: async (args: {
			model?: { provider?: string };
			sessionManager: { getSessionId: () => string; appendMessage: (message: unknown) => string };
		}) => {
			const provider = args.model?.provider ?? "";
			harness.models.push(args.model);
			const listeners = new Set<(event: unknown) => void>();
			return {
				session: {
					sessionId: args.sessionManager.getSessionId(),
					sessionFile: undefined,
					sessionManager: args.sessionManager,
					subscribe: (handler: (event: unknown) => void) => {
						listeners.add(handler);
						return () => {
							listeners.delete(handler);
						};
					},
					clearQueue: () => {},
					abortCompaction: () => {},
					abort: () => {},
					prompt: async (text: string) => {
						args.sessionManager.appendMessage({ role: "user", content: text, timestamp: 1 });
						const behavior = harness.behaviors[provider];
						for (const message of behavior?.messages ?? []) {
							args.sessionManager.appendMessage(message);
							for (const listener of listeners) listener({ type: "message_end", message });
						}
						if (behavior?.error) throw behavior.error;
					},
				},
			};
		},
	};
});

const VENDOR_ROOT = resolvePaths().vendorRoot;
const CALL = { subagent_type: "taskflow:project-router", prompt: "route this" };
const PARENT_MODEL = { id: "parent-model", provider: "parent" };
const SPEC_A = { provider: "prov-a", model: "model-a" };
const SPEC_A_ON_SHARED = { provider: "shared", model: "model-a" };
const MODEL_A = { id: "model-a", provider: "prov-a" };
const SONNET_MODEL = { id: "claude-sonnet-4-5", provider: "anthropic" };
const SHARED_A = { id: "model-a", provider: "shared" };
const SHARED_SONNET = { id: "claude-sonnet-4-5", provider: "shared" };

function usage(input: number, output: number): Usage {
	return {
		input,
		output,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input + output,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, totalFromProvider: false },
	};
}

function assistant(
	model: { id: string; provider: string },
	tokens: [number, number],
	stopReason: "stop" | "error" | "toolUse",
	content: unknown[] = [],
	errorMessage?: string,
) {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: model.provider,
		model: model.id,
		usage: usage(tokens[0], tokens[1]),
		stopReason,
		...(errorMessage === undefined ? {} : { errorMessage }),
		timestamp: 2,
	};
}

function answers(model: { id: string; provider: string }, tokens: [number, number], text: string): AttemptBehavior {
	return { messages: [assistant(model, tokens, "stop", [{ type: "text", text }])] };
}

function errorBeforeTools(model: { id: string; provider: string }, tokens: [number, number], message: string) {
	return { messages: [assistant(model, tokens, "error", [], message)] };
}

function registryOf(...models: { id: string; provider: string }[]) {
	return {
		find: (provider: string, id: string) => models.find((m) => m.provider === provider && m.id === id),
		getAvailable: () => models,
	};
}

function fakeCtx(modelRegistry: object) {
	return {
		cwd: "/path/to/project",
		sessionManager: { getBranch: () => [], getSessionId: () => "parent-session" },
		modelRegistry,
		model: PARENT_MODEL,
		isProjectTrusted: () => true,
	};
}

interface CapturedTool {
	execute: (...args: unknown[]) => Promise<{ content: Array<{ type: string; text: string }> }>;
}

function captureAgentTool(appendUsage: (record: UsageRecord) => void, overrides: Partial<AgentToolConfig> = {}) {
	let captured: CapturedTool | undefined;
	const pi = {
		registerTool: (tool: unknown) => {
			captured = tool as CapturedTool;
		},
		on: () => {},
		appendUsage,
	} as unknown as Parameters<typeof registerAgentTool>[0];
	registerAgentTool(pi, {
		vendorRoot: VENDOR_ROOT,
		agentModel: undefined,
		childExtensionFactories: [],
		extensionIds: [],
		log: () => {},
		...overrides,
	});
	if (!captured) throw new Error("registerTool was not called");
	return captured;
}

function settle(running: Promise<unknown>): Promise<string> {
	return running.then(
		() => "resolved",
		(err: unknown) => (err instanceof Error ? err.message : String(err)),
	);
}

function record(model: { id: string; provider: string }, tokens: [number, number]) {
	return {
		kind: "agent-tool",
		provider: model.provider,
		model: model.id,
		usage: usage(tokens[0], tokens[1]),
		note: "taskflow:project-router",
	};
}

let recorded: UsageRecord[];

beforeEach(() => {
	harness.behaviors = {};
	harness.models.length = 0;
	recorded = [];
});

describe("Agent tool records each attempt's usage in the calling session", () => {
	it("records the child's usage once when the first candidate succeeds", async () => {
		harness.behaviors["prov-a"] = answers(MODEL_A, [100, 10], "answer from a");
		const tool = captureAgentTool((r) => recorded.push(r), { agentModel: () => SPEC_A });

		const result = await tool.execute("call-1", CALL, undefined, undefined, fakeCtx(registryOf(MODEL_A, SONNET_MODEL)));

		expect(result.content).toEqual([{ type: "text", text: "answer from a" }]);
		expect(recorded).toEqual([record(MODEL_A, [100, 10])]);
	});

	it("records the failed attempt and the attempt that succeeded on the next candidate, in that order", async () => {
		harness.behaviors["prov-a"] = errorBeforeTools(MODEL_A, [30, 1], "429 usage limit reached");
		harness.behaviors.anthropic = answers(SONNET_MODEL, [200, 20], "answer from anthropic");
		const tool = captureAgentTool((r) => recorded.push(r), { agentModel: () => SPEC_A });

		const result = await tool.execute("call-1", CALL, undefined, undefined, fakeCtx(registryOf(MODEL_A, SONNET_MODEL)));

		expect(harness.models).toEqual([MODEL_A, SONNET_MODEL]);
		expect(result.content[0]!.text).toMatch(/^answer from anthropic\s/);
		expect(recorded).toEqual([record(MODEL_A, [30, 1]), record(SONNET_MODEL, [200, 20])]);
	});

	it("records the attempt whose failure after a tool call ends the call with a throw", async () => {
		harness.behaviors["prov-a"] = {
			messages: [
				assistant(MODEL_A, [40, 4], "toolUse", [{ type: "toolCall", id: "tool-1", name: "Read", arguments: {} }]),
				{
					role: "toolResult",
					toolCallId: "tool-1",
					toolName: "Read",
					content: [{ type: "text", text: "file body" }],
					isError: false,
					timestamp: 3,
				},
				assistant(MODEL_A, [60, 6], "error", [{ type: "text", text: "partial" }], "stream cut after tool"),
			],
		};
		harness.behaviors.anthropic = answers(SONNET_MODEL, [200, 20], "answer from anthropic");
		const tool = captureAgentTool((r) => recorded.push(r), { agentModel: () => SPEC_A });

		const outcome = await settle(
			tool.execute("call-1", CALL, undefined, undefined, fakeCtx(registryOf(MODEL_A, SONNET_MODEL))),
		);

		expect(outcome).toContain("stream cut after tool");
		expect(harness.models).toEqual([MODEL_A]);
		expect(recorded).toEqual([record(MODEL_A, [100, 10])]);
	});

	it("records every attempt when all candidates fail and the call throws", async () => {
		harness.behaviors.shared = errorBeforeTools(SHARED_A, [11, 1], "e-one");
		harness.behaviors.parent = {
			messages: [assistant(PARENT_MODEL, [22, 2], "stop", [{ type: "text", text: "half" }])],
			error: new Error("e-three"),
		};
		const tool = captureAgentTool((r) => recorded.push(r), { agentModel: () => SPEC_A_ON_SHARED });

		const outcome = await settle(
			tool.execute("call-1", CALL, undefined, undefined, fakeCtx(registryOf(SHARED_A, SHARED_SONNET))),
		);

		expect(outcome).toContain("failed on all candidates");
		expect(harness.models).toEqual([SHARED_A, PARENT_MODEL]);
		expect(recorded).toEqual([record(SHARED_A, [11, 1]), record(PARENT_MODEL, [22, 2])]);
	});

	it("returns the same result and warns when appendUsage throws on a stale pi", async () => {
		harness.behaviors["prov-a"] = answers(MODEL_A, [100, 10], "answer from a");
		const log = vi.fn();
		const tool = captureAgentTool(
			() => {
				throw new Error("This extension instance is stale");
			},
			{ agentModel: () => SPEC_A, log },
		);

		const result = await tool.execute("call-1", CALL, undefined, undefined, fakeCtx(registryOf(MODEL_A, SONNET_MODEL)));

		expect(result.content).toEqual([{ type: "text", text: "answer from a" }]);
		expect(log).toHaveBeenCalledWith(
			"warn",
			"Agent tool: child usage not recorded for prov-a/model-a: This extension instance is stale",
		);
	});
});
