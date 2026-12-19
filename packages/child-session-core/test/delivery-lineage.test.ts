import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildForkResultFallbackText, deliverCommandResult, deliverForkResult } from "../src/delivery.js";
import { createChildSessionManager } from "../src/lineage.js";

function payload(over: Partial<Parameters<typeof deliverForkResult>[1]> = {}) {
	return {
		name: "run-sql",
		customType: "skill-fork-result",
		content: "child output",
		outputText: "child output",
		details: { a: 1 },
		...over,
	};
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("deliverForkResult — the input channel chain", () => {
	it("delivers via sendMessage → handled", () => {
		const sent: any[] = [];
		const pi = { sendMessage: (m: any, o: any) => sent.push([m, o]) };
		const result = deliverForkResult(pi, payload());
		expect(result).toEqual({ action: "handled" });
		expect(sent[0][0].customType).toBe("skill-fork-result");
		expect(sent[0][1]).toEqual({ triggerTurn: true });
	});

	it("stale sendMessage → transform fallback with a fail-visible degrade log", () => {
		const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const pi = {
			sendMessage: () => {
				throw new Error("This extension ctx is stale");
			},
		};
		const result = deliverForkResult(pi, payload({ childSessionPath: "C:/s/subagents/x.jsonl" }));
		expect(result.action).toBe("transform");
		if (result.action === "transform") {
			expect(result.text.startsWith("/skill:")).toBe(false);
			expect(result.text).toContain("child output");
			expect(result.text).toContain("C:/s/subagents/x.jsonl");
		}
		expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("result delivery degraded"));
	});

	it("forwards deliverAs for mid-stream forks (E3)", () => {
		const sent: any[] = [];
		const pi = { sendMessage: (m: any, o: any) => sent.push(o) };
		deliverForkResult(pi, payload(), { triggerTurn: true, deliverAs: "steer" });
		expect(sent[0]).toEqual({ triggerTurn: true, deliverAs: "steer" });
	});
});

describe("deliverCommandResult — the command channel chain", () => {
	const staleP = {
		sendMessage: () => {
			throw new Error("stale");
		},
	};

	it("sendMessage failure degrades to ctx.ui.notify with head + child path", () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const notified: string[] = [];
		deliverCommandResult(staleP, { ui: { notify: (m) => notified.push(m) } }, payload({
			outputText: "x".repeat(300),
			childSessionPath: "C:/s/subagents/x.jsonl",
		}));
		expect(notified).toHaveLength(1);
		expect(notified[0]).toContain("x".repeat(200));
		expect(notified[0]).toContain("C:/s/subagents/x.jsonl");
	});

	it("notify failure terminates in console.error with the FULL output", () => {
		const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		deliverCommandResult(
			staleP,
			{
				ui: {
					notify: () => {
						throw new Error("stale ui");
					},
				},
			},
			payload({ outputText: "FULL-OUTPUT-TEXT" }),
		);
		const terminal = errSpy.mock.calls.at(-1)?.[0] as string;
		expect(terminal).toContain("FULL-OUTPUT-TEXT");
	});
});

describe("buildForkResultFallbackText", () => {
	it("never starts with /skill: (core re-expansion guard)", () => {
		expect(buildForkResultFallbackText("s", "o").startsWith("/skill:")).toBe(false);
	});
});

describe("createChildSessionManager (L1/L2/L4)", () => {
	it("in-memory parent → in-memory child, no lineage", () => {
		const handle = createChildSessionManager({ kind: "subagent", cwd: process.cwd(), goal: "g", parent: undefined });
		expect(handle.lineage).toBeUndefined();
	});

	it("persisted parent → child under subagents/ with a session-lineage entry after the header", () => {
		const dir = mkdtempSync(join(tmpdir(), "dou2-core-test-"));
		const parent = SessionManager.create(process.cwd(), dir);
		parent.newSession();
		const parentFile = parent.getSessionFile()!;

		const handle = createChildSessionManager({
			kind: "skill-fork",
			cwd: process.cwd(),
			goal: `/skill:run-sql ${"a".repeat(300)}`,
			parent: parent as any,
		});
		expect(handle.lineage?.kind).toBe("skill-fork");
		expect(handle.lineage?.childSessionPath).toContain("subagents");

		handle.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "t" }],
			timestamp: new Date().toISOString(),
		} as any);
		handle.sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "r" }],
			timestamp: new Date().toISOString(),
		} as any);

		const lines = readFileSync(handle.lineage!.childSessionPath, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
		expect(lines[0].parentSession).toBe(parentFile);
		expect(lines[1].type).toBe("custom");
		expect(lines[1].customType).toBe("session-lineage");
		expect(lines[1].data.kind).toBe("skill-fork");
		expect(lines[1].data.parentSessionId).toBe(parent.getSessionId());
		expect(lines[1].data.parentSessionPath).toBe(parentFile);
		expect(lines[1].data.goal).toHaveLength(200);
	});
});
