import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type ChildRunContext,
	type ChildRunManager,
	type ChildRunObservedSession,
	createChildRunManager,
	createSwitchableChildRunManager,
	DEFAULT_CHILD_STEER_MESSAGE,
	formatChildRunResultText,
	STEER_REMAINING_SECONDS,
	stopChildRunsOnShutdown,
} from "../src/child-runs.js";
import { formatChildRunOutcomeLine } from "../src/run-control.js";

function deferred<T = void>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((yes) => {
		resolve = yes;
	});
	return { promise, resolve };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

let serial = 0;

function fakeChild(options: { settleOnAbort?: boolean; steer?: () => Promise<unknown> } = {}) {
	const settleOnAbort = options.settleOnAbort ?? true;
	const gate = deferred();
	const listeners = new Set<(event: AgentSessionEvent) => void>();
	const steers: string[] = [];
	const session = {
		sessionId: `child-${++serial}`,
		sessionFile: undefined,
		sessionManager: { appendCustomEntry: vi.fn() },
		subscribe: (listener: (event: AgentSessionEvent) => void) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		prompt: vi.fn(() => gate.promise),
		abort: vi.fn(async () => {
			if (settleOnAbort) gate.resolve();
		}),
		abortCompaction: vi.fn(),
		clearQueue: vi.fn(() => ({ steering: [], followUp: [] })),
		steer: vi.fn(async (text: string) => {
			if (options.steer) return options.steer();
			steers.push(text);
			return "queued";
		}),
	} as unknown as ChildRunObservedSession & {
		prompt: ReturnType<typeof vi.fn>;
		abort: ReturnType<typeof vi.fn>;
		steer: ReturnType<typeof vi.fn>;
	};
	return {
		session,
		steers,
		listenerCount: () => listeners.size,
		emit: (event: unknown) => {
			for (const listener of listeners) listener(event as AgentSessionEvent);
		},
		finish: () => gate.resolve(),
	};
}

type Child = ReturnType<typeof fakeChild>;

async function ready(child: Child): Promise<void> {
	await vi.waitFor(() => expect(child.session.prompt).toHaveBeenCalled());
}

function run(manager: ChildRunManager, child: Child, extra: Record<string, unknown> = {}, parentKey = "parent-1") {
	return manager.start({
		parentKey,
		kind: "subagent",
		...extra,
		execute: async (context: ChildRunContext) => {
			context.attach(child.session);
			const termination = await context.scope.run(child.session, "task");
			return { termination, output: "final text" };
		},
	});
}

function assistantEnd(output: number, text = "", reasoning?: number) {
	return {
		type: "message_end",
		message: {
			role: "assistant",
			content: text ? [{ type: "text", text }] : [],
			usage: { output, ...(reasoning === undefined ? {} : { reasoning }) },
		},
	};
}

function delta(kind: "text_delta" | "thinking_delta" | "toolcall_delta", text: string) {
	return { type: "message_update", assistantMessageEvent: { type: kind, delta: text } };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("child run manager: settings", () => {
	it("defaults to 3300 s for a run and 600 s for a wait, and leaves the steer point to each run's deadline", () => {
		const manager = createChildRunManager();
		expect(manager.timeoutSeconds).toBe(3300);
		expect(manager.maxWaitSeconds).toBe(600);
		expect(manager.steerAfterSeconds).toBeUndefined();
		expect(manager.steerRemainingSeconds).toBe(900);
		expect(STEER_REMAINING_SECONDS).toBe(900);
		expect(manager.stopGraceSeconds).toBe(30);
	});

	it("takes its values from the options", () => {
		const manager = createChildRunManager({
			timeoutSeconds: 7,
			maxWaitSeconds: 2,
			steerAfterSeconds: 3,
			stopGraceSeconds: 1,
		});
		expect([
			manager.timeoutSeconds,
			manager.maxWaitSeconds,
			manager.steerAfterSeconds,
			manager.stopGraceSeconds,
		]).toEqual([7, 2, 3, 1]);
	});

	it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2147484])("rejects the setting %s", (value) => {
		expect(() => createChildRunManager({ timeoutSeconds: value })).toThrow(RangeError);
		expect(() => createChildRunManager({ maxWaitSeconds: value })).toThrow(RangeError);
		expect(() => createChildRunManager({ steerAfterSeconds: value })).toThrow(RangeError);
		expect(() => createChildRunManager({ stopGraceSeconds: value })).toThrow(RangeError);
	});

	it("gives a run the default limit when the call names none, and a shorter value when it does", () => {
		const manager = createChildRunManager({ timeoutSeconds: 50 });
		const first = fakeChild();
		const second = fakeChild();
		const defaulted = run(manager, first);
		const shorter = run(manager, second, { timeoutSeconds: 20 });
		expect(defaulted.status().timeoutSeconds).toBe(50);
		expect(shorter.status().timeoutSeconds).toBe(20);
		first.finish();
		second.finish();
	});

	it("refuses a call longer than the limit, and the limit follows the setting", () => {
		const child = fakeChild();
		expect(() => run(createChildRunManager({ timeoutSeconds: 50 }), child, { timeoutSeconds: 51 })).toThrow(
			/at most 50/,
		);
		const wider = run(createChildRunManager({ timeoutSeconds: 100 }), child, { timeoutSeconds: 51 });
		expect(wider.status().timeoutSeconds).toBe(51);
		child.finish();
	});

	it("refuses a call timeout that is not a positive finite number", () => {
		const manager = createChildRunManager();
		for (const bad of [0, -5, Number.NaN]) {
			expect(() => run(manager, fakeChild(), { timeoutSeconds: bad })).toThrow(RangeError);
		}
	});
});

