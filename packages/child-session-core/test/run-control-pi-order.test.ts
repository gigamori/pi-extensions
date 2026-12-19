import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import { type AssistantMessage, createAssistantMessageEventStream, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { getModel } from "@earendil-works/pi-ai/compat";
import {
	AgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	type SessionBeforeCompactEvent,
	type SessionBeforeCompactResult,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { createChildRunScope } from "../src/run-control.js";

function assistant(text: string, stopReason: "stop" | "aborted"): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-5-5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
}

const sessions: AgentSession[] = [];
const dirs: string[] = [];
afterEach(() => {
	for (const session of sessions.splice(0)) session.dispose();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function realSession(
	beforeAgentStart?: () => Promise<void>,
	onBeforeCompact?: (signal: AbortSignal, event: SessionBeforeCompactEvent) => Promise<SessionBeforeCompactResult>,
): Promise<{
	session: AgentSession;
	streams: string[];
	signals: boolean[];
}> {
	const cwd = mkdtempSync(join(tmpdir(), "pi-child-order-"));
	dirs.push(cwd);
	const model = getModel("anthropic", "claude-sonnet-5-5");
	if (!model) throw new Error("test model missing");
	const streams: string[] = [];
	const signals: boolean[] = [];
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: {
			model: onBeforeCompact ? { ...model, contextWindow: 2000 } : model,
			systemPrompt: "Test",
			tools: [],
		},
		streamFn: (_model, _context, options) => {
			const stream = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const stopped = options?.signal?.aborted ?? false;
				signals.push(stopped);
				streams.push(stopped ? "aborted" : "output");
				const message = assistant(stopped ? "" : "success", stopped ? "aborted" : "stop");
				if (onBeforeCompact) message.usage = { ...message.usage, input: 1700, totalTokens: 1700 };
				stream.push({ type: "start", partial: { ...message, content: [] } });
				if (stopped) stream.push({ type: "error", reason: "aborted", error: message });
				else stream.push({ type: "done", reason: "stop", message });
			});
			return stream;
		},
	});
	const settingsManager = SettingsManager.inMemory({
		compaction: { enabled: !!onBeforeCompact, reserveTokens: 500, keepRecentTokens: 1 },
		retry: { enabled: false },
	});
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir: cwd,
		settingsManager,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		...(beforeAgentStart || onBeforeCompact
			? {
					extensionFactories: [
						(pi) => {
							if (beforeAgentStart) pi.on("before_agent_start", beforeAgentStart);
							if (onBeforeCompact)
								pi.on("session_before_compact", (event) => onBeforeCompact(event.signal, event));
						},
					],
				}
			: {}),
	});
	await resourceLoader.reload();
	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsPath: null,
		refreshOnCreate: false,
	});
	await modelRuntime.setRuntimeApiKey("anthropic", "test-key");
	const session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(cwd),
		settingsManager,
		cwd,
		modelRuntime,
		resourceLoader,
		initialActiveToolNames: [],
	});
	sessions.push(session);
	await session.bindExtensions({});
	if (onBeforeCompact) {
		const history = assistant("history", "stop");
		history.usage = { ...history.usage, input: 1, totalTokens: 1 };
		history.timestamp = Date.now() - 500;
		session.sessionManager.appendMessage({ role: "user", content: "old prompt", timestamp: Date.now() - 1000 });
		session.sessionManager.appendMessage(history);
		session.agent.state.messages = session.sessionManager.buildSessionContext().messages;
	}
	return { session, streams, signals };
}

function waitForSignal(): { promise: Promise<void>; release: () => void } {
	let release = () => {};
	const promise = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { promise, release };
}

