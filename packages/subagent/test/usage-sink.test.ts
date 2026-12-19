import { createChildRunManager } from "@gigamori/pi-child-session-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSubagentTool } from "../src/subagent.js";

interface ChildScript {
	messages: Array<[string, string, number, number]>;
	hang?: boolean;
	throws?: string;
	nested?: string;
}

const state = vi.hoisted(() => ({
	sessions: [] as any[],
	script: ((_task: string) => ({ messages: [] })) as (task: string) => ChildScript,
	promptsEntered: 0,
	nestedResults: [] as any[],
}));

vi.mock("../src/agents.js", () => ({
	discoverAgents: () => ({
		agents: [{ name: "worker", description: "Test worker", systemPrompt: "role", source: "user", filePath: "worker.md" }],
		projectAgentsDir: null,
	}),
}));

vi.mock("@gigamori/pi-child-session-core", async (importOriginal) => {
	const core = await importOriginal<any>();
	return {
		...core,
		getChildServices: async (cache: Map<string, any>, opts: any) => {
			const key = core.buildChildServicesKey(opts.cwd, opts.systemPrompt, opts.extensionIds, opts.projectTrusted, opts.loadSkills);
			if (!cache.has(key)) cache.set(key, { modelRuntime: {} });
			return cache.get(key);
		},
		releaseChildServices: () => {},
	};
});

