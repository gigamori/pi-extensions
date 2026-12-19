import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executePlan } from "../src/execute.js";
import defaultExtension, {
	COMMAND_NAME,
	createRemoveExtension,
	type LeaveSession,
	type RemoveOptions,
} from "../src/index.js";
import { describeSession, MAX_LISTED } from "../src/plan.js";

vi.mock("../src/execute.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/execute.js")>();
	return { ...actual, executePlan: vi.fn(actual.executePlan) };
});

const jsonl = (...entries: unknown[]) => `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`;

const header = (id: string) => ({ type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd: "/work" });

const lineage = (parentSessionPath: string, kind: string, goal: string) => ({
	type: "custom",
	customType: "session-lineage",
	id: "lin00001",
	parentId: null,
	timestamp: "2026-01-01T00:00:01.000Z",
	data: { kind, parentSessionPath, goal },
});

const userMessage = (text: string) => ({
	type: "message",
	id: "m0000001",
	parentId: null,
	timestamp: "2026-01-01T00:00:02.000Z",
	message: { role: "user", content: [{ type: "text", text }], timestamp: 1 },
});

const put = (file: string, text: string) => {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, text);
};

type Note = { message: string; type: string | undefined };

let root: string;
let parentFile: string;
let c1: string;
let g1: string;
let unrelated: string;
let extras: string[];
let allDeletable: string[];

function buildTree(opts: { extraChildren?: number; parentEntries?: unknown[] } = {}) {
	const subs = join(root, "subagents");
	parentFile = join(root, "T.jsonl");
	c1 = join(subs, "c1.jsonl");
	g1 = join(subs, "subagents", "g1.jsonl");
	unrelated = join(root, "UNRELATED.jsonl");
	put(parentFile, jsonl(header("T"), ...(opts.parentEntries ?? [])));
	put(c1, jsonl(header("c1"), lineage(parentFile, "subagent", "x".repeat(100))));
	put(g1, jsonl(header("g1"), lineage(c1, "skill-fork", "nested goal")));
	put(unrelated, jsonl(header("U")));
	extras = [];
	for (let i = 0; i < (opts.extraChildren ?? 0); i++) {
		const path = join(subs, `e${i}.jsonl`);
		put(path, jsonl(header(`e${i}`), lineage(parentFile, "subagent", `extra ${i}`)));
		extras.push(path);
	}
	allDeletable = [parentFile, c1, g1, ...extras];
}

function loadCommand() {
	const commands = new Map<string, any>();
	createRemoveExtension()({
		registerCommand: (name: string, options: any) => commands.set(name, options),
		on: () => {},
	} as any);
	return commands.get(COMMAND_NAME);
}

function loadCommandWith(options: RemoveOptions) {
	const commands = new Map<string, any>();
	createRemoveExtension(options)({
		registerCommand: (name: string, registered: any) => commands.set(name, registered),
		on: () => {},
	} as any);
	return commands.get(COMMAND_NAME);
}

function makeCtx() {
	const oldNotes: Note[] = [];
	const newNotes: Note[] = [];
	const newCtx = { ui: { notify: (message: string, type?: string) => newNotes.push({ message, type }) } };
	const ctx: any = {
		hasUI: true,
		isIdle: () => true,
		hasPendingMessages: () => false,
		sessionManager: {
			getSessionFile: () => parentFile,
			getSessionName: () => "my session",
			getEntries: () => [],
		},
		ui: {
			confirm: vi.fn(async (_title: string, _message: string) => true),
			notify: (message: string, type?: string) => oldNotes.push({ message, type }),
		},
		newSession: vi.fn(async (opts: any) => {
			await opts.withSession(newCtx);
			return { cancelled: false };
		}),
	};
	return { ctx, oldNotes, newNotes, newCtx };
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "remove-cmd-"));
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
	vi.mocked(executePlan).mockClear();
});

describe("registration", () => {
	it("registers a remove command from the factory and from the default export", () => {
		const names: string[] = [];
		createRemoveExtension()({ registerCommand: (name: string) => names.push(name), on: () => {} } as any);
		defaultExtension({ registerCommand: (name: string) => names.push(name), on: () => {} } as any);

		expect(names).toEqual(["remove", "remove"]);
	});
});