describe("child run manager: start, list and result", () => {
	it("returns at once with a run id while the child is still working", async () => {
		const manager = createChildRunManager();
		const child = fakeChild();
		const handle = run(manager, child);
		expect(handle.runId).toMatch(/[0-9a-f-]{36}/);
		expect(handle.status().state).toBe("running");
		expect(manager.list("parent-1")).toEqual([
			expect.objectContaining({ runId: handle.runId, kind: "subagent", state: "running" }),
		]);
		child.finish();
		const settled = await handle.result;
		expect(settled.status.state).toBe("completed");
	});

	it("keeps the final output and a control line once the child is done", async () => {
		const manager = createChildRunManager();
		const child = fakeChild();
		const handle = run(manager, child, { label: "reviewer" });
		child.finish();
		const settled = await handle.result;
		const status = manager.status("parent-1", handle.runId);
		expect(settled.execution.output).toBe("final text");
		expect(status?.label).toBe("reviewer");
		expect(status?.result?.output).toBe("final text");
		expect(status?.result?.controlLine).toMatch(/^\[subagent\] outcome=completed /);
		expect(status?.result?.termination.outcome).toBe("completed");
	});

	it("labels the control line with the kind of run", async () => {
		const manager = createChildRunManager();
		const child = fakeChild();
		const handle = run(manager, child, { kind: "skill-fork" });
		child.finish();
		await handle.result;
		expect(handle.status().result?.controlLine).toMatch(/^\[skill-fork\] outcome=completed /);
	});

	it("lists only the runs of the asked parent", async () => {
		const manager = createChildRunManager();
		const mine = fakeChild();
		const theirs = fakeChild();
		const own = run(manager, mine, {}, "parent-1");
		const other = run(manager, theirs, {}, "parent-2");
		expect(manager.list("parent-1").map((entry) => entry.runId)).toEqual([own.runId]);
		expect(manager.list("parent-2").map((entry) => entry.runId)).toEqual([other.runId]);
		expect(manager.list("parent-3")).toEqual([]);
		mine.finish();
		theirs.finish();
	});

	it("does not show, wait for, steer or stop a run of another parent", async () => {
		const manager = createChildRunManager({ maxWaitSeconds: 0.05, stopGraceSeconds: 0.05 });
		const child = fakeChild();
		const handle = run(manager, child, {}, "parent-1");
		await ready(child);
		expect(manager.status("parent-2", handle.runId)).toBeUndefined();
		expect(await manager.wait("parent-2", handle.runId)).toBeUndefined();
		expect(await manager.steer("parent-2", handle.runId)).toEqual({ ok: false, reason: "unknown_run" });
		expect(await manager.stop("parent-2", handle.runId)).toEqual({ found: false });
		expect(child.session.abort).not.toHaveBeenCalled();
		child.finish();
	});

	it("turns an execute that throws into outcome error without rejecting", async () => {
		const manager = createChildRunManager();
		const handle = manager.start({
			parentKey: "parent-1",
			kind: "agent-tool",
			execute: async () => {
				throw new Error("setup failed");
			},
		});
		const settled = await handle.result;
		expect(settled.execution.termination).toMatchObject({ outcome: "error", errorMessage: "setup failed" });
		expect(settled.status.state).toBe("error");
		expect(settled.status.result?.controlLine).toContain("error=setup failed");
	});

	it("hands the consumer's own value back with the result", async () => {
		const manager = createChildRunManager();
		const handle = manager.start<{ answer: number }>({
			parentKey: "parent-1",
			kind: "agent-tool",
			execute: async (context) => ({
				termination: {
					outcome: "completed",
					runId: context.runId,
					startedAt: context.scope.startedAt,
					returnedAt: new Date().toISOString(),
				},
				value: { answer: 42 },
			}),
		});
		const settled = await handle.result;
		expect(settled.execution.value).toEqual({ answer: 42 });
	});

	it("keeps only the most recent 100 finished runs", async () => {
		const manager = createChildRunManager();
		const handles = Array.from({ length: 105 }, () =>
			manager.start({
				parentKey: "parent-1",
				kind: "agent-tool",
				execute: async (context) => ({
					termination: {
						outcome: "completed",
						startedAt: context.scope.startedAt,
						returnedAt: new Date().toISOString(),
					},
				}),
			}),
		);
		await Promise.all(handles.map((handle) => handle.result));
		const listed = manager.list("parent-1").map((entry) => entry.runId);
		expect(listed).toHaveLength(100);
		expect(listed).toContain(handles[104].runId);
		expect(listed).not.toContain(handles[0].runId);
	});
});

describe("child run manager: deadline", () => {
	it("stops a child that outlives its deadline and records the cause", async () => {
		const manager = createChildRunManager({ timeoutSeconds: 0.05, stopGraceSeconds: 0.5 });
		const child = fakeChild();
		const handle = run(manager, child);
		const settled = await handle.result;
		expect(settled.execution.termination).toMatchObject({ outcome: "stopped", cause: "deadline" });
		expect(settled.status.stop?.cause).toBe("deadline");
		expect(child.session.abort).toHaveBeenCalled();
	});

	it("does not stop a child that finishes before its deadline", async () => {
		const manager = createChildRunManager({ timeoutSeconds: 0.5, stopGraceSeconds: 0.5 });
		const child = fakeChild();
		const handle = run(manager, child);
		await sleep(20);
		child.finish();
		const settled = await handle.result;
		expect(settled.execution.termination.outcome).toBe("completed");
		expect(settled.status.stop).toBeUndefined();
	});

	it("applies a call's shorter deadline rather than the manager's", async () => {
		const manager = createChildRunManager({ timeoutSeconds: 30, stopGraceSeconds: 0.5 });
		const child = fakeChild();
		const handle = run(manager, child, { timeoutSeconds: 0.05 });
		const settled = await handle.result;
		expect(settled.execution.termination).toMatchObject({ outcome: "stopped", cause: "deadline" });
	});
});

