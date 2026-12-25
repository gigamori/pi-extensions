import { createCodemodeExtension } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { createToolLoopGuardExtension, isUnknownToolFailure } from "./index.js";

function textResult(text: string) {
	return { content: [{ type: "text", text }], details: {} };
}

type Handler = (event: unknown, ctx: unknown) => Promise<void> | void;

function setup(opts?: { sendThrows?: boolean }) {
	const handlers = new Map<string, Handler>();
	const sent: Array<{ customType?: string }> = [];
	const pi = {
		on(eventName: string, handler: Handler) {
			handlers.set(eventName, handler);
		},
		sendMessage(message: { customType?: string }) {
			if (opts?.sendThrows) throw new Error("sendMessage unavailable");
			sent.push(message);
		},
	};
	createToolLoopGuardExtension()(pi as never);
	return { handlers, sent };
}

function sessionCtx(sid: string) {
	let aborts = 0;
	return {
		ctx: { sessionManager: { getSessionId: () => sid }, abort: () => void aborts++ },
		aborts: () => aborts,
	};
}

const unknownFail = (toolName: string) => ({
	type: "tool_execution_end",
	toolName,
	isError: true,
	result: textResult(`Tool ${toolName} not found`),
});
type DirectCallError = (toolName: string, loadout: unknown) => string | undefined;

function piDirectCallError(): DirectCallError {
	const registered: Array<{ directCallError?: DirectCallError }> = [];
	const pi = {
		registerTool(definition: { directCallError?: DirectCallError }) {
			registered.push(definition);
		},
		on() {},
	};
	createCodemodeExtension()(pi as never);
	const directCallError = registered.find((tool) => tool.directCallError)?.directCallError;
	if (!directCallError) throw new Error("createCodemodeExtension registered no tool with directCallError");
	return directCallError;
}

const directCallText = (toolName: string) => {
	const text = piDirectCallError()(toolName, { declared: [], callable: [{ name: toolName }] });
	if (text === undefined) throw new Error(`pi gave no direct-call text for ${toolName}`);
	return text;
};
const directCallFail = (toolName: string) => ({
	type: "tool_execution_end",
	toolName,
	isError: true,
	result: textResult(directCallText(toolName)),
});
const success = (toolName: string) => ({
	type: "tool_execution_end",
	toolName,
	isError: false,
	result: textResult("ok"),
});
const liveError = (toolName: string) => ({
	type: "tool_execution_end",
	toolName,
	isError: true,
	result: textResult("command failed: exit 1"),
});