describe("nothing is deleted", () => {
	const cases: { name: string; mutate: (ctx: any) => void; switchAttempted: boolean; confirmAsked: boolean }[] = [
		{ name: "the host has no UI", mutate: (c) => (c.hasUI = false), switchAttempted: false, confirmAsked: false },
		{ name: "the agent is not idle", mutate: (c) => (c.isIdle = () => false), switchAttempted: false, confirmAsked: false },
		{
			name: "messages are queued",
			mutate: (c) => (c.hasPendingMessages = () => true),
			switchAttempted: false,
			confirmAsked: false,
		},
		{
			name: "the session has no file",
			mutate: (c) => (c.sessionManager.getSessionFile = () => undefined),
			switchAttempted: false,
			confirmAsked: false,
		},
		{
			name: "the session file was never written",
			mutate: (c) => (c.sessionManager.getSessionFile = () => join(root, "never-written.jsonl")),
			switchAttempted: false,
			confirmAsked: false,
		},
		{
			name: "the user declines the confirmation",
			mutate: (c) => (c.ui.confirm = vi.fn(async () => false)),
			switchAttempted: false,
			confirmAsked: true,
		},
		{
			name: "the confirmation itself fails",
			mutate: (c) =>
				(c.ui.confirm = vi.fn(async () => {
					throw new Error("dialog failed");
				})),
			switchAttempted: false,
			confirmAsked: true,
		},
		{
			name: "the session switch is cancelled",
			mutate: (c) => (c.newSession = vi.fn(async () => ({ cancelled: true }))),
			switchAttempted: true,
			confirmAsked: true,
		},
		{
			name: "the host switches without running the callback",
			mutate: (c) => (c.newSession = vi.fn(async () => ({ cancelled: false }))),
			switchAttempted: true,
			confirmAsked: true,
		},
		{
			name: "the switch throws before replacing the session",
			mutate: (c) =>
				(c.newSession = vi.fn(async () => {
					throw new Error("switch failed");
				})),
			switchAttempted: true,
			confirmAsked: true,
		},
	];

	it.each(cases)("when $name", async ({ mutate, switchAttempted, confirmAsked }) => {
		buildTree();
		const { ctx, newNotes } = makeCtx();
		mutate(ctx);

		await expect(loadCommand().handler("", ctx)).resolves.toBeUndefined();

		expect(allDeletable.map((p) => existsSync(p))).toEqual(allDeletable.map(() => true));
		expect(existsSync(unrelated)).toBe(true);
		expect(ctx.newSession.mock.calls.length > 0).toBe(switchAttempted);
		expect(ctx.ui.confirm.mock.calls.length > 0).toBe(confirmAsked);
		expect(executePlan).not.toHaveBeenCalled();
		expect(newNotes).toEqual([]);
	});

	it("and the user is told why when the host is not able to confirm", async () => {
		buildTree();
		const { ctx, oldNotes } = makeCtx();
		ctx.hasUI = false;

		await loadCommand().handler("", ctx);

		expect(oldNotes).toHaveLength(1);
		expect(oldNotes[0].type).toBe("warning");
		expect(oldNotes[0].message.startsWith("remove: Nothing was deleted. ")).toBe(true);
	});
});