describe("child run manager: wait", () => {
	it("returns the moment the child ends, not at the limit", async () => {
		const manager = createChildRunManager({ maxWaitSeconds: 5 });
		const child = fakeChild();
		const handle = run(manager, child);
		const started = Date.now();
		setTimeout(() => child.finish(), 30);
		const waited = await manager.wait("parent-1", handle.runId);
		expect(Date.now() - started).toBeLessThan(2000);
		expect(waited).toMatchObject({ timedOut: false, status: { state: "completed" } });
		expect(waited?.status.result?.output).toBe("final text");
	});

	it("gives back the running state when the wait runs out", async () => {
		const manager = createChildRunManager({ maxWaitSeconds: 0.05 });
		const child = fakeChild();
		const handle = run(manager, child);
		const waited = await manager.wait("parent-1", handle.runId);
		expect(waited).toMatchObject({ timedOut: true, status: { state: "running" } });
		expect(waited?.status.result).toBeUndefined();
		child.finish();
	});

	it("cuts a longer request to the maximum and honours a shorter one", async () => {
		const manager = createChildRunManager({ maxWaitSeconds: 0.06 });
		const child = fakeChild();
		const handle = run(manager, child);
		const longer = await manager.wait("parent-1", handle.runId, { seconds: 1000 });
		const shorter = await manager.wait("parent-1", handle.runId, { seconds: 0.02 });
		expect(longer?.appliedSeconds).toBe(0.06);
		expect(shorter?.appliedSeconds).toBe(0.02);
		child.finish();
	});

	it("rejects a wait that is not a positive finite number", async () => {
		const manager = createChildRunManager();
		const child = fakeChild();
		const handle = run(manager, child);
		for (const bad of [0, -1, Number.NaN]) {
			await expect(manager.wait("parent-1", handle.runId, { seconds: bad })).rejects.toThrow(RangeError);
		}
		child.finish();
	});

	it("returns an unknown run as undefined", async () => {
		const manager = createChildRunManager();
		expect(await manager.wait("parent-1", "no-such-run")).toBeUndefined();
	});

	it("returns a run that already ended without waiting", async () => {
		const manager = createChildRunManager({ maxWaitSeconds: 5 });
		const child = fakeChild();
		const handle = run(manager, child);
		child.finish();
		await handle.result;
		const started = Date.now();
		const waited = await manager.wait("parent-1", handle.runId);
		expect(Date.now() - started).toBeLessThan(1000);
		expect(waited?.timedOut).toBe(false);
	});

	it("stops waiting when the caller's signal aborts, and leaves the child running", async () => {
		const manager = createChildRunManager({ maxWaitSeconds: 5 });
		const child = fakeChild();
		const handle = run(manager, child);
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 20);
		const waited = await manager.wait("parent-1", handle.runId, { signal: controller.signal });
		expect(waited).toMatchObject({ timedOut: true, status: { state: "running" } });
		expect(child.session.abort).not.toHaveBeenCalled();
		child.finish();
	});
});

describe("child run manager: status", () => {
	it("reports nothing about activity before the child has produced an event", () => {
		const manager = createChildRunManager();
		const child = fakeChild();
		const handle = run(manager, child);
		const status = handle.status();
		expect(status).toMatchObject({
			modelCalls: 0,
			outputTokens: 0,
			thinkingTokens: 0,
			tokensSinceToolActivity: 0,
			activeTools: [],
			recentOutput: "",
		});
		expect(status.lastEventAt).toBeUndefined();
		expect(status.secondsSinceLastEvent).toBeUndefined();
		child.finish();
	});

	it("shows the time of the last event, the elapsed time and the child session", async () => {
		const manager = createChildRunManager();
		const child = fakeChild();
		const handle = run(manager, child);
		await sleep(30);
		child.emit({ type: "turn_start" });
		const status = handle.status();
		expect(status.childSessionId).toBe(child.session.sessionId);
		expect(status.lastEventAt).toEqual(expect.any(String));
		expect(status.secondsSinceLastEvent).toBeLessThan(1);
		expect(status.elapsedSeconds).toBeGreaterThan(0);
		expect(status.deadlineAt).toEqual(expect.any(String));
		child.finish();
	});

	it("counts model calls and the tokens the provider reports, thinking included", () => {
		const manager = createChildRunManager();
		const child = fakeChild();
		const handle = run(manager, child);
		child.emit(assistantEnd(120, "first", 80));
		child.emit(assistantEnd(30, "second", 0));
		const status = handle.status();
		expect(status.modelCalls).toBe(2);
		expect(status.outputTokens).toBe(150);
		expect(status.thinkingTokens).toBe(80);
		expect(status.recentOutput).toBe("second");
		child.finish();
	});

	it("estimates the tokens of a response still streaming and swaps in the reported count at its end", () => {
		const manager = createChildRunManager();
		const child = fakeChild();
		const handle = run(manager, child);
		child.emit(delta("thinking_delta", "x".repeat(400)));
		child.emit(delta("text_delta", "y".repeat(40)));
		expect(handle.status()).toMatchObject({ outputTokens: 110, thinkingTokens: 100, modelCalls: 0 });
		child.emit(assistantEnd(500, "yyyy", 450));
		expect(handle.status()).toMatchObject({ outputTokens: 500, thinkingTokens: 450, modelCalls: 1 });
		child.finish();
	});

	it("keeps the estimate when the provider reports no tokens", () => {
		const manager = createChildRunManager();
		const child = fakeChild();
		const handle = run(manager, child);
		child.emit(delta("text_delta", "z".repeat(80)));
		child.emit(assistantEnd(0, "zzzz"));
		expect(handle.status().outputTokens).toBe(20);
		child.finish();
	});

	it("keeps the tail of the latest text, not all of it", () => {
		const manager = createChildRunManager();
		const child = fakeChild();
		const handle = run(manager, child);
		child.emit(delta("text_delta", `${"a".repeat(600)}END`));
		const output = handle.status().recentOutput;
		expect(output).toHaveLength(500);
		expect(output.endsWith("END")).toBe(true);
		child.finish();
	});

	it("shows a running tool with its time, and removes it when it ends", async () => {
		const manager = createChildRunManager();
		const child = fakeChild();
		const handle = run(manager, child);
		child.emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: {} });
		await sleep(30);
		const during = handle.status().activeTools;
		expect(during).toEqual([{ toolName: "bash", runningSeconds: expect.any(Number) }]);
		expect(during[0].runningSeconds).toBeGreaterThan(0);
		child.emit({ type: "tool_execution_end", toolCallId: "t1", toolName: "bash", result: {}, isError: false });
		expect(handle.status().activeTools).toEqual([]);
		child.finish();
	});

	it("counts tokens since the last tool activity: it grows without a tool and restarts at one", () => {
		const manager = createChildRunManager();
		const child = fakeChild();
		const handle = run(manager, child);
		child.emit(assistantEnd(1000, "thinking aloud"));
		expect(handle.status().tokensSinceToolActivity).toBe(1000);
		child.emit(assistantEnd(2000, "more"));
		expect(handle.status().tokensSinceToolActivity).toBe(3000);
		child.emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "read", args: {} });
		expect(handle.status().tokensSinceToolActivity).toBe(0);
		child.emit(assistantEnd(500, "after the tool"));
		child.emit({ type: "tool_execution_end", toolCallId: "t1", toolName: "read", result: {}, isError: false });
		expect(handle.status()).toMatchObject({ tokensSinceToolActivity: 0, outputTokens: 3500 });
		child.emit(assistantEnd(70, "next"));
		expect(handle.status().tokensSinceToolActivity).toBe(70);
		child.finish();
	});

	it("ignores messages that are not from the assistant", () => {
		const manager = createChildRunManager();
		const child = fakeChild();
		const handle = run(manager, child);
		child.emit({ type: "message_end", message: { role: "user", content: [{ type: "text", text: "hi" }] } });
		child.emit({ type: "message_end", message: { role: "toolResult", content: [] } });
		expect(handle.status()).toMatchObject({ modelCalls: 0, recentOutput: "" });
		child.finish();
	});

	it("stops watching the child's events once the run is over", async () => {
		const manager = createChildRunManager();
		const child = fakeChild();
		const handle = run(manager, child);
		await sleep(10);
		child.emit(assistantEnd(10, "a"));
		child.finish();
		await handle.result;
		child.emit(assistantEnd(10, "b"));
		expect(handle.status().modelCalls).toBe(1);
	});
});

