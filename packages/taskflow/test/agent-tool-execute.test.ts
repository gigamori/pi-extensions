import { ChildServicesCache } from "@gigamori/pi-child-session-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AgentToolConfig, registerAgentTool } from "../src/agent-tool.js";
import { resolvePaths } from "../src/paths.js";

interface AttemptBehavior {
	messages?: unknown[];
	error?: Error;
	onPrompt?: () => void;
	delayMs?: number;
	hang?: "until-abort" | "forever";
}

const harness = vi.hoisted(() => ({
	behaviors: {} as Record<string, AttemptBehavior>,
	aborts: [] as number[],
	timeline: [] as string[],
	onTerminate: undefined as (() => void) | undefined,
	servicesGate: undefined as Promise<void> | undefined,
	sessionGate: undefined as Promise<void> | undefined,
	caches: [] as Map<string, unknown>[],
	sessionRequests: 0,
	prompts: [] as string[],
	models: [] as unknown[],
	childAnswer: "child answer",
	leaseFlags: [] as unknown[],
	systemPrompts: [] as unknown[],
	events: [] as string[],
	childSessions: 0,
	customEntries: [] as { session: string; customType: string; data: unknown; sessionsCreatedBefore: number }[],
	sessionSeq: 0,
	terminate: async (): Promise<void> => {},
}));

vi.mock("../../child-session-core/dist/services.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../child-session-core/dist/services.js")>();
	return { ...actual, terminateChildSession: () => harness.terminate() };
});

vi.mock("@gigamori/pi-child-session-core", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@gigamori/pi-child-session-core")>();
	return {
		...actual,
		createChildSessionManager: () => {
			harness.childSessions += 1;
			const session = `child-session-${harness.childSessions}`;
			return {
				sessionManager: {
					getSessionId: () => session,
					appendCustomEntry: (customType: string, data: unknown) => {
						harness.customEntries.push({ session, customType, data, sessionsCreatedBefore: harness.sessionRequests });
						return `entry-${harness.customEntries.length}`;
					},
					getEntries: () => [],
				},
			};
		},
		getChildServices: async (cache: Map<string, unknown>, opts?: { lease?: boolean; systemPrompt?: string }) => {
			harness.caches.push(cache);
			harness.leaseFlags.push(opts?.lease);
			harness.systemPrompts.push(opts?.systemPrompt);
			harness.timeline.push("services");
			await harness.servicesGate;
			return {};
		},
		applyToolClamp: () => undefined,
		terminateChildSession: () => harness.terminate(),
		releaseChildServices: () => {
			harness.events.push("release");
			harness.timeline.push("release");
		},
	};
});

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
	return {
		...actual,
		createAgentSessionFromServices: async (args: { model?: unknown; sessionManager?: unknown }) => {
			harness.sessionRequests += 1;
			const attempt = harness.sessionRequests;
			const provider = (args.model as { provider?: string } | undefined)?.provider ?? "";
			harness.models.push(args.model);
			harness.timeline.push(`create:${provider}`);
			await harness.sessionGate;
			harness.sessionSeq += 1;
			const listeners = new Set<(event: unknown) => void>();
			let markAborted = (): void => {};
			const abortedSignal = new Promise<void>((resolve) => {
				markAborted = resolve;
			});
			return {
				session: {
					sessionId: `fake-child-${harness.sessionSeq}`,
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
					abort: () => {
						harness.aborts.push(attempt);
						markAborted();
					},
					prompt: async (text: string) => {
						harness.prompts.push(text);
						const behavior = harness.behaviors[provider];
						behavior?.onPrompt?.();
						if (behavior?.delayMs !== undefined) {
							await new Promise<void>((resolve) => setTimeout(resolve, behavior.delayMs));
						}
						if (behavior?.hang === "forever") {
							await new Promise<never>(() => {});
						}
						if (behavior?.hang === "until-abort") {
							await abortedSignal;
							const aborted = { role: "assistant", content: [], stopReason: "aborted" };
							for (const listener of listeners) listener({ type: "message_end", message: aborted });
							return;
						}
						const messages =
							behavior?.messages ??
							(behavior?.error ? [] : [{ role: "assistant", content: [{ type: "text", text: harness.childAnswer }] }]);
						for (const message of messages) {
							for (const listener of listeners) listener({ type: "message_end", message });
						}
						if (behavior?.error) {
							throw behavior.error;
						}
					},
				},
			};
		},
	};
});

const VENDOR_ROOT = resolvePaths().vendorRoot;
const PROJECT_ROUTER_CALL = { subagent_type: "taskflow:project-router", prompt: "route this" };
const PARENT_MODEL = { id: "parent-model", provider: "parent" };
const RESOLVED_MODEL = { id: "resolved-model", provider: "somewhere" };
const VIRTUAL_MODEL = { id: "router", provider: "vm", api: "pi-virtual" };
const PHYSICAL_MODEL = { id: "physical-model", provider: "phys", api: "faux" };
const EMPTY_REGISTRY = { find: () => undefined, getAvailable: () => [] };
const RESOLVING_REGISTRY = {
	find: (provider: string, model: string) =>
		provider === RESOLVED_MODEL.provider && model === RESOLVED_MODEL.id ? RESOLVED_MODEL : undefined,
	getAvailable: () => [RESOLVED_MODEL],
};

interface CapturedTool {
	execute: (...args: unknown[]) => Promise<{ content: Array<{ type: string; text: string }> }>;
}

function captureAgentTool(overrides: Partial<AgentToolConfig> = {}) {
	let captured: CapturedTool | undefined;
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const pi = {
		registerTool: (tool: unknown) => {
			captured = tool as CapturedTool;
		},
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
			handlers.set(event, handler);
		},
	} as unknown as Parameters<typeof registerAgentTool>[0];
	registerAgentTool(pi, {
		vendorRoot: VENDOR_ROOT,
		agentModel: undefined,
		childExtensionFactories: [],
		extensionIds: [],
		log: () => {},
		...overrides,
	});
	if (!captured) {
		throw new Error("registerTool was not called");
	}
	return { tool: captured, handlers };
}

function fakeCtx(modelRegistry: object = EMPTY_REGISTRY, model: object = PARENT_MODEL, branch: unknown[] = []) {
	return {
		cwd: "/path/to/project",
		sessionManager: { getBranch: () => branch, getSessionId: () => "parent-session" },
		modelRegistry,
		model,
		isProjectTrusted: () => true,
	};
}

function settle(running: Promise<unknown>): Promise<string> {
	return running.then(
		() => "resolved",
		(err: unknown) => (err instanceof Error ? err.message : String(err)),
	);
}

function gate(): { promise: Promise<void>; open: () => void } {
	let open = (): void => {};
	const promise = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { promise, open };
}

afterEach(() => {
	vi.useRealTimers();
});

beforeEach(() => {
	harness.behaviors = {};
	harness.aborts.length = 0;
	harness.timeline.length = 0;
	harness.onTerminate = undefined;
	harness.servicesGate = undefined;
	harness.sessionGate = undefined;
	harness.caches.length = 0;
	harness.sessionRequests = 0;
	harness.prompts.length = 0;
	harness.models.length = 0;
	harness.childAnswer = "child answer";
	harness.leaseFlags.length = 0;
	harness.systemPrompts.length = 0;
	harness.events.length = 0;
	harness.childSessions = 0;
	harness.customEntries.length = 0;
	harness.terminate = async () => {
		harness.events.push("terminate");
		harness.timeline.push("terminate");
		harness.onTerminate?.();
	};
});