function assistant(provider: string, model: string, input: number, output: number) {
	return {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: "anthropic-messages",
		provider,
		model,
		usage: {
			input,
			output,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: input + output,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 1,
	};
}

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => ({
	...(await importOriginal<any>()),
	createAgentSessionFromServices: async (args: any) => {
		const listeners = new Set<(event: any) => void>();
		let finish: (() => void) | undefined;
		const session = {
			sessionId: args.sessionManager.getSessionId(),
			sessionFile: args.sessionManager.getSessionFile(),
			sessionManager: args.sessionManager,
			model: args.model,
			thinkingLevel: args.thinkingLevel,
			state: { messages: [] },
			customTools: args.customTools,
			subscribe: (listener: (event: any) => void) => {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
			clearQueue: () => {},
			abortCompaction: () => {},
			abortBranchSummary: () => {},
			abortBash: () => {},
			abort: async () => {
				finish?.();
			},
			steer: vi.fn(async () => {}),
			emit: (event: any) => {
				for (const listener of listeners) listener(event);
			},
			getAllTools: () => [],
			setActiveToolsByName: () => {},
			finish: () => finish?.(),
			prompt: async (text: string) => {
				state.promptsEntered++;
				const script = state.script(text);
				session.emit({ type: "agent_start" });
				for (const [provider, model, input, output] of script.messages) {
					args.sessionManager.appendMessage(assistant(provider, model, input, output));
				}
				if (script.nested !== undefined) {
					const nestedTool = args.customTools.find((tool: any) => tool.name === "subagent");
					state.nestedResults.push(
						await nestedTool.execute("nested-call", { agent: "worker", task: script.nested }, undefined, undefined, ctx),
					);
				}
				if (script.hang) {
					await new Promise<void>((resolve) => {
						finish = resolve;
					});
				}
				if (script.throws !== undefined) throw new Error(script.throws);
				session.emit({ type: "message_end", message: assistant("test", "m", 0, 0) });
			},
		};
		state.sessions.push(session);
		return { session };
	},
}));

const ctx = {
	cwd: process.cwd(),
	isProjectTrusted: () => true,
	sessionManager: { getSessionId: () => "root-run" },
	model: { id: "parent", provider: "test", api: "openai-completions" },
	modelRegistry: {},
	thinkingLevel: "low",
};

function tool(opts: Record<string, unknown> = {}) {
	return createSubagentTool({ contextMode: "none", nested: false, depthLimit: 2, ...opts }, 0, new Map());
}

function run(t: ReturnType<typeof tool>, params: Record<string, unknown>, context: any = ctx, signal?: AbortSignal) {
	return t.execute("call", params as any, signal, undefined, context as any);
}

function text(result: any): string {
	return result.content[0].text;
}

function outcomeOf(result: any) {
	return {
		text: text(result).replace(/^\[subagent\] outcome=\S+ cause=\S+ .*$/m, (line) => line.split(" ").slice(0, 2).join(" ")),
		outcome: result.details?.termination?.outcome,
		cause: result.details?.termination?.cause,
		exitCodes: (result.details?.results ?? []).map((entry: any) => entry.exitCode),
	};
}

type Sink = ReturnType<typeof vi.fn>;

function seen(sink: Sink): Array<[string, number, string, string]> {
	return sink.mock.calls
		.map(([record, target]) => {
			expect(record.kind).toBe("subagent");
			return [`${record.provider}/${record.model}`, record.usage.input, record.note, target.parentKey] as [
				string,
				number,
				string,
				string,
			];
		})
		.sort((a, b) => a[0].localeCompare(b[0]) || a[1] - b[1]);
}

beforeEach(() => {
	state.sessions.length = 0;
	state.promptsEntered = 0;
	state.nestedResults.length = 0;
	state.script = () => ({ messages: [] });
});

afterEach(async () => {
	vi.restoreAllMocks();
	for (const session of state.sessions) session.finish();
	await new Promise<void>((resolve) => setImmediate(resolve));
});

interface ForegroundCase {
	name: string;
	params: Record<string, unknown>;
	script: (task: string) => ChildScript;
	expected: Array<[string, number, string, string]>;
}

const foregroundCases: ForegroundCase[] = [
	{
		name: "single: one call per provider/model, usage of the same model summed",
		params: { agent: "worker", task: "solo", operation: "run" },
		script: () => ({
			messages: [
				["anthropic", "sonnet", 100, 10],
				["openai", "gpt", 200, 20],
				["anthropic", "sonnet", 50, 5],
			],
		}),
		expected: [
			["anthropic/sonnet", 150, "worker", "root-run"],
			["openai/gpt", 200, "worker", "root-run"],
		],
	},
	{
		name: "parallel: each task records its own usage",
		params: {
			operation: "run",
			tasks: [
				{ agent: "worker", task: "left" },
				{ agent: "worker", task: "right" },
			],
		},
		script: (task) => ({ messages: [task.includes("left") ? ["anthropic", "sonnet", 11, 1] : ["openai", "gpt", 22, 2]] }),
		expected: [
			["anthropic/sonnet", 11, "worker", "root-run"],
			["openai/gpt", 22, "worker", "root-run"],
		],
	},
	{
		name: "chain: each step records its own usage",
		params: {
			operation: "run",
			chain: [
				{ agent: "worker", task: "first" },
				{ agent: "worker", task: "second" },
			],
		},
		script: (task) => ({ messages: [task.includes("first") ? ["anthropic", "sonnet", 31, 3] : ["openai", "gpt", 42, 4]] }),
		expected: [
			["anthropic/sonnet", 31, "worker", "root-run"],
			["openai/gpt", 42, "worker", "root-run"],
		],
	},
	{
		name: "a child that fails still records what it consumed",
		params: { agent: "worker", task: "fails", operation: "run" },
		script: () => ({ messages: [["anthropic", "sonnet", 61, 6]], throws: "boom" }),
		expected: [["anthropic/sonnet", 61, "worker", "root-run"]],
	},
];

describe("subagent usageSink: foreground, parallel and chain", () => {
	for (const testCase of foregroundCases) {
		it(`${testCase.name}`, async () => {
			state.script = testCase.script;
			const sink = vi.fn();
			await run(tool({ childRuns: createChildRunManager(), usageSink: sink }), testCase.params);
			expect(seen(sink)).toEqual(testCase.expected);
			expect(sink).toHaveBeenCalledTimes(testCase.expected.length);
		});

		it(`${testCase.name} (control: without a sink the call-count assertion fails)`, async () => {
			state.script = testCase.script;
			const sink = vi.fn();
			await run(tool({ childRuns: createChildRunManager() }), testCase.params);
			expect(sink).toHaveBeenCalledTimes(0);
			expect(() => expect(sink).toHaveBeenCalledTimes(testCase.expected.length)).toThrow();
		});
	}

	it("records nothing for a child that consumed no usage", async () => {
		state.script = () => ({ messages: [["anthropic", "sonnet", 0, 0]] });
		const sink = vi.fn();
		await run(tool({ childRuns: createChildRunManager(), usageSink: sink }), { agent: "worker", task: "idle", operation: "run" });
		expect(sink).not.toHaveBeenCalled();
	});
});

describe("subagent usageSink: stopped runs", () => {
	it("an aborted foreground run records what the child consumed before it stopped, and ends as stopped", async () => {
		state.script = () => ({ messages: [["anthropic", "sonnet", 71, 7]], hang: true });
		const sink = vi.fn();
		const controller = new AbortController();
		const t = tool({ childRuns: createChildRunManager({ stopGraceSeconds: 0.05 }), usageSink: sink });
		const running = run(t, { agent: "worker", task: "long", operation: "run" }, ctx, controller.signal);
		await vi.waitFor(() => expect(state.promptsEntered).toBe(1));
		controller.abort();
		const result = await running;
		expect(result.details?.termination).toMatchObject({ outcome: "stopped", cause: "cancel" });
		expect(seen(sink)).toEqual([["anthropic/sonnet", 71, "worker", "root-run"]]);
	});

	it("an aborted run ends the same with a sink as without one", async () => {
		const outcomes: Array<ReturnType<typeof outcomeOf>> = [];
		for (const withSink of [true, false]) {
			state.sessions.length = 0;
			state.promptsEntered = 0;
			state.script = () => ({ messages: [["anthropic", "sonnet", 71, 7]], hang: true });
			const controller = new AbortController();
			const t = tool({
				childRuns: createChildRunManager({ stopGraceSeconds: 0.05 }),
				...(withSink ? { usageSink: vi.fn() } : {}),
			});
			const running = run(t, { agent: "worker", task: "long", operation: "run" }, ctx, controller.signal);
			await vi.waitFor(() => expect(state.promptsEntered).toBe(1));
			controller.abort();
			outcomes.push(outcomeOf(await running));
		}
		expect(outcomes[0]).toEqual(outcomes[1]);
		expect(outcomes[0]!.outcome).toBe("stopped");
	});

	it("a run that passes its timeout records what the child consumed and ends as stopped", async () => {
		state.script = () => ({ messages: [["openai", "gpt", 81, 8]], hang: true });
		const sink = vi.fn();
		const t = tool({ childRuns: createChildRunManager({ stopGraceSeconds: 0.05 }), usageSink: sink });
		const result = await run(t, { agent: "worker", task: "slow", operation: "run", timeout: 0.05 });
		expect(result.details?.termination).toMatchObject({ outcome: "stopped", cause: "deadline" });
		expect(seen(sink)).toEqual([["openai/gpt", 81, "worker", "root-run"]]);
	});

	it("stopping a started run records what the child consumed", async () => {
		state.script = () => ({ messages: [["openai", "gpt", 91, 9]], hang: true });
		const sink = vi.fn();
		const pi = { sendMessage: vi.fn() };
		const t = tool({ childRuns: createChildRunManager({ stopGraceSeconds: 1 }), resultDelivery: { pi }, usageSink: sink });
		const started = await run(t, { operation: "start", agent: "worker", task: "bg" });
		const runId = started.details?.run?.runId as string;
		await vi.waitFor(() => expect(state.promptsEntered).toBe(1));
		await run(t, { operation: "stop", runId });
		expect(seen(sink)).toEqual([["openai/gpt", 91, "worker", "root-run"]]);
	});
});

describe("subagent usageSink: background", () => {
	const script = (): ChildScript => ({ messages: [["anthropic", "sonnet", 101, 10]], hang: true });

	it("live, collected by wait: records once", async () => {
		state.script = script;
		const sink = vi.fn();
		const pi = { sendMessage: vi.fn() };
		const t = tool({ childRuns: createChildRunManager(), resultDelivery: { pi }, usageSink: sink });
		const started = await run(t, { operation: "start", agent: "worker", task: "bg" });
		const runId = started.details?.run?.runId as string;
		await vi.waitFor(() => expect(state.promptsEntered).toBe(1));
		state.sessions[0].finish();
		const done = await run(t, { operation: "wait", runId, waitSeconds: 5 });
		expect(text(done)).toContain("outcome=completed");
		expect(seen(sink)).toEqual([["anthropic/sonnet", 101, "worker", "root-run"]]);
		expect(sink).toHaveBeenCalledTimes(1);
	});

	it("live, delivered as a follow-up when nobody waits: records once", async () => {
		state.script = script;
		const sink = vi.fn();
		const pi = { sendMessage: vi.fn() };
		const t = tool({ childRuns: createChildRunManager(), resultDelivery: { pi }, usageSink: sink });
		await run(t, { operation: "start", agent: "worker", task: "bg" });
		await vi.waitFor(() => expect(state.promptsEntered).toBe(1));
		state.sessions[0].finish();
		await vi.waitFor(() => expect(pi.sendMessage).toHaveBeenCalledTimes(1));
		expect(seen(sink)).toEqual([["anthropic/sonnet", 101, "worker", "root-run"]]);
	});

	it("live (control: without a sink the call-count assertion fails)", async () => {
		state.script = script;
		const sink = vi.fn();
		const pi = { sendMessage: vi.fn() };
		const t = tool({ childRuns: createChildRunManager(), resultDelivery: { pi } });
		await run(t, { operation: "start", agent: "worker", task: "bg" });
		await vi.waitFor(() => expect(state.promptsEntered).toBe(1));
		state.sessions[0].finish();
		await vi.waitFor(() => expect(pi.sendMessage).toHaveBeenCalledTimes(1));
		expect(() => expect(sink).toHaveBeenCalledTimes(1)).toThrow();
	});

	it("not live (the parent session was replaced): records nothing and the result is still kept", async () => {
		state.script = script;
		const sink = vi.fn();
		const pi = { sendMessage: vi.fn() };
		let id = "root-run";
		const live = { ...ctx, sessionManager: { getSessionId: () => id } };
		const childRuns = createChildRunManager();
		const t = tool({ childRuns, resultDelivery: { pi }, usageSink: sink });
		const started = await run(t, { operation: "start", agent: "worker", task: "bg" }, live);
		const runId = started.details?.run?.runId as string;
		await vi.waitFor(() => expect(state.promptsEntered).toBe(1));
		id = "replaced";
		state.sessions[0].finish();
		await vi.waitFor(() => expect(childRuns.status("root-run", runId)?.delivery).toEqual({ state: "parent_gone" }));
		expect(childRuns.status("root-run", runId)?.result?.output).toContain("ok");
		expect(sink).not.toHaveBeenCalled();
	});

	it("not live when the live check itself throws (a stale context): records nothing", async () => {
		state.script = script;
		const sink = vi.fn();
		const pi = { sendMessage: vi.fn() };
		let stale = false;
		const live = {
			...ctx,
			sessionManager: {
				getSessionId: () => {
					if (stale) throw new Error("stale");
					return "root-run";
				},
			},
		};
		const childRuns = createChildRunManager();
		const t = tool({ childRuns, resultDelivery: { pi }, usageSink: sink });
		const started = await run(t, { operation: "start", agent: "worker", task: "bg" }, live);
		const runId = started.details?.run?.runId as string;
		await vi.waitFor(() => expect(state.promptsEntered).toBe(1));
		stale = true;
		state.sessions[0].finish();
		await vi.waitFor(() => expect(childRuns.status("root-run", runId)?.delivery).toEqual({ state: "parent_gone" }));
		expect(sink).not.toHaveBeenCalled();
	});

	it("a parallel run records the children that end while live and not those that end after the parent was replaced", async () => {
		state.script = (task) => ({
			messages: [task.includes("early") ? ["anthropic", "sonnet", 111, 1] : ["openai", "gpt", 222, 2]],
			hang: true,
		});
		const sink = vi.fn();
		const pi = { sendMessage: vi.fn() };
		let id = "root-run";
		const live = { ...ctx, sessionManager: { getSessionId: () => id } };
		const childRuns = createChildRunManager();
		const t = tool({ childRuns, resultDelivery: { pi }, usageSink: sink });
		const started = await run(
			t,
			{
				operation: "start",
				tasks: [
					{ agent: "worker", task: "early" },
					{ agent: "worker", task: "late" },
				],
			},
			live,
		);
		const runId = started.details?.run?.runId as string;
		await vi.waitFor(() => expect(state.promptsEntered).toBe(2));
		const early = state.sessions.find((session) => session.sessionManager.getEntries().some((e: any) => e.message?.usage?.input === 111));
		const late = state.sessions.find((session) => session !== early);
		early.finish();
		await vi.waitFor(() => expect(sink).toHaveBeenCalledTimes(1));
		id = "replaced";
		late.finish();
		await vi.waitFor(() => expect(childRuns.status("root-run", runId)?.delivery).toEqual({ state: "parent_gone" }));
		expect(seen(sink)).toEqual([["anthropic/sonnet", 111, "worker", "root-run"]]);
	});

	it("without resultDelivery a started run records nothing (control: foreground does)", async () => {
		state.script = script;
		const sink = vi.fn();
		const t = tool({ childRuns: createChildRunManager(), usageSink: sink });
		const started = await run(t, { operation: "start", agent: "worker", task: "bg" });
		const runId = started.details?.run?.runId as string;
		await vi.waitFor(() => expect(state.promptsEntered).toBe(1));
		state.sessions[0].finish();
		const done = await run(t, { operation: "wait", runId, waitSeconds: 5 });
		expect(text(done)).toContain("outcome=completed");
		expect(sink).not.toHaveBeenCalled();

		state.sessions.length = 0;
		state.promptsEntered = 0;
		state.script = () => ({ messages: [["anthropic", "sonnet", 101, 10]] });
		await run(t, { operation: "run", agent: "worker", task: "fg" });
		expect(sink).toHaveBeenCalledTimes(1);
	});
});

describe("subagent usageSink: a failing sink does not change the run", () => {
	const messages: ChildScript["messages"] = [
		["anthropic", "sonnet", 121, 12],
		["openai", "gpt", 131, 13],
	];

	it("foreground: the result equals the result without a sink, the other records are still handed over, and each failure is warned", async () => {
		state.script = () => ({ messages });
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const without = await run(tool({ childRuns: createChildRunManager() }), { agent: "worker", task: "x", operation: "run" });
		const sink = vi.fn(() => {
			throw new Error("sink exploded");
		});
		const withSink = await run(tool({ childRuns: createChildRunManager(), usageSink: sink }), {
			agent: "worker",
			task: "x",
			operation: "run",
		});
		expect(sink).toHaveBeenCalledTimes(2);
		expect(outcomeOf(withSink)).toEqual(outcomeOf(without));
		expect(outcomeOf(withSink).outcome).toBe("completed");
		const warned = warn.mock.calls.map((call) => String(call[0])).filter((line) => line.includes("child usage not recorded"));
		expect(warned).toHaveLength(2);
		expect(warned.every((line) => line.includes("sink exploded"))).toBe(true);
	});

	it("parallel and chain: the results equal those without a sink", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		state.script = () => ({ messages });
		const modes: Array<Record<string, unknown>> = [
			{
				operation: "run",
				tasks: [
					{ agent: "worker", task: "a" },
					{ agent: "worker", task: "b" },
				],
			},
			{
				operation: "run",
				chain: [
					{ agent: "worker", task: "a" },
					{ agent: "worker", task: "b" },
				],
			},
		];
		for (const params of modes) {
			const without = await run(tool({ childRuns: createChildRunManager() }), params);
			const sink = vi.fn(() => {
				throw new Error("sink exploded");
			});
			const withSink = await run(tool({ childRuns: createChildRunManager(), usageSink: sink }), params);
			expect(sink).toHaveBeenCalledTimes(4);
			expect(outcomeOf(withSink)).toEqual(outcomeOf(without));
			expect(outcomeOf(withSink).exitCodes).toEqual([0, 0]);
		}
	});

	it("an aborted run still ends as stopped when the sink throws", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		state.script = () => ({ messages: [["anthropic", "sonnet", 141, 14]], hang: true });
		const sink = vi.fn(() => {
			throw new Error("sink exploded");
		});
		const controller = new AbortController();
		const t = tool({ childRuns: createChildRunManager({ stopGraceSeconds: 0.05 }), usageSink: sink });
		const running = run(t, { agent: "worker", task: "long", operation: "run" }, ctx, controller.signal);
		await vi.waitFor(() => expect(state.promptsEntered).toBe(1));
		controller.abort();
		const result = await running;
		expect(sink).toHaveBeenCalledTimes(1);
		expect(result.details?.termination).toMatchObject({ outcome: "stopped", cause: "cancel" });
	});

	it("background: the run completes and keeps its result when the sink throws", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		state.script = () => ({ messages, hang: true });
		const sink = vi.fn(() => {
			throw new Error("sink exploded");
		});
		const pi = { sendMessage: vi.fn() };
		const t = tool({ childRuns: createChildRunManager(), resultDelivery: { pi }, usageSink: sink });
		const started = await run(t, { operation: "start", agent: "worker", task: "bg" });
		const runId = started.details?.run?.runId as string;
		await vi.waitFor(() => expect(state.promptsEntered).toBe(1));
		state.sessions[0].finish();
		const done = await run(t, { operation: "wait", runId, waitSeconds: 5 });
		expect(sink).toHaveBeenCalledTimes(2);
		expect(text(done)).toContain("outcome=completed");
		expect(text(done)).toMatch(/\n\nok$/);
	});
});

