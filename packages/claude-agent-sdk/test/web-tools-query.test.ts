import type { Model } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import {
	compareWebInput,
	formatWebResult,
	runWebQuery,
	WEB_QUERY_SYSTEM_PROMPT,
	type WebQueryDeps,
	type WebQueryInput,
	type WebSdkQuery,
} from "../web-tools.ts";

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query: vi.fn(), createSdkMcpServer: vi.fn() }));

const model = { id: "claude-sonnet-5-5", provider: "pi-claude-agent-sdk" } as Model<any>;
const SEARCH: WebQueryInput = { kind: "search", query: "pi release notes" };
const FETCH: WebQueryInput = { kind: "fetch", url: "https://example.com/", prompt: "title?" };
const searchOutput = {
	query: "pi release notes",
	results: [{ tool_use_id: "srv1", content: [{ title: "Release 1.0.2", url: "https://example.com/r" }] }, "Commentary line."],
	durationSeconds: 1.2,
	searchCount: 1,
};
const fetchOutput = { bytes: 10, code: 200, codeText: "OK", result: "Example Domain", durationMs: 5, url: "https://example.com/" };

type Step = Record<string, unknown> | { hang: Promise<unknown> } | { throw: Error };

const toolUse = (id: string, name: string, input: unknown, parent: string | null = null) => ({
	type: "assistant",
	parent_tool_use_id: parent,
	message: { content: [{ type: "tool_use", id, name, input }] },
});
const toolResult = (id: string, structured: unknown, opts: { isError?: boolean; text?: string; parent?: string | null } = {}) => ({
	type: "user",
	parent_tool_use_id: opts.parent ?? null,
	message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: opts.isError === true, content: opts.text ?? "raw" }] },
	tool_use_result: structured,
});
const assistantText = (text: string) => ({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text }] } });
const resultMsg = (subtype = "error_during_execution") => ({
	type: "result",
	subtype,
	is_error: subtype !== "success",
	usage: { input_tokens: 3, output_tokens: 4 },
	modelUsage: { "claude-sonnet-5-5": { inputTokens: 3 } },
});

function fakeQuery(steps: Step[], opts: { interruptRejects?: boolean; closeThrows?: boolean } = {}) {
	const interrupt = vi.fn(() => (opts.interruptRejects ? Promise.reject(new Error("interrupt boom")) : Promise.resolve()));
	const close = vi.fn(() => {
		if (opts.closeThrows) throw new Error("close boom");
	});
	const returned = vi.fn(async () => ({ done: true, value: undefined }));
	const q: WebSdkQuery = {
		interrupt,
		close,
		[Symbol.asyncIterator]() {
			let i = 0;
			return {
				async next() {
					if (i >= steps.length) return { done: true, value: undefined };
					const step = steps[i++] as Record<string, unknown>;
					if ("hang" in step) {
						await (step.hang as Promise<unknown>);
						return { done: false, value: (step as { then?: unknown }).then ?? undefined };
					}
					if ("throw" in step) throw step.throw as Error;
					return { done: false, value: step };
				},
				return: returned,
			};
		},
	};
	return { q, interrupt, close, returned };
}

function deps(q: WebSdkQuery, extra: Partial<WebQueryDeps> = {}) {
	const query = vi.fn((_args: { prompt: string; options: Record<string, unknown> }) => q);
	const buildOptions = vi.fn((params: { model: Model<any>; cwd: string; projectTrusted: boolean; systemPrompt: string; sessionKey: string | undefined }) => ({
		cwd: params.cwd,
		model: params.model.id,
		tools: [],
		permissionMode: "dontAsk",
		includePartialMessages: true,
		systemPrompt: params.systemPrompt,
		title: params.sessionKey ?? "pi",
		persistSession: false,
		settingSources: [],
		mcpServers: { cc: {} },
		thinking: { type: "disabled" },
	}));
	return { query, buildOptions, d: { query, buildOptions, deadlineMs: 500, cleanupWaitMs: 30, ...extra } as WebQueryDeps };
}

const run = (signal?: AbortSignal, projectTrusted?: boolean) => ({ model, cwd: "/path/to/project", projectTrusted, signal, sessionKey: "sess-1" });

