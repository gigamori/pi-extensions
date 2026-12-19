import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { createBtwExtension } from "./btw.js";
import { forkBtwTurn, performForkSwitch } from "./fork.js";

const overlay = vi.hoisted(() => ({ runBtwOverlay: vi.fn() }));
const side = vi.hoisted(() => ({ runSideSession: vi.fn() }));

vi.mock("./overlay.js", () => ({ runBtwOverlay: overlay.runBtwOverlay }));
vi.mock("./side-session.js", () => ({ runSideSession: side.runSideSession }));

function makeParentSession(): { sm: SessionManager; dir: string } {
	const dir = mkdtempSync(join(tmpdir(), "btw-fork-test-"));
	const sm = SessionManager.create(process.cwd(), dir);
	sm.appendMessage({ role: "user", content: [{ type: "text", text: "PARENT_USER" }], timestamp: 1 });
	sm.appendMessage({ role: "assistant", content: [{ type: "text", text: "PARENT_ASSISTANT" }], timestamp: 2 });
	return { sm, dir };
}

function messageTexts(jsonlPath: string): string[] {
	const out: string[] = [];
	for (const line of readFileSync(jsonlPath, "utf8").split("\n").filter(Boolean)) {
		const e = JSON.parse(line);
		if (e.type === "message") {
			const t = (e.message?.content ?? [])
				.filter((c: { type?: string }) => c?.type === "text")
				.map((c: { text: string }) => c.text)
				.join("");
			out.push(`${e.message.role}:${t}`);
		}
	}
	return out;
}

const ANSWER = { role: "assistant" as const, content: [{ type: "text" as const, text: "BTW_ANSWER" }], timestamp: 4 };
const TOOL_CALL = {
	role: "assistant" as const,
	content: [{ type: "toolCall" as const, id: "t1", name: "read", arguments: { path: "a.ts" } }],
	stopReason: "toolUse",
	timestamp: 4,
};
const TOOL_RESULT = {
	role: "toolResult" as const,
	toolCallId: "t1",
	toolName: "read",
	content: [{ type: "text" as const, text: "BTW_FILE" }],
	isError: false,
	timestamp: 5,
};

function makeSwitchCtx(over: Record<string, unknown> = {}): any {
	return {
		isIdle: () => true,
		isProjectTrusted: () => false,
		hasPendingMessages: () => false,
		switchSession: vi.fn(async () => ({ cancelled: false })),
		ui: { notify: vi.fn() },
		...over,
	};
}

describe("forkBtwTurn", () => {
	it("writes fork = parent Q/A + btw Q + A, returns its path, leaves parent unchanged", async () => {
		const { sm, dir } = makeParentSession();
		const parentFile = sm.getSessionFile()!;
		const before = new Set(readdirSync(dir).filter((f) => f.endsWith(".jsonl")));

		const ctx: any = { waitForIdle: async () => {}, sessionManager: sm, ui: { notify: vi.fn() } };
		const forkPath = await forkBtwTurn(ctx, "BTW_QUESTION", [ANSWER] as any, 3);

		expect(forkPath).toBeTruthy();
		const forkName = readdirSync(dir)
			.filter((f) => f.endsWith(".jsonl"))
			.find((f) => !before.has(f))!;
		expect(messageTexts(join(dir, forkName))).toEqual([
			"user:PARENT_USER",
			"assistant:PARENT_ASSISTANT",
			"user:BTW_QUESTION",
			"assistant:BTW_ANSWER",
		]);
		expect(
			messageTexts(parentFile),
			"forking must leave the parent session file with exactly its original messages",
		).toEqual(["user:PARENT_USER", "assistant:PARENT_ASSISTANT"]);
	});

	it("keeps the tool exchanges of the run in the fork", async () => {
		const { sm, dir } = makeParentSession();
		const before = new Set(readdirSync(dir).filter((f) => f.endsWith(".jsonl")));
		const ctx: any = { waitForIdle: async () => {}, sessionManager: sm, ui: { notify: vi.fn() } };

		await forkBtwTurn(ctx, "BTW_QUESTION", [TOOL_CALL, TOOL_RESULT, ANSWER] as any, 3);

		const forkName = readdirSync(dir)
			.filter((f) => f.endsWith(".jsonl"))
			.find((f) => !before.has(f))!;
		expect(messageTexts(join(dir, forkName)).slice(2)).toEqual([
			"user:BTW_QUESTION",
			"assistant:",
			"toolResult:BTW_FILE",
			"assistant:BTW_ANSWER",
		]);
	});

	it("returns undefined and warns when there is no persisted session", async () => {
		const notify = vi.fn();
		const ctx: any = {
			waitForIdle: async () => {},
			sessionManager: { getSessionFile: () => undefined, getSessionDir: () => "", getLeafId: () => null },
			ui: { notify },
		};
		const result = await forkBtwTurn(ctx, "q", [ANSWER] as any, 3);
		expect(result).toBeUndefined();
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("persisted session"), "warning");
	});
});