describe("subagent usageSink: nested subagents", () => {
	const nestedScript = (task: string): ChildScript =>
		task.includes("outer")
			? { messages: [["anthropic", "sonnet", 151, 15]], nested: "inner" }
			: { messages: [["openai", "gpt", 30, 3]] };

	it("a grandchild's usage lands in its parent child's session and reaches the top sink in the child's record, once", async () => {
		state.script = nestedScript;
		const sink = vi.fn();
		const t = tool({ childRuns: createChildRunManager(), nested: true, usageSink: sink });
		const result = await run(t, { agent: "worker", task: "outer", operation: "run" });
		expect(text(result)).toBe("ok");
		expect(text(state.nestedResults[0])).toBe("ok");

		const outerEntries = state.sessions[0].sessionManager.getEntries();
		const usageEntries = outerEntries.filter((entry: any) => entry.type === "usage");
		expect(usageEntries).toHaveLength(1);
		expect(usageEntries[0]).toMatchObject({ kind: "subagent", provider: "openai", model: "gpt", note: "worker" });
		expect(usageEntries[0].usage.input).toBe(30);

		expect(seen(sink)).toEqual([
			["anthropic/sonnet", 151, "worker", "root-run"],
			["openai/gpt", 30, "worker", "root-run"],
		]);
		expect(sink).toHaveBeenCalledTimes(2);
	});

	it("(control: without a top sink the call-count assertion fails, while the grandchild's entry is still written)", async () => {
		state.script = nestedScript;
		const sink = vi.fn();
		const t = tool({ childRuns: createChildRunManager(), nested: true });
		await run(t, { agent: "worker", task: "outer", operation: "run" });
		expect(state.sessions[0].sessionManager.getEntries().filter((entry: any) => entry.type === "usage")).toHaveLength(1);
		expect(sink).toHaveBeenCalledTimes(0);
		expect(() => expect(sink).toHaveBeenCalledTimes(2)).toThrow();
	});

	it("a throwing top sink does not change the nested run's result", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		state.script = nestedScript;
		const without = await run(tool({ childRuns: createChildRunManager(), nested: true }), {
			agent: "worker",
			task: "outer",
			operation: "run",
		});
		state.sessions.length = 0;
		state.nestedResults.length = 0;
		const sink = vi.fn(() => {
			throw new Error("sink exploded");
		});
		const withSink = await run(tool({ childRuns: createChildRunManager(), nested: true, usageSink: sink }), {
			agent: "worker",
			task: "outer",
			operation: "run",
		});
		expect(sink).toHaveBeenCalledTimes(2);
		expect(outcomeOf(withSink)).toEqual(outcomeOf(without));
		expect(text(state.nestedResults[0])).toBe("ok");
	});
});