describe("runWebQuery options", () => {
	it("limits the query to the one built-in tool, without partial messages or MCP, and keeps the base isolation", async () => {
		const { q } = fakeQuery([toolUse("t1", "WebSearch", { query: SEARCH.query }), toolResult("t1", searchOutput), resultMsg()]);
		const { query, buildOptions, d } = deps(q);
		const outcome = await runWebQuery(SEARCH, run(), d);
		expect(outcome.ok).toBe(true);
		expect(buildOptions).toHaveBeenCalledWith({ model, cwd: "/path/to/project", projectTrusted: false, systemPrompt: WEB_QUERY_SYSTEM_PROMPT, sessionKey: "sess-1" });
		const { options, prompt } = query.mock.calls[0][0];
		expect(options.tools).toEqual(["WebSearch"]);
		expect(options.allowedTools).toEqual(["WebSearch"]);
		expect(options.includePartialMessages).toBe(false);
		expect(options).not.toHaveProperty("mcpServers");
		expect(options.systemPrompt).toBe(WEB_QUERY_SYSTEM_PROMPT);
		expect(options.model).toBe("claude-sonnet-5-5");
		expect(options.persistSession).toBe(false);
		expect(options.title).toBe("sess-1");
		expect(options.settingSources).toEqual([]);
		expect(options.abortController).toBeInstanceOf(AbortController);
		expect(prompt).toContain("WebSearch");
		expect(prompt).toContain(JSON.stringify({ query: SEARCH.query }));
	});

	it("passes the run's project trust to the option builder, and treats an absent trust as untrusted", async () => {
		const trusted = fakeQuery([toolUse("t1", "WebSearch", { query: SEARCH.query }), toolResult("t1", searchOutput), resultMsg()]);
		const withTrust = deps(trusted.q);
		await runWebQuery(SEARCH, run(undefined, true), withTrust.d);
		expect(withTrust.buildOptions.mock.calls[0][0].projectTrusted).toBe(true);
		const bare = fakeQuery([toolUse("t1", "WebSearch", { query: SEARCH.query }), toolResult("t1", searchOutput), resultMsg()]);
		const withoutTrust = deps(bare.q);
		await runWebQuery(SEARCH, run(), withoutTrust.d);
		expect(withoutTrust.buildOptions.mock.calls[0][0].projectTrusted).toBe(false);
	});

	it("uses WebFetch for a fetch", async () => {
		const { q } = fakeQuery([toolUse("f1", "WebFetch", { url: FETCH.url, prompt: "title?" }), toolResult("f1", fetchOutput), resultMsg()]);
		const { query, d } = deps(q);
		const outcome = await runWebQuery(FETCH, run(), d);
		expect(outcome.ok).toBe(true);
		expect(query.mock.calls[0][0].options.tools).toEqual(["WebFetch"]);
		expect(query.mock.calls[0][0].options.allowedTools).toEqual(["WebFetch"]);
	});
});

