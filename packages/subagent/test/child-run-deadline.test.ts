import * as path from "node:path";
import { createChildRunManager } from "@gigamori/pi-child-session-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSubagentTool } from "../src/subagent.js";
import { buildSubagentParams } from "../src/types.js";

const state = vi.hoisted(() => ({
	servicesBuilt: 0,
	sessions: [] as any[],
	behavior: "complete" as "complete" | "hang" | "partial" | "error",
	leaseFlags: [] as unknown[],
	events: [] as string[],
	servicesGate: undefined as Promise<void> | undefined,
	sessionGate: undefined as Promise<void> | undefined,
	sessionRequests: 0,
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
			state.leaseFlags.push(opts.lease);
			if (state.servicesGate) await state.servicesGate;
			const key = core.buildChildServicesKey(opts.cwd, opts.systemPrompt, opts.extensionIds, opts.projectTrusted, opts.loadSkills);
			if (!cache.has(key)) {
				state.servicesBuilt++;
				cache.set(key, { modelRuntime: {} });
			}
			return cache.get(key);
		},
		releaseChildServices: () => {
			state.events.push("release");
		},
	};
});

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => ({
	...(await importOriginal<any>()),
	createAgentSessionFromServices: async (args: any) => {
		state.sessionRequests++;
		if (state.sessionGate) await state.sessionGate;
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
				state.events.push("abort");
			},
			getAllTools: () => [],
			setActiveToolsByName: () => {},
			finish: () => finish?.(),
			prompt: async () => {
				for (const listener of listeners) listener({ type: "agent_start" });
				if (state.behavior === "partial") {
					for (const listener of listeners) listener({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "partial work" }], stopReason: "pending" } });
				}
				if (state.behavior === "hang" || state.behavior === "partial") await new Promise<void>((resolve) => { finish = resolve; });
				if (state.behavior === "error") throw new Error("provider failed");
				const message = { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop", usage: { totalTokens: 0 } };
				for (const listener of listeners) listener({ type: "message_end", message });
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

function tool(opts: Record<string, unknown> = {}, cache?: Map<string, any>) {
	return createSubagentTool({ contextMode: "none", nested: false, depthLimit: 2, ...opts }, 0, cache);
}

function content(result: any): string {
	return result.content[0].text;
}

beforeEach(() => {
	state.behavior = "complete";
	state.sessions.length = 0;
	state.servicesBuilt = 0;
	state.leaseFlags.length = 0;
	state.events.length = 0;
	state.servicesGate = undefined;
	state.sessionGate = undefined;
	state.sessionRequests = 0;
});

afterEach(async () => {
	for (const session of state.sessions) session.finish();
	await new Promise<void>((resolve) => setImmediate(resolve));
});

describe("subagent deadline contract", () => {
	it("exposes timeout only at the top level", () => {
		const schema: any = buildSubagentParams([]);
		expect(schema.properties.timeout.type).toBe("number");
		expect(schema.properties.tasks.items.properties.timeout).toBeUndefined();
		expect(schema.properties.chain.items.properties.timeout).toBeUndefined();
	});

	it.each([0, -1, NaN, Infinity, -Infinity, 2147484, "5", null, undefined])("rejects invalid timeout %s before any child services", async (timeout) => {
		const result = await tool().execute("call", { operation: "run", agent: "worker", task: "hi", timeout }, undefined, undefined, ctx as any);
		expect(content(result).split("\n")[0]).toMatch(/^\[subagent\] outcome=error /);
		expect(result.details?.termination?.errorMessage).toContain("Invalid timeout");
		expect(state.servicesBuilt).toBe(0);
		expect(state.sessions).toHaveLength(0);
	});

	it.each(["tasks", "chain"])("rejects %s item-level timeout, including undefined, before starting", async (key) => {
		const result = await tool().execute("call", { operation: "run", [key]: [{ agent: "worker", task: "hi", timeout: undefined }] }, undefined, undefined, ctx as any);
		expect(content(result).split("\n")[0]).toContain("outcome=error");
		expect(content(result)).toContain(`${key === "tasks" ? "tasks" : "chain"}[].timeout`);
		expect(state.servicesBuilt).toBe(0);
	});

	it("leaves a successful no-timeout call unchanged and prefixes timeout success", async () => {
		const regular = await tool().execute("call", { operation: "run", agent: "worker", task: "hi" }, undefined, undefined, ctx as any);
		expect(content(regular)).toBe("ok");
		expect(regular.details?.termination?.outcome).toBe("completed");
		const timed = await tool().execute("call", { operation: "run", agent: "worker", task: "hi", timeout: 1 }, undefined, undefined, ctx as any);
		expect(content(timed)).toMatch(/^\[subagent\] outcome=completed .*deadline=.*\n\nok$/);
	});

	it("prefixes a provider error even without a timeout", async () => {
		state.behavior = "error";
		const result = await tool().execute("call", { operation: "run", agent: "worker", task: "hi" }, undefined, undefined, ctx as any);
		expect(content(result).split("\n")[0]).toMatch(/^\[subagent\] outcome=error .*error=provider failed$/);
		expect(result.details?.termination?.errorMessage).toBe("provider failed");
	});

	it("puts validation and unknown agent/cwd errors before scope warnings", async () => {
		const untrusted = { ...ctx, isProjectTrusted: () => false };
		for (const params of [
			{ agentScope: "both", timeout: 0 },
			{ agentScope: "both", agent: "missing", task: "hi" },
			{ agentScope: "both", agent: "worker", task: "hi", cwd: path.join(ctx.cwd, "elsewhere") },
		]) {
			const result = await tool().execute("call", { operation: "run", ...params }, undefined, undefined, untrusted as any);
			const lines = content(result).split("\n");
			expect(lines[0]).toContain("outcome=error");
			expect(lines[1]).toContain("[subagent] warning: agentScope");
			expect(result.details?.termination?.outcome).toBe("error");
		}
	});

	it("aggregates parallel and chain task rows with the invocation deadline", async () => {
		const parallel = await tool().execute("call", { operation: "run", tasks: [{ agent: "worker", task: "a" }, { agent: "worker", task: "b" }], timeout: 1 }, undefined, undefined, ctx as any);
		expect(content(parallel).split("\n").slice(0, 3).map((line: string) => line.match(/(?:task=\d+ agent=worker )?outcome=\w+/)?.[0])).toEqual(["outcome=completed", "task=1 agent=worker outcome=completed", "task=2 agent=worker outcome=completed"]);
		expect(parallel.details?.termination?.outcome).toBe("completed");
		const chain = await tool().execute("call", { operation: "run", chain: [{ agent: "worker", task: "a" }, { agent: "worker", task: "b {previous}" }], timeout: 1 }, undefined, undefined, ctx as any);
		expect(content(chain).split("\n")[0]).toContain("outcome=completed");
		expect(content(chain).split("\n")[2]).toContain("task=2 agent=worker outcome=completed");
		expect(chain.details?.results).toHaveLength(2);
	});

	it("leaves ordinary parallel and chain results without a new header", async () => {
		const parallel = await tool().execute("call", { operation: "run", tasks: [{ agent: "worker", task: "a" }, { agent: "worker", task: "b" }] }, undefined, undefined, ctx as any);
		expect(content(parallel)).toBe("ok\n\n---\n\nok");
		const chain = await tool().execute("call", { operation: "run", chain: [{ agent: "worker", task: "a" }, { agent: "worker", task: "b {previous}" }] }, undefined, undefined, ctx as any);
		expect(content(chain)).toBe("ok");
	});

	it("does not launch the next chain step after an error, but includes every attempted step in the aggregate", async () => {
		const result = await tool().execute("call", { operation: "run", chain: [{ agent: "missing", task: "a" }, { agent: "worker", task: "b" }], timeout: 1 }, undefined, undefined, ctx as any);
		expect(content(result).split("\n")[0]).toContain("outcome=error");
		expect(content(result).split("\n")[1]).toContain("task=1 agent=missing outcome=error");
		expect(result.details?.results).toHaveLength(1);
		expect(state.sessions).toHaveLength(0);
	});

	it("evicts only the affected services key after unconfirmed stop and retains partial output when present", async () => {
		state.behavior = "partial";
		const cache = new Map<string, any>([["unrelated", { modelRuntime: {} }]]);
		const result = await tool({ stopGraceSeconds: 0.02 }, cache).execute("call", { operation: "run", agent: "worker", task: "hi", timeout: 0.01 }, undefined, undefined, ctx as any);
		expect(content(result).split("\n")[0]).toContain("outcome=stop_unconfirmed");
		expect(content(result)).toContain("(partial output before stop)\npartial work");
		expect(result.details?.results[0]?.termination?.unconfirmedReason).toBe("grace_exhausted");
		expect(cache.has("unrelated")).toBe(true);
		expect(cache.size).toBe(1);
		expect(state.servicesBuilt).toBe(1);
	});

	it("reports a confirmed cancel when the child settles within grace", async () => {
		state.behavior = "hang";
		const controller = new AbortController();
		const pending = tool({ stopGraceSeconds: 1 }).execute("call", { operation: "run", agent: "worker", task: "hi" }, controller.signal, undefined, ctx as any);
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(state.sessions).toHaveLength(1);
		controller.abort();
		state.sessions[0].finish();
		const result = await pending;
		expect(content(result).split("\n")[0]).toMatch(/^\[subagent\] outcome=stopped cause=cancel /);
		expect(result.details?.termination?.outcome).toBe("stopped");
	});

	it("reports cancellation without a timeout and keeps partial output", async () => {
		state.behavior = "partial";
		const controller = new AbortController();
		const pending = tool({ stopGraceSeconds: 0.02 }).execute("call", { operation: "run", agent: "worker", task: "hi" }, controller.signal, undefined, ctx as any);
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(state.sessions).toHaveLength(1);
		controller.abort();
		const result = await pending;
		expect(content(result).split("\n")[0]).toMatch(/^\[subagent\] outcome=stop_unconfirmed cause=cancel /);
		expect(content(result)).toContain("(partial output before stop)\npartial work");
		expect(result.details?.termination?.outcome).toBe("stop_unconfirmed");
	});

	it("prioritizes unconfirmed parallel stops over other task errors", async () => {
		state.behavior = "hang";
		const result = await tool({ stopGraceSeconds: 0.02 }).execute("call", { operation: "run",
			tasks: [{ agent: "missing", task: "reject" }, { agent: "worker", task: "hang" }],
			timeout: 0.01,
		}, undefined, undefined, ctx as any);
		const lines = content(result).split("\n");
		expect(lines[0]).toContain("outcome=stop_unconfirmed");
		expect(lines[1]).toContain("task=1 agent=missing outcome=error");
		expect(lines[2]).toContain("task=2 agent=worker outcome=stop_unconfirmed");
		expect(result.details?.termination?.outcome).toBe("stop_unconfirmed");
	});

	it("cancels an unresolved extension catalog before any child starts", async () => {
		const controller = new AbortController();
		let catalogStarted!: () => void;
		const started = new Promise<void>((resolve) => { catalogStarted = resolve; });
		const pending = tool({
			childExtensionsProvider: async () => {
				catalogStarted();
				return new Promise<any>(() => {});
			},
		}).execute("call", { operation: "run", agent: "worker", task: "hi" }, controller.signal, undefined, ctx as any);
		await started;
		controller.abort();
		const result = await pending;
		expect(content(result).split("\n")[0]).toMatch(/^\[subagent\] outcome=not_started cause=cancel /);
		expect(result.details?.termination?.outcome).toBe("not_started");
		expect(state.servicesBuilt).toBe(0);
		expect(state.sessions).toHaveLength(0);
	});

	it("asks the extension provider with the parent's trust, so an untrusted parent's child gets no project packages", async () => {
		const calls: unknown[][] = [];
		const untrusted = { ...ctx, isProjectTrusted: () => false };
		await tool({
			childExtensionsProvider: async (...args: unknown[]) => {
				calls.push(args);
				return { entries: [], defaultAll: true };
			},
		}).execute("call", { operation: "run", agent: "worker", task: "hi" }, undefined, undefined, untrusted as any);
		expect(calls).toEqual([[ctx.cwd, { projectTrusted: false }]]);
	});

	it("returns an outcome error when extension catalog construction rejects", async () => {
		const result = await tool({ childExtensionsProvider: async () => { throw new Error("catalog failed"); } })
			.execute("call", { operation: "run", agent: "worker", task: "hi" }, undefined, undefined, ctx as any);
		expect(content(result).split("\n")[0]).toMatch(/^\[subagent\] outcome=error .*error=catalog failed$/);
		expect(result.details?.termination?.errorMessage).toBe("catalog failed");
		expect(state.servicesBuilt).toBe(0);
	});

	it("shares the host's run manager with the nested tool and keys the nested run to the parent run id", async () => {
		const childRuns = createChildRunManager({ stopGraceSeconds: 0.25 });
		await tool({ nested: true, childRuns }).execute("call", { operation: "run", agent: "worker", task: "hi" }, undefined, undefined, ctx as any);
		const parent = state.sessions[0];
		const nested = parent.customTools[0];
		expect(nested).toBeDefined();
		await nested.execute("nested", { agent: "worker", task: "hi" }, undefined, undefined, ctx as any);
		expect(childRuns.list("root-run")).toHaveLength(1);
		expect(childRuns.list(parent.sessionId)).toHaveLength(1);
		expect(childRuns.stopGraceSeconds).toBe(0.25);
	});

	it("builds the run manager from the host's timeout and grace when none is given", async () => {
		state.behavior = "hang";
		const result = await tool({ timeoutSeconds: 0.02, stopGraceSeconds: 0.02 }).execute("call", { operation: "run", agent: "worker", task: "hi" }, undefined, undefined, ctx as any);
		expect(result.details?.termination).toMatchObject({ outcome: "stop_unconfirmed", cause: "deadline", unconfirmedReason: "grace_exhausted" });
	});
});

describe("subagent services lease", () => {
	function releases(): number {
		return state.events.filter((event) => event === "release").length;
	}

	it("takes the bundle with a lease and releases it once, after the child is terminated", async () => {
		const result = await tool().execute("call", { operation: "run", agent: "worker", task: "hi" }, undefined, undefined, ctx as any);
		expect(result.details?.termination?.outcome).toBe("completed");
		expect(state.leaseFlags).toEqual([true]);
		expect(releases()).toBe(1);
		expect(state.events.at(-1)).toBe("release");
		expect(state.events).toContain("abort");
	});

	it("releases once when the child ends in error", async () => {
		state.behavior = "error";
		const result = await tool().execute("call", { operation: "run", agent: "worker", task: "hi" }, undefined, undefined, ctx as any);
		expect(result.details?.termination?.outcome).toBe("error");
		expect(releases()).toBe(1);
		expect(state.events.at(-1)).toBe("release");
	});

	it("releases once when the child is stopped and settles within grace", async () => {
		state.behavior = "hang";
		const controller = new AbortController();
		const pending = tool({ stopGraceSeconds: 1 }).execute("call", { operation: "run", agent: "worker", task: "hi" }, controller.signal, undefined, ctx as any);
		await new Promise<void>((resolve) => setImmediate(resolve));
		controller.abort();
		state.sessions[0].finish();
		const result = await pending;
		expect(result.details?.termination?.outcome).toBe("stopped");
		expect(releases()).toBe(1);
		expect(state.events.at(-1)).toBe("release");
	});

	it("keeps the lease after an unconfirmed stop, since the child may still run", async () => {
		state.behavior = "partial";
		const result = await tool({ stopGraceSeconds: 0.02 }).execute("call", { operation: "run", agent: "worker", task: "hi", timeout: 0.01 }, undefined, undefined, ctx as any);
		expect(result.details?.termination?.outcome).toBe("stop_unconfirmed");
		expect(releases()).toBe(0);
	});

	it("releases a bundle whose acquisition lands after a stop won the race", async () => {
		let openGate!: () => void;
		state.servicesGate = new Promise<void>((resolve) => {
			openGate = resolve;
		});
		const controller = new AbortController();
		const pending = tool().execute("call", { operation: "run", agent: "worker", task: "hi" }, controller.signal, undefined, ctx as any);
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(state.leaseFlags).toEqual([true]);
		controller.abort();
		const result = await pending;
		expect(result.details?.termination?.outcome).toBe("not_started");
		expect(releases()).toBe(0);
		openGate();
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(releases()).toBe(1);
		expect(state.sessions).toHaveLength(0);
	});

	it("keeps the lease when a stop wins the race against session creation", async () => {
		let openGate!: () => void;
		state.sessionGate = new Promise<void>((resolve) => {
			openGate = resolve;
		});
		const controller = new AbortController();
		const pending = tool().execute("call", { operation: "run", agent: "worker", task: "hi" }, controller.signal, undefined, ctx as any);
		await vi.waitFor(() => {
			expect(state.sessionRequests).toBe(1);
		});
		controller.abort();
		const result = await pending;
		expect(result.details?.termination?.outcome).toBe("not_started");
		openGate();
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(releases()).toBe(0);
	});

	it("releases once when the call is rejected after the bundle is taken and before a session exists", async () => {
		const result = await tool().execute("call", { operation: "run", agent: "worker", task: "hi", model: "some-model" }, undefined, undefined, ctx as any);
		expect(result.details?.termination?.errorMessage ?? content(result)).toContain("Explicit model channel is not configured");
		expect(state.leaseFlags).toEqual([true]);
		expect(releases()).toBe(1);
		expect(state.sessions).toHaveLength(0);
	});
});