describe("notices lead with the outcome", () => {
	const cases: { name: string; mutate: (ctx: any) => void; message: string; type: string }[] = [
		{
			name: "the host has no UI",
			mutate: (c) => (c.hasUI = false),
			message: "remove: Nothing was deleted. A confirmation dialog is required and this mode has none.",
			type: "warning",
		},
		{
			name: "the agent is not idle",
			mutate: (c) => (c.isIdle = () => false),
			message: "remove: Nothing was deleted. The agent is busy or has queued messages; run it again when idle.",
			type: "warning",
		},
		{
			name: "the session has no file",
			mutate: (c) => (c.sessionManager.getSessionFile = () => undefined),
			message: "remove: Nothing was deleted. This session has no file (in-memory or --no-session).",
			type: "warning",
		},
		{
			name: "the session file was never written",
			mutate: (c) => (c.sessionManager.getSessionFile = () => join(root, "never-written.jsonl")),
			message: "remove: Nothing was deleted. The session file has not been written yet.",
			type: "warning",
		},
		{
			name: "the session switch is cancelled",
			mutate: (c) => (c.newSession = vi.fn(async () => ({ cancelled: true }))),
			message: "remove: Nothing was deleted. The session switch was cancelled.",
			type: "warning",
		},
		{
			name: "the host switches without running the callback",
			mutate: (c) => (c.newSession = vi.fn(async () => ({ cancelled: false }))),
			message:
				"remove: Nothing was deleted. The host switched sessions without running the post-switch callback " +
				"(withSession), so the original session was left in place.",
			type: "warning",
		},
		{
			name: "the switch throws before replacing the session",
			mutate: (c) =>
				(c.newSession = vi.fn(async () => {
					throw new Error("switch failed");
				})),
			message: "remove: Nothing was deleted. The session switch failed: switch failed.",
			type: "error",
		},
	];

	it.each(cases)("when $name", async ({ mutate, message, type }) => {
		buildTree();
		const { ctx, oldNotes } = makeCtx();
		mutate(ctx);

		await loadCommand().handler("", ctx);

		expect(oldNotes).toHaveLength(1);
		expect(oldNotes[0].message.startsWith("remove: Nothing was deleted. ")).toBe(true);
		expect(oldNotes[0]).toEqual({ message, type });
	});
});

describe("a confirmed deletion", () => {
	it("starts only after the switch and removes the session with its descendants but not other sessions", async () => {
		buildTree({ extraChildren: 2 });
		const { ctx, newNotes, newCtx } = makeCtx();
		let existedAtSwitch: boolean[] = [];
		ctx.newSession = vi.fn(async (opts: any) => {
			existedAtSwitch = allDeletable.map((p) => existsSync(p));
			await opts.withSession(newCtx);
			return { cancelled: false };
		});

		await loadCommand().handler("", ctx);

		expect(existedAtSwitch).toEqual(allDeletable.map(() => true));
		expect(allDeletable.map((p) => existsSync(p))).toEqual(allDeletable.map(() => false));
		expect(existsSync(unrelated)).toBe(true);
		expect(ctx.ui.confirm).toHaveBeenCalledTimes(1);
		expect(ctx.ui.confirm.mock.calls[0][0]).toBe("Delete this session permanently?");
		expect(newNotes).toHaveLength(1);
		expect(newNotes[0].type).toBe("info");
		expect(newNotes[0].message).toContain("deleted 5 session file(s)");
	});
});

describe("withSession never rejects", () => {
	it("resolves and reports the failure when executePlan throws", async () => {
		buildTree();
		const { ctx, newNotes, newCtx } = makeCtx();
		let withSessionRejected = false;
		ctx.newSession = vi.fn(async (opts: any) => {
			try {
				await opts.withSession(newCtx);
			} catch {
				withSessionRejected = true;
			}
			return { cancelled: false };
		});
		vi.mocked(executePlan).mockImplementationOnce(() => {
			throw new Error("boom");
		});

		await loadCommand().handler("", ctx);

		expect(withSessionRejected).toBe(false);
		expect(allDeletable.map((p) => existsSync(p))).toEqual(allDeletable.map(() => true));
		expect(newNotes).toHaveLength(1);
		expect(newNotes[0].type).toBe("error");
		expect(newNotes[0].message).toContain("boom");
		expect(newNotes[0].message).toContain(parentFile);
	});

	it("resolves when the notification itself throws, after the deletion ran", async () => {
		buildTree();
		const { ctx } = makeCtx();
		let withSessionRejected = false;
		ctx.newSession = vi.fn(async (opts: any) => {
			try {
				await opts.withSession({
					ui: {
						notify: () => {
							throw new Error("stale context");
						},
					},
				});
			} catch {
				withSessionRejected = true;
			}
			return { cancelled: false };
		});

		await loadCommand().handler("", ctx);

		expect(withSessionRejected).toBe(false);
		expect(allDeletable.map((p) => existsSync(p))).toEqual(allDeletable.map(() => false));
	});
});

