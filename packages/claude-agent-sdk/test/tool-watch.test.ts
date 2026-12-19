import type { Context } from "@earendil-works/pi-ai";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => ({ query: vi.fn(), createSdkMcpServer: vi.fn() }));
vi.mock("@anthropic-ai/claude-agent-sdk", () => sdk);

import {
	buildToolWatchPromptNote,
	createPiClaudeAgentExtension,
	hydrateToolWatchStateFromEntries,
	TOOL_WATCH_CUSTOM_TYPE,
} from "../index.ts";



const MAX_LEDGER_TOOL_RESULTS = 4;
const MAX_LEDGER_TOOL_CONTENT_CHARS = 1200;



let keyCounter = 0;
function freshSessionKey(): string {
	keyCounter += 1;
	return `test-session-${keyCounter}`;
}

function assistantToolCallMessage(id: string, name: string, timestamp: number) {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id, name, arguments: {}, partialJson: "", index: 0 }],
		timestamp,
	};
}

function toolResultMessage(toolCallId: string) {
	return { role: "toolResult", toolCallId, toolName: "x", content: [] };
}

function contextWithMissingToolCalls(count: number): Context {
	const messages = [];
	for (let i = 0; i < count; i++) {
		messages.push(assistantToolCallMessage(`call-${i}`, `tool-${i}`, i));

	}
	return { messages } as unknown as Context;
}

describe("buildToolWatchPromptNote — missing tool call cap visibility (class A)", () => {
	it("returns undefined when nothing is missing", () => {
		const sessionKey = freshSessionKey();
		const context = { messages: [] } as unknown as Context;
		expect(buildToolWatchPromptNote(sessionKey, context)).toBeUndefined();
	});

	it("omits the shown/total header when the missing count is at or under the cap", () => {
		const sessionKey = freshSessionKey();
		const context = contextWithMissingToolCalls(MAX_LEDGER_TOOL_RESULTS);
		const note = buildToolWatchPromptNote(sessionKey, context);
		expect(note).not.toContain("missing tool results shown");
	});

	it("adds a shown/total header once the missing count exceeds the cap", () => {
		const sessionKey = freshSessionKey();
		const context = contextWithMissingToolCalls(MAX_LEDGER_TOOL_RESULTS + 2);
		const note = buildToolWatchPromptNote(sessionKey, context);
		expect(note).toContain(`(${MAX_LEDGER_TOOL_RESULTS} of ${MAX_LEDGER_TOOL_RESULTS + 2} missing tool results shown)`);
	});
});