describe("child run manager: steer", () => {
	it("is due once 900 s or less remain before the run's own deadline", () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			const manager = createChildRunManager();
			const child = fakeChild();
			const handle = run(manager, child);
			expect(handle.status().steer).toMatchObject({ afterSeconds: 2400, due: false });
			vi.setSystemTime(Date.now() + 2399_000);
			expect(handle.status().steer.due).toBe(false);
			vi.setSystemTime(Date.now() + 1_000);
			expect(handle.status().steer.due).toBe(true);
			child.finish();
		} finally {
			vi.useRealTimers();
		}
	});

	it("takes the steer point from a shorter deadline, whether the call or the manager sets it", () => {
		const manager = createChildRunManager({ timeoutSeconds: 1800 });
		const byManager = fakeChild();
		const byCall = fakeChild();
		const tight = fakeChild();
		const manager1800 = run(manager, byManager);
		const call1000 = run(manager, byCall, { timeoutSeconds: 1000 });
		const call600 = run(manager, tight, { timeoutSeconds: 600 });
		expect(manager1800.status().steer).toMatchObject({ afterSeconds: 900, due: false });
		expect(call1000.status().steer).toMatchObject({ afterSeconds: 100, due: false });
		expect(call600.status().steer).toMatchObject({ afterSeconds: 0, due: true });
		byManager.finish();
		byCall.finish();
		tight.finish();
	});

	it("uses an explicit steerAfterSeconds for every run instead of the deadline", () => {
		const manager = createChildRunManager({ steerAfterSeconds: 50 });
		const child = fakeChild();
		const handle = run(manager, child, { timeoutSeconds: 600 });
		expect(handle.status().steer).toMatchObject({ afterSeconds: 50, due: false });
		child.finish();
	});

	it("is not due before the steer point and is due after it", async () => {
		const manager = createChildRunManager({ steerAfterSeconds: 0.08 });
		const child = fakeChild();
		const handle = run(manager, child);
		expect(handle.status().steer).toMatchObject({ afterSeconds: 0.08, due: false, count: 0 });
		await sleep(120);
		expect(handle.status().steer.due).toBe(true);
		child.finish();
	});

	it("sends the default message to a child that has no tool running", async () => {
		const manager = createChildRunManager();
		const child = fakeChild();
		const handle = run(manager, child);
		const sent = await manager.steer("parent-1", handle.runId);
		expect(sent).toMatchObject({ ok: true, activeTools: [] });
		expect(child.steers).toEqual([DEFAULT_CHILD_STEER_MESSAGE]);
		child.finish();
	});

	it("asks a steered child to keep the closing form its instructions require", () => {
		expect(DEFAULT_CHILD_STEER_MESSAGE).toContain("keeping the closing form your instructions require for a reply");
	});

	it("sends the caller's own message", async () => {
		const manager = createChildRunManager();
		const child = fakeChild();
		const handle = run(manager, child);
		await manager.steer("parent-1", handle.runId, "wrap up now");
		expect(child.steers).toEqual(["wrap up now"]);
		child.finish();
	});

	it("queues the steer while a tool runs and leaves that tool and the run alone", async () => {
		const manager = createChildRunManager();
		const child = fakeChild();
		const handle = run(manager, child);
		child.emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: {} });
		const sent = await manager.steer("parent-1", handle.runId);
		expect(sent).toMatchObject({ ok: true, activeTools: [{ toolName: "bash" }] });
		expect(child.steers).toHaveLength(1);
		expect(child.session.abort).not.toHaveBeenCalled();
		const status = handle.status();
		expect(status.state).toBe("running");
		expect(status.activeTools).toHaveLength(1);
		child.finish();
	});

	it("records the steer and clears the due flag", async () => {
		const manager = createChildRunManager({ steerAfterSeconds: 0.03 });
		const child = fakeChild();
		const handle = run(manager, child);
		await sleep(60);
		expect(handle.status().steer.due).toBe(true);
		await manager.steer("parent-1", handle.runId);
		const steer = handle.status().steer;
		expect(steer).toMatchObject({ due: false, count: 1 });
		expect(steer.lastSentAt).toEqual(expect.any(String));
		child.finish();
	});

	it("is a boolean that is false once the run has finished, even past the steer point and with no steer sent", async () => {
		const manager = createChildRunManager();
		const child = fakeChild();
		const handle = run(manager, child, { timeoutSeconds: 600 });
		expect(handle.status().steer).toEqual({ afterSeconds: 0, due: true, count: 0 });
		child.finish();
		await handle.result;
		const steer = handle.status().steer;
		expect(steer).toEqual({ afterSeconds: 0, due: false, count: 0 });
		expect(typeof steer.due).toBe("boolean");
	});

	it("reports an unknown run, a finished run, a run without a session and a refused steer", async () => {
		const manager = createChildRunManager();
		expect(await manager.steer("parent-1", "no-such-run")).toEqual({ ok: false, reason: "unknown_run" });

		const done = fakeChild();
		const finished = run(manager, done);
		done.finish();
		await finished.result;
		expect(await manager.steer("parent-1", finished.runId)).toEqual({ ok: false, reason: "not_running" });

		const never = deferred();
		const bare = manager.start({
			parentKey: "parent-1",
			kind: "subagent",
			execute: async (context) => {
				await never.promise;
				return { termination: { outcome: "completed", startedAt: context.scope.startedAt, returnedAt: "" } };
			},
		});
		expect(await manager.steer("parent-1", bare.runId)).toEqual({ ok: false, reason: "no_session" });
		never.resolve();

		const refusing = fakeChild({
			steer: async () => {
				throw new Error("not accepting input");
			},
		});
		const refused = run(manager, refusing);
		expect(await manager.steer("parent-1", refused.runId)).toEqual({
			ok: false,
			reason: "rejected",
			error: "not accepting input",
		});
		expect(refused.status().steer.count).toBe(0);
		refusing.finish();
	});
});