describe("Agent tool agent body", () => {
	it("hands the child the agent body with the plugin root placeholder replaced by the vendor root", async () => {
		const { tool } = captureAgentTool();
		await tool.execute("call-1", PROJECT_ROUTER_CALL, undefined, undefined, fakeCtx());
		expect(harness.systemPrompts).toHaveLength(1);
		const [systemPrompt] = harness.systemPrompts;
		expect(typeof systemPrompt).toBe("string");
		expect(systemPrompt).not.toContain("{CLAUDE_PLUGIN_ROOT}");
		expect(systemPrompt).toContain(`"${VENDOR_ROOT.replace(/\\/g, "/")}/scripts/view_progress.py"`);
	});
});

describe("Agent tool child session", () => {
	it("prompts the child and returns its final text when the call is not aborted", async () => {
		const { tool } = captureAgentTool();
		const result = await tool.execute("call-1", PROJECT_ROUTER_CALL, new AbortController().signal, undefined, fakeCtx());
		expect(harness.prompts).toEqual(["route this"]);
		expect(result.content).toEqual([{ type: "text", text: harness.childAnswer }]);
	});

	it("does not prompt the child when the call is aborted while its services are prepared", async () => {
		const services = gate();
		harness.servicesGate = services.promise;
		const { tool } = captureAgentTool();
		const controller = new AbortController();
		const running = tool.execute("call-1", PROJECT_ROUTER_CALL, controller.signal, undefined, fakeCtx());
		await vi.waitFor(() => {
			expect(harness.caches).toHaveLength(1);
		});
		controller.abort();
		services.open();
		const outcome = await settle(running);
		expect({ prompts: harness.prompts, outcome }).toEqual({ prompts: [], outcome: expect.stringContaining("aborted") });
	});

	it("does not prompt the child when the call is aborted while the child session is created", async () => {
		const session = gate();
		harness.sessionGate = session.promise;
		const { tool } = captureAgentTool();
		const controller = new AbortController();
		const running = tool.execute("call-1", PROJECT_ROUTER_CALL, controller.signal, undefined, fakeCtx());
		await vi.waitFor(() => {
			expect(harness.sessionRequests).toBe(1);
		});
		controller.abort();
		session.open();
		const outcome = await settle(running);
		expect({ prompts: harness.prompts, outcome }).toEqual({ prompts: [], outcome: expect.stringContaining("aborted") });
	});

	it("warns with the declared models when none of them resolves and the parent model is used", async () => {
		const log = vi.fn();
		const { tool } = captureAgentTool({ log, agentModel: () => ({ provider: "nowhere", model: "missing-model" }) });
		await tool.execute("call-1", PROJECT_ROUTER_CALL, undefined, undefined, fakeCtx(EMPTY_REGISTRY));
		expect(log).toHaveBeenCalledWith(
			"warn",
			expect.stringMatching(/nowhere\/missing-model, sonnet.*did not resolve.*parent-model/),
		);
	});

	it("does not warn about the model when a declared model resolves", async () => {
		const log = vi.fn();
		const agentModel = () => ({ provider: RESOLVED_MODEL.provider, model: RESOLVED_MODEL.id });
		const { tool } = captureAgentTool({ log, agentModel });
		await tool.execute("call-1", PROJECT_ROUTER_CALL, undefined, undefined, fakeCtx(RESOLVING_REGISTRY));
		expect(log).not.toHaveBeenCalledWith("warn", expect.stringContaining("did not resolve"));
	});

	it("runs the child on the physical model that last answered when the parent selected a virtual model", async () => {
		const log = vi.fn();
		const registry = {
			find: (provider: string, model: string) =>
				[VIRTUAL_MODEL, PHYSICAL_MODEL].find((m) => m.provider === provider && m.id === model),
			getAvailable: () => [PHYSICAL_MODEL],
		};
		const branch = [{ type: "message", message: { role: "assistant", provider: "phys", model: "physical-model", api: "faux", stopReason: "stop" } }];
		const { tool } = captureAgentTool({ log });
		await tool.execute("call-1", PROJECT_ROUTER_CALL, undefined, undefined, fakeCtx(registry, VIRTUAL_MODEL, branch));
		expect(harness.models).toEqual([PHYSICAL_MODEL]);
		expect(log).toHaveBeenCalledWith(
			"warn",
			"Agent tool: virtual model 'vm/router' cannot be routed in a child session — running on 'phys/physical-model', the last physical model that answered",
		);
	});

	it("replaces a declared virtual model that the parent registry resolves", async () => {
		const registry = {
			find: (provider: string, model: string) =>
				[VIRTUAL_MODEL, PHYSICAL_MODEL].find((m) => m.provider === provider && m.id === model),
			getAvailable: () => [VIRTUAL_MODEL, PHYSICAL_MODEL],
		};
		const branch = [{ type: "message", message: { role: "assistant", provider: "phys", model: "physical-model", api: "faux", stopReason: "stop" } }];
		const { tool } = captureAgentTool({ agentModel: () => ({ provider: "vm", model: "router" }) });
		await tool.execute("call-1", PROJECT_ROUTER_CALL, undefined, undefined, fakeCtx(registry, PARENT_MODEL, branch));
		expect(harness.models).toEqual([PHYSICAL_MODEL]);
	});

	it("keeps the virtual model and stays silent about it when the parent has no response yet", async () => {
		const log = vi.fn();
		const { tool } = captureAgentTool({ log });
		await tool.execute("call-1", PROJECT_ROUTER_CALL, undefined, undefined, fakeCtx(EMPTY_REGISTRY, VIRTUAL_MODEL, []));
		expect(harness.models).toEqual([VIRTUAL_MODEL]);
		expect(log).not.toHaveBeenCalledWith("warn", expect.stringContaining("cannot be routed"));
	});

	it("passes a physical parent model through unchanged", async () => {
		const { tool } = captureAgentTool();
		await tool.execute("call-1", PROJECT_ROUTER_CALL, undefined, undefined, fakeCtx());
		expect(harness.models).toEqual([PARENT_MODEL]);
	});

	it("clears the child services cache on session_start", async () => {
		const { tool, handlers } = captureAgentTool();
		await tool.execute("call-1", PROJECT_ROUTER_CALL, undefined, undefined, fakeCtx());
		const [cache] = harness.caches;
		cache?.set("previous-session", {});
		await handlers.get("session_start")?.({ type: "session_start" }, {});
		expect(cache?.size).toBe(0);
	});
});