describe("runWebQuery result matching and stop", () => {
	it("holds the first structured result, interrupts, waits for the terminal result and closes once; the summary is not used", async () => {
		const { q, interrupt, close } = fakeQuery([
			toolUse("t1", "WebSearch", { query: SEARCH.query }),
			toolResult("t1", searchOutput),
			assistantText("SUMMARY THAT MUST NOT BE USED"),
			resultMsg("error_during_execution"),
		]);
		const outcome = await runWebQuery(SEARCH, run(), deps(q).d);
		expect(outcome.ok).toBe(true);
		if (!outcome.ok) return;
		expect(outcome.toolUseId).toBe("t1");
		expect(outcome.output).toEqual(searchOutput);
		expect(outcome.terminal).toBe("error_during_execution");
		expect(outcome.usage).toMatchObject({ status: "reported", resultSubtype: "error_during_execution" });
		expect(interrupt).toHaveBeenCalledTimes(1);
		expect(close).toHaveBeenCalledTimes(1);
		const text = formatWebResult(SEARCH, outcome.output);
		expect(text).toContain("Release 1.0.2 — https://example.com/r");
		expect(text).toContain("Commentary line.");
		expect(text).not.toContain("SUMMARY");
	});

	it("does not carry a thinking block the CLI reports before the tool call into the result", async () => {
		const thinking = (text: string) => ({
			type: "assistant",
			parent_tool_use_id: null,
			message: { content: [{ type: "thinking", thinking: text, signature: "c2ln" }] },
			thinking_display: "updates",
		});
		const { q } = fakeQuery([
			{ type: "system", subtype: "thinking_tokens", estimated_tokens: 5, estimated_tokens_delta: 5 },
			thinking("THINKING-MARKER before the call"),
			toolUse("t1", "WebSearch", { query: SEARCH.query }),
			toolResult("t1", searchOutput, { text: "Web search results" }),
			{ type: "user", parent_tool_use_id: null, message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } },
			resultMsg("error_during_execution"),
		]);
		const outcome = await runWebQuery(SEARCH, run(), deps(q).d);
		expect(outcome.ok).toBe(true);
		if (!outcome.ok) return;
		expect(outcome.output).toEqual(searchOutput);
		expect(outcome.warnings).toEqual([]);
		expect(JSON.stringify(outcome)).not.toContain("THINKING");
		expect(formatWebResult(SEARCH, outcome.output)).not.toContain("THINKING");
	});

	it("keeps the thinking out of the failure when the model answers with thinking and text only", async () => {
		const { q } = fakeQuery([
			{ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "thinking", thinking: "THINKING-MARKER", signature: "c2ln" }] } },
			assistantText("an answer without the tool"),
			resultMsg("success"),
		]);
		const outcome = await runWebQuery(SEARCH, run(), deps(q).d);
		expect(outcome.ok).toBe(false);
		if (outcome.ok) return;
		expect(outcome.reason).toBe("no-tool-call");
		expect(JSON.stringify(outcome)).not.toContain("THINKING");
	});

	it("formats a fetch with URL, HTTP code and the prompt-applied result", async () => {
		const { q } = fakeQuery([toolUse("f1", "WebFetch", { url: FETCH.url, prompt: "title?" }), toolResult("f1", fetchOutput), resultMsg()]);
		const outcome = await runWebQuery(FETCH, run(), deps(q).d);
		expect(outcome.ok).toBe(true);
		if (!outcome.ok) return;
		expect(formatWebResult(FETCH, outcome.output)).toBe("URL: https://example.com/\nHTTP 200 OK\n\nExample Domain");
	});

	it("fails with kind and model when the model answers without calling the tool", async () => {
		const { q } = fakeQuery([assistantText("I think the answer is X"), resultMsg("success")]);
		const outcome = await runWebQuery(SEARCH, run(), deps(q).d);
		expect(outcome).toMatchObject({ ok: false, reason: "no-tool-call", kind: "search", model: "claude-sonnet-5-5" });
		if (outcome.ok) return;
		expect(outcome.message).toContain("claude-sonnet-5-5");
		expect(outcome.message).not.toContain("the answer is X");
	});

	it("keeps an is_error tool_result as a failure with its body", async () => {
		const { q, interrupt } = fakeQuery([
			toolUse("f1", "WebFetch", { url: FETCH.url, prompt: "title?" }),
			toolResult("f1", "Error: getaddrinfo ENOTFOUND", { isError: true, text: "Error: getaddrinfo ENOTFOUND" }),
			resultMsg(),
		]);
		const outcome = await runWebQuery(FETCH, run(), deps(q).d);
		expect(outcome).toMatchObject({ ok: false, reason: "tool-error", body: "Error: getaddrinfo ENOTFOUND" });
		expect(interrupt).toHaveBeenCalledTimes(1);
	});

	it("rejects a result whose tool_use input differs, naming the field", async () => {
		const { q } = fakeQuery([toolUse("t1", "WebSearch", { query: "something else" }), toolResult("t1", searchOutput), resultMsg()]);
		const outcome = await runWebQuery(SEARCH, run(), deps(q).d);
		expect(outcome).toMatchObject({ ok: false, reason: "input-mismatch", mismatched: ["query"] });
	});

	it("compares domains as sets and treats a missing list as empty", () => {
		const input: WebQueryInput = { kind: "search", query: "q", allowed_domains: ["a.com", "b.com"] };
		expect(compareWebInput(input, { query: "q", allowed_domains: ["b.com", "a.com"] })).toEqual([]);
		expect(compareWebInput(input, { query: "q", allowed_domains: ["a.com"] })).toEqual(["allowed_domains"]);
		expect(compareWebInput({ kind: "search", query: "q" }, { query: "q", blocked_domains: [] })).toEqual([]);
		expect(compareWebInput(FETCH, { url: FETCH.url, prompt: "other" })).toEqual(["prompt"]);
	});

	it("does not adopt a tool_result of another id", async () => {
		const { q } = fakeQuery([toolUse("t1", "WebSearch", { query: SEARCH.query }), toolResult("t2", searchOutput), resultMsg()]);
		const outcome = await runWebQuery(SEARCH, run(), deps(q).d);
		expect(outcome).toMatchObject({ ok: false, reason: "no-tool-result" });
	});

	it("does not adopt a nested (inner agent) tool_use or tool_result", async () => {
		const { q } = fakeQuery([
			toolUse("n1", "WebSearch", { query: SEARCH.query }, "outer"),
			toolResult("n1", searchOutput, { parent: "outer" }),
			resultMsg(),
		]);
		const outcome = await runWebQuery(SEARCH, run(), deps(q).d);
		expect(outcome).toMatchObject({ ok: false, reason: "no-tool-call" });
	});

	it("rejects an output without the kind's required fields", async () => {
		const { q } = fakeQuery([toolUse("f1", "WebFetch", { url: FETCH.url, prompt: "title?" }), toolResult("f1", { code: 200, bytes: 1 }), resultMsg()]);
		const outcome = await runWebQuery(FETCH, run(), deps(q).d);
		expect(outcome).toMatchObject({ ok: false, reason: "invalid-shape" });
	});

	it("accepts a fetch output with only code, bytes and result (no url or codeText)", async () => {
		const { q } = fakeQuery([toolUse("f1", "WebFetch", { url: FETCH.url, prompt: "title?" }), toolResult("f1", { code: 200, bytes: 1, result: "x" }), resultMsg()]);
		const outcome = await runWebQuery(FETCH, run(), deps(q).d);
		expect(outcome.ok).toBe(true);
		if (!outcome.ok) return;
		expect(formatWebResult(FETCH, outcome.output)).toBe("URL: https://example.com/\nHTTP 200\n\nx");
	});

	it("keeps the first result and records an additional tool_use before stop as a warning", async () => {
		const { q } = fakeQuery([
			toolUse("t1", "WebSearch", { query: SEARCH.query }),
			toolUse("t2", "WebSearch", { query: SEARCH.query }),
			toolResult("t1", searchOutput),
			toolResult("t2", { query: "late", results: [] }),
			resultMsg(),
		]);
		const outcome = await runWebQuery(SEARCH, run(), deps(q).d);
		expect(outcome.ok).toBe(true);
		if (!outcome.ok) return;
		expect(outcome.toolUseId).toBe("t1");
		expect(outcome.warnings.some((w) => w.includes("additional WebSearch tool_use t2"))).toBe(true);
	});

	it("records usage as unavailable when no terminal result arrives within the cleanup wait", async () => {
		let release!: () => void;
		const hang = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { q, close } = fakeQuery([toolUse("t1", "WebSearch", { query: SEARCH.query }), toolResult("t1", searchOutput), { hang }]);
		const outcome = await runWebQuery(SEARCH, run(), deps(q).d);
		release();
		expect(outcome.ok).toBe(true);
		expect(outcome.usage).toEqual({ status: "unavailable" });
		expect(close).toHaveBeenCalledTimes(1);
	});

	it("separates a stream error after the held result from a failure", async () => {
		const { q } = fakeQuery([toolUse("t1", "WebSearch", { query: SEARCH.query }), toolResult("t1", searchOutput), { throw: new Error("process exited") }]);
		const outcome = await runWebQuery(SEARCH, run(), deps(q).d);
		expect(outcome.ok).toBe(true);
		expect(outcome.warnings.some((w) => w.includes("process exited"))).toBe(true);
	});

	it("fails on an iterator rejection before any result", async () => {
		const { q } = fakeQuery([{ throw: new Error("auth failed") }]);
		const outcome = await runWebQuery(SEARCH, run(), deps(q).d);
		expect(outcome).toMatchObject({ ok: false, reason: "sdk-error" });
		if (outcome.ok) return;
		expect(outcome.message).toContain("auth failed");
		expect(outcome.message).toContain("claude-sonnet-5-5");
	});

	it("fails when the stream ends without a result", async () => {
		const { q } = fakeQuery([toolUse("t1", "WebSearch", { query: SEARCH.query })]);
		const outcome = await runWebQuery(SEARCH, run(), deps(q).d);
		expect(outcome).toMatchObject({ ok: false, reason: "stream-ended" });
	});

	it("survives interrupt rejection and close failure, closing once", async () => {
		const { q, close } = fakeQuery([toolUse("t1", "WebSearch", { query: SEARCH.query }), toolResult("t1", searchOutput), resultMsg()], {
			interruptRejects: true,
			closeThrows: true,
		});
		const outcome = await runWebQuery(SEARCH, run(), deps(q).d);
		expect(outcome.ok).toBe(true);
		expect(close).toHaveBeenCalledTimes(1);
		await Promise.resolve();
		expect(outcome.warnings.some((w) => w.includes("close boom"))).toBe(true);
	});
});

