import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { appendBtwTurn } from "./append.js";
import { createBtwExtension } from "./btw.js";

const overlay = vi.hoisted(() => ({ runBtwOverlay: vi.fn() }));
const side = vi.hoisted(() => ({ runSideSession: vi.fn() }));

vi.mock("./overlay.js", () => ({ runBtwOverlay: overlay.runBtwOverlay }));
vi.mock("./side-session.js", () => ({ runSideSession: side.runSideSession }));

const MODEL = { api: "anthropic-messages", provider: "e2e-faux", id: "faux-1" };

function makeParentSession(): { sm: SessionManager; dir: string } {
	const dir = mkdtempSync(join(tmpdir(), "btw-append-test-"));
	const sm = SessionManager.create(process.cwd(), dir);
	sm.appendMessage({ role: "user", content: [{ type: "text", text: "PARENT_USER" }], timestamp: 1 });
	sm.appendMessage({ role: "assistant", content: [{ type: "text", text: "PARENT_ASSISTANT" }], timestamp: 2 } as any);
	return { sm, dir };
}

function entries(jsonlPath: string): any[] {
	return readFileSync(jsonlPath, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));
}

function messageEntries(jsonlPath: string): any[] {
	return entries(jsonlPath).filter((e) => e.type === "message");
}

function textOf(entry: any): string {
	return entry.message.content.map((c: { text: string }) => c.text).join("");
}

function makeCtx(sm: SessionManager, over: Record<string, unknown> = {}): any {
	return {
		hasUI: true,
		model: MODEL,
		waitForIdle: vi.fn(async () => {}),
		isIdle: () => true,
		isProjectTrusted: () => false,
		hasPendingMessages: () => false,
		sessionManager: sm,
		switchSession: vi.fn(async () => ({ cancelled: false })),
		ui: { notify: vi.fn() },
		...over,
	};
}