describe("Agent tool services lease", () => {
	it("takes the bundle with a lease and releases it once, after the child is terminated", async () => {
		const { tool } = captureAgentTool();
		await tool.execute("call-1", PROJECT_ROUTER_CALL, new AbortController().signal, undefined, fakeCtx());
		expect(harness.leaseFlags).toEqual([true]);
		expect(harness.events).toEqual(["terminate", "release"]);
	});

	it("releases once when the child fails", async () => {
		harness.childAnswer = "";
		const { tool } = captureAgentTool();
		const outcome = await settle(tool.execute("call-1", PROJECT_ROUTER_CALL, new AbortController().signal, undefined, fakeCtx()));
		expect(outcome).toContain("returned no text output");
		expect(harness.events).toEqual(["terminate", "release"]);
	});

	it("releases the bundle when the call is aborted before any child session exists", async () => {
		const services = gate();
		harness.servicesGate = services.promise;
		const { tool } = captureAgentTool();
		const controller = new AbortController();
		const running = tool.execute("call-1", PROJECT_ROUTER_CALL, controller.signal, undefined, fakeCtx());
		await vi.waitFor(() => {
			expect(harness.caches).toHaveLength(1);
		});
		controller.abort();
		services.open();
		await settle(running);
		expect(harness.events).toEqual(["release"]);
	});

	it("releases after terminating a child session created before the abort", async () => {
		const session = gate();
		harness.sessionGate = session.promise;
		const { tool } = captureAgentTool();
		const controller = new AbortController();
		const running = tool.execute("call-1", PROJECT_ROUTER_CALL, controller.signal, undefined, fakeCtx());
		await vi.waitFor(() => {
			expect(harness.sessionRequests).toBe(1);
		});
		controller.abort();
		session.open();
		await settle(running);
		expect(harness.events).toEqual(["terminate", "release"]);
	});
});

const SPEC_A = { provider: "prov-a", model: "model-a" };
const SPEC_A_ON_SHARED = { provider: "shared", model: "model-a" };
const MODEL_A = { id: "model-a", provider: "prov-a" };
const SONNET_MODEL = { id: "claude-sonnet-4-5", provider: "anthropic" };
const SHARED_A = { id: "model-a", provider: "shared" };
const SHARED_SONNET = { id: "claude-sonnet-4-5", provider: "shared" };
const PHYS_SONNET = { id: "claude-sonnet-4-5", provider: "phys" };
const COOLDOWN_MS = 10 * 60 * 1000;
const START_TIME = Date.UTC(2026, 0, 1, 12, 0, 0);

interface RegistryModel {
	id: string;
	provider: string;
	api?: string;
}

function registryOf(...models: RegistryModel[]) {
	return {
		find: (provider: string, id: string) => models.find((m) => m.provider === provider && m.id === id),
		getAvailable: () => models,
	};
}

function errorBeforeTools(errorMessage: string): AttemptBehavior {
	return { messages: [{ role: "assistant", content: [], stopReason: "error", errorMessage }] };
}

function answers(text: string): AttemptBehavior {
	return { messages: [{ role: "assistant", content: [{ type: "text", text }], stopReason: "stop" }] };
}

function toolRunThenError(errorMessage: string): AttemptBehavior {
	return {
		messages: [
			{ role: "assistant", content: [{ type: "toolCall", id: "tool-1", name: "Read", arguments: {} }], stopReason: "toolUse" },
			{ role: "toolResult", toolCallId: "tool-1", toolName: "Read", content: [{ type: "text", text: "file body" }], isError: false },
			{ role: "assistant", content: [{ type: "text", text: "partial sentence" }], stopReason: "error", errorMessage },
		],
	};
}

function callAgent(tool: CapturedTool, ctx: object, signal?: AbortSignal) {
	return tool.execute("call-1", PROJECT_ROUTER_CALL, signal, undefined, ctx);
}

function textOf(result: { content: Array<{ type: string; text: string }> }): string {
	return result.content.map((part) => part.text).join("");
}