describe("child run manager: a run with several children", () => {
	function runMany(manager: ChildRunManager, children: Child[]) {
		const detach: Array<() => void> = [];
		const handle = manager.start({
			parentKey: "parent-1",
			kind: "subagent",
			execute: async (context: ChildRunContext) => {
				for (const child of children) detach.push(context.attach(child.session));
				const ends = await Promise.all(children.map((child) => context.scope.run(child.session, "task")));
				return { termination: ends[0], output: "final text" };
			},
		});
		return { handle, detach };
	}

	it("keeps the tokens since tool activity per child, so a sibling's tool does not hide a runaway", async () => {
		const manager = createChildRunManager();
		const busy = fakeChild();
		const talking = fakeChild();
		const { handle } = runMany(manager, [busy, talking]);
		talking.emit(assistantEnd(40_000, "rambling"));
		busy.emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "read", args: {} });
		busy.emit({ type: "tool_execution_end", toolCallId: "t1", toolName: "read", result: {}, isError: false });
		expect(handle.status().tokensSinceToolActivity).toBe(40_000);
		talking.emit(assistantEnd(20_000, "still rambling"));
		expect(handle.status().tokensSinceToolActivity).toBe(60_000);
		busy.finish();
		talking.finish();
	});

	it("does not add up children that each generate a little", () => {
		const manager = createChildRunManager();
		const children = [fakeChild(), fakeChild(), fakeChild(), fakeChild()];
		const { handle } = runMany(manager, children);
		for (const child of children) child.emit(assistantEnd(20_000, "text"));
		const status = handle.status();
		expect(status.tokensSinceToolActivity).toBe(20_000);
		expect(status.outputTokens).toBe(80_000);
		expect(status.modelCalls).toBe(4);
		for (const child of children) child.finish();
	});

	it("settles the streamed text of one child at that child's own message end", () => {
		const manager = createChildRunManager();
		const first = fakeChild();
		const second = fakeChild();
		const { handle } = runMany(manager, [first, second]);
		first.emit(delta("text_delta", "a".repeat(400)));
		second.emit(delta("text_delta", "b".repeat(800)));
		expect(handle.status().outputTokens).toBe(300);
		first.emit(assistantEnd(7, "aaaa"));
		expect(handle.status().outputTokens).toBe(7 + 200);
		first.finish();
		second.finish();
	});

	it("lists the tools every live child is running", () => {
		const manager = createChildRunManager();
		const first = fakeChild();
		const second = fakeChild();
		const { handle } = runMany(manager, [first, second]);
		first.emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: {} });
		second.emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "read", args: {} });
		expect(
			handle
				.status()
				.activeTools.map((tool) => tool.toolName)
				.sort(),
		).toEqual(["bash", "read"]);
		first.finish();
		second.finish();
	});

	it("stops counting a child once it is detached, but keeps what it generated", () => {
		const manager = createChildRunManager();
		const ended = fakeChild();
		const going = fakeChild();
		const { handle, detach } = runMany(manager, [ended, going]);
		ended.emit(assistantEnd(50_000, "long"));
		ended.emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: {} });
		const listenersBefore = ended.listenerCount();
		detach[0]();
		const status = handle.status();
		expect(status.tokensSinceToolActivity).toBe(0);
		expect(status.activeTools).toEqual([]);
		expect(status.outputTokens).toBe(50_000);
		expect(ended.listenerCount()).toBe(listenersBefore - 1);
		ended.emit(assistantEnd(10, "late"));
		expect(handle.status().outputTokens).toBe(50_000);
		ended.finish();
		going.finish();
	});

	it("shows the text of the child that spoke last", () => {
		const manager = createChildRunManager();
		const first = fakeChild();
		const second = fakeChild();
		const { handle } = runMany(manager, [first, second]);
		first.emit(assistantEnd(1, "from first"));
		second.emit(assistantEnd(1, "from second"));
		expect(handle.status().recentOutput).toBe("from second");
		first.emit(delta("text_delta", " more"));
		expect(handle.status().recentOutput).toBe("from first more");
		first.finish();
		second.finish();
	});

	it("steers every live child, and fails only when none accepts", async () => {
		const manager = createChildRunManager();
		const first = fakeChild();
		const second = fakeChild();
		const { handle, detach } = runMany(manager, [first, second]);
		expect(await manager.steer("parent-1", handle.runId, "wrap up")).toMatchObject({ ok: true });
		expect(first.steers).toEqual(["wrap up"]);
		expect(second.steers).toEqual(["wrap up"]);
		detach[0]();
		await manager.steer("parent-1", handle.runId, "again");
		expect(first.steers).toEqual(["wrap up"]);
		expect(second.steers).toEqual(["wrap up", "again"]);
		first.finish();
		second.finish();

		const refusing = fakeChild({
			steer: async () => {
				throw new Error("refused");
			},
		});
		const accepting = fakeChild();
		const mixed = runMany(manager, [refusing, accepting]);
		expect(await manager.steer("parent-1", mixed.handle.runId)).toMatchObject({ ok: true });
		const allRefusing = fakeChild({
			steer: async () => {
				throw new Error("refused");
			},
		});
		const none = runMany(manager, [allRefusing]);
		expect(await manager.steer("parent-1", none.handle.runId)).toEqual({
			ok: false,
			reason: "rejected",
			error: "refused",
		});
		refusing.finish();
		accepting.finish();
		allRefusing.finish();
	});
});

describe("child run manager: stop", () => {
	it("stops a live child and confirms it", async () => {
		const manager = createChildRunManager({ stopGraceSeconds: 0.5 });
		const child = fakeChild();
		const handle = run(manager, child);
		await ready(child);
		const stopped = await manager.stop("parent-1", handle.runId);
		expect(stopped).toMatchObject({
			found: true,
			confirmed: true,
			alreadyFinished: false,
			status: { state: "stopped", stop: { cause: "cancel", requestedBy: "caller" } },
		});
		expect(child.session.abort).toHaveBeenCalled();
		const settled = await handle.result;
		expect(settled.execution.termination.outcome).toBe("stopped");
	});

	it("reports the stop as unconfirmed when the child does not settle within the grace", async () => {
		const manager = createChildRunManager({ stopGraceSeconds: 0.05 });
		const child = fakeChild({ settleOnAbort: false });
		const handle = run(manager, child);
		await ready(child);
		const stopped = await manager.stop("parent-1", handle.runId);
		expect(stopped).toMatchObject({ found: true, confirmed: false, alreadyFinished: false });
		expect(["stop_requested", "stop_unconfirmed"]).toContain(stopped.found && stopped.status.state);
		expect(handle.status().stop?.requestedAt).toEqual(expect.any(String));
		child.finish();
		await handle.result;
	});

	it("answers for a run that ended already without stopping anything", async () => {
		const manager = createChildRunManager();
		const child = fakeChild();
		const handle = run(manager, child);
		child.finish();
		await handle.result;
		const abortsBefore = child.session.abort.mock.calls.length;
		const stopped = await manager.stop("parent-1", handle.runId);
		expect(stopped).toMatchObject({ found: true, confirmed: true, alreadyFinished: true });
		expect(child.session.abort.mock.calls.length).toBe(abortsBefore);
		expect(stopped.found && stopped.status.stop).toBeUndefined();
	});

	it("says an unknown run was not found", async () => {
		expect(await createChildRunManager().stop("parent-1", "no-such-run")).toEqual({ found: false });
	});

	it("stops only the asked run", async () => {
		const manager = createChildRunManager({ stopGraceSeconds: 0.5 });
		const first = fakeChild();
		const second = fakeChild();
		const stopping = run(manager, first);
		const staying = run(manager, second);
		await ready(first);
		await manager.stop("parent-1", stopping.runId);
		expect(staying.status().state).toBe("running");
		expect(second.session.abort).not.toHaveBeenCalled();
		second.finish();
	});
});

