import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createChildRunScope,
	formatChildRunOutcomeLine,
	type ChildRunSession,
	type ChildRunTermination,
} from "../src/run-control.js";

function deferred<T = void>() {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
	return { promise, resolve, reject };
}

let serial = 0;
function fakeSession(prompt: () => Promise<void> = async () => {}): ChildRunSession & {
	emit: (event: AgentSessionEvent) => void;
	entries: Array<{ kind: string; result: ChildRunTermination }>;
	recorded: Promise<void>;
} {
	const listeners = new Set<(event: AgentSessionEvent) => void>();
	const entries: Array<{ kind: string; result: ChildRunTermination }> = [];
	const entryWritten = deferred();
	const sessionManager = {
		appendCustomEntry: (kind: string, result: ChildRunTermination) => {
			entries.push({ kind, result });
			entryWritten.resolve();
		},
	} as unknown as ChildRunSession["sessionManager"];
	return {
		sessionId: `child-${++serial}`,
		sessionFile: undefined,
		sessionManager,
		prompt: vi.fn(prompt) as ChildRunSession["prompt"],
		subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
		abort: vi.fn(async () => {}),
		abortCompaction: vi.fn(),
		clearQueue: vi.fn(() => ({ steering: [], followUp: [] })),
		emit: (event) => { for (const listener of listeners) listener(event); },
		entries,
		recorded: entryWritten.promise,
	};
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("child run control", () => {
	it("completes before its deadline, records settlement and does not stop the child", async () => {
		const scope = createChildRunScope({ parentKey: "host", timeoutSeconds: 10 });
		const session = fakeSession();
		const result = await scope.run(session, "hi");
		scope.close();
		expect(result).toMatchObject({ outcome: "completed", runId: session.sessionId, settledAt: expect.any(String) });
		expect(result.stopRequestedAt).toBeUndefined();
		expect(session.entries[0]?.kind).toBe("child-run-termination");
	});

	it("stops a running prompt at its deadline, including queues and compaction", async () => {
		vi.useFakeTimers();
		const pending = deferred();
		const scope = createChildRunScope({ parentKey: "host", timeoutSeconds: 1, stopGraceSeconds: 2 });
		const session = fakeSession(() => pending.promise);
		const running = scope.run(session, "hi");
		await vi.advanceTimersByTimeAsync(1000);
		expect(session.clearQueue).toHaveBeenCalledTimes(1);
		expect(session.abortCompaction).toHaveBeenCalledTimes(1);
		pending.resolve();
		const result = await running;
		scope.close();
		expect(result).toMatchObject({ outcome: "stopped", cause: "deadline", settledAt: expect.any(String) });
	});

	it("seals later agent_start and post-run compaction; first stop cause wins", async () => {
		const pending = deferred();
		const scope = createChildRunScope({ parentKey: "host", stopGraceSeconds: 1 });
		const session = fakeSession(() => pending.promise);
		const running = scope.run(session, "hi");
		await tick();
		scope.requestStop("deadline");
		scope.requestStop("cancel");
		session.emit({ type: "agent_start" });
		session.emit({ type: "agent_start" });
		pending.resolve();
		const result = await running;
		scope.close();
		expect(result.cause).toBe("deadline");
		expect(session.abort).toHaveBeenCalledTimes(4);
		expect(session.abortCompaction).toHaveBeenCalledTimes(4);
	});

	it("re-aborts compaction after its start event, even after grace has expired", async () => {
		vi.useFakeTimers();
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const pending = deferred();
		const scope = createChildRunScope({ parentKey: "host", stopGraceSeconds: 0.1 });
		const session = fakeSession(() => pending.promise);
		const running = scope.run(session, "hi");
		const sibling = createChildRunScope({ parentKey: "host" });
		const siblingPending = deferred();
		const siblingSession = fakeSession(() => siblingPending.promise);
		const siblingRun = sibling.run(siblingSession, "hi");
		await vi.advanceTimersByTimeAsync(0);
		session.emit({ type: "compaction_start", reason: "threshold" });
		expect(session.abortCompaction).not.toHaveBeenCalled();
		scope.requestStop("cancel");
		siblingSession.emit({ type: "compaction_start", reason: "threshold" });
		expect(siblingSession.abortCompaction).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(101);
		expect((await running).outcome).toBe("stop_unconfirmed");
		const before = vi.mocked(session.abortCompaction).mock.calls.length;
		session.emit({ type: "compaction_start", reason: "threshold" });
		expect(session.abortCompaction).toHaveBeenCalledTimes(before + 1);
		await Promise.resolve();
		expect(session.abortCompaction).toHaveBeenCalledTimes(before + 2);
		pending.resolve();
		await session.recorded;
		await Promise.resolve();
		expect(warn).toHaveBeenCalledWith(expect.stringContaining(`run=${session.sessionId}`));
		siblingPending.resolve();
		await siblingRun;
		scope.close();
		sibling.close();
	});

	it("returns unconfirmed at grace and writes a separate late-settle entry without mutating the result", async () => {
		vi.useFakeTimers();
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const pending = deferred();
		const scope = createChildRunScope({ parentKey: "host", stopGraceSeconds: 0.1 });
		const session = fakeSession(() => pending.promise);
		const running = scope.run(session, "hi");
		await vi.advanceTimersByTimeAsync(0);
		scope.requestStop("cancel");
		await vi.advanceTimersByTimeAsync(101);
		const result = await running;
		const snapshot = structuredClone(result);
		const aborts = vi.mocked(session.abort).mock.calls.length;
		expect(result).toMatchObject({ outcome: "stop_unconfirmed", unconfirmedReason: "grace_exhausted" });
		expect(session.entries).toHaveLength(0);
		session.emit({ type: "agent_start" });
		expect(session.abort).toHaveBeenCalledTimes(aborts + 1);
		pending.resolve();
		await session.recorded;
		await Promise.resolve();
		expect(session.entries).toHaveLength(1);
		expect(session.entries[0]?.kind).toBe("child-run-late-settle");
		expect(warn).toHaveBeenCalledWith(expect.stringContaining(`run=${session.sessionId}`));
		expect(result).toEqual(snapshot);
		scope.close();
	});

	it("latches cancel from an already-aborted parent signal before construction", async () => {
		const parent = new AbortController();
		parent.abort();
		const scope = createChildRunScope({ parentKey: "host", signal: parent.signal, timeoutSeconds: 1 });
		const session = fakeSession();
		const before = await scope.beforeStart(async () => session);
		scope.close();
		expect(before.termination).toMatchObject({ outcome: "not_started", cause: "cancel" });
		expect(session.prompt).not.toHaveBeenCalled();
	});

	it("lets an already-in-flight setup finish in the background but never enters prompt", async () => {
		const setup = deferred<ChildRunSession>();
		const scope = createChildRunScope({ parentKey: "host", stopGraceSeconds: 1 });
		const session = fakeSession();
		const prepared = scope.beforeStart(() => setup.promise);
		await tick();
		scope.requestStop("cancel");
		const result = await prepared;
		setup.resolve(session);
		scope.close();
		expect(result.termination?.outcome).toBe("not_started");
		expect(session.prompt).not.toHaveBeenCalled();
	});

	it("classifies a rejection or aborted assistant as error without a stop request", async () => {
		const scope = createChildRunScope({ parentKey: "host" });
		const rejected = fakeSession(async () => { throw new Error("auth failed"); });
		const failed = await scope.run(rejected, "hi");
		const aborted = fakeSession(async () => {
			aborted.emit({ type: "message_end", message: {
				role: "assistant", stopReason: "aborted", errorMessage: "upstream aborted",
			} } as AgentSessionEvent);
		});
		const result = await scope.run(aborted, "hi");
		scope.close();
		expect(failed).toMatchObject({ outcome: "error", errorMessage: "auth failed" });
		expect(result).toMatchObject({ outcome: "error", lastStopReason: "aborted", errorMessage: "upstream aborted" });
	});

	it("tracks unconfirmed grandchildren through a removed intermediate parent on normal completion", async () => {
		const pending = deferred();
		const root = createChildRunScope({ parentKey: "host" });
		const child = createChildRunScope({ parentKey: "host" });
		const grandchild = createChildRunScope({ parentKey: "host" });
		const firstPending = deferred();
		const first = fakeSession(() => firstPending.promise);
		const middle = fakeSession();
		const last = fakeSession(() => pending.promise);
		const firstRun = root.run(first, "root");
		const middleRun = child.run(middle, "middle", first.sessionId);
		const lastRun = grandchild.run(last, "last", middle.sessionId);
		const middleResult = await middleRun;
		firstPending.resolve();
		const rootResult = await firstRun;
		expect(middleResult.unconfirmedDescendants).toEqual([last.sessionId]);
		expect(rootResult).toMatchObject({ outcome: "completed", unconfirmedDescendants: [last.sessionId] });
		pending.resolve();
		await lastRun;
		root.close(); child.close(); grandchild.close();
	});

	it("does not confirm a stop while a descendant is pending, but waits within grace", async () => {
		vi.useFakeTimers();
		const pending = deferred();
		const root = createChildRunScope({ parentKey: "host", stopGraceSeconds: 1 });
		const child = createChildRunScope({ parentKey: "host", stopGraceSeconds: 1 });
		const firstPending = deferred();
		const first = fakeSession(() => firstPending.promise);
		const second = fakeSession(() => pending.promise);
		const firstRun = root.run(first, "root");
		const secondRun = child.run(second, "child", first.sessionId);
		await vi.advanceTimersByTimeAsync(0);
		root.requestStop("cancel");
		firstPending.resolve();
		await vi.advanceTimersByTimeAsync(1001);
		const result = await firstRun;
		expect(result).toMatchObject({ outcome: "stop_unconfirmed", unconfirmedDescendants: [second.sessionId] });
		pending.resolve();
		await secondRun;
		root.close(); child.close();
	});

	it("keeps two concurrent scopes independent and formats error last on one line", async () => {
		const left = createChildRunScope({ parentKey: "host" });
		const right = createChildRunScope({ parentKey: "host" });
		const pending = deferred();
		const a = fakeSession(() => pending.promise);
		const b = fakeSession();
		const aRun = left.run(a, "left");
		const bRun = right.run(b, "right");
		await tick();
		left.requestStop("cancel");
		const bResult = await bRun;
		pending.resolve();
		const aResult = await aRun;
		expect(aResult.outcome).toBe("stopped");
		expect(bResult.outcome).toBe("completed");
		const line = formatChildRunOutcomeLine({ ...bResult, outcome: "error", errorMessage: "first\nsecond" }, "subagent", { index: 1, agent: "worker" });
		expect(line).toMatch(/^\[subagent\] task=1 agent=worker outcome=error /);
		expect(line).toMatch(/ error=first second$/);
		expect(line).not.toContain("\n");
		left.close(); right.close();
	});
});