describe("Agent tool model fallback on a failed child", () => {
	it("runs the next candidate on another provider when the child fails before any tool call", async () => {
		const log = vi.fn();
		harness.behaviors["prov-a"] = errorBeforeTools("429 usage limit reached");
		harness.behaviors.anthropic = answers("answer from anthropic");
		const { tool } = captureAgentTool({ log, agentModel: () => SPEC_A });
		const result = await callAgent(tool, fakeCtx(registryOf(MODEL_A, SONNET_MODEL)));
		expect(harness.models).toEqual([MODEL_A, SONNET_MODEL]);
		expect(result.content).toHaveLength(1);
		expect(textOf(result)).toMatch(
			/^answer from anthropic\s+\[Agent tool: model fallback — prov-a\/model-a failed: 429 usage limit reached; ran on anthropic\/claude-sonnet-4-5\]$/,
		);
		expect(log).toHaveBeenCalledWith(
			"warn",
			'Agent tool: "taskflow:project-router" failed on prov-a/model-a before any tool call (429 usage limit reached) — trying anthropic/claude-sonnet-4-5',
		);
	});

	it("marks the child session of every attempt as an Agent tool child before the attempt's session is created", async () => {
		harness.behaviors["prov-a"] = errorBeforeTools("429 usage limit reached");
		harness.behaviors.anthropic = answers("answer from anthropic");
		const { tool } = captureAgentTool({ agentModel: () => SPEC_A });
		await callAgent(tool, fakeCtx(registryOf(MODEL_A, SONNET_MODEL)));
		expect(harness.models).toEqual([MODEL_A, SONNET_MODEL]);
		expect(harness.customEntries.filter((entry) => entry.customType === "taskflow-agent")).toEqual([
			{
				session: "child-session-1",
				customType: "taskflow-agent",
				data: { name: "project-router" },
				sessionsCreatedBefore: 0,
			},
			{
				session: "child-session-2",
				customType: "taskflow-agent",
				data: { name: "project-router" },
				sessionsCreatedBefore: 1,
			},
		]);
	});

	it("runs the next candidate when the prompt throws before the request is sent", async () => {
		harness.behaviors["prov-a"] = { error: new Error("No API key found for prov-a") };
		harness.behaviors.anthropic = answers("answer from anthropic");
		const { tool } = captureAgentTool({ agentModel: () => SPEC_A });
		const result = await callAgent(tool, fakeCtx(registryOf(MODEL_A, SONNET_MODEL)));
		expect(harness.models).toEqual([MODEL_A, SONNET_MODEL]);
		expect(textOf(result)).toMatch(
			/^answer from anthropic\s+\[Agent tool: model fallback — prov-a\/model-a failed: No API key found for prov-a; ran on anthropic\/claude-sonnet-4-5\]$/,
		);
	});

	it("skips later candidates that run on the provider which just failed", async () => {
		harness.behaviors.shared = errorBeforeTools("quota exhausted");
		harness.behaviors.parent = answers("answer from parent");
		const { tool } = captureAgentTool({ agentModel: () => SPEC_A_ON_SHARED });
		const result = await callAgent(tool, fakeCtx(registryOf(SHARED_A, SHARED_SONNET)));
		expect(harness.models).toEqual([SHARED_A, PARENT_MODEL]);
		expect(textOf(result)).toContain("ran on parent/parent-model");
	});

	it("does not move on and reports the error when the child fails after running a tool", async () => {
		harness.behaviors["prov-a"] = toolRunThenError("stream cut after tool");
		harness.behaviors.anthropic = answers("answer from anthropic");
		const { tool } = captureAgentTool({ agentModel: () => SPEC_A });
		const outcome = await settle(callAgent(tool, fakeCtx(registryOf(MODEL_A, SONNET_MODEL))));
		expect(outcome, "the call must fail with the child's errorMessage instead of returning the partial text").toContain(
			"stream cut after tool",
		);
		expect(harness.sessionRequests, "a child that already ran a tool is not run again").toBe(1);
	});

	it("moves on when the child stops with partial text and ran no tool", async () => {
		harness.behaviors["prov-a"] = {
			messages: [{ role: "assistant", content: [{ type: "text", text: "half a sent" }], stopReason: "error", errorMessage: "overloaded" }],
		};
		harness.behaviors.anthropic = answers("answer from anthropic");
		const { tool } = captureAgentTool({ agentModel: () => SPEC_A });
		const result = await callAgent(tool, fakeCtx(registryOf(MODEL_A, SONNET_MODEL)));
		expect(harness.models).toEqual([MODEL_A, SONNET_MODEL]);
		expect(textOf(result)).toMatch(/^answer from anthropic\s/);
		expect(textOf(result)).not.toContain("half a sent");
	});

	it("lists every candidate's outcome and the reason for each skip when all candidates fail", async () => {
		harness.behaviors.shared = errorBeforeTools("e-one");
		harness.behaviors.parent = errorBeforeTools("e-three");
		const { tool } = captureAgentTool({ agentModel: () => SPEC_A_ON_SHARED });
		const outcome = await settle(callAgent(tool, fakeCtx(registryOf(SHARED_A, SHARED_SONNET))));
		expect(outcome).toMatch(
			/failed on all candidates: shared\/model-a: e-one.*shared\/claude-sonnet-4-5.*\(skipped: same provider\).*parent\/parent-model: e-three/s,
		);
		expect(harness.sessionRequests).toBe(2);
	});

	it("does not move on when the abort signal is already set as the child fails", async () => {
		const controller = new AbortController();
		harness.behaviors["prov-a"] = { ...errorBeforeTools("stream error during abort"), onPrompt: () => controller.abort() };
		harness.behaviors.anthropic = answers("answer from anthropic");
		const { tool } = captureAgentTool({ agentModel: () => SPEC_A });
		const outcome = await settle(callAgent(tool, fakeCtx(registryOf(MODEL_A, SONNET_MODEL)), controller.signal));
		expect(outcome, "the call ends with the child's error").toContain("stream error during abort");
		expect(harness.sessionRequests).toBe(1);
	});

	it("ends the call as aborted when the abort lands between two attempts", async () => {
		const controller = new AbortController();
		harness.behaviors["prov-a"] = errorBeforeTools("429 usage limit reached");
		harness.behaviors.anthropic = answers("answer from anthropic");
		harness.onTerminate = () => controller.abort();
		const { tool } = captureAgentTool({ agentModel: () => SPEC_A });
		const outcome = await settle(callAgent(tool, fakeCtx(registryOf(MODEL_A, SONNET_MODEL)), controller.signal));
		expect(outcome).toContain("aborted");
		expect(harness.sessionRequests, "no further child session starts after the abort").toBe(1);
	});

	it("registers one abort listener for the call and aims it at the attempt that is running", async () => {
		const controller = new AbortController();
		const added = vi.spyOn(controller.signal, "addEventListener");
		const removed = vi.spyOn(controller.signal, "removeEventListener");
		harness.behaviors["prov-a"] = errorBeforeTools("429 usage limit reached");
		harness.behaviors.anthropic = { ...answers("answer from anthropic"), onPrompt: () => controller.abort() };
		const { tool } = captureAgentTool({ agentModel: () => SPEC_A });
		await settle(callAgent(tool, fakeCtx(registryOf(MODEL_A, SONNET_MODEL)), controller.signal));
		expect(harness.aborts, "abort reaches only the second attempt's session").toEqual([2]);
		expect(added.mock.calls.filter(([type]) => type === "abort")).toHaveLength(1);
		expect(removed.mock.calls.filter(([type]) => type === "abort")).toHaveLength(1);
	});

	it("falls back from a declared virtual model on the provider it was replaced with", async () => {
		const log = vi.fn();
		const registry = registryOf(VIRTUAL_MODEL, PHYSICAL_MODEL, PHYS_SONNET);
		const branch = [{ type: "message", message: { role: "assistant", provider: "phys", model: "physical-model", api: "faux", stopReason: "stop" } }];
		harness.behaviors.phys = errorBeforeTools("physical provider down");
		harness.behaviors.parent = answers("answer from parent");
		const { tool } = captureAgentTool({ log, agentModel: () => ({ provider: "vm", model: "router" }) });
		const result = await callAgent(tool, fakeCtx(registry, PARENT_MODEL, branch));
		expect(harness.models).toEqual([PHYSICAL_MODEL, PARENT_MODEL]);
		expect(log).toHaveBeenCalledWith(
			"warn",
			'Agent tool: "taskflow:project-router" failed on phys/physical-model before any tool call (physical provider down) — trying parent/parent-model',
		);
		expect(textOf(result)).toContain("ran on parent/parent-model");
	});

	it("returns the first candidate's output unchanged and says nothing about fallback when it succeeds", async () => {
		const log = vi.fn();
		harness.behaviors["prov-a"] = answers("answer from prov-a");
		const { tool } = captureAgentTool({ log, agentModel: () => SPEC_A });
		const result = await callAgent(tool, fakeCtx(registryOf(MODEL_A, SONNET_MODEL)));
		expect(result.content).toEqual([{ type: "text", text: "answer from prov-a" }]);
		expect(harness.models).toEqual([MODEL_A]);
		expect(log).not.toHaveBeenCalledWith("warn", expect.stringContaining("failed on"));
		expect(log).not.toHaveBeenCalledWith("warn", expect.stringContaining("model fallback"));
	});
});

describe("Agent tool services lease across attempts", () => {
	it("shares one leased bundle across attempts, ends each child before the next starts, and releases once", async () => {
		harness.behaviors["prov-a"] = errorBeforeTools("429 usage limit reached");
		harness.behaviors.anthropic = errorBeforeTools("overloaded");
		harness.behaviors.parent = answers("answer from parent");
		const { tool } = captureAgentTool({ agentModel: () => SPEC_A });
		await settle(callAgent(tool, fakeCtx(registryOf(MODEL_A, SONNET_MODEL)), new AbortController().signal));
		expect(harness.leaseFlags).toEqual([true]);
		expect(harness.timeline).toEqual([
			"services",
			"create:prov-a",
			"terminate",
			"create:anthropic",
			"terminate",
			"create:parent",
			"terminate",
			"release",
		]);
	});

	it("releases once after terminating every child when all attempts fail", async () => {
		harness.behaviors["prov-a"] = errorBeforeTools("429 usage limit reached");
		harness.behaviors.anthropic = errorBeforeTools("overloaded");
		harness.behaviors.parent = errorBeforeTools("unreachable");
		const { tool } = captureAgentTool({ agentModel: () => SPEC_A });
		await settle(callAgent(tool, fakeCtx(registryOf(MODEL_A, SONNET_MODEL)), new AbortController().signal));
		expect(harness.events).toEqual(["terminate", "terminate", "terminate", "release"]);
	});
});