describe("buildToolWatchPromptNote — recovered content char total visibility (class A)", () => {
	afterEach(() => {

	});

	it("shows no char-count note when the recovered content was never clipped", () => {
		const sessionKey = freshSessionKey();
		hydrateToolWatchStateFromEntries(sessionKey, [
			{
				type: "custom",
				customType: TOOL_WATCH_CUSTOM_TYPE,
				data: {
					type: "tool_execution_end",
					toolCallId: "call-0",
					toolName: "read",
					content: "short result",
					originalLength: "short result".length,
					isError: false,
					timestamp: 100,
				},
			},
		]);
		const context = contextWithMissingToolCalls(1);
		const note = buildToolWatchPromptNote(sessionKey, context);
		expect(note).toContain("TOOL RESULT (recovered read, id=call-0, status=ok):");
		expect(note).not.toContain("shown");
		expect(note).not.toContain("chars)");
	});

	it("shows shown-of-total chars when the ledger's second clip (1200) cuts the content", () => {
		const sessionKey = freshSessionKey();
		const original = "x".repeat(3000);
		hydrateToolWatchStateFromEntries(sessionKey, [
			{
				type: "custom",
				customType: TOOL_WATCH_CUSTOM_TYPE,
				data: {
					type: "tool_execution_end",
					toolCallId: "call-0",
					toolName: "bash",
					content: original,
					originalLength: original.length,
					isError: false,
					timestamp: 100,
				},
			},
		]);
		const context = contextWithMissingToolCalls(1);
		const note = buildToolWatchPromptNote(sessionKey, context);
		expect(note).toContain(`(shown ${MAX_LEDGER_TOOL_CONTENT_CHARS} of 3000 chars)`);
	});

	it("preserves the pre-first-clip total across a two-stage clip (4000, then 1200)", () => {
		const sessionKey = freshSessionKey();



		hydrateToolWatchStateFromEntries(sessionKey, [
			{
				type: "custom",
				customType: TOOL_WATCH_CUSTOM_TYPE,
				data: {
					type: "tool_execution_end",
					toolCallId: "call-0",
					toolName: "bash",
					content: "x".repeat(4000),
					originalLength: 50000,
					isError: false,
					timestamp: 100,
				},
			},
		]);
		const context = contextWithMissingToolCalls(1);
		const note = buildToolWatchPromptNote(sessionKey, context);
		expect(note).toContain(`(shown ${MAX_LEDGER_TOOL_CONTENT_CHARS} of 50000 chars)`);
	});

	it("falls back to the stored content's own length for a legacy entry with no originalLength field", () => {
		const sessionKey = freshSessionKey();
		hydrateToolWatchStateFromEntries(sessionKey, [
			{
				type: "custom",
				customType: TOOL_WATCH_CUSTOM_TYPE,
				data: {
					type: "tool_execution_end",
					toolCallId: "call-0",
					toolName: "bash",
					content: "short",

					isError: false,
					timestamp: 100,
				},
			},
		]);
		const context = contextWithMissingToolCalls(1);
		const note = buildToolWatchPromptNote(sessionKey, context);
		expect(note).not.toContain("shown");
	});
});

describe("hydrateToolWatchStateFromEntries — toolResult message replay carries originalLength (class A)", () => {
	it("records the pre-clip length from a replayed toolResult message's own content", () => {
		const sessionKey = freshSessionKey();
		const longText = "y".repeat(2000);
		hydrateToolWatchStateFromEntries(sessionKey, [
			{
				type: "message",
				message: {
					role: "toolResult",
					toolCallId: "call-0",
					toolName: "grep",
					content: [{ type: "text", text: longText }],
					isError: false,
					timestamp: 100,
				},
			},
		]);
		const context = contextWithMissingToolCalls(1);
		const note = buildToolWatchPromptNote(sessionKey, context);
		expect(note).toContain(`(shown ${MAX_LEDGER_TOOL_CONTENT_CHARS} of 2000 chars)`);
	});
});

type Handler = (event: unknown, ctx: unknown) => unknown;

function fakePi() {
	const handlers = new Map<string, Handler[]>();
	const pi = new Proxy({} as Record<string | symbol, unknown>, {
		get(_target, prop) {
			if (prop === "then") return undefined;
			if (prop === "on") {
				return (event: string, handler: Handler) => {
					handlers.set(event, [...(handlers.get(event) ?? []), handler]);
				};
			}
			if (prop === "events") return { on: () => () => {}, emit: () => {} };
			return () => undefined;
		},
	});
	const fire = async (event: string, payload: unknown, ctx: unknown) => {
		for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
	};
	return { pi: pi as never, fire };
}