describe("child run manager: delivery of a finished result", () => {
	function target(overrides: { isLive?: () => boolean; send?: () => void } = {}) {
		const sendMessage = vi.fn(overrides.send ?? (() => {}));
		return { sendMessage, deliver: { pi: { sendMessage }, customType: "child-run-result", isLive: overrides.isLive } };
	}

	it("sends a finished background run to the parent as a follow-up that starts a turn", async () => {
		const manager = createChildRunManager();
		const child = fakeChild();
		const { sendMessage, deliver } = target();
		const handle = run(manager, child, { deliver });
		child.finish();
		await handle.result;
		expect(sendMessage).toHaveBeenCalledTimes(1);
		const [message, options] = sendMessage.mock.calls[0];
		expect(options).toEqual({ triggerTurn: true, deliverAs: "followUp" });
		expect(message).toMatchObject({ customType: "child-run-result", display: true });
		expect(message.content).toMatch(/^\[subagent\] outcome=completed /);
		expect(message.content).toContain("final text");
		expect(message.details).toMatchObject({ runId: handle.runId, kind: "subagent" });
		expect(handle.status().delivery).toEqual({ state: "delivered" });
	});

	it("does not repeat the control line when the output already starts with it", async () => {
		const manager = createChildRunManager();
		const child = fakeChild();
		const { sendMessage, deliver } = target();
		const handle = manager.start({
			parentKey: "parent-1",
			kind: "subagent",
			deliver,
			execute: async (context) => {
				context.attach(child.session);
				const termination = await context.scope.run(child.session, "task");
				return { termination, output: `${formatChildRunOutcomeLine(termination, "subagent")}\n\nbody` };
			},
		});
		child.finish();
		await handle.result;
		const content: string = sendMessage.mock.calls[0][0].content;
		expect(content.match(/\[subagent\] outcome=/g)).toHaveLength(1);
		expect(content.endsWith("\n\nbody")).toBe(true);
	});

	it("puts the control line and a blank line before an output that lacks it", () => {
		expect(formatChildRunResultText("[subagent] outcome=completed", "body")).toBe(
			"[subagent] outcome=completed\n\nbody",
		);
		expect(formatChildRunResultText("[subagent] outcome=completed", "[subagent] outcome=completed\n\nbody")).toBe(
			"[subagent] outcome=completed\n\nbody",
		);
		expect(formatChildRunResultText("[subagent] outcome=completed", "")).toBe("[subagent] outcome=completed\n\n");
	});

	it("only records the result when the run has no delivery target", async () => {
		const manager = createChildRunManager();
		const child = fakeChild();
		const handle = run(manager, child);
		child.finish();
		await handle.result;
		const status = manager.status("parent-1", handle.runId);
		expect(status?.delivery).toEqual({ state: "no_target" });
		expect(status?.result?.output).toBe("final text");
		expect(manager.list("parent-1")[0].delivery).toBe("no_target");
	});

	it("only records the result when the parent session has ended", async () => {
		const manager = createChildRunManager();
		const child = fakeChild();
		const { sendMessage, deliver } = target({ isLive: () => false });
		const handle = run(manager, child, { deliver });
		child.finish();
		await handle.result;
		expect(sendMessage).not.toHaveBeenCalled();
		const status = manager.status("parent-1", handle.runId);
		expect(status?.delivery).toEqual({ state: "parent_gone" });
		expect(status?.result?.output).toBe("final text");
	});

	it("treats a liveness check that throws as the parent being gone", async () => {
		const manager = createChildRunManager();
		const child = fakeChild();
		const { sendMessage, deliver } = target({
			isLive: () => {
				throw new Error("stale");
			},
		});
		const handle = run(manager, child, { deliver });
		child.finish();
		await handle.result;
		expect(sendMessage).not.toHaveBeenCalled();
		expect(handle.status().delivery).toEqual({ state: "parent_gone" });
	});

	it("keeps the result and logs when sending to the parent fails", async () => {
		const logged = vi.spyOn(console, "error").mockImplementation(() => {});
		const manager = createChildRunManager();
		const child = fakeChild();
		const { deliver } = target({
			send: () => {
				throw new Error("runtime is stale");
			},
		});
		const handle = run(manager, child, { deliver });
		child.finish();
		await handle.result;
		const status = handle.status();
		expect(status.delivery).toEqual({ state: "failed" });
		expect(status.result?.output).toBe("final text");
		expect(logged).toHaveBeenCalledWith(expect.stringContaining("runtime is stale"));
	});

	it("does not send when a wait holds the run: the wait returns the result instead", async () => {
		const manager = createChildRunManager({ maxWaitSeconds: 5 });
		const child = fakeChild();
		const { sendMessage, deliver } = target();
		const handle = run(manager, child, { deliver });
		const waiting = manager.wait("parent-1", handle.runId);
		await sleep(10);
		child.finish();
		const waited = await waiting;
		expect(sendMessage).not.toHaveBeenCalled();
		expect(waited?.status.result?.output).toBe("final text");
		expect(handle.status().delivery).toEqual({ state: "collected" });
	});

	it("sends once a wait that timed out is no longer holding the run", async () => {
		const manager = createChildRunManager({ maxWaitSeconds: 0.03 });
		const child = fakeChild();
		const { sendMessage, deliver } = target();
		const handle = run(manager, child, { deliver });
		await manager.wait("parent-1", handle.runId);
		child.finish();
		await handle.result;
		expect(sendMessage).toHaveBeenCalledTimes(1);
	});

	it("adds the consumer's details to the delivered message", async () => {
		const manager = createChildRunManager();
		const { sendMessage, deliver } = target();
		const handle = manager.start({
			parentKey: "parent-1",
			kind: "skill-fork",
			deliver,
			execute: async (context) => ({
				termination: { outcome: "completed", startedAt: context.scope.startedAt, returnedAt: "" },
				output: "ok",
				details: { skill: "review" },
			}),
		});
		await handle.result;
		expect(sendMessage.mock.calls[0][0].details).toMatchObject({ skill: "review", kind: "skill-fork" });
	});
});