describe("Agent tool provider cooldown across calls", () => {
	it("skips a provider that failed before any tool call until the cooldown has passed", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(START_TIME);
		harness.behaviors["prov-a"] = errorBeforeTools("429 usage limit reached");
		harness.behaviors.anthropic = answers("answer from anthropic");
		const { tool } = captureAgentTool({ agentModel: () => SPEC_A });
		const ctx = fakeCtx(registryOf(MODEL_A, SONNET_MODEL));
		await settle(callAgent(tool, ctx));
		const afterFirst = harness.models.length;
		vi.setSystemTime(START_TIME + COOLDOWN_MS - 1);
		const second = await callAgent(tool, ctx);
		expect(harness.models.slice(afterFirst)).toEqual([SONNET_MODEL]);
		expect(textOf(second)).toMatch(
			/^answer from anthropic\s+\[Agent tool: model fallback — prov-a\/model-a on cooldown until \d{2}:\d{2}; ran on anthropic\/claude-sonnet-4-5\]$/,
		);
		const afterSecond = harness.models.length;
		vi.setSystemTime(START_TIME + COOLDOWN_MS);
		await callAgent(tool, ctx);
		expect(harness.models.slice(afterSecond)).toEqual([MODEL_A, SONNET_MODEL]);
	});

	it("tries only the last candidate when every candidate is on cooldown", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(START_TIME);
		harness.behaviors["prov-a"] = errorBeforeTools("e-one");
		harness.behaviors.anthropic = errorBeforeTools("e-two");
		harness.behaviors.parent = errorBeforeTools("e-three");
		const { tool } = captureAgentTool({ agentModel: () => SPEC_A });
		const ctx = fakeCtx(registryOf(MODEL_A, SONNET_MODEL));
		await settle(callAgent(tool, ctx));
		const afterFirst = harness.models.length;
		harness.behaviors.parent = answers("answer from parent");
		const second = await callAgent(tool, ctx);
		expect(harness.models.slice(afterFirst)).toEqual([PARENT_MODEL]);
		expect(textOf(second)).toMatch(/^answer from parent/);
	});

	it("records no cooldown for a failure after a tool ran", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(START_TIME);
		harness.behaviors["prov-a"] = toolRunThenError("stream cut after tool");
		harness.behaviors.anthropic = answers("answer from anthropic");
		const { tool } = captureAgentTool({ agentModel: () => SPEC_A });
		const ctx = fakeCtx(registryOf(MODEL_A, SONNET_MODEL));
		await settle(callAgent(tool, ctx));
		harness.behaviors["prov-a"] = errorBeforeTools("429 usage limit reached");
		const afterFirst = harness.models.length;
		await settle(callAgent(tool, ctx));
		expect(harness.models.slice(afterFirst), "the second call still starts on the first provider").toEqual([MODEL_A, SONNET_MODEL]);
		const afterSecond = harness.models.length;
		await settle(callAgent(tool, ctx));
		expect(harness.models.slice(afterSecond), "only the pre-tool failure put the provider on cooldown").toEqual([SONNET_MODEL]);
	});

	it("records no cooldown for a failure while the call is aborted", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(START_TIME);
		const controller = new AbortController();
		harness.behaviors["prov-a"] = { ...errorBeforeTools("stream error during abort"), onPrompt: () => controller.abort() };
		harness.behaviors.anthropic = answers("answer from anthropic");
		const { tool } = captureAgentTool({ agentModel: () => SPEC_A });
		const ctx = fakeCtx(registryOf(MODEL_A, SONNET_MODEL));
		await settle(callAgent(tool, ctx, controller.signal));
		harness.behaviors["prov-a"] = errorBeforeTools("429 usage limit reached");
		const afterFirst = harness.models.length;
		await settle(callAgent(tool, ctx));
		expect(harness.models.slice(afterFirst), "the second call still starts on the first provider").toEqual([MODEL_A, SONNET_MODEL]);
		const afterSecond = harness.models.length;
		await settle(callAgent(tool, ctx));
		expect(harness.models.slice(afterSecond), "only the pre-tool failure put the provider on cooldown").toEqual([SONNET_MODEL]);
	});

	it("records no cooldown for a child that stopped as aborted", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(START_TIME);
		harness.behaviors["prov-a"] = { messages: [{ role: "assistant", content: [], stopReason: "aborted" }] };
		harness.behaviors.anthropic = answers("answer from anthropic");
		const { tool } = captureAgentTool({ agentModel: () => SPEC_A });
		const ctx = fakeCtx(registryOf(MODEL_A, SONNET_MODEL));
		await settle(callAgent(tool, ctx));
		expect(harness.sessionRequests, "a child that stopped as aborted does not move on").toBe(1);
		harness.behaviors["prov-a"] = errorBeforeTools("429 usage limit reached");
		const afterFirst = harness.models.length;
		await settle(callAgent(tool, ctx));
		expect(harness.models.slice(afterFirst), "the second call still starts on the first provider").toEqual([MODEL_A, SONNET_MODEL]);
		const afterSecond = harness.models.length;
		await settle(callAgent(tool, ctx));
		expect(harness.models.slice(afterSecond), "only the pre-tool failure put the provider on cooldown").toEqual([SONNET_MODEL]);
	});

	it("forgets every cooldown on session_start", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(START_TIME);
		harness.behaviors["prov-a"] = errorBeforeTools("429 usage limit reached");
		harness.behaviors.anthropic = answers("answer from anthropic");
		const { tool, handlers } = captureAgentTool({ agentModel: () => SPEC_A });
		const ctx = fakeCtx(registryOf(MODEL_A, SONNET_MODEL));
		await settle(callAgent(tool, ctx));
		const afterFirst = harness.models.length;
		await settle(callAgent(tool, ctx));
		expect(harness.models.slice(afterFirst), "the cooldown is active before session_start").toEqual([SONNET_MODEL]);
		await handlers.get("session_start")?.({ type: "session_start" }, {});
		const afterSecond = harness.models.length;
		await settle(callAgent(tool, ctx));
		expect(harness.models.slice(afterSecond), "the first provider is tried again after session_start").toEqual([MODEL_A, SONNET_MODEL]);
	});
});