describe("pi AgentSession event ordering against the installed SDK", () => {
	it("seals a stop during before_agent_start: no assistant output after agent_start", async () => {
		const entered = waitForSignal();
		const gate = waitForSignal();
		const { session, streams } = await realSession(async () => {
			entered.release();
			await gate.promise;
		});
		const scope = createChildRunScope({ parentKey: "host", stopGraceSeconds: 1 });
		const starts: string[] = [];
		session.subscribe((event) => {
			if (event.type === "agent_start") starts.push(event.type);
		});
		const running = scope.run(session, "hi");
		await entered.promise;
		scope.requestStop("cancel");
		gate.release();
		const result = await running;
		scope.close();
		expect(result.outcome).toBe("stopped");
		expect(starts).toHaveLength(1);
		expect(streams).not.toContain("output");
		expect(
			session.messages.some(
				(message) =>
					message.role === "assistant" &&
					message.content.some((block) => block.type === "text" && block.text === "success"),
			),
		).toBe(false);
	});

	it("does not start a queued continuation after stop during agent_end", async () => {
		const { session, streams, signals } = await realSession();
		let settled = false;
		session.subscribe((event) => {
			if (event.type === "agent_settled") settled = true;
		});
		const scope = createChildRunScope({ parentKey: "host", stopGraceSeconds: 1 });
		let starts = 0;
		let ends = 0;
		session.subscribe((event) => {
			if (event.type === "agent_start") starts++;
			if (event.type === "agent_end" && ++ends === 1) {
				scope.requestStop("cancel");
				session.agent.followUp({
					role: "user",
					content: [{ type: "text", text: "late follow-up" }],
					timestamp: Date.now(),
				});
			}
		});
		const result = await scope.run(session, "hi");
		scope.close();
		expect(result.outcome).toBe("stopped");
		expect(starts).toBe(1);
		expect(ends).toBe(1);
		expect(settled).toBe(true);
		expect(result.settledAt).toEqual(expect.any(String));
		expect(session.isStreaming).toBe(false);
		expect(session.agent.hasQueuedMessages()).toBe(true);
		expect(signals).toEqual([false]);
		expect(session.sessionManager.getEntries().filter((entry) => entry.type === "compaction")).toHaveLength(0);
		expect(streams.filter((stream) => stream === "output")).toHaveLength(1);
		expect(
			session.messages.filter(
				(message) =>
					message.role === "assistant" &&
					message.content.some((block) => block.type === "text" && block.text === "success"),
			),
		).toHaveLength(1);
	});

	it("does not start post-run auto-compaction after stop during agent_end", async () => {
		const order: string[] = [];
		const { session, streams } = await realSession(undefined, async (signal) => {
			order.push(signal.aborted ? "hook:already-aborted" : "hook:live");
			if (signal.aborted) return { cancel: true };
			return new Promise<{ cancel: true }>((resolve) => {
				signal.addEventListener(
					"abort",
					() => {
						order.push("hook:aborted");
						resolve({ cancel: true });
					},
					{ once: true },
				);
			});
		});
		const scope = createChildRunScope({ parentKey: "host", stopGraceSeconds: 0.2 });
		session.subscribe((event) => {
			if (event.type === "agent_end") {
				order.push("agent_end");
				scope.requestStop("cancel");
			}
			if (event.type === "compaction_start") order.push("compaction_start");
			if (event.type === "compaction_end") order.push(`compaction_end:${event.aborted}`);
			if (event.type === "agent_settled") order.push("agent_settled");
		});
		const result = await scope.run(session, "hi");
		scope.close();
		expect(result).toMatchObject({ outcome: "stopped", cause: "cancel", settledAt: expect.any(String) });
		expect(order).toEqual(["agent_end", "agent_settled"]);
		expect(session.isStreaming).toBe(false);
		expect(
			session.messages.filter(
				(message) =>
					message.role === "assistant" &&
					message.content.some((block) => block.type === "text" && block.text === "success"),
			),
		).toHaveLength(1);
		expect(streams).toEqual(["output"]);
		expect(session.sessionManager.getEntries().filter((entry) => entry.type === "compaction")).toHaveLength(0);
	});

	it("starts queued continuation when no stop is requested", async () => {
		const { session, streams, signals } = await realSession();
		const scope = createChildRunScope({ parentKey: "host", stopGraceSeconds: 1 });
		let starts = 0;
		let ends = 0;
		let settled = false;
		session.subscribe((event) => {
			if (event.type === "agent_start") starts++;
			if (event.type === "agent_end" && ++ends === 1)
				session.agent.followUp({
					role: "user",
					content: [{ type: "text", text: "follow-up control" }],
					timestamp: Date.now(),
				});
			if (event.type === "agent_settled") settled = true;
		});
		const result = await scope.run(session, "hi");
		scope.close();
		expect(result).toMatchObject({ outcome: "completed", settledAt: expect.any(String) });
		expect(starts).toBe(2);
		expect(ends).toBe(2);
		expect(settled).toBe(true);
		expect(session.isStreaming).toBe(false);
		expect(session.agent.hasQueuedMessages()).toBe(false);
		expect(streams).toEqual(["output", "output"]);
		expect(signals).toEqual([false, false]);
		expect(
			session.messages.filter(
				(message) =>
					message.role === "assistant" &&
					message.content.some((block) => block.type === "text" && block.text === "success"),
			),
		).toHaveLength(2);
	});

	it("aborts compaction after the live hook entry barrier without returning before settlement", async () => {
		const entered = waitForSignal();
		const release = waitForSignal();
		const order: string[] = [];
		let compactionSignal: AbortSignal | undefined;
		const { session, streams } = await realSession(undefined, async (signal) => {
			compactionSignal = signal;
			order.push(signal.aborted ? "hook:already-aborted" : "hook:live");
			entered.release();
			await release.promise;
			order.push(signal.aborted ? "hook:aborted" : "hook:live-after-release");
			return { cancel: true };
		});
		const scope = createChildRunScope({ parentKey: "host", stopGraceSeconds: 1 });
		session.subscribe((event) => {
			if (event.type === "agent_end" || event.type === "compaction_start" || event.type === "agent_settled")
				order.push(event.type);
			if (event.type === "compaction_end") order.push(`compaction_end:${event.aborted}`);
		});
		let returned = false;
		const running = scope.run(session, "hi").then((result) => {
			returned = true;
			return result;
		});
		await entered.promise;
		expect(order).toEqual(["agent_end", "compaction_start", "hook:live"]);
		expect(compactionSignal?.aborted).toBe(false);
		scope.requestStop("cancel");
		expect(compactionSignal?.aborted).toBe(true);
		await Promise.resolve();
		expect(returned).toBe(false);
		release.release();
		const result = await running;
		scope.close();
		expect(result).toMatchObject({ outcome: "stopped", cause: "cancel", settledAt: expect.any(String) });
		expect(order).toEqual([
			"agent_end",
			"compaction_start",
			"hook:live",
			"hook:aborted",
			"compaction_end:true",
			"agent_settled",
		]);
		expect(streams).toEqual(["output"]);
		expect(session.isStreaming).toBe(false);
		expect(
			session.messages.some(
				(message) =>
					message.role === "assistant" &&
					message.content.some((block) => block.type === "text" && block.text === "success"),
			),
		).toBe(true);
		expect(session.sessionManager.getEntries().filter((entry) => entry.type === "compaction")).toHaveLength(0);
	});

	it("stops at compaction_start with the target controller installed before the hook", async () => {
		let hooks = 0;
		const order: string[] = [];
		const { session, streams } = await realSession(undefined, async () => {
			hooks++;
			return { cancel: true };
		});
		const scope = createChildRunScope({ parentKey: "host", stopGraceSeconds: 1 });
		session.subscribe((event) => {
			if (event.type === "agent_end" || event.type === "compaction_start" || event.type === "agent_settled")
				order.push(event.type);
			if (event.type === "compaction_start") scope.requestStop("cancel");
			if (event.type === "compaction_end") order.push(`compaction_end:${event.aborted}`);
		});
		const result = await scope.run(session, "hi");
		scope.close();
		expect(result).toMatchObject({ outcome: "stopped", cause: "cancel", settledAt: expect.any(String) });
		expect(order).toEqual(["agent_end", "compaction_start", "compaction_end:true", "agent_settled"]);
		expect(hooks).toBe(0);
		expect(streams).toEqual(["output"]);
		expect(session.isStreaming).toBe(false);
		expect(session.sessionManager.getEntries().filter((entry) => entry.type === "compaction")).toHaveLength(0);
	});

	it("stops compaction when a listener added after the run requests the stop at compaction_start", async () => {
		let hooks = 0;
		const order: string[] = [];
		const { session, streams } = await realSession(undefined, async () => {
			hooks++;
			return { cancel: true };
		});
		const scope = createChildRunScope({ parentKey: "host", stopGraceSeconds: 1 });
		const running = scope.run(session, "hi");
		session.subscribe((event) => {
			if (event.type === "agent_end" || event.type === "compaction_start" || event.type === "agent_settled")
				order.push(event.type);
			if (event.type === "compaction_start") scope.requestStop("cancel");
			if (event.type === "compaction_end") order.push(`compaction_end:${event.aborted}`);
		});
		const result = await running;
		scope.close();
		expect(result).toMatchObject({ outcome: "stopped", cause: "cancel", settledAt: expect.any(String) });
		expect(order).toEqual(["agent_end", "compaction_start", "compaction_end:true", "agent_settled"]);
		expect(hooks).toBe(0);
		expect(streams).toEqual(["output"]);
		expect(session.isStreaming).toBe(false);
		expect(session.sessionManager.getEntries().filter((entry) => entry.type === "compaction")).toHaveLength(0);
	});

	it("persists controlled post-run compaction when no stop is requested", async () => {
		let hooks = 0;
		const order: string[] = [];
		const { session, streams } = await realSession(undefined, async (signal, event) => {
			hooks++;
			expect(signal.aborted).toBe(false);
			return {
				compaction: {
					summary: "controlled summary",
					firstKeptEntryId: event.preparation.firstKeptEntryId,
					tokensBefore: event.preparation.tokensBefore,
				},
			};
		});
		const scope = createChildRunScope({ parentKey: "host", stopGraceSeconds: 1 });
		session.subscribe((event) => {
			if (event.type === "agent_end" || event.type === "compaction_start" || event.type === "agent_settled")
				order.push(event.type);
			if (event.type === "compaction_end") order.push(`compaction_end:${event.aborted}`);
		});
		const result = await scope.run(session, "hi");
		scope.close();
		expect(result).toMatchObject({ outcome: "completed", settledAt: expect.any(String) });
		expect(hooks).toBe(1);
		expect(order).toEqual(["agent_end", "compaction_start", "compaction_end:false", "agent_settled"]);
		expect(streams).toEqual(["output"]);
		expect(session.isStreaming).toBe(false);
		expect(session.sessionManager.getEntries().filter((entry) => entry.type === "compaction")).toMatchObject([
			{ summary: "controlled summary" },
		]);
		expect(
			session.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "message" && entry.message.role === "assistant"),
		).toHaveLength(2);
	});
});