describe("child run manager: parent shutdown", () => {
	function hook() {
		const handlers: Array<(event: unknown, ctx: unknown) => unknown> = [];
		return {
			pi: {
				on: vi.fn((event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
					if (event === "session_shutdown") handlers.push(handler);
				}),
			},
			fire: async (ctx: unknown = {}) => {
				for (const handler of handlers) await handler({ type: "session_shutdown", reason: "quit" }, ctx);
			},
		};
	}

	it("registers a session_shutdown handler", () => {
		const { pi } = hook();
		stopChildRunsOnShutdown(pi, createChildRunManager());
		expect(pi.on).toHaveBeenCalledWith("session_shutdown", expect.any(Function));
	});

	it("stops the live children of the parent that shuts down and leaves another parent's", async () => {
		const manager = createChildRunManager({ stopGraceSeconds: 0.5 });
		const mine = fakeChild();
		const theirs = fakeChild();
		const own = run(manager, mine, {}, "parent-1");
		const other = run(manager, theirs, {}, "parent-2");
		await ready(mine);
		const { pi, fire } = hook();
		stopChildRunsOnShutdown(pi, manager, "parent-1");
		await fire();
		expect(own.status().state).toBe("stopped");
		expect(own.status().stop?.requestedBy).toBe("parent_shutdown");
		expect(other.status().state).toBe("running");
		expect(theirs.session.abort).not.toHaveBeenCalled();
		theirs.finish();
	});

	it("takes the parent from the handler's context when given a function", async () => {
		const manager = createChildRunManager({ stopGraceSeconds: 0.5 });
		const mine = fakeChild();
		const theirs = fakeChild();
		const own = run(manager, mine, {}, "parent-1");
		const other = run(manager, theirs, {}, "parent-2");
		await ready(mine);
		const { pi, fire } = hook();
		stopChildRunsOnShutdown(pi, manager, (ctx: { id: string }) => ctx.id);
		await fire({ id: "parent-1" });
		expect(own.status().state).toBe("stopped");
		expect(other.status().state).toBe("running");
		theirs.finish();
	});

	it("stops every live run of the manager when no parent is named", async () => {
		const manager = createChildRunManager({ stopGraceSeconds: 0.5 });
		const first = fakeChild();
		const second = fakeChild();
		const one = run(manager, first, {}, "parent-1");
		const two = run(manager, second, {}, "parent-2");
		await ready(first);
		await ready(second);
		const { pi, fire } = hook();
		stopChildRunsOnShutdown(pi, manager);
		await fire();
		expect(one.status().state).toBe("stopped");
		expect(two.status().state).toBe("stopped");
	});

	it("stops every run when the parent cannot be read from the context", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const manager = createChildRunManager({ stopGraceSeconds: 0.5 });
		const child = fakeChild();
		const handle = run(manager, child);
		await ready(child);
		const { pi, fire } = hook();
		stopChildRunsOnShutdown(pi, manager, () => {
			throw new Error("context is stale");
		});
		await fire();
		expect(handle.status().state).toBe("stopped");
	});

	it("does not deliver the result of a run it stopped, and records that", async () => {
		const manager = createChildRunManager({ stopGraceSeconds: 0.5 });
		const child = fakeChild();
		const sendMessage = vi.fn();
		const handle = run(manager, child, { deliver: { pi: { sendMessage }, customType: "child-run-result" } });
		await ready(child);
		const { pi, fire } = hook();
		stopChildRunsOnShutdown(pi, manager, "parent-1");
		await fire();
		await handle.result;
		expect(sendMessage).not.toHaveBeenCalled();
		expect(handle.status().delivery).toEqual({ state: "parent_gone" });
	});

	it("delivers the result of a run that a caller stopped while the parent lives", async () => {
		const manager = createChildRunManager({ stopGraceSeconds: 0.5 });
		const child = fakeChild();
		const sendMessage = vi.fn();
		const handle = run(manager, child, { deliver: { pi: { sendMessage }, customType: "child-run-result" } });
		await ready(child);
		await manager.stop("parent-1", handle.runId);
		await handle.result;
		expect(sendMessage).toHaveBeenCalledTimes(1);
	});

	it("confirms every child it stopped and stops observing them", async () => {
		const manager = createChildRunManager({ stopGraceSeconds: 0.5 });
		const children = [fakeChild(), fakeChild(), fakeChild()];
		const handles = children.map((child) => run(manager, child));
		for (const child of children) await ready(child);
		const results = await manager.stopAll("parent-1");
		expect(results.map((result) => result.found && result.confirmed)).toEqual([true, true, true]);
		await Promise.all(handles.map((handle) => handle.result));
		for (const child of children) child.emit(assistantEnd(10, "late"));
		expect(handles.map((handle) => handle.status().modelCalls)).toEqual([0, 0, 0]);
	});

	it("returns an empty list when nothing is live", async () => {
		expect(await createChildRunManager().stopAll("parent-1")).toEqual([]);
	});
});