describe("Agent tool judging the outcome of a child", () => {
	it("returns success for a pi auto-retry that ends in a stop and records no cooldown", async () => {
		harness.behaviors["prov-a"] = {
			messages: [
				{ role: "assistant", content: [], stopReason: "error", errorMessage: "429" },
				{ role: "assistant", content: [], stopReason: "error", errorMessage: "429" },
				{ role: "assistant", content: [{ type: "text", text: "answer after retries" }], stopReason: "stop" },
			],
		};
		const { tool } = captureAgentTool({ agentModel: () => SPEC_A });
		const ctx = fakeCtx(registryOf(MODEL_A, SONNET_MODEL));
		expect(textOf(await callAgent(tool, ctx))).toBe("answer after retries");
		await callAgent(tool, ctx);
		expect(harness.models, "the first provider is not on cooldown after retries that ended in success").toEqual([
			MODEL_A,
			MODEL_A,
		]);
	});

	it("does not move on when a tool call has no result yet and the child ends in error, and names the provider", async () => {
		harness.behaviors["prov-a"] = {
			messages: [
				{ role: "assistant", content: [{ type: "toolCall", id: "tool-1", name: "Write", arguments: {} }], stopReason: "error", errorMessage: "cut at tool call" },
			],
		};
		harness.behaviors.anthropic = answers("answer from anthropic");
		const { tool } = captureAgentTool({ agentModel: () => SPEC_A });
		const outcome = await settle(callAgent(tool, fakeCtx(registryOf(MODEL_A, SONNET_MODEL))));
		expect(outcome).toContain("failed on prov-a/model-a: cut at tool call");
		expect(harness.sessionRequests, "a started tool call counts as a tool that ran").toBe(1);
	});

	it("rethrows a prompt exception raised after a tool ran, without moving on or recording a cooldown", async () => {
		harness.behaviors["prov-a"] = { ...toolRunThenError("unused"), error: new Error("late throw") };
		const { tool } = captureAgentTool({ agentModel: () => SPEC_A });
		const ctx = fakeCtx(registryOf(MODEL_A, SONNET_MODEL));
		expect(await settle(callAgent(tool, ctx))).toBe("late throw");
		expect(harness.sessionRequests, "a child that already ran a tool is not run again").toBe(1);
		harness.behaviors["prov-a"] = answers("answer from prov-a");
		await callAgent(tool, ctx);
		expect(harness.models, "only a failure before any tool call puts the provider on cooldown").toEqual([MODEL_A, MODEL_A]);
	});

	it("records no cooldown when the prompt throws while the call is aborted", async () => {
		const controller = new AbortController();
		harness.behaviors["prov-a"] = { error: new Error("boom"), onPrompt: () => controller.abort() };
		const { tool } = captureAgentTool({ agentModel: () => SPEC_A });
		const ctx = fakeCtx(registryOf(MODEL_A, SONNET_MODEL));
		expect(await settle(callAgent(tool, ctx, controller.signal))).toBe("boom");
		harness.behaviors["prov-a"] = answers("answer from prov-a");
		await callAgent(tool, ctx);
		expect(harness.models, "an aborted call does not put the provider on cooldown").toEqual([MODEL_A, MODEL_A]);
	});

	it("cuts a long error to 300 characters in the warning and 120 in the notice line", async () => {
		const log = vi.fn();
		harness.behaviors["prov-a"] = errorBeforeTools("e".repeat(400));
		harness.behaviors.anthropic = answers("answer from anthropic");
		const { tool } = captureAgentTool({ log, agentModel: () => SPEC_A });
		const text = textOf(await callAgent(tool, fakeCtx(registryOf(MODEL_A, SONNET_MODEL))));
		expect(text).toContain(`failed: ${"e".repeat(120)};`);
		expect(text).not.toContain("e".repeat(121));
		expect(log).toHaveBeenCalledWith("warn", expect.stringContaining(`(${"e".repeat(300)})`));
		expect(log).not.toHaveBeenCalledWith("warn", expect.stringContaining("e".repeat(301)));
	});

	it("cuts a long error to 300 characters when a tool already ran and the call fails", async () => {
		harness.behaviors["prov-a"] = toolRunThenError("e".repeat(400));
		const { tool } = captureAgentTool({ agentModel: () => SPEC_A });
		const outcome = await settle(callAgent(tool, fakeCtx(registryOf(MODEL_A, SONNET_MODEL))));
		expect(outcome).toContain(`failed on prov-a/model-a: ${"e".repeat(300)}`);
		expect(outcome).not.toContain("e".repeat(301));
	});
});

describe("Agent tool output cut at the length limit", () => {
	const cutByLength = (text: string): AttemptBehavior => ({
		messages: [{ role: "assistant", content: [{ type: "text", text }], stopReason: "length" }],
	});

	it("returns the cut text with a truncation notice and a warning, without moving on or recording a cooldown", async () => {
		const log = vi.fn();
		harness.behaviors["prov-a"] = cutByLength("---PROJECT-ROUTING-RESULT---\ncut");
		harness.behaviors.anthropic = answers("answer from anthropic");
		const { tool } = captureAgentTool({ log, agentModel: () => SPEC_A });
		const ctx = fakeCtx(registryOf(MODEL_A, SONNET_MODEL));
		const result = await callAgent(tool, ctx);
		expect(textOf(result)).toBe(
			"---PROJECT-ROUTING-RESULT---\ncut\n[Agent tool: output truncated — prov-a/model-a stopped at the output length limit]",
		);
		expect(log).toHaveBeenCalledWith(
			"warn",
			'Agent tool: "taskflow:project-router" output from prov-a/model-a was cut at the output length limit',
		);
		expect(harness.sessionRequests, "a cut output is not run again on another candidate").toBe(1);
		harness.behaviors["prov-a"] = answers("answer from prov-a");
		await callAgent(tool, ctx);
		expect(harness.models, "a cut output does not put the provider on cooldown").toEqual([MODEL_A, MODEL_A]);
	});

	it("adds the truncation notice after the fallback notice when both apply", async () => {
		harness.behaviors["prov-a"] = errorBeforeTools("429 usage limit reached");
		harness.behaviors.anthropic = cutByLength("cut text");
		const { tool } = captureAgentTool({ agentModel: () => SPEC_A });
		const result = await callAgent(tool, fakeCtx(registryOf(MODEL_A, SONNET_MODEL)));
		expect(textOf(result)).toBe(
			"cut text\n[Agent tool: model fallback — prov-a/model-a failed: 429 usage limit reached; ran on anthropic/claude-sonnet-4-5]" +
				"\n[Agent tool: output truncated — anthropic/claude-sonnet-4-5 stopped at the output length limit]",
		);
	});

	it("still reports no text output when the cut message has no text, without moving on", async () => {
		harness.behaviors["prov-a"] = {
			messages: [{ role: "assistant", content: [{ type: "thinking", thinking: "..." }], stopReason: "length" }],
		};
		harness.behaviors.anthropic = answers("answer from anthropic");
		const { tool } = captureAgentTool({ agentModel: () => SPEC_A });
		const outcome = await settle(callAgent(tool, fakeCtx(registryOf(MODEL_A, SONNET_MODEL))));
		expect(outcome).toContain("returned no text output");
		expect(harness.sessionRequests).toBe(1);
	});
});

describe("Agent tool last resort for a candidate skipped on cooldown", () => {
	async function cooledFirstProvider() {
		harness.behaviors["prov-a"] = errorBeforeTools("e-one");
		harness.behaviors.anthropic = answers("answer from anthropic");
		const log = vi.fn();
		const { tool } = captureAgentTool({ log, agentModel: () => SPEC_A });
		const ctx = fakeCtx(registryOf(MODEL_A, SONNET_MODEL));
		await callAgent(tool, ctx);
		harness.models.length = 0;
		harness.sessionRequests = 0;
		log.mockClear();
		return { tool, ctx, log };
	}

	it("runs the skipped candidate once when every other candidate failed, and says so in the notice", async () => {
		const { tool, ctx, log } = await cooledFirstProvider();
		harness.behaviors.anthropic = errorBeforeTools("e-two");
		harness.behaviors.parent = errorBeforeTools("e-three");
		harness.behaviors["prov-a"] = answers("answer from prov-a");
		const result = await callAgent(tool, ctx);
		expect(harness.models, "the cooled candidate runs last, after the others").toEqual([SONNET_MODEL, PARENT_MODEL, MODEL_A]);
		expect(textOf(result)).toBe(
			"answer from prov-a\n[Agent tool: model fallback — anthropic/claude-sonnet-4-5 failed: e-two; parent/parent-model failed: e-three; ran on prov-a/model-a]",
		);
		expect(log).toHaveBeenCalledWith(
			"warn",
			'Agent tool: "taskflow:project-router" failed on parent/parent-model before any tool call (e-three) — trying prov-a/model-a',
		);
	});

	it("tries the skipped candidate only once and lists its failure when it fails as well", async () => {
		const { tool, ctx } = await cooledFirstProvider();
		harness.behaviors.anthropic = errorBeforeTools("e-two");
		harness.behaviors.parent = errorBeforeTools("e-three");
		harness.behaviors["prov-a"] = errorBeforeTools("e-four");
		const outcome = await settle(callAgent(tool, ctx));
		expect(outcome).toMatch(
			/failed on all candidates: prov-a\/model-a: e-four; anthropic\/claude-sonnet-4-5: e-two; parent\/parent-model: e-three$/,
		);
		expect(harness.sessionRequests, "each candidate runs once in the call").toBe(3);
	});

	it("runs the last of several skipped candidates", async () => {
		harness.behaviors["prov-a"] = errorBeforeTools("e-one");
		harness.behaviors.anthropic = errorBeforeTools("e-two");
		harness.behaviors.parent = answers("answer from parent");
		const { tool } = captureAgentTool({ agentModel: () => SPEC_A });
		const ctx = fakeCtx(registryOf(MODEL_A, SONNET_MODEL));
		await callAgent(tool, ctx);
		harness.models.length = 0;
		harness.behaviors.parent = errorBeforeTools("e-three");
		harness.behaviors.anthropic = answers("answer from anthropic");
		const result = await callAgent(tool, ctx);
		expect(harness.models, "the later of the two cooled candidates runs, not the earlier").toEqual([PARENT_MODEL, SONNET_MODEL]);
		expect(textOf(result)).toMatch(/^answer from anthropic\s/);
	});

	it("does not run a skipped candidate on the provider that just failed in the call", async () => {
		harness.behaviors.shared = errorBeforeTools("quota exhausted");
		const { tool } = captureAgentTool({ agentModel: () => SPEC_A_ON_SHARED });
		const ctx = fakeCtx(registryOf(SHARED_A, SHARED_SONNET), SHARED_SONNET);
		await settle(callAgent(tool, ctx));
		harness.sessionRequests = 0;
		const outcome = await settle(callAgent(tool, ctx));
		expect(outcome).toContain("failed on all candidates");
		expect(harness.sessionRequests, "only the last candidate runs; the other one is on the failed provider").toBe(1);
	});
});