describe("tool-loop-guard body — consecutive unknown-tool abort", () => {
	it("aborts once after 3 consecutive unknown calls of the same tool", async () => {
		const { handlers, sent } = setup();
		const fire = handlers.get("tool_execution_end")!;
		const s = sessionCtx("sid-1");

		await fire(unknownFail("bash"), s.ctx);
		expect(s.aborts()).toBe(0);
		await fire(unknownFail("bash"), s.ctx);
		expect(s.aborts()).toBe(0);
		await fire(unknownFail("bash"), s.ctx);
		expect(s.aborts()).toBe(1);
		expect(sent.filter((m) => m.customType === "tool-loop-guard-abort")).toHaveLength(1);
	});

	it("does not abort at 2 consecutive failures", async () => {
		const { handlers } = setup();
		const fire = handlers.get("tool_execution_end")!;
		const s = sessionCtx("sid-2");
		await fire(unknownFail("bash"), s.ctx);
		await fire(unknownFail("bash"), s.ctx);
		expect(s.aborts()).toBe(0);
	});

	it("resets the counter on an interleaved success", async () => {
		const { handlers } = setup();
		const fire = handlers.get("tool_execution_end")!;
		const s = sessionCtx("sid-3");
		await fire(unknownFail("bash"), s.ctx);
		await fire(unknownFail("bash"), s.ctx);
		await fire(success("read"), s.ctx);
		await fire(unknownFail("bash"), s.ctx);
		await fire(unknownFail("bash"), s.ctx);
		expect(s.aborts()).toBe(0);
	});

	it("resets when a different unknown tool name breaks the run", async () => {
		const { handlers } = setup();
		const fire = handlers.get("tool_execution_end")!;
		const s = sessionCtx("sid-4");
		await fire(unknownFail("bash"), s.ctx);
		await fire(unknownFail("bash"), s.ctx);
		await fire(unknownFail("grep"), s.ctx);
		expect(s.aborts()).toBe(0);
	});

	it("does not count a live tool's own runtime error", async () => {
		const { handlers } = setup();
		const fire = handlers.get("tool_execution_end")!;
		const s = sessionCtx("sid-5");
		await fire(unknownFail("bash"), s.ctx);
		await fire(unknownFail("bash"), s.ctx);
		await fire(liveError("bash"), s.ctx);
		await fire(unknownFail("bash"), s.ctx);
		expect(s.aborts()).toBe(0);
	});

	it("aborts once after 3 consecutive codemode direct-call errors of the same tool", async () => {
		const { handlers, sent } = setup();
		const fire = handlers.get("tool_execution_end")!;
		const s = sessionCtx("sid-direct");

		await fire(directCallFail("web_fetch"), s.ctx);
		await fire(directCallFail("web_fetch"), s.ctx);
		expect(s.aborts()).toBe(0);
		await fire(directCallFail("web_fetch"), s.ctx);
		expect(s.aborts()).toBe(1);
		expect(sent.filter((m) => m.customType === "tool-loop-guard-abort")).toHaveLength(1);
	});

	it("still aborts when sendMessage throws (console fallback path)", async () => {
		const { handlers } = setup({ sendThrows: true });
		const fire = handlers.get("tool_execution_end")!;
		const s = sessionCtx("sid-6");
		await fire(unknownFail("bash"), s.ctx);
		await fire(unknownFail("bash"), s.ctx);
		await fire(unknownFail("bash"), s.ctx);
		expect(s.aborts()).toBe(1);
	});

	it("tracks two sessions independently", async () => {
		const { handlers } = setup();
		const fire = handlers.get("tool_execution_end")!;
		const a = sessionCtx("sid-A");
		const b = sessionCtx("sid-B");
		await fire(unknownFail("bash"), a.ctx);
		await fire(unknownFail("bash"), a.ctx);
		await fire(unknownFail("bash"), b.ctx);
		expect(a.aborts()).toBe(0);
		expect(b.aborts()).toBe(0);
		await fire(unknownFail("bash"), a.ctx);
		expect(a.aborts()).toBe(1);
		expect(b.aborts()).toBe(0);
	});
});

describe("isUnknownToolFailure", () => {
	it("matches the exact agent-loop 'Tool X not found' shape", () => {
		expect(isUnknownToolFailure("bash", textResult("Tool bash not found"))).toBe(true);
	});

	it("rejects a different error message from the same tool name", () => {
		expect(isUnknownToolFailure("bash", textResult("command failed: exit 1"))).toBe(false);
	});

	it("rejects a 'not found' message for a different tool name", () => {
		expect(isUnknownToolFailure("bash", textResult("Tool grep not found"))).toBe(false);
	});

	it("matches the codemode direct-call text for the same tool name", () => {
		expect(isUnknownToolFailure("web_fetch", textResult(directCallText("web_fetch")))).toBe(true);
	});

	it("rejects the codemode direct-call text for a different tool name", () => {
		expect(isUnknownToolFailure("web_fetch", textResult(directCallText("web_search")))).toBe(false);
	});

	it("rejects a different message that merely mentions the direct-call phrase", () => {
		expect(
			isUnknownToolFailure(
				"web_fetch",
				textResult("note: Tool web_fetch is not available as a direct tool call: x"),
			),
		).toBe(false);
		expect(
			isUnknownToolFailure("web_fetch", textResult("Tool web_fetch is not available as a direct tool call")),
		).toBe(false);
	});

	it("rejects a non-text content result", () => {
		expect(isUnknownToolFailure("bash", { content: [{ type: "image" }] })).toBe(false);
	});

	it("rejects null/undefined result", () => {
		expect(isUnknownToolFailure("bash", null)).toBe(false);
		expect(isUnknownToolFailure("bash", undefined)).toBe(false);
	});

	it("rejects a result with empty content", () => {
		expect(isUnknownToolFailure("bash", { content: [] })).toBe(false);
	});
});