describe("appendBtwTurn", () => {
	it("appends the question and the answer under the live leaf and re-opens the same file", async () => {
		const { sm, dir } = makeParentSession();
		const parentFile = sm.getSessionFile()!;
		const leaf = sm.getLeafId()!;
		const ctx = makeCtx(sm);

		await appendBtwTurn(ctx, "BTW_QUESTION", "BTW_ANSWER", 1000);

		expect(
			readdirSync(dir).filter((f) => f.endsWith(".jsonl")),
			"no new session file",
		).toHaveLength(1);
		const messages = messageEntries(parentFile);
		expect(messages.map((e) => `${e.message.role}:${textOf(e)}`)).toEqual([
			"user:PARENT_USER",
			"assistant:PARENT_ASSISTANT",
			"user:BTW_QUESTION",
			"assistant:BTW_ANSWER",
		]);
		expect(messages[2].parentId, "the question hangs off the live leaf").toBe(leaf);
		expect(messages[3].parentId).toBe(messages[2].id);
		expect(ctx.switchSession).toHaveBeenCalledTimes(1);
		expect(ctx.switchSession).toHaveBeenCalledWith(parentFile);
		expect(ctx.ui.notify, "a successful switch stays silent").not.toHaveBeenCalled();
	});

	it("appends after the live leaf when the live leaf is not the file's last entry", async () => {
		const { sm } = makeParentSession();
		const parentFile = sm.getSessionFile()!;
		const first = entries(parentFile).filter((e) => e.type === "message")[0];
		sm.branch(first.id);
		const ctx = makeCtx(sm);

		await appendBtwTurn(ctx, "Q", "A", 1000);

		const appended = messageEntries(parentFile).find((e) => e.message.role === "user" && textOf(e) === "Q");
		expect(appended.parentId).toBe(first.id);
	});

	it("writes only the answer text as an assistant message of the main model with zero usage", async () => {
		const { sm } = makeParentSession();
		const parentFile = sm.getSessionFile()!;
		await appendBtwTurn(makeCtx(sm), "Q", "A", 1000);

		const assistant = messageEntries(parentFile).at(-1).message;
		expect(assistant.role).toBe("assistant");
		expect(assistant.content).toEqual([{ type: "text", text: "A" }]);
		expect(assistant.api).toBe(MODEL.api);
		expect(assistant.provider).toBe(MODEL.provider);
		expect(assistant.model).toBe(MODEL.id);
		expect(assistant.stopReason).toBe("stop");
		expect(assistant.usage).toEqual({
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		});
		const user = messageEntries(parentFile).at(-2).message;
		expect(user.role).toBe("user");
		expect(user.content).toEqual([{ type: "text", text: "Q" }]);
	});

	it("waits for the main turn before it reads the leaf", async () => {
		const { sm } = makeParentSession();
		const order: string[] = [];
		const ctx = makeCtx(sm, {
			waitForIdle: vi.fn(async () => {
				order.push("wait");
			}),
			sessionManager: {
				getSessionFile: () => {
					order.push("read");
					return sm.getSessionFile();
				},
				getSessionDir: () => sm.getSessionDir(),
				getLeafId: () => sm.getLeafId(),
			},
		});

		await appendBtwTurn(ctx, "Q", "A", 1000);

		expect(order[0]).toBe("wait");
		expect(order[1]).toBe("read");
	});

	async function expectNothingWritten(over: Record<string, unknown>, message: string, answer = "A") {
		const { sm } = makeParentSession();
		const parentFile = sm.getSessionFile()!;
		const before = readFileSync(parentFile, "utf8");
		const ctx = makeCtx(sm, over);

		await appendBtwTurn(ctx, "Q", answer, 1000);

		expect(readFileSync(parentFile, "utf8"), "the file is untouched").toBe(before);
		expect(ctx.switchSession).not.toHaveBeenCalled();
		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining(message), "warning");
	}

	it("writes nothing without a UI", async () => {
		await expectNothingWritten({ hasUI: false }, "interactive");
	});

	it("writes nothing without an answer", async () => {
		await expectNothingWritten({}, "no finished answer", "");
	});

	it("writes nothing without a model", async () => {
		await expectNothingWritten({ model: undefined }, "no finished answer");
	});

	it("writes nothing when the session has no file", async () => {
		const { sm } = makeParentSession();
		await expectNothingWritten(
			{ sessionManager: { getSessionFile: () => undefined, getSessionDir: () => "", getLeafId: () => "x" } },
			"persisted session",
		);
		void sm;
	});

	it("writes nothing when the leaf is null", async () => {
		const { sm } = makeParentSession();
		await expectNothingWritten(
			{
				sessionManager: {
					getSessionFile: () => sm.getSessionFile(),
					getSessionDir: () => sm.getSessionDir(),
					getLeafId: () => null,
				},
			},
			"persisted session",
		);
	});

	it("writes nothing when the session is not idle", async () => {
		await expectNothingWritten({ isIdle: () => false }, "busy");
	});

	it("writes nothing when messages are pending", async () => {
		await expectNothingWritten({ hasPendingMessages: () => true }, "busy");
	});

	it("warns, with the file already written, when the switch is cancelled", async () => {
		const { sm } = makeParentSession();
		const ctx = makeCtx(sm, { switchSession: vi.fn(async () => ({ cancelled: true })) });

		await appendBtwTurn(ctx, "Q", "A", 1000);

		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("cancelled"), "warning");
	});

	it("does not throw when switchSession rejects", async () => {
		const { sm } = makeParentSession();
		const ctx = makeCtx(sm, {
			switchSession: vi.fn(async () => {
				throw new Error("boom");
			}),
		});

		await expect(appendBtwTurn(ctx, "Q", "A", 1000)).resolves.toBeUndefined();
		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("append failed: boom"), "warning");
	});

	it("through /btw, the usage entry of the side question is an ancestor of the appended question", async () => {
		const { sm } = makeParentSession();
		const parentFile = sm.getSessionFile()!;
		const usage = {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		side.runSideSession.mockResolvedValue({
			ending: "answered",
			answer: "BTW_ANSWER",
			messages: [],
			usage: [{ provider: "child-provider", model: "child-model", usage }],
		});
		overlay.runBtwOverlay.mockImplementation(
			async (_ctx: unknown, runner: (signal: AbortSignal, events: unknown) => Promise<unknown>) => {
				await runner(new AbortController().signal, {});
				return { action: "append", answer: "BTW_ANSWER" };
			},
		);
		let handler!: (args: string, ctx: any) => Promise<void>;
		createBtwExtension()({
			on: vi.fn(),
			registerCommand: (_name: string, def: { handler: typeof handler }) => {
				handler = def.handler;
			},
			appendUsage: (record: { kind: string; provider: string; model: string; usage: typeof usage }) =>
				sm.appendUsage(record.kind, record.provider, record.model, record.usage),
		} as any);

		await handler("BTW_QUESTION", makeCtx(sm, { cwd: process.cwd() }));

		const all = entries(parentFile);
		const usageEntries = all.filter((e) => e.type === "usage");
		expect(usageEntries).toMatchObject([{ kind: "btw", provider: "child-provider", model: "child-model", usage }]);
		const question = all.find((e) => e.type === "message" && textOf(e) === "BTW_QUESTION");
		expect(question, "the question was appended").toBeDefined();
		const byId = new Map(all.filter((e) => e.type !== "session").map((e) => [e.id, e]));
		const ancestors: string[] = [];
		for (let id = question.parentId; id; id = byId.get(id)?.parentId) ancestors.push(id);
		expect(ancestors).toContain(usageEntries[0].id);
	});

	it("does not throw when notify itself throws on a stale ctx", async () => {
		const { sm } = makeParentSession();
		const ctx = makeCtx(sm, {
			switchSession: vi.fn(async () => ({ cancelled: true })),
			ui: {
				notify: () => {
					throw new Error("stale ui");
				},
			},
		});

		await expect(appendBtwTurn(ctx, "Q", "A", 1000)).resolves.toBeUndefined();
	});
});