const DEADLINE_ENV = "TASKFLOW_AGENT_TOOL_TIMEOUT_MS";

function track(running: Promise<unknown>): { done: boolean } {
	const state = { done: false };
	void settle(running).then(() => {
		state.done = true;
	});
	return state;
}

async function flush(): Promise<void> {
	await vi.advanceTimersByTimeAsync(0);
}

describe("Agent tool deadline for the whole call", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		delete process.env[DEADLINE_ENV];
	});

	afterEach(() => {
		delete process.env[DEADLINE_ENV];
	});

	it("returns the result of a child that finishes within the deadline", async () => {
		harness.behaviors.parent = { ...answers("in time"), delayMs: 400 };
		const { tool } = captureAgentTool({ agentToolTimeoutMs: () => 1000 });
		const running = callAgent(tool, fakeCtx());
		await vi.advanceTimersByTimeAsync(400);
		const result = await running;
		expect(textOf(result)).toBe("in time");
		expect(harness.aborts).toEqual([]);
	});

	it("stops a child that runs past the deadline and throws the failure of all candidates", async () => {
		harness.behaviors.parent = { hang: "until-abort" };
		const { tool } = captureAgentTool({ agentToolTimeoutMs: () => 1000 });
		const running = settle(callAgent(tool, fakeCtx()));
		const state = track(running);
		await vi.advanceTimersByTimeAsync(999);
		await flush();
		expect(state.done, "still running one millisecond before the deadline").toBe(false);
		expect(harness.aborts).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);
		const outcome = await running;
		expect(outcome).toContain('Agent tool: "taskflow:project-router" failed on all candidates:');
		expect(outcome).toContain("parent/parent-model: stopped at the call deadline");
		expect(outcome).toContain("1s deadline");
		expect(harness.aborts, "the running child was stopped").toEqual([1]);
	});

	it("tries no further candidate once the deadline has passed", async () => {
		harness.behaviors["prov-a"] = { hang: "until-abort" };
		harness.behaviors.anthropic = answers("answer from anthropic");
		harness.behaviors.parent = answers("answer from parent");
		const { tool } = captureAgentTool({ agentModel: () => SPEC_A, agentToolTimeoutMs: () => 1000 });
		const running = settle(callAgent(tool, fakeCtx(registryOf(MODEL_A, SONNET_MODEL))));
		await vi.advanceTimersByTimeAsync(1000);
		const outcome = await running;
		expect(outcome).toContain("prov-a/model-a: stopped at the call deadline");
		expect(outcome).toContain("anthropic/claude-sonnet-4-5 (skipped: not tried)");
		expect(outcome).toContain("parent/parent-model (skipped: not tried)");
		expect(harness.sessionRequests).toBe(1);
		expect(harness.prompts).toHaveLength(1);
	});

	it("moves on to the next candidate when the first one fails within the deadline", async () => {
		harness.behaviors["prov-a"] = { ...errorBeforeTools("429 usage limit reached"), delayMs: 300 };
		harness.behaviors.anthropic = answers("answer from anthropic");
		const { tool } = captureAgentTool({ agentModel: () => SPEC_A, agentToolTimeoutMs: () => 1000 });
		const running = callAgent(tool, fakeCtx(registryOf(MODEL_A, SONNET_MODEL)));
		await vi.advanceTimersByTimeAsync(300);
		const result = await running;
		expect(textOf(result)).toMatch(/^answer from anthropic\s+\[Agent tool: model fallback/);
		expect(harness.sessionRequests).toBe(2);
	});

	it("counts the time of earlier candidates against the same deadline", async () => {
		harness.behaviors["prov-a"] = { ...errorBeforeTools("429 usage limit reached"), delayMs: 600 };
		harness.behaviors.anthropic = { hang: "until-abort" };
		harness.behaviors.parent = answers("answer from parent");
		const { tool } = captureAgentTool({ agentModel: () => SPEC_A, agentToolTimeoutMs: () => 1000 });
		const running = settle(callAgent(tool, fakeCtx(registryOf(MODEL_A, SONNET_MODEL))));
		const state = track(running);
		await vi.advanceTimersByTimeAsync(999);
		await flush();
		expect(state.done, "the second candidate has had 399 ms, not a deadline of its own").toBe(false);
		expect(harness.sessionRequests).toBe(2);
		await vi.advanceTimersByTimeAsync(1);
		const outcome = await running;
		expect(outcome).toContain("prov-a/model-a: 429 usage limit reached");
		expect(outcome).toContain("anthropic/claude-sonnet-4-5: stopped at the call deadline");
		expect(outcome).toContain("parent/parent-model (skipped: not tried)");
		expect(harness.sessionRequests, "the third candidate never starts").toBe(2);
	});

	it("tries no further candidate when the deadline passes between two attempts", async () => {
		const ending = gate();
		harness.terminate = async () => {
			harness.events.push("terminate");
			await ending.promise;
		};
		harness.behaviors["prov-a"] = { ...errorBeforeTools("429 usage limit reached"), delayMs: 300 };
		harness.behaviors.anthropic = answers("answer from anthropic");
		harness.behaviors.parent = answers("answer from parent");
		const { tool } = captureAgentTool({ agentModel: () => SPEC_A, agentToolTimeoutMs: () => 1000 });
		const running = settle(callAgent(tool, fakeCtx(registryOf(MODEL_A, SONNET_MODEL))));
		await vi.advanceTimersByTimeAsync(300);
		await flush();
		expect(harness.sessionRequests, "the first child failed and is still being ended").toBe(1);
		await vi.advanceTimersByTimeAsync(700);
		ending.open();
		const outcome = await running;
		expect(outcome).toContain('Agent tool: "taskflow:project-router" failed on all candidates:');
		expect(outcome).toContain("prov-a/model-a: 429 usage limit reached");
		expect(outcome).toContain("anthropic/claude-sonnet-4-5 (skipped: not tried)");
		expect(outcome).toContain("parent/parent-model (skipped: not tried)");
		expect(outcome).toContain("1s deadline");
		expect(harness.sessionRequests, "no later candidate starts").toBe(1);
		expect(harness.prompts).toHaveLength(1);
	});

	it("records no provider cooldown for the candidate stopped at the deadline", async () => {
		harness.behaviors["prov-a"] = { hang: "until-abort" };
		const { tool } = captureAgentTool({ agentModel: () => SPEC_A, agentToolTimeoutMs: () => 1000 });
		const ctx = fakeCtx(registryOf(MODEL_A, SONNET_MODEL));
		const first = settle(callAgent(tool, ctx));
		await vi.advanceTimersByTimeAsync(1000);
		await first;
		harness.models.length = 0;
		harness.behaviors["prov-a"] = answers("answer from prov-a");
		const result = await callAgent(tool, ctx);
		expect(harness.models, "the provider is tried again by the next call").toEqual([MODEL_A]);
		expect(textOf(result)).toBe("answer from prov-a");
	});

	it("uses 600 seconds when nothing overrides the deadline", async () => {
		harness.behaviors.parent = { hang: "until-abort" };
		const { tool } = captureAgentTool();
		const running = settle(callAgent(tool, fakeCtx()));
		const state = track(running);
		await vi.advanceTimersByTimeAsync(599_999);
		await flush();
		expect(state.done).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(await running).toContain("600s deadline");
	});

	it("cuts a deadline above 600 seconds to 600 seconds", async () => {
		harness.behaviors.parent = { hang: "until-abort" };
		const { tool } = captureAgentTool({ agentToolTimeoutMs: () => 9_999_999 });
		const running = settle(callAgent(tool, fakeCtx()));
		const state = track(running);
		await vi.advanceTimersByTimeAsync(599_999);
		await flush();
		expect(state.done).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(await running).toContain("600s deadline");
	});

	it("keeps a deadline below 600 seconds as it is", async () => {
		harness.behaviors.parent = { hang: "until-abort" };
		const { tool } = captureAgentTool({ agentToolTimeoutMs: () => 120_000 });
		const running = settle(callAgent(tool, fakeCtx()));
		const state = track(running);
		await vi.advanceTimersByTimeAsync(119_999);
		await flush();
		expect(state.done).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(await running).toContain("120s deadline");
	});

	it("ignores a deadline in the process environment", async () => {
		process.env[DEADLINE_ENV] = "2000";
		harness.behaviors.parent = { hang: "until-abort" };
		const { tool } = captureAgentTool();
		const running = settle(callAgent(tool, fakeCtx()));
		const state = track(running);
		await vi.advanceTimersByTimeAsync(2000);
		await flush();
		expect(state.done).toBe(false);
		await vi.advanceTimersByTimeAsync(598_000);
		expect(await running).toContain("600s deadline");
	});

	it("reads the deadline from agentToolTimeoutMs at each call", async () => {
		let deadlineMs = 1000;
		harness.behaviors.parent = { hang: "until-abort" };
		const { tool } = captureAgentTool({ agentToolTimeoutMs: () => deadlineMs });
		const first = settle(callAgent(tool, fakeCtx()));
		await vi.advanceTimersByTimeAsync(1000);
		expect(await first).toContain("1s deadline");
		deadlineMs = 2000;
		const second = settle(callAgent(tool, fakeCtx()));
		await vi.advanceTimersByTimeAsync(2000);
		expect(await second).toContain("2s deadline");
	});

	it("stops the call when the deadline passes while the child session is being created", async () => {
		const session = gate();
		harness.sessionGate = session.promise;
		const { tool } = captureAgentTool({ agentToolTimeoutMs: () => 1000 });
		const running = settle(callAgent(tool, fakeCtx()));
		await flush();
		expect(harness.sessionRequests).toBe(1);
		await vi.advanceTimersByTimeAsync(1000);
		const outcome = await running;
		expect(outcome).toContain("parent/parent-model: stopped at the call deadline");
		expect(harness.prompts, "the child was never prompted").toEqual([]);
		expect(harness.events, "the bundle stays leased until the late session is ended").toEqual([]);
		session.open();
		await flush();
		expect(harness.events).toEqual(["terminate", "release"]);
	});

	it("stops the call when the deadline passes while the child services are being prepared", async () => {
		const services = gate();
		harness.servicesGate = services.promise;
		const { tool } = captureAgentTool({ agentToolTimeoutMs: () => 1000 });
		const running = settle(callAgent(tool, fakeCtx()));
		await flush();
		expect(harness.caches).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1000);
		const outcome = await running;
		expect(outcome).toContain("failed on all candidates: none started");
		expect(outcome).toContain("1s deadline");
		expect({ requests: harness.sessionRequests, prompts: harness.prompts }).toEqual({ requests: 0, prompts: [] });
		services.open();
		await flush();
		expect(harness.events, "the bundle that landed late is released").toEqual(["release"]);
	});

	it("keeps the bundle leased when the child does not stop within the grace", async () => {
		harness.behaviors.parent = { hang: "forever" };
		const { tool } = captureAgentTool({ agentToolTimeoutMs: () => 1000 });
		const running = settle(callAgent(tool, fakeCtx()));
		await vi.advanceTimersByTimeAsync(1000);
		await vi.advanceTimersByTimeAsync(31_000);
		const outcome = await running;
		expect(outcome).toContain("parent/parent-model: stopped at the call deadline");
		expect(harness.events, "a child that may still run keeps its bundle").not.toContain("release");
	});
});