describe("/btw fork with usage", () => {
	function fileEntries(jsonlPath: string): any[] {
		return readFileSync(jsonlPath, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line));
	}

	it("records the usage in the parent only, while the fork's copy of the run carries it", async () => {
		const { sm, dir } = makeParentSession();
		const parentFile = sm.getSessionFile()!;
		const before = new Set(readdirSync(dir).filter((f) => f.endsWith(".jsonl")));
		const usage = {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const answer = { ...ANSWER, provider: "child-provider", model: "child-model", usage };
		side.runSideSession.mockResolvedValue({
			ending: "answered",
			answer: "BTW_ANSWER",
			messages: [answer],
			usage: [{ provider: "child-provider", model: "child-model", usage }],
		});
		overlay.runBtwOverlay.mockImplementation(
			async (_ctx: unknown, runner: (signal: AbortSignal, events: unknown) => Promise<unknown>) => {
				await runner(new AbortController().signal, {});
				return { action: "fork", messages: [answer] };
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
		const ctx = makeSwitchCtx({
			hasUI: true,
			cwd: process.cwd(),
			model: { provider: "e2e-faux", id: "faux-1" },
			waitForIdle: async () => {},
			sessionManager: sm,
		});

		await handler("BTW_QUESTION", ctx);

		const forkName = readdirSync(dir)
			.filter((f) => f.endsWith(".jsonl"))
			.find((f) => !before.has(f))!;
		const forkPath = join(dir, forkName);
		expect(ctx.switchSession).toHaveBeenCalledWith(forkPath);
		const fork = fileEntries(forkPath);
		expect(
			fork.filter((e) => e.type === "usage" && e.kind === "btw"),
			"the fork holds no copy of the usage entry",
		).toEqual([]);
		expect(fork.filter((e) => e.type === "message" && e.message.role === "assistant").at(-1).message.usage).toEqual(
			usage,
		);
		expect(fileEntries(parentFile).filter((e) => e.type === "usage")).toMatchObject([
			{ kind: "btw", provider: "child-provider", model: "child-model", usage },
		]);
	});
});

describe("performForkSwitch", () => {
	it("switches on idle+no-pending and stays silent on success", async () => {
		const ctx = makeSwitchCtx();
		await performForkSwitch(ctx, "/tmp/fork.jsonl");
		expect(ctx.switchSession).toHaveBeenCalledWith("/tmp/fork.jsonl");
		expect(ctx.ui.notify, "a successful switch stays silent").not.toHaveBeenCalled();
	});

	it("does not switch and warns (busy) when not idle", async () => {
		const ctx = makeSwitchCtx({ isIdle: () => false });
		await performForkSwitch(ctx, "/tmp/fork.jsonl");
		expect(ctx.switchSession).not.toHaveBeenCalled();
		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("busy"), "warning");
	});

	it("does not switch and warns (busy) when messages are pending", async () => {
		const ctx = makeSwitchCtx({ hasPendingMessages: () => true });
		await performForkSwitch(ctx, "/tmp/fork.jsonl");
		expect(ctx.switchSession).not.toHaveBeenCalled();
		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("busy"), "warning");
	});

	it("warns when the switch is cancelled by a before-switch handler", async () => {
		const ctx = makeSwitchCtx({ switchSession: vi.fn(async () => ({ cancelled: true })) });
		await performForkSwitch(ctx, "/tmp/fork.jsonl");
		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("cancelled"), "warning");
	});

	it("does not throw and warns when switchSession rejects", async () => {
		const ctx = makeSwitchCtx({
			switchSession: vi.fn(async () => {
				throw new Error("boom");
			}),
		});
		await expect(performForkSwitch(ctx, "/tmp/fork.jsonl")).resolves.toBeUndefined();
		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("switch failed: boom"), "warning");
	});

	it("does not throw when the guard read itself is stale (concurrent replacement)", async () => {
		const ctx = makeSwitchCtx({
			isIdle: () => {
				throw new Error("stale");
			},
		});
		await expect(performForkSwitch(ctx, "/tmp/fork.jsonl")).resolves.toBeUndefined();
		expect(ctx.switchSession).not.toHaveBeenCalled();
		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("session changed"), "warning");
	});

	it("does not throw when notify itself throws on a stale ctx", async () => {
		const ctx = makeSwitchCtx({
			switchSession: vi.fn(async () => ({ cancelled: true })),
			ui: {
				notify: () => {
					throw new Error("stale ui");
				},
			},
		});
		await expect(performForkSwitch(ctx, "/tmp/fork.jsonl")).resolves.toBeUndefined();
	});
});
