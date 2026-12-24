import { createChildRunManager } from "@gigamori/pi-child-session-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assessRunHealth, DEFAULT_RUNAWAY_TOKENS } from "../src/run-operations.js";
import { createSubagentTool } from "../src/subagent.js";
import { buildSubagentParams } from "../src/types.js";

const state = vi.hoisted(() => ({
	sessions: [] as any[],
	behavior: "hang" as "complete" | "hang",
	promptsEntered: 0,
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
			prompt: async () => {
				state.promptsEntered++;
				session.emit({ type: "agent_start" });
				if (state.behavior === "hang") await new Promise<void>((resolve) => { finish = resolve; });
				const message = { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop", usage: { totalTokens: 0 } };
				session.emit({ type: "message_end", message });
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

function header(result: any): any {
	return JSON.parse(text(result).split("\n")[0]!);
}

async function started(t: ReturnType<typeof tool>, params: Record<string, unknown> = { agent: "worker", task: "hi" }) {
	const result = await run(t, { operation: "start", ...params });
	const runId = result.details?.run?.runId as string;
	await vi.waitFor(() => expect(state.promptsEntered).toBeGreaterThan(0));
	return { result, runId };
}

beforeEach(() => {
	state.behavior = "hang";
	state.sessions.length = 0;
	state.promptsEntered = 0;
});

afterEach(async () => {
	for (const session of state.sessions) session.finish();
	await new Promise<void>((resolve) => setImmediate(resolve));
});

describe("subagent run operations", () => {
	it("adds the operation parameters to the schema and keeps the existing ones", () => {
		const schema: any = buildSubagentParams([]);
		expect(schema.properties.operation.enum).toEqual(["run", "start", "wait", "status", "steer", "stop"]);
		for (const key of ["runId", "waitSeconds", "message", "agent", "task", "tasks", "chain", "timeout"]) {
			expect(schema.properties[key]).toBeDefined();
		}
	});

	it("start returns a run id at once while the child is still running", async () => {
		const childRuns = createChildRunManager();
		const t = tool({ childRuns });
		const { result, runId } = await started(t);
		expect(runId).toEqual(expect.any(String));
		expect(header(result)).toMatchObject({ operation: "start", runId, state: "running", timeoutSeconds: 3300, pollSeconds: 600 });
		expect(result.details?.results).toEqual([]);
		expect(result.structuredContent).toEqual(JSON.parse(JSON.stringify(result.details)));
		expect(childRuns.list("root-run").map((entry) => entry.state)).toEqual(["running"]);
	});

	it("without operation the call starts a background run and returns at once", async () => {
		const childRuns = createChildRunManager();
		const t = tool({ childRuns });
		const result = await run(t, { agent: "worker", task: "hi" });
		expect(header(result)).toMatchObject({ operation: "start", state: "running" });
		expect(childRuns.list("root-run").map((entry) => entry.state)).toEqual(["running"]);
		await vi.waitFor(() => expect(state.promptsEntered).toBe(1));
	});

	it("operation run blocks until the child ends (control)", async () => {
		state.behavior = "complete";
		const childRuns = createChildRunManager();
		const result = await run(tool({ childRuns }), { operation: "run", agent: "worker", task: "hi" });
		expect(text(result)).toBe("ok");
		expect(childRuns.list("root-run").map((entry) => entry.state)).toEqual(["completed"]);
	});

	it("a nested tool without operation blocks, since it takes no start", async () => {
		state.behavior = "complete";
		const childRuns = createChildRunManager();
		const nested = createSubagentTool({ contextMode: "none", nested: true, depthLimit: 2, childRuns }, 1, new Map());
		const result = await run(nested as any, { agent: "worker", task: "hi" });
		expect(text(result)).toBe("ok");
	});

	it("wait returns the status after the wait, then the final result once the child ends", async () => {
		const t = tool({ childRuns: createChildRunManager({ maxWaitSeconds: 0.05 }) });
		const { runId } = await started(t);
		const pending = await run(t, { operation: "wait", runId, waitSeconds: 100 });
		expect(header(pending)).toMatchObject({ operation: "wait", state: "running", timedOut: true, appliedSeconds: 0.05 });
		expect(text(pending)).not.toContain("\n\n[subagent]");
		state.sessions[0].finish();
		const done = await run(t, { operation: "wait", runId, waitSeconds: 5 });
		expect(header(done)).toMatchObject({ operation: "wait", state: "completed", timedOut: false });
		expect(text(done)).toMatch(/\n\n\[subagent\] outcome=completed .*\n\nok$/);
		expect(done.details?.run).toMatchObject({ operation: "wait", runId, state: "completed", timedOut: false });
	});

	it("status reports the live child without waiting", async () => {
		const t = tool({ childRuns: createChildRunManager() });
		const { runId } = await started(t);
		state.sessions[0].emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash" });
		const status = header(await run(t, { operation: "status", runId }));
		expect(status).toMatchObject({ operation: "status", state: "running", activeTools: [{ toolName: "bash" }] });
		expect(status.childSessionId).toBe(state.sessions[0].sessionId);
	});

	it("delivers the result of a started run as a follow-up when nobody waits, and not when a wait collects it", async () => {
		const pi = { sendMessage: vi.fn() };
		const t = tool({ childRuns: createChildRunManager(), resultDelivery: { pi } });
		const { runId } = await started(t);
		state.sessions[0].finish();
		await vi.waitFor(() => expect(pi.sendMessage).toHaveBeenCalledTimes(1));
		const [message, options] = pi.sendMessage.mock.calls[0]!;
		expect(message).toMatchObject({ customType: "subagent-result", details: { runId, kind: "subagent" } });
		expect(message.content).toContain("ok");
		expect(options).toEqual({ triggerTurn: true, deliverAs: "followUp" });

		pi.sendMessage.mockClear();
		state.sessions.length = 0;
		state.promptsEntered = 0;
		const second = await started(t);
		const waiting = run(t, { operation: "wait", runId: second.runId, waitSeconds: 5 });
		await new Promise<void>((resolve) => setImmediate(resolve));
		state.sessions[0].finish();
		expect(text(await waiting)).toContain("ok");
		expect(pi.sendMessage).not.toHaveBeenCalled();
	});

	it("does not deliver to a parent session that was replaced", async () => {
		const pi = { sendMessage: vi.fn() };
		let id = "root-run";
		const live = { ...ctx, sessionManager: { getSessionId: () => id } };
		const childRuns = createChildRunManager();
		const t = tool({ childRuns, resultDelivery: { pi } });
		const result = await run(t, { operation: "start", agent: "worker", task: "hi" }, live);
		const runId = result.details?.run?.runId as string;
		await vi.waitFor(() => expect(state.promptsEntered).toBe(1));
		id = "replaced";
		state.sessions[0].finish();
		await vi.waitFor(() => expect(childRuns.status("root-run", runId)?.delivery).toEqual({ state: "parent_gone" }));
		expect(pi.sendMessage).not.toHaveBeenCalled();
		expect(childRuns.status("root-run", runId)?.result?.output).toBe("ok");
	});

	it("returns a rejected start as it is and delivers nothing for it", async () => {
		const pi = { sendMessage: vi.fn() };
		const t = tool({ childRuns: createChildRunManager(), resultDelivery: { pi } });
		const result = await run(t, { operation: "start", agentScope: "user" });
		expect(text(result)).toContain("Provide exactly one mode");
		expect(result.details?.run).toBeUndefined();
		await new Promise<void>((resolve) => setImmediate(resolve));
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(pi.sendMessage).not.toHaveBeenCalled();
		expect(state.sessions).toHaveLength(0);
	});

	it("starts only from the top-level session", async () => {
		const result = await createSubagentTool({ contextMode: "none", nested: true, depthLimit: 2 }, 1, new Map()).execute(
			"call",
			{ operation: "start", agent: "worker", task: "hi" } as any,
			undefined,
			undefined,
			ctx as any,
		);
		expect(text(result)).toContain("top-level session only");
		expect(state.sessions).toHaveLength(0);
	});

	it("steers every live child of a parallel run", async () => {
		const t = tool({ childRuns: createChildRunManager() });
		const { runId } = await started(t, { tasks: [{ agent: "worker", task: "a" }, { agent: "worker", task: "b" }] });
		await vi.waitFor(() => expect(state.promptsEntered).toBe(2));
		expect(header(await run(t, { operation: "steer", runId, message: "wrap up" }))).toMatchObject({ ok: true });
		expect(state.sessions).toHaveLength(2);
		for (const session of state.sessions) expect(session.steer).toHaveBeenCalledWith("wrap up");
	});

	it("shows the control line once in the result of wait and stop for a run that ended on its deadline or a stop", async () => {
		const t = tool({ childRuns: createChildRunManager({ stopGraceSeconds: 0.05 }) });
		const timed = await started(t, { agent: "worker", task: "hi", timeout: 0.03 });
		const waited = text(await run(t, { operation: "wait", runId: timed.runId, waitSeconds: 5 }));
		expect(header({ content: [{ text: waited }] })).toMatchObject({ state: "stopped" });
		expect(waited.match(/\[subagent\] outcome=/g)).toHaveLength(1);

		state.sessions.length = 0;
		state.promptsEntered = 0;
		const live = await started(t);
		const stopped = text(await run(t, { operation: "stop", runId: live.runId }));
		expect(header({ content: [{ text: stopped }] })).toMatchObject({ operation: "stop", confirmed: true });
		expect(stopped.match(/\[subagent\] outcome=/g)).toHaveLength(1);
	});

	it("a started run is not stopped by the abort of the tool call that started it, but a blocking run is", async () => {
		const childRuns = createChildRunManager({ stopGraceSeconds: 0.05 });
		const t = tool({ childRuns });
		const controller = new AbortController();
		const result = await run(t, { operation: "start", agent: "worker", task: "hi" }, ctx, controller.signal);
		const runId = result.details?.run?.runId as string;
		await vi.waitFor(() => expect(state.promptsEntered).toBe(1));
		controller.abort();
		await new Promise<void>((resolve) => setTimeout(resolve, 30));
		expect(childRuns.status("root-run", runId)?.state).toBe("running");

		const blockingController = new AbortController();
		const blocking = run(t, { operation: "run", agent: "worker", task: "again" }, ctx, blockingController.signal);
		await vi.waitFor(() => expect(state.promptsEntered).toBe(2));
		blockingController.abort();
		expect((await blocking).details?.termination).toMatchObject({ outcome: "stopped", cause: "cancel" });
	});

	it("steer delivers the message to the child, the standard wrap-up when none is given, and does not abort", async () => {
		const t = tool({ childRuns: createChildRunManager() });
		const { runId } = await started(t);
		const session = state.sessions[0];
		session.emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash" });
		const custom = header(await run(t, { operation: "steer", runId, message: "wrap up now" }));
		expect(custom).toMatchObject({ operation: "steer", ok: true, activeTools: [{ toolName: "bash" }] });
		expect(session.steer).toHaveBeenCalledWith("wrap up now");
		await run(t, { operation: "steer", runId });
		expect(session.steer).toHaveBeenLastCalledWith(expect.stringContaining("record your progress"));
		const status = header(await run(t, { operation: "status", runId }));
		expect(status.state).toBe("running");
		expect(status.steer).toMatchObject({ count: 2 });
	});

	it("the status header's steer.due is false before the due time, true at it, and false after one steer or once the run ends", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			const t = tool({ childRuns: createChildRunManager() });
			const { runId } = await started(t);
			const before = header(await run(t, { operation: "status", runId }));
			expect(before.steer).toEqual({ afterSeconds: 2400, due: false, count: 0 });
			vi.setSystemTime(Date.now() + 2400_000);
			const due = header(await run(t, { operation: "status", runId }));
			expect(due.steer).toEqual({ afterSeconds: 2400, due: true, count: 0 });
			expect(header(await run(t, { operation: "steer", runId }))).toMatchObject({ operation: "steer", ok: true });
			const steered = header(await run(t, { operation: "status", runId }));
			expect(steered.steer).toMatchObject({ afterSeconds: 2400, due: false, count: 1, lastSentAt: expect.any(String) });
			state.sessions[0].finish();
			await run(t, { operation: "wait", runId, waitSeconds: 5 });

			state.sessions.length = 0;
			state.promptsEntered = 0;
			const other = await started(t);
			vi.setSystemTime(Date.now() + 2400_000);
			state.sessions[0].finish();
			const ended = header(await run(t, { operation: "wait", runId: other.runId, waitSeconds: 5 }));
			expect(ended.state).toBe("completed");
			expect(ended.steer).toEqual({ afterSeconds: 2400, due: false, count: 0 });
		} finally {
			vi.useRealTimers();
		}
	});

	it("steer reaches a child that has no tool running too, and every live child of a parallel run", async () => {
		const t = tool({ childRuns: createChildRunManager() });
		const result = await run(t, { operation: "start", tasks: [{ agent: "worker", task: "a" }, { agent: "worker", task: "b" }] });
		const runId = result.details?.run?.runId as string;
		await vi.waitFor(() => expect(state.promptsEntered).toBe(2));
		const steered = header(await run(t, { operation: "steer", runId, message: "go" }));
		expect(steered).toMatchObject({ ok: true, activeTools: [] });
		expect(state.sessions.map((session) => session.steer.mock.calls.length)).toEqual([1, 1]);
		state.sessions[0].finish();
		await vi.waitFor(() => expect(state.sessions[0].steer).toBeDefined());
		await new Promise<void>((resolve) => setTimeout(resolve, 10));
		await run(t, { operation: "steer", runId, message: "again" });
		expect(state.sessions.map((session) => session.steer.mock.calls.length)).toEqual([1, 2]);
	});

	it("stop ends the run and confirms it; the same call on an ended run reports it as already finished", async () => {
		const t = tool({ childRuns: createChildRunManager({ stopGraceSeconds: 1 }) });
		const { runId } = await started(t);
		const stopped = await run(t, { operation: "stop", runId });
		expect(header(stopped)).toMatchObject({ operation: "stop", found: true, confirmed: true, alreadyFinished: false, state: "stopped" });
		expect(text(stopped)).toContain("outcome=stopped");
		expect(stopped.details?.run).toMatchObject({ confirmed: true, state: "stopped" });
		expect(header(await run(t, { operation: "stop", runId }))).toMatchObject({ confirmed: true, alreadyFinished: true });
	});

	it("reports an unknown run, and does not show one parent's run to another", async () => {
		const t = tool({ childRuns: createChildRunManager() });
		const { runId } = await started(t);
		for (const operation of ["wait", "status", "steer", "stop"]) {
			expect(text(await run(t, { operation, runId: "missing", waitSeconds: 0.01 }))).toContain("Unknown run: missing");
		}
		const other = { ...ctx, sessionManager: { getSessionId: () => "another-session" } };
		expect(text(await run(t, { operation: "status", runId }, other))).toContain(`Unknown run: ${runId}`);
		expect(header(await run(t, { operation: "status", runId }))).toMatchObject({ state: "running" });
	});

	it("rejects missing or invalid operation parameters before touching a run", async () => {
		const t = tool({ childRuns: createChildRunManager() });
		const { runId } = await started(t);
		expect(text(await run(t, { operation: "wait" }))).toContain("requires runId");
		expect(text(await run(t, { operation: "wait", runId, waitSeconds: 0 }))).toContain("waitSeconds must be a positive finite number");
		expect(text(await run(t, { operation: "steer", runId, message: "  " }))).toContain("message must be a non-empty string");
		expect(text(await run(t, { operation: "poll", runId }))).toContain("operation must be one of");
		expect(state.sessions[0].steer).not.toHaveBeenCalled();
		expect(header(await run(t, { operation: "status", runId }))).toMatchObject({ state: "running" });
	});

	it("flags a run that generates tokens without a tool, and not one that is running a tool", async () => {
		const t = tool({ childRuns: createChildRunManager(), health: { runawayTokens: 10 } });
		const { runId } = await started(t);
		const session = state.sessions[0];
		session.emit({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "x".repeat(100) } });
		let status = header(await run(t, { operation: "status", runId }));
		expect(status.health).toMatchObject({ runaway: true, stalled: false });
		expect(status.health.reasons[0]).toContain("tokens generated since the last tool activity");
		session.emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash" });
		session.emit({ type: "tool_execution_end", toolCallId: "t1" });
		status = header(await run(t, { operation: "status", runId }));
		expect(status.health.runaway).toBe(false);
	});

	it("flags a run with no event and no tool for the poll interval, and not one that has a tool running", async () => {
		const t = tool({ childRuns: createChildRunManager(), health: { stalledSeconds: 0.02 } });
		const { runId } = await started(t);
		const session = state.sessions[0];
		await new Promise<void>((resolve) => setTimeout(resolve, 40));
		expect(header(await run(t, { operation: "status", runId })).health).toMatchObject({ stalled: true, runaway: false });
		session.emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash" });
		await new Promise<void>((resolve) => setTimeout(resolve, 40));
		expect(header(await run(t, { operation: "status", runId })).health.stalled).toBe(false);
	});

	it("takes the stall threshold from the manager's longest wait by default", async () => {
		const t = tool({ childRuns: createChildRunManager({ maxWaitSeconds: 0.02 }) });
		const { runId } = await started(t);
		await new Promise<void>((resolve) => setTimeout(resolve, 40));
		expect(header(await run(t, { operation: "status", runId })).health.stalled).toBe(true);
	});
});

describe("subagent deadline from the delegation limit", () => {
	it("applies the limit as the deadline when the call gives none, and rejects a longer timeout", async () => {
		const childRuns = createChildRunManager({ timeoutSeconds: 0.05, stopGraceSeconds: 0.05 });
		const t = tool({ childRuns });
		const expired = await run(t, { operation: "run", agent: "worker", task: "hi" });
		expect(expired.details?.termination).toMatchObject({ outcome: "stopped", cause: "deadline" });
		const tooLong = await run(t, { operation: "run", agent: "worker", task: "hi", timeout: 1 });
		expect(text(tooLong)).toContain("exceeds the delegation limit of 0.05 seconds");
		expect(state.sessions).toHaveLength(1);
	});

	it("lets a call set a shorter deadline than the limit", async () => {
		const childRuns = createChildRunManager({ timeoutSeconds: 100, stopGraceSeconds: 0.05 });
		const result = await run(tool({ childRuns }), { operation: "run", agent: "worker", task: "hi", timeout: 0.03 });
		expect(result.details?.termination).toMatchObject({ outcome: "stopped", cause: "deadline" });
		expect(childRuns.list("root-run")[0]?.state).toBe("stopped");
	});

	it("states the host's limits in the tool description", () => {
		const description = tool({ childRuns: createChildRunManager({ timeoutSeconds: 1234, maxWaitSeconds: 77, steerAfterSeconds: 99 }), health: { runawayTokens: 4242 } }).description;
		expect(description).toContain("delegation limit (1234)");
		expect(description).toContain("`waitSeconds` up to 77");
		expect(description).toContain("(99 seconds into the run)");
		expect(description).toContain("more than 4242 tokens");
	});

	it("states the steer point from the run's deadline unless an explicit one is set", () => {
		const byDeadline = tool({ childRuns: createChildRunManager() }).description;
		expect(byDeadline).toContain("900 seconds or fewer remain before the run's deadline");
		expect(byDeadline).toContain("2400 seconds into a run with the full 3300-second deadline");
		const shorter = tool({ childRuns: createChildRunManager({ timeoutSeconds: 1800 }) }).description;
		expect(shorter).toContain("900 seconds into a run with the full 1800-second deadline");
	});

	it("describes a call without operation as a background start, and run as the blocking form", () => {
		const description = tool({ childRuns: createChildRunManager() }).description;
		expect(description).toContain("a call without `operation` starts a background run");
		expect(description).toContain('`operation: "run"` blocks until the child ends');
		expect(description).not.toContain("Without `operation` (or with `run`) the call blocks");
	});

	it("promises a follow-up message only where the host delivers results", async () => {
		const sendMessage = vi.fn();
		const delivering = tool({ childRuns: createChildRunManager(), resultDelivery: { pi: { sendMessage } } });
		expect(delivering.description).toContain("also arrives as a follow-up message");
		const silent = tool({ childRuns: createChildRunManager() });
		expect(silent.description).not.toContain("also arrives as a follow-up message");
		expect(silent.description).toContain("sends no follow-up message when a run ends");
		expect(silent.description).toContain("keep waiting until the run ends");

		const withDelivery = await started(delivering);
		expect(header(withDelivery.result).note).toContain("also arrives as a follow-up message");
		state.sessions.length = 0;
		state.promptsEntered = 0;
		const without = await started(silent);
		const note: string = header(without.result).note;
		expect(note).not.toContain("also arrives as a follow-up message");
		expect(note).toContain("No follow-up message arrives in this host");
		expect(note).toContain("only by wait, status and stop");
	});
});

describe("run health", () => {
	const thresholds = { stalledSeconds: 600, runawayTokens: DEFAULT_RUNAWAY_TOKENS };
	function status(overrides: Record<string, unknown>): any {
		return {
			runId: "r",
			state: "running",
			elapsedSeconds: 10,
			activeTools: [],
			tokensSinceToolActivity: 0,
			...overrides,
		};
	}

	it("uses the elapsed time when the child has produced no event yet", () => {
		expect(assessRunHealth(status({ elapsedSeconds: 600 }), thresholds).stalled).toBe(true);
		expect(assessRunHealth(status({ elapsedSeconds: 599 }), thresholds).stalled).toBe(false);
	});

	it("counts the runaway threshold as exclusive and ignores runs that are not live", () => {
		expect(assessRunHealth(status({ tokensSinceToolActivity: 50_000 }), thresholds).runaway).toBe(false);
		expect(assessRunHealth(status({ tokensSinceToolActivity: 50_001 }), thresholds).runaway).toBe(true);
		expect(assessRunHealth(status({ state: "completed", elapsedSeconds: 9999, tokensSinceToolActivity: 99999 }), thresholds)).toEqual({
			stalled: false,
			runaway: false,
			reasons: [],
		});
	});
});