describe("Agent tool when the parent session shuts down", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	function ctxOfSession(id: string) {
		const ctx = fakeCtx();
		return { ...ctx, sessionManager: { ...ctx.sessionManager, getSessionId: () => id } };
	}

	it("stops the call the parent still has running", async () => {
		harness.behaviors.parent = { hang: "until-abort" };
		const { tool, handlers } = captureAgentTool();
		const running = settle(callAgent(tool, ctxOfSession("parent-a")));
		await flush();
		await handlers.get("session_shutdown")?.({ type: "session_shutdown" }, ctxOfSession("parent-a"));
		const outcome = await running;
		expect(outcome).toContain("was stopped before it finished");
		expect(harness.aborts).toEqual([1]);
	});

	it("retires the services cache and waits for the credential writes of its bundles on quit", async () => {
		const { tool, handlers } = captureAgentTool();
		await callAgent(tool, ctxOfSession("parent-a"));
		const cache = harness.caches.at(-1) as ChildServicesCache;
		expect(cache).toBeInstanceOf(ChildServicesCache);
		const dispose = vi.fn(async () => {});
		cache.set("key", { modelRuntime: { dispose, settleCredentialWrites: vi.fn(async () => {}) } } as never);

		await handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, ctxOfSession("parent-a"));

		expect(dispose).toHaveBeenCalledTimes(1);
		expect(cache.size).toBe(0);
	});

	it("leaves the call of another parent session running", async () => {
		harness.behaviors.parent = { hang: "until-abort" };
		const { tool, handlers } = captureAgentTool();
		const running = settle(callAgent(tool, ctxOfSession("parent-a")));
		const state = track(running);
		await flush();
		await handlers.get("session_shutdown")?.({ type: "session_shutdown" }, ctxOfSession("parent-b"));
		await flush();
		expect(state.done).toBe(false);
		expect(harness.aborts).toEqual([]);
		await handlers.get("session_shutdown")?.({ type: "session_shutdown" }, ctxOfSession("parent-a"));
		await running;
	});
});