describe("a host that supplies leaveSession", () => {
	const closedByHost: LeaveSession = async (_ctx, afterLeave) => {
		await afterLeave(() => {});
		return { cancelled: false };
	};

	function hostNotifier() {
		const hostNotes: Note[] = [];
		const notify = (message: string, type: "info" | "warning" | "error") => {
			hostNotes.push({ message, type });
		};
		return { hostNotes, notify };
	}

	it("is called in place of ctx.newSession, which the default path calls", async () => {
		buildTree();
		const leaveSession = vi.fn(closedByHost);
		const hosted = makeCtx();

		await loadCommandWith({ leaveSession }).handler("", hosted.ctx);

		expect(leaveSession).toHaveBeenCalledTimes(1);
		expect(leaveSession.mock.calls[0][0]).toBe(hosted.ctx);
		expect(hosted.ctx.newSession).not.toHaveBeenCalled();

		buildTree();
		const byDefault = makeCtx();

		await loadCommand().handler("", byDefault.ctx);

		expect(byDefault.ctx.newSession).toHaveBeenCalledTimes(1);
	});

	it("deletes nothing before afterLeave and everything after it", async () => {
		buildTree({ extraChildren: 1 });
		const { ctx } = makeCtx();
		let existedBefore: boolean[] = [];
		let planRunsBefore = -1;
		let existedAfter: boolean[] = [];
		const leaveSession: LeaveSession = async (_ctx, afterLeave) => {
			existedBefore = allDeletable.map((p) => existsSync(p));
			planRunsBefore = vi.mocked(executePlan).mock.calls.length;
			await afterLeave(() => {});
			existedAfter = allDeletable.map((p) => existsSync(p));
			return { cancelled: false };
		};

		await loadCommandWith({ leaveSession }).handler("", ctx);

		expect(existedBefore).toEqual(allDeletable.map(() => true));
		expect(planRunsBefore).toBe(0);
		expect(existedAfter).toEqual(allDeletable.map(() => false));
		expect(existsSync(unrelated)).toBe(true);
	});

	it("receives the report through the notify it is handed, not through the old context", async () => {
		buildTree();
		const { ctx, oldNotes } = makeCtx();
		const { hostNotes, notify } = hostNotifier();
		const leaveSession: LeaveSession = async (_ctx, afterLeave) => {
			await afterLeave(notify);
			return { cancelled: false };
		};

		await loadCommandWith({ leaveSession }).handler("", ctx);

		expect(hostNotes).toHaveLength(1);
		expect(hostNotes[0].type).toBe("info");
		expect(hostNotes[0].message).toContain("deleted 3 session file(s)");
		expect(oldNotes).toEqual([]);
	});

	it("receives a failed deletion as an error notice", async () => {
		buildTree();
		const { ctx, oldNotes } = makeCtx();
		const { hostNotes, notify } = hostNotifier();
		const leaveSession: LeaveSession = async (_ctx, afterLeave) => {
			await afterLeave(notify);
			return { cancelled: false };
		};
		vi.mocked(executePlan).mockImplementationOnce(() => {
			throw new Error("boom");
		});

		await loadCommandWith({ leaveSession }).handler("", ctx);

		expect(hostNotes).toHaveLength(1);
		expect(hostNotes[0].type).toBe("error");
		expect(hostNotes[0].message).toContain("boom");
		expect(oldNotes).toEqual([]);
		expect(allDeletable.map((p) => existsSync(p))).toEqual(allDeletable.map(() => true));
	});

	it("reports a rejection after afterLeave through the notify it handed over and never touches the closed old context", async () => {
		buildTree();
		const { ctx, oldNotes } = makeCtx();
		const { hostNotes, notify } = hostNotifier();
		const liveUi = ctx.ui;
		let closed = false;
		let touchedAfterClose = 0;
		Object.defineProperty(ctx, "ui", {
			configurable: true,
			get: () => {
				if (!closed) return liveUi;
				touchedAfterClose++;
				throw new Error("stale ctx");
			},
		});
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		const leaveSession: LeaveSession = async (_ctx, afterLeave) => {
			closed = true;
			await afterLeave(notify);
			throw new Error("late");
		};

		let logged: string[] = [];
		try {
			await loadCommandWith({ leaveSession }).handler("", ctx);
		} finally {
			logged = errors.mock.calls.map((call) => call.map(String).join(" "));
			errors.mockRestore();
		}

		expect(allDeletable.map((p) => existsSync(p))).toEqual(allDeletable.map(() => false));
		expect(touchedAfterClose).toBe(0);
		expect(oldNotes).toEqual([]);
		expect(hostNotes.map((n) => n.type)).toEqual(["info", "error"]);
		expect(hostNotes[1]).toEqual({
			message: "remove: The host reported an error after the deletion step ran: late",
			type: "error",
		});
		expect(logged.some((line) => line.includes("late"))).toBe(true);
	});

	it("still has a refusal reported through the old context", async () => {
		buildTree();
		const { ctx, oldNotes } = makeCtx();
		ctx.hasUI = false;
		const leaveSession = vi.fn(closedByHost);

		await loadCommandWith({ leaveSession }).handler("", ctx);

		expect(oldNotes).toHaveLength(1);
		expect(oldNotes[0].message.startsWith("remove: Nothing was deleted. ")).toBe(true);
		expect(leaveSession).not.toHaveBeenCalled();
	});

	it("says the host did not close the session when it reports cancelled, and the default path words it as a cancelled switch", async () => {
		buildTree();
		const hosted = makeCtx();
		const leaveSession: LeaveSession = async () => {
			return { cancelled: true };
		};

		await loadCommandWith({ leaveSession }).handler("", hosted.ctx);

		expect(allDeletable.map((p) => existsSync(p))).toEqual(allDeletable.map(() => true));
		expect(executePlan).not.toHaveBeenCalled();
		expect(hosted.oldNotes).toEqual([
			{ message: "remove: Nothing was deleted. The host did not close the session.", type: "warning" },
		]);

		const byDefault = makeCtx();
		byDefault.ctx.newSession = vi.fn(async () => ({ cancelled: true }));

		await loadCommand().handler("", byDefault.ctx);

		expect(byDefault.oldNotes).toEqual([
			{ message: "remove: Nothing was deleted. The session switch was cancelled.", type: "warning" },
		]);
	});

	it("says the deletion step did not run when it resolves without calling afterLeave, and the default path words it as a skipped callback", async () => {
		buildTree();
		const hosted = makeCtx();
		const leaveSession: LeaveSession = async () => {
			return { cancelled: false };
		};

		await loadCommandWith({ leaveSession }).handler("", hosted.ctx);

		expect(allDeletable.map((p) => existsSync(p))).toEqual(allDeletable.map(() => true));
		expect(executePlan).not.toHaveBeenCalled();
		expect(hosted.oldNotes).toEqual([
			{
				message:
					"remove: Nothing was deleted. The host left the session without running the deletion step, " +
					"so the original session was left in place.",
				type: "warning",
			},
		]);

		const byDefault = makeCtx();
		byDefault.ctx.newSession = vi.fn(async () => ({ cancelled: false }));

		await loadCommand().handler("", byDefault.ctx);

		expect(byDefault.oldNotes).toEqual([
			{
				message:
					"remove: Nothing was deleted. The host switched sessions without running the post-switch callback " +
					"(withSession), so the original session was left in place.",
				type: "warning",
			},
		]);
	});

	it("words a rejection before afterLeave and one after it differently, and the default path words the first as a failed switch", async () => {
		buildTree();
		const before = makeCtx();
		const rejectsBefore: LeaveSession = async () => {
			throw new Error("boom");
		};

		await loadCommandWith({ leaveSession: rejectsBefore }).handler("", before.ctx);

		expect(allDeletable.map((p) => existsSync(p))).toEqual(allDeletable.map(() => true));
		expect(before.oldNotes).toEqual([
			{ message: "remove: Nothing was deleted. The host failed to close the session: boom.", type: "error" },
		]);

		const after = makeCtx();
		const late = hostNotifier();
		const rejectsAfter: LeaveSession = async (_ctx, afterLeave) => {
			await afterLeave(late.notify);
			throw new Error("late");
		};
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});

		try {
			await loadCommandWith({ leaveSession: rejectsAfter }).handler("", after.ctx);
		} finally {
			errors.mockRestore();
		}

		expect(allDeletable.map((p) => existsSync(p))).toEqual(allDeletable.map(() => false));
		expect(after.oldNotes).toEqual([]);
		expect(late.hostNotes[1]).toEqual({
			message: "remove: The host reported an error after the deletion step ran: late",
			type: "error",
		});

		buildTree();
		const byDefault = makeCtx();
		byDefault.ctx.newSession = vi.fn(async () => {
			throw new Error("switch failed");
		});

		await loadCommand().handler("", byDefault.ctx);

		expect(byDefault.oldNotes).toEqual([
			{ message: "remove: Nothing was deleted. The session switch failed: switch failed.", type: "error" },
		]);
	});

	it.each([
		{ name: "the host has no UI", mutate: (c: any) => (c.hasUI = false) },
		{ name: "the agent is not idle", mutate: (c: any) => (c.isIdle = () => false) },
		{ name: "messages are queued", mutate: (c: any) => (c.hasPendingMessages = () => true) },
		{ name: "the session has no file", mutate: (c: any) => (c.sessionManager.getSessionFile = () => undefined) },
		{ name: "the user declines the confirmation", mutate: (c: any) => (c.ui.confirm = vi.fn(async () => false)) },
	])("is not called when $name", async ({ mutate }) => {
		buildTree();
		const { ctx } = makeCtx();
		mutate(ctx);
		const leaveSession = vi.fn(closedByHost);

		await loadCommandWith({ leaveSession }).handler("", ctx);

		expect(leaveSession).not.toHaveBeenCalled();
		expect(ctx.newSession).not.toHaveBeenCalled();
		expect(allDeletable.map((p) => existsSync(p))).toEqual(allDeletable.map(() => true));
	});
});