describe("runWebQuery failures before and around the query", () => {
	it("does not start a query when already aborted", async () => {
		const { q } = fakeQuery([]);
		const { query, d } = deps(q);
		const controller = new AbortController();
		controller.abort();
		const outcome = await runWebQuery(SEARCH, run(controller.signal), d);
		expect(outcome).toMatchObject({ ok: false, reason: "aborted" });
		expect(query).not.toHaveBeenCalled();
	});

	it("fails when the query cannot be created or the options cannot be built", async () => {
		const throwing = { query: vi.fn(() => { throw new Error("spawn ENOENT"); }), buildOptions: vi.fn(() => ({})), deadlineMs: 100, cleanupWaitMs: 10 } as unknown as WebQueryDeps;
		expect(await runWebQuery(SEARCH, run(), throwing)).toMatchObject({ ok: false, reason: "sdk-error" });
		const badBuilder = { query: vi.fn(), buildOptions: vi.fn(() => { throw new Error("no executable"); }), deadlineMs: 100, cleanupWaitMs: 10 } as unknown as WebQueryDeps;
		expect(await runWebQuery(SEARCH, run(), badBuilder)).toMatchObject({ ok: false, reason: "sdk-error" });
		expect((badBuilder.query as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
	});

	it("aborts a running query, cleans up and fails", async () => {
		let release!: () => void;
		const hang = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { q, close, interrupt } = fakeQuery([toolUse("t1", "WebSearch", { query: SEARCH.query }), { hang }]);
		const { query, d } = deps(q);
		const controller = new AbortController();
		const pending = runWebQuery(SEARCH, run(controller.signal), d);
		await vi.waitFor(() => expect(query).toHaveBeenCalled());
		controller.abort();
		const outcome = await pending;
		release();
		expect(outcome).toMatchObject({ ok: false, reason: "aborted" });
		expect((query.mock.calls[0][0].options.abortController as AbortController).signal.aborted).toBe(true);
		expect(interrupt).toHaveBeenCalled();
		expect(close).toHaveBeenCalledTimes(1);
	});

	it("fails at the deadline and a late result does not turn it into success", async () => {
		let release!: () => void;
		const hang = new Promise<void>((resolve) => {
			release = resolve;
		});
		const late = { hang, then: toolResult("t1", searchOutput) };
		const { q, close } = fakeQuery([toolUse("t1", "WebSearch", { query: SEARCH.query }), late, resultMsg()]);
		const timer = setTimeout(release, 80);
		const outcome = await runWebQuery(SEARCH, run(), deps(q, { deadlineMs: 40, cleanupWaitMs: 10 }).d);
		await new Promise((resolve) => setTimeout(resolve, 100));
		clearTimeout(timer);
		expect(outcome, "the late tool_result arrives at 80 ms, after the 40 ms deadline, whether or not the runner is still reading: a runner without the deadline would hold it and return success").toMatchObject({
			ok: false,
			reason: "timeout",
		});
		expect(close).toHaveBeenCalledTimes(1);
	});

	it("an abort after the result was held still fails the call", async () => {
		let release!: () => void;
		const hang = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { q } = fakeQuery([toolUse("t1", "WebSearch", { query: SEARCH.query }), toolResult("t1", searchOutput), { hang }]);
		const { d } = deps(q, { cleanupWaitMs: 200 });
		const controller = new AbortController();
		const pending = runWebQuery(SEARCH, run(controller.signal), d);
		await new Promise((resolve) => setTimeout(resolve, 20));
		controller.abort();
		const outcome = await pending;
		release();
		expect(outcome).toMatchObject({ ok: false, reason: "aborted" });
	});
});

function interruptAwareQuery(answersInterrupt: boolean) {
	const log: string[] = [];
	let wake!: () => void;
	const woken = new Promise<void>((resolve) => {
		wake = resolve;
	});
	let park!: () => void;
	const parked = new Promise<void>((resolve) => {
		park = resolve;
	});
	const seen: { abortedAtInterrupt?: boolean; controller?: () => AbortController; parked: Promise<void> } = { parked };
	const q: WebSdkQuery = {
		interrupt: vi.fn(async () => {
			log.push("interrupt");
			seen.abortedAtInterrupt = seen.controller?.().signal.aborted;
			if (answersInterrupt) wake();
		}),
		close: vi.fn(() => {
			log.push("close");
		}),
		[Symbol.asyncIterator]() {
			let reads = 0;
			return {
				async next() {
					reads++;
					if (reads === 1) return { done: false, value: toolUse("t1", "WebSearch", { query: SEARCH.query }) };
					if (reads === 2) {
						park();
						await woken;
						await new Promise((resolve) => setTimeout(resolve, 5));
						log.push("result");
						return { done: false, value: resultMsg() };
					}
					return { done: true, value: undefined };
				},
				return: vi.fn(async () => ({ done: true, value: undefined })),
			};
		},
	};
	return { q, log, seen };
}

describe.each([
	{ stop: "abort", reason: "aborted" },
	{ stop: "deadline", reason: "timeout" },
] as const)("runWebQuery stop by $stop interrupts before it aborts", ({ stop, reason }) => {
	async function runUntilStopped(answersInterrupt: boolean, cleanupWaitMs: number) {
		const { q, log, seen } = interruptAwareQuery(answersInterrupt);
		const { query, d } = deps(q, { deadlineMs: stop === "deadline" ? 40 : 5000, cleanupWaitMs });
		query.mockImplementation((args) => {
			const controller = args.options.abortController as AbortController;
			seen.controller = () => controller;
			controller.signal.addEventListener("abort", () => log.push("abort"));
			return q;
		});
		const external = new AbortController();
		const started = Date.now();
		const pending = runWebQuery(SEARCH, run(stop === "abort" ? external.signal : undefined), d);
		if (stop === "abort") {
			await seen.parked;
			external.abort();
		}
		const outcome = await pending;
		return { outcome, log, seen, elapsed: Date.now() - started, controller: seen.controller!() };
	}

	it("an answered interrupt: the terminal result arrives before close and the query is never aborted", async () => {
		const { outcome, log, seen, controller } = await runUntilStopped(true, 500);
		expect(outcome).toMatchObject({ ok: false, reason });
		expect(seen.abortedAtInterrupt, "interrupt() must see a controller that is not aborted yet").toBe(false);
		expect(log, "interrupt, then the terminal result, then close").toEqual(["interrupt", "result", "close"]);
		expect(controller.signal.aborted, "an interrupt the CLI answered needs no abort").toBe(false);
	});

	it("an unanswered interrupt: close after the cleanup wait, then abort as the last fallback, within bounded time", async () => {
		const { outcome, log, seen, elapsed, controller } = await runUntilStopped(false, 30);
		expect(outcome).toMatchObject({ ok: false, reason });
		expect(seen.abortedAtInterrupt, "interrupt() must see a controller that is not aborted yet").toBe(false);
		expect(log, "interrupt, then close, then the abort fallback").toEqual(["interrupt", "close", "abort"]);
		expect(controller.signal.aborted).toBe(true);
		expect(elapsed, "the call returns within the cleanup wait after the stop").toBeLessThan(1500);
	});
});