describe("switchable child run manager", () => {
	it("starts with the given values and the defaults otherwise", () => {
		const manager = createSwitchableChildRunManager({ timeoutSeconds: 50, stopGraceSeconds: 2 });
		expect([manager.timeoutSeconds, manager.stopGraceSeconds, manager.maxWaitSeconds]).toEqual([50, 2, 600]);
		expect(manager.steerAfterSeconds).toBeUndefined();
		expect(manager.steerRemainingSeconds).toBe(STEER_REMAINING_SECONDS);
		expect(createSwitchableChildRunManager().timeoutSeconds).toBe(3300);
	});

	it("starts runs under a raised limit after reconfigure", () => {
		const manager = createSwitchableChildRunManager({ timeoutSeconds: 50 });
		const child = fakeChild();
		expect(() => run(manager, fakeChild(), { timeoutSeconds: 80 })).toThrow(/at most 50/);
		manager.reconfigure({ timeoutSeconds: 100 });
		expect(manager.timeoutSeconds).toBe(100);
		const wider = run(manager, child, { timeoutSeconds: 80 });
		expect(wider.status().timeoutSeconds).toBe(80);
		child.finish();
	});

	it("refuses runs above a lowered limit and defaults a run to the new limit", () => {
		const manager = createSwitchableChildRunManager({ timeoutSeconds: 100 });
		manager.reconfigure({ timeoutSeconds: 20 });
		expect(() => run(manager, fakeChild(), { timeoutSeconds: 30 })).toThrow(/at most 20/);
		const child = fakeChild();
		expect(run(manager, child).status().timeoutSeconds).toBe(20);
		child.finish();
	});

	it("takes a new stop grace after reconfigure", () => {
		const manager = createSwitchableChildRunManager({ stopGraceSeconds: 5 });
		manager.reconfigure({ stopGraceSeconds: 1 });
		expect([manager.stopGraceSeconds, manager.timeoutSeconds]).toEqual([1, 3300]);
	});

	it("keeps the current manager when the limit and the grace are unchanged", () => {
		const manager = createSwitchableChildRunManager({ timeoutSeconds: 50, maxWaitSeconds: 10 });
		manager.reconfigure({ timeoutSeconds: 50, stopGraceSeconds: 30, maxWaitSeconds: 2 });
		expect(manager.maxWaitSeconds).toBe(10);
	});

	it("throws for invalid options and keeps the current manager", () => {
		const manager = createSwitchableChildRunManager({ timeoutSeconds: 50 });
		expect(() => manager.reconfigure({ timeoutSeconds: 0 })).toThrow(RangeError);
		expect(manager.timeoutSeconds).toBe(50);
		const child = fakeChild();
		expect(run(manager, child).status().timeoutSeconds).toBe(50);
		child.finish();
	});

	it("answers status, list, steer, wait and stop for a run of the previous manager", async () => {
		const manager = createSwitchableChildRunManager({ timeoutSeconds: 50, stopGraceSeconds: 0.5 });
		const waited = fakeChild();
		const stopped = fakeChild();
		const fresh = fakeChild();
		const first = run(manager, waited);
		const second = run(manager, stopped);
		await ready(waited);
		await ready(stopped);
		manager.reconfigure({ timeoutSeconds: 100, stopGraceSeconds: 0.5 });
		const third = run(manager, fresh, { timeoutSeconds: 80 });

		expect(manager.status("parent-1", first.runId)?.timeoutSeconds).toBe(50);
		expect(manager.status("parent-1", third.runId)?.timeoutSeconds).toBe(80);
		expect(manager.list("parent-1").map((summary) => summary.runId)).toEqual([
			first.runId,
			second.runId,
			third.runId,
		]);

		expect(await manager.steer("parent-1", first.runId, "wrap up")).toMatchObject({ ok: true });
		expect(waited.steers).toEqual(["wrap up"]);

		const pending = await manager.wait("parent-1", first.runId, { seconds: 0.05 });
		expect(pending).toMatchObject({ timedOut: true, status: { state: "running" } });
		const waiting = manager.wait("parent-1", first.runId, { seconds: 5 });
		waited.finish();
		expect(await waiting).toMatchObject({ timedOut: false, status: { state: "completed" } });

		const stop = await manager.stop("parent-1", second.runId);
		expect(stop).toMatchObject({ found: true, confirmed: true, status: { state: "stopped" } });
		expect(stopped.session.abort).toHaveBeenCalled();
		expect(fresh.session.abort).not.toHaveBeenCalled();
		fresh.finish();
		await third.result;
	});

	it("gives the not-found answers for a run no manager holds", async () => {
		const manager = createSwitchableChildRunManager();
		manager.reconfigure({ timeoutSeconds: 60 });
		expect(manager.status("parent-1", "no-such-run")).toBeUndefined();
		expect(await manager.wait("parent-1", "no-such-run", { seconds: 0.01 })).toBeUndefined();
		expect(await manager.steer("parent-1", "no-such-run")).toEqual({ ok: false, reason: "unknown_run" });
		expect(await manager.stop("parent-1", "no-such-run")).toEqual({ found: false });
	});

	it("does not hand a run of one parent to another parent", async () => {
		const manager = createSwitchableChildRunManager({ timeoutSeconds: 50 });
		const child = fakeChild();
		const handle = run(manager, child, {}, "parent-1");
		manager.reconfigure({ timeoutSeconds: 100 });
		expect(manager.status("parent-2", handle.runId)).toBeUndefined();
		expect(await manager.stop("parent-2", handle.runId)).toEqual({ found: false });
		expect(manager.list("parent-2")).toEqual([]);
		child.finish();
	});

	it("stops the runs of every manager with stopAll", async () => {
		const manager = createSwitchableChildRunManager({ timeoutSeconds: 50, stopGraceSeconds: 0.5 });
		const older = fakeChild();
		const newer = fakeChild();
		const first = run(manager, older);
		await ready(older);
		manager.reconfigure({ timeoutSeconds: 100, stopGraceSeconds: 0.5 });
		const second = run(manager, newer);
		await ready(newer);
		const results = await manager.stopAll("parent-1");
		expect(results.map((result) => result.found && result.confirmed)).toEqual([true, true]);
		expect([first.status().state, second.status().state]).toEqual(["stopped", "stopped"]);
	});

	it("reaches the runs of every manager when the parent shuts down", async () => {
		const handlers: Array<(event: unknown, ctx: unknown) => unknown> = [];
		const pi = {
			on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
				if (event === "session_shutdown") handlers.push(handler);
			},
		};
		const manager = createSwitchableChildRunManager({ timeoutSeconds: 50, stopGraceSeconds: 0.5 });
		stopChildRunsOnShutdown(pi, manager, "parent-1");
		const older = fakeChild();
		const newer = fakeChild();
		const first = run(manager, older);
		await ready(older);
		manager.reconfigure({ timeoutSeconds: 100, stopGraceSeconds: 0.5 });
		const second = run(manager, newer);
		await ready(newer);
		for (const handler of handlers) await handler({ type: "session_shutdown", reason: "quit" }, {});
		expect([first.status().stop?.requestedBy, second.status().stop?.requestedBy]).toEqual([
			"parent_shutdown",
			"parent_shutdown",
		]);
		expect([first.status().state, second.status().state]).toEqual(["stopped", "stopped"]);
	});
});