describe("an extension created without a leaveSession", () => {
	it.each([
		{ name: "without options", load: () => loadCommand() },
		{ name: "with empty options", load: () => loadCommandWith({}) },
		{ name: "with leaveSession undefined", load: () => loadCommandWith({ leaveSession: undefined }) },
	])("switches through ctx.newSession $name", async ({ load }) => {
		buildTree();
		const { ctx, newNotes } = makeCtx();

		await load().handler("", ctx);

		expect(ctx.newSession).toHaveBeenCalledTimes(1);
		expect(allDeletable.map((p) => existsSync(p))).toEqual(allDeletable.map(() => false));
		expect(newNotes).toHaveLength(1);
		expect(newNotes[0].message).toContain("deleted 3 session file(s)");
	});

	it("logs a switch that rejects after the old session shut down, before withSession, and never touches the closed old context", async () => {
		buildTree();
		const commands = new Map<string, any>();
		const handlers = new Map<string, ((event: unknown) => unknown)[]>();
		createRemoveExtension()({
			registerCommand: (name: string, registered: any) => commands.set(name, registered),
			on: (event: string, handler: (event: unknown) => unknown) => {
				handlers.set(event, [...(handlers.get(event) ?? []), handler]);
			},
		} as any);
		const { ctx, oldNotes, newNotes } = makeCtx();
		const liveUi = ctx.ui;
		let closed = false;
		let touchedAfterClose = 0;
		Object.defineProperty(ctx, "ui", {
			configurable: true,
			get: () => {
				if (!closed) return liveUi;
				touchedAfterClose++;
				throw new Error("stale ctx");
			},
		});
		ctx.newSession = vi.fn(async () => {
			for (const handler of handlers.get("session_shutdown") ?? []) {
				await handler({ type: "session_shutdown", reason: "new" });
			}
			closed = true;
			throw new Error("runtime failed");
		});
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});

		let logged: string[] = [];
		try {
			await commands.get(COMMAND_NAME).handler("", ctx);
		} finally {
			logged = errors.mock.calls.map((call) => call.map(String).join(" "));
			errors.mockRestore();
		}

		expect(allDeletable.map((p) => existsSync(p))).toEqual(allDeletable.map(() => true));
		expect(executePlan).not.toHaveBeenCalled();
		expect(touchedAfterClose).toBe(0);
		expect(oldNotes).toEqual([]);
		expect(newNotes).toEqual([]);
		expect(logged).toEqual(["[remove] Nothing was deleted. The session switch failed: runtime failed."]);
	});
});