describe("tool_execution_end subscriber — calls that another tool made", () => {
	const PROVIDER = "pi-claude-agent-sdk";
	let agentDir: string;
	let previousAgent: string | undefined;
	let previousExe: string | undefined;

	beforeAll(() => {
		previousAgent = process.env.PI_CODING_AGENT_DIR;
		previousExe = process.env.CLAUDE_CODE_EXECUTABLE;
		agentDir = mkdtempSync(path.join(tmpdir(), "pi-tool-watch-agent-"));
		process.env.PI_CODING_AGENT_DIR = agentDir;
		process.env.CLAUDE_CODE_EXECUTABLE = path.join(agentDir, "claude-stub");
		sdk.query.mockImplementation(() => ({
			supportedModels: async () => [{ value: "sonnet", displayName: "Sonnet", description: "Sonnet" }],
			initializationResult: async () => ({}),
			return: async () => ({ done: true }),
			close: () => {},
		}));
	});

	afterAll(() => {
		if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgent;
		if (previousExe === undefined) delete process.env.CLAUDE_CODE_EXECUTABLE;
		else process.env.CLAUDE_CODE_EXECUTABLE = previousExe;
		rmSync(agentDir, { recursive: true, force: true });
	});

	function session(providerId = PROVIDER) {
		const { pi, fire } = fakePi();
		createPiClaudeAgentExtension({ onProviderError: () => {} })(pi);
		const appended: Array<{ customType: string; data: any }> = [];
		const sessionId = `watch-${Math.random().toString(36).slice(2)}`;
		const ctx = {
			model: { provider: providerId },
			sessionManager: {
				getSessionId: () => sessionId,
				appendCustomEntry: (customType: string, data: unknown) => {
					appended.push({ customType, data });
					return `entry-${appended.length}`;
				},
			},
		};
		const end = (toolName: string, text: string, ids: object) =>
			fire(
				"tool_execution_end",
				{
					type: "tool_execution_end",
					toolName,
					isError: false,
					result: { content: [{ type: "text", text }], details: {} },
					...ids,
				},
				ctx,
			);
		return { end, appended, key: `session:${sessionId}` };
	}

	const topLevel = (id: string) => ({ toolCallId: id });
	const nested = (parent: string, n: number) => ({ toolCallId: `${parent}/${n}`, parentToolCallId: parent });
	const missingResultOf = (id: string, name: string) =>
		({
			messages: [{ role: "assistant", content: [{ type: "toolCall", id, name, arguments: {} }], timestamp: 1 }],
		}) as unknown as Context;

	it("records the end of a call the model issued", async () => {
		const s = session();
		await s.end("call_tool", "outer", topLevel("call-1"));
		expect(s.appended.map((e) => e.customType)).toEqual([TOOL_WATCH_CUSTOM_TYPE]);
		expect(s.appended[0]?.data).toMatchObject({ toolCallId: "call-1", toolName: "call_tool", content: "outer" });
		const note = buildToolWatchPromptNote(s.key, missingResultOf("call-1", "call_tool"));
		expect(note).toContain("recovered");
		expect(note).toContain("id=call-1, status=ok");
	});

	it("appends no entry for the end of a nested call", async () => {
		const s = session();
		await s.end("read", "inner", nested("call-1", 1));
		await s.end("call_tool", "outer", topLevel("call-1"));
		expect(s.appended.map((e) => e.data.toolCallId)).toEqual(["call-1"]);
	});

	it("keeps a nested call out of the tracked results a missing model call is recovered from", async () => {
		const s = session();
		await s.end("read", "inner", nested("call-1", 1));
		const note = buildToolWatchPromptNote(s.key, missingResultOf("call-1/1", "read"));
		expect(note, "a nested end must not be tracked").toContain("missing execution");
		expect(note).not.toContain("inner");
	});

	it("does not let nested calls push a model call's result out of the 256 tracked", async () => {
		const s = session();
		await s.end("call_tool", "first", topLevel("call-1"));
		for (let i = 1; i <= 300; i++) await s.end("read", "later", nested("call-2", i));
		const note = buildToolWatchPromptNote(s.key, missingResultOf("call-1", "call_tool"));
		expect(note).toContain("id=call-1, status=ok");
		expect(note).toContain("first");
	});

	it("still drops the oldest model call's result after 256 later model calls", async () => {
		const s = session();
		await s.end("read", "first", topLevel("call-1"));
		for (let i = 0; i < 256; i++) await s.end("read", "later", topLevel(`call-${i + 2}`));
		const note = buildToolWatchPromptNote(s.key, missingResultOf("call-1", "read"));
		expect(note).toContain("missing execution");
		expect(note).not.toContain("first");
	});

	it("records nothing for another provider, whichever made the call", async () => {
		const s = session("faux");
		await s.end("read", "inner", nested("call-1", 1));
		await s.end("call_tool", "outer", topLevel("call-1"));
		expect(s.appended).toEqual([]);
	});
});