describe("confirmation message", () => {
	it("names the session, lists children with kind and clipped goal, and shows mismatches and warnings", async () => {
		const gone = join(root, "subagents", "gone.jsonl");
		buildTree({
			parentEntries: [{ type: "custom", customType: "x", id: "r1", data: { childSessionPath: gone } }],
		});
		const { ctx } = makeCtx();
		ctx.ui.confirm = vi.fn(async () => false);

		await loadCommand().handler("", ctx);

		const message: string = ctx.ui.confirm.mock.calls[0][1];
		expect(message).toContain(parentFile);
		expect(message).toContain("Name: my session");
		expect(message).toContain("will also be deleted: 2");
		expect(message).toContain(`[subagent] ${"x".repeat(80)}…`);
		expect(message).not.toContain("x".repeat(81));
		expect(message).toContain("[skill-fork] nested goal");
		expect(message).not.toMatch(/\+\d+ more/);
		expect(message).toContain(`referenced but missing on disk: ${gone}`);
		expect(message).toContain("cannot be undone");
		expect(message).toContain("not detected");
	});

	it("puts the outcome and the warnings first and the session path last", async () => {
		const gone = join(root, "subagents", "gone.jsonl");
		buildTree({
			parentEntries: [{ type: "custom", customType: "x", id: "r1", data: { childSessionPath: gone } }],
		});
		const { ctx } = makeCtx();
		ctx.ui.confirm = vi.fn(async () => false);

		await loadCommand().handler("", ctx);

		const message: string = ctx.ui.confirm.mock.calls[0][1];
		const lines = message.split("\n");
		expect(lines[0]).toBe(
			"This permanently deletes 3 session file(s): this session and 2 child and grandchild session(s). It cannot be undone.",
		);
		expect(lines[1]).toBe("Another pi process or window that has this session open is not detected.");
		expect(lines[lines.length - 1]).toBe(`Session: ${parentFile}`);
		expect(message.split(parentFile)).toHaveLength(2);
		const at = (needle: string) => message.indexOf(needle);
		expect(at("cannot be undone")).toBeLessThan(at("Name: my session"));
		expect(at("not detected")).toBeLessThan(at("Name: my session"));
		expect(at("Name: my session")).toBeLessThan(at("[subagent]"));
		expect(at("[skill-fork]")).toBeLessThan(at("referenced but missing on disk"));
		expect(at("referenced but missing on disk")).toBeLessThan(at(`Session: ${parentFile}`));
	});

	it("caps the child list and summarises the rest", async () => {
		buildTree({ extraChildren: 22 });
		const { ctx } = makeCtx();
		ctx.ui.confirm = vi.fn(async () => false);

		await loadCommand().handler("", ctx);

		const message: string = ctx.ui.confirm.mock.calls[0][1];
		expect(message).toContain("will also be deleted: 24");
		expect(message.split("\n").filter((l) => l.startsWith("  - ["))).toHaveLength(MAX_LISTED);
		expect(message).toContain("  +4 more");
	});

	it("says no children were found when there are none", async () => {
		put(join(root, "T.jsonl"), jsonl(header("T")));
		parentFile = join(root, "T.jsonl");
		const { ctx } = makeCtx();
		ctx.ui.confirm = vi.fn(async () => false);

		await loadCommand().handler("", ctx);

		const message: string = ctx.ui.confirm.mock.calls[0][1];
		expect(message).toContain("none found");
		expect(message.split("\n")[0]).toBe(
			"This permanently deletes 1 session file(s): this session only. It cannot be undone.",
		);
	});
});

describe("describeSession", () => {
	const source = (name: string | undefined, entries: unknown[]) => ({
		getSessionName: () => name,
		getEntries: () => entries,
	});

	it("prefers the session name", () => {
		expect(describeSession(source("named", [userMessage("hello")]))).toBe("named");
	});

	it("falls back to the first user message, flattened and clipped to 80 characters", () => {
		const long = `first line\n\n${"y".repeat(200)}`;
		const label = describeSession(source(undefined, [userMessage(long), userMessage("second")]));

		expect(label.startsWith("first line yyy")).toBe(true);
		expect(label).toHaveLength(81);
		expect(label.endsWith("…")).toBe(true);
	});

	it("is empty when there is neither a name nor a user message", () => {
		expect(describeSession(source(undefined, [{ type: "session_info" }]))).toBe("");
		expect(describeSession(source("   ", []))).toBe("");
	});
});
