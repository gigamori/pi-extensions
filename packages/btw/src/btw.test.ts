import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChildServicesCache } from "@gigamori/pi-child-session-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBtwExtension } from "./btw.js";
import { buildSlugInjection, detectAndStripSlugs } from "./rolemode.js";

const USAGE_A = {
	input: 10,
	output: 5,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 15,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const USAGE_B = { ...USAGE_A, input: 7, totalTokens: 12 };
const RUN = {
	ending: "answered",
	answer: "ANSWER",
	messages: [{ role: "assistant", content: [] }],
	usage: [
		{ provider: "prov-a", model: "model-a", usage: USAGE_A },
		{ provider: "prov-b", model: "model-b", usage: USAGE_B },
	],
};
const RECORDS = [
	{ kind: "btw", provider: "prov-a", model: "model-a", usage: USAGE_A },
	{ kind: "btw", provider: "prov-b", model: "model-b", usage: USAGE_B },
];

type Runner = (signal: AbortSignal, events: unknown) => Promise<unknown>;

function startsRunThen(closed: unknown) {
	return async (_ctx: unknown, runner: Runner) => {
		await runner(new AbortController().signal, {});
		return closed;
	};
}

function settle(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

const overlay = vi.hoisted(() => ({ runBtwOverlay: vi.fn() }));
const side = vi.hoisted(() => ({ runSideSession: vi.fn() }));
const fork = vi.hoisted(() => ({ forkBtwTurn: vi.fn(), performForkSwitch: vi.fn() }));
const append = vi.hoisted(() => ({ appendBtwTurn: vi.fn() }));

vi.mock("./overlay.js", () => ({ runBtwOverlay: overlay.runBtwOverlay }));
vi.mock("./side-session.js", () => ({ runSideSession: side.runSideSession }));
vi.mock("./fork.js", () => fork);
vi.mock("./append.js", () => append);

describe("detectAndStripSlugs", () => {
	it("AC9: no slug → question unchanged, no slugs", () => {
		const { slugs, question } = detectAndStripSlugs("why does the build fail?");
		expect(slugs).toEqual({});
		expect(question).toBe("why does the build fail?");
	});

	it("AC10: mode:debug Q → mode detected, question slug-stripped", () => {
		const { slugs, question } = detectAndStripSlugs("mode:debug why does X crash");
		expect(slugs.mode).toBe("debug");
		expect(question).toBe("why does X crash");
	});

	it('AC11: role:"senior eng" Q → quoted role detected, question slug-stripped', () => {
		const { slugs, question } = detectAndStripSlugs('role:"senior eng" review this design');
		expect(slugs.role).toBe("senior eng");
		expect(question).toBe("review this design");
	});

	it("unquoted role → single-token role, question slug-stripped", () => {
		const { slugs, question } = detectAndStripSlugs("role:senior summarize the diff");
		expect(slugs.role).toBe("senior");
		expect(question).toBe("summarize the diff");
	});

	it("slug-only args → empty question", () => {
		const { question } = detectAndStripSlugs("mode:debug   ");
		expect(question).toBe("");
	});

	it("a delegation suffix is stripped whole, not left behind in the question", () => {
		const { slugs, question } = detectAndStripSlugs("mode:survey/subagent look into the failure");
		expect(slugs.mode).toBe("survey");
		expect(question).toBe("look into the failure");
	});

	it("a multi-segment suffix is stripped whole", () => {
		const { question } = detectAndStripSlugs("mode:execute/subagent/opus apply the fix");
		expect(question).toBe("apply the fix");
	});
});

describe("buildSlugInjection", () => {
	it("returns injection '' and no loadError when no slug is present (default = pure Q&A)", () => {
		const result = buildSlugInjection({}, process.cwd(), false);
		expect(result.injection).toBe("");
		expect(result.loadError).toBeUndefined();
	});

	it("AC11: role slug yields an injection carrying the role line", () => {
		const { injection, loadError } = buildSlugInjection({ role: "senior" }, process.cwd(), false);
		expect(injection).toContain("role: senior");
		expect(loadError).toBeUndefined();
	});

	it("AC10: mode slug yields an injection carrying the mode line", () => {
		const { injection, loadError } = buildSlugInjection({ mode: "debug" }, process.cwd(), false);
		expect(injection).toContain("mode: debug");
		expect(loadError).toBeUndefined();
	});

	it("reports loadError (not a silent '') when a slug is present but defaults fail to load", () => {
		const result = buildSlugInjection({ mode: "debug" }, process.cwd(), false, "/no/such/default-modes.yaml");
		expect(result.injection).toBe("");
		expect(result.loadError).toBeTruthy();
		expect(result.loadError).toContain("not found");
	});
});

describe("buildSlugInjection with a project-local modes.yaml", () => {
	let root: string;
	let cwd: string;
	let savedAgentDir: string | undefined;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "btw-rolemode-"));
		cwd = join(root, "work");
		const modesPath = join(cwd, ".pi", "extensions", "role-mode", "modes.yaml");
		mkdirSync(join(modesPath, ".."), { recursive: true });
		writeFileSync(modesPath, "modes:\n  mycustom:\n    body: PROJECT_MODE_BODY\n", "utf-8");
		savedAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = join(root, "agent");
	});

	afterEach(() => {
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		rmSync(root, { recursive: true, force: true });
	});

	it("injects a project-local mode when the project is trusted", () => {
		const { injection, loadError } = buildSlugInjection({ mode: "mycustom" }, cwd, true);
		expect(injection).toContain("mode: mycustom");
		expect(injection).toContain("PROJECT_MODE_BODY");
		expect(loadError).toBeUndefined();
	});

	it("does not read the project-local file when the project is not trusted", () => {
		const { injection, loadError } = buildSlugInjection({ mode: "mycustom" }, cwd, false);
		expect(injection).toBe("");
		expect(loadError).toBeUndefined();
	});

	it("passes the trust state of the command's ctx", async () => {
		overlay.runBtwOverlay.mockReset().mockResolvedValue({ action: "dismiss" });
		side.runSideSession.mockReset();
		const handlers = new Map<string, (args: string, ctx: any) => Promise<void>>();
		const pi: any = {
			on: vi.fn(),
			appendUsage: vi.fn(),
			registerCommand: vi.fn((name: string, def: { handler: (args: string, ctx: any) => Promise<void> }) => {
				handlers.set(name, def.handler);
			}),
		};
		createBtwExtension()(pi);
		const ctxOf = (trusted: boolean) => ({
			hasUI: true,
			cwd,
			isProjectTrusted: () => trusted,
			model: { provider: "e2e-faux", id: "faux-1" },
			ui: { notify: vi.fn() },
		});

		await handlers.get("btw")!("mode:mycustom why", ctxOf(true));
		await handlers.get("btw")!("mode:mycustom why", ctxOf(false));

		const runners = overlay.runBtwOverlay.mock.calls.map((call) => call[1]);
		for (const runner of runners) runner(new AbortController().signal, {});
		const [trustedParams, untrustedParams] = side.runSideSession.mock.calls.map((call) => call[1]);
		expect(trustedParams.injection).toContain("PROJECT_MODE_BODY");
		expect(untrustedParams.injection).toBeUndefined();
	});
});

describe("/btw command handler", () => {
	function registerBtw(options?: Parameters<typeof createBtwExtension>[0], appendUsage = vi.fn()) {
		const handlers = new Map<string, (args: string, ctx: any) => Promise<void>>();
		const pi: any = {
			on: vi.fn(),
			appendUsage,
			registerCommand: vi.fn((name: string, def: { handler: (args: string, ctx: any) => Promise<void> }) => {
				handlers.set(name, def.handler);
			}),
		};
		createBtwExtension(options)(pi);
		return handlers.get("btw")!;
	}

	function makeCtx(model: unknown): any {
		return { hasUI: true, cwd: process.cwd(), isProjectTrusted: () => false, model, ui: { notify: vi.fn() } };
	}

	beforeEach(() => {
		overlay.runBtwOverlay.mockReset();
		side.runSideSession.mockReset();
		fork.forkBtwTurn.mockReset();
		fork.performForkSwitch.mockReset();
		append.appendBtwTurn.mockReset();
	});

	function runnerOf(): (signal: AbortSignal, events: unknown) => unknown {
		return overlay.runBtwOverlay.mock.calls[0][1];
	}

	it("runs the question in a side session under the overlay's signal", async () => {
		overlay.runBtwOverlay.mockResolvedValue({ action: "dismiss" });
		const handler = registerBtw();
		const ctx = makeCtx({ provider: "e2e-faux", id: "faux-1" });

		await handler("what is 1+1?", ctx);

		expect(ctx.ui.notify).not.toHaveBeenCalled();
		const signal = new AbortController().signal;
		const events = {};
		runnerOf()(signal, events);
		const [calledCtx, params, , calledSignal, calledEvents] = side.runSideSession.mock.calls[0];
		expect(calledCtx).toBe(ctx);
		expect(params).toEqual({ question: "what is 1+1?" });
		expect(calledSignal).toBe(signal);
		expect(calledEvents).toBe(events);
	});

	it("retires the side sessions' services when the session shuts down on quit", async () => {
		overlay.runBtwOverlay.mockResolvedValue({ action: "dismiss" });
		const events = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		const pi: any = {
			on: vi.fn((event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
				events.set(event, handler);
			}),
			appendUsage: vi.fn(),
			registerCommand: vi.fn((_name: string, def: { handler: (args: string, ctx: any) => Promise<void> }) => {
				events.set("command", def.handler as never);
			}),
		};
		createBtwExtension()(pi);
		await events.get("command")!("q", makeCtx({ provider: "e2e-faux", id: "faux-1" }));
		runnerOf()(new AbortController().signal, {});
		const cache = side.runSideSession.mock.calls[0][2].servicesCache;
		expect(cache).toBeInstanceOf(ChildServicesCache);
		const dispose = vi.fn(async () => {});
		cache.set("key", { modelRuntime: { dispose, settleCredentialWrites: vi.fn(async () => {}) } });

		await events.get("session_shutdown")!({ type: "session_shutdown", reason: "quit" }, {});

		expect(dispose).toHaveBeenCalledTimes(1);
		expect(cache.size).toBe(0);
	});

	it("hands a mode slug to the side session and strips it from the question", async () => {
		overlay.runBtwOverlay.mockResolvedValue({ action: "dismiss" });
		const handler = registerBtw();

		await handler("mode:debug why does X crash", makeCtx({ provider: "e2e-faux", id: "faux-1" }));

		runnerOf()(new AbortController().signal, {});
		const [, params] = side.runSideSession.mock.calls[0];
		expect(params.question).toBe("why does X crash");
		expect(params.injection).toContain("mode: debug");
	});

	it("passes the host's child extensions on", async () => {
		overlay.runBtwOverlay.mockResolvedValue({ action: "dismiss" });
		const childExtensions = vi.fn();
		const handler = registerBtw({ childExtensions });

		await handler("q", makeCtx({ provider: "e2e-faux", id: "faux-1" }));

		runnerOf()(new AbortController().signal, {});
		expect(side.runSideSession.mock.calls[0][2].childExtensions).toBe(childExtensions);
	});

	it("refuses to fork when the overlay returns no messages", async () => {
		overlay.runBtwOverlay.mockResolvedValue({ action: "fork" });
		const handler = registerBtw();
		const ctx = makeCtx({ provider: "e2e-faux", id: "faux-1" });

		await handler("what is 1+1?", ctx);

		expect(
			ctx.ui.notify,
			"the message also covers a failed answer, so it must not say the answer is merely not ready",
		).toHaveBeenCalledWith("/btw: no finished answer to fork", "warning");
		expect(fork.forkBtwTurn).not.toHaveBeenCalled();
	});

	it("forks the question with the messages of the run and switches to the fork", async () => {
		const messages = [{ role: "assistant", content: [] }];
		overlay.runBtwOverlay.mockResolvedValue({ action: "fork", messages });
		fork.forkBtwTurn.mockResolvedValue("/path/to/fork.jsonl");
		const handler = registerBtw();
		const ctx = makeCtx({ provider: "e2e-faux", id: "faux-1" });

		await handler("mode:debug why", ctx);

		const [, question, forked] = fork.forkBtwTurn.mock.calls[0];
		expect(question, "the fork records the question the user asked").toBe("why");
		expect(forked).toBe(messages);
		expect(fork.performForkSwitch).toHaveBeenCalledWith(ctx, "/path/to/fork.jsonl");
	});

	it("appends the question with the answer text of the run", async () => {
		overlay.runBtwOverlay.mockResolvedValue({ action: "append", answer: "ANSWER" });
		const handler = registerBtw();
		const ctx = makeCtx({ provider: "e2e-faux", id: "faux-1" });

		await handler("mode:debug why", ctx);

		expect(append.appendBtwTurn).toHaveBeenCalledTimes(1);
		const [calledCtx, question, answer, timestamp] = append.appendBtwTurn.mock.calls[0];
		expect(calledCtx).toBe(ctx);
		expect(question, "the session records the question the user asked").toBe("why");
		expect(answer).toBe("ANSWER");
		expect(typeof timestamp).toBe("number");
		expect(fork.forkBtwTurn, "append does not fork").not.toHaveBeenCalled();
	});

	it("refuses to append when the overlay returns no answer", async () => {
		overlay.runBtwOverlay.mockResolvedValue({ action: "append" });
		const handler = registerBtw();
		const ctx = makeCtx({ provider: "e2e-faux", id: "faux-1" });

		await handler("q", ctx);

		expect(ctx.ui.notify).toHaveBeenCalledWith("/btw: no finished answer to append", "warning");
		expect(append.appendBtwTurn).not.toHaveBeenCalled();
	});

	it("writes no message to the parent on dismiss and records the usage of the run", async () => {
		side.runSideSession.mockResolvedValue(RUN);
		overlay.runBtwOverlay.mockImplementation(startsRunThen({ action: "dismiss" }));
		const appendUsage = vi.fn();
		const handler = registerBtw(undefined, appendUsage);

		await handler("q", makeCtx({ provider: "e2e-faux", id: "faux-1" }));
		await settle();

		expect(append.appendBtwTurn).not.toHaveBeenCalled();
		expect(fork.forkBtwTurn).not.toHaveBeenCalled();
		expect(
			appendUsage.mock.calls.map(([record]) => record),
			"one record per provider/model, kind btw, without a note",
		).toStrictEqual(RECORDS);
	});

	it("records the usage of a run dismissed before its answer once the run ends, without holding the handler", async () => {
		let endRun!: (result: unknown) => void;
		side.runSideSession.mockReturnValue(
			new Promise((resolve) => {
				endRun = resolve;
			}),
		);
		overlay.runBtwOverlay.mockImplementation(async (_ctx: unknown, runner: Runner) => {
			void runner(new AbortController().signal, {});
			return { action: "dismiss" };
		});
		const appendUsage = vi.fn();
		const handler = registerBtw(undefined, appendUsage);

		await handler("q", makeCtx({ provider: "e2e-faux", id: "faux-1" }));
		await settle();

		expect(appendUsage, "the run has not ended yet").not.toHaveBeenCalled();
		endRun({ ...RUN, ending: "aborted", answer: "" });
		await settle();
		expect(appendUsage.mock.calls.map(([record]) => record)).toStrictEqual(RECORDS);
	});

	it("records nothing on a host that cannot show the overlay, where no run starts", async () => {
		overlay.runBtwOverlay.mockResolvedValue(undefined);
		const appendUsage = vi.fn();
		const handler = registerBtw(undefined, appendUsage);

		await handler("q", makeCtx({ provider: "e2e-faux", id: "faux-1" }));
		await settle();

		expect(side.runSideSession).not.toHaveBeenCalled();
		expect(appendUsage).not.toHaveBeenCalled();
	});

	it("on append, records the usage before the question and the answer are appended", async () => {
		const order: string[] = [];
		side.runSideSession.mockResolvedValue(RUN);
		overlay.runBtwOverlay.mockImplementation(startsRunThen({ action: "append", answer: "ANSWER" }));
		append.appendBtwTurn.mockImplementation(async () => {
			order.push("append");
		});
		const handler = registerBtw(
			undefined,
			vi.fn((record: { provider: string }) => order.push(`usage:${record.provider}`)),
		);

		await handler("q", makeCtx({ provider: "e2e-faux", id: "faux-1" }));

		expect(order).toEqual(["usage:prov-a", "usage:prov-b", "append"]);
	});

	it("records the usage when the overlay returns append without an answer", async () => {
		side.runSideSession.mockResolvedValue(RUN);
		overlay.runBtwOverlay.mockImplementation(startsRunThen({ action: "append" }));
		const appendUsage = vi.fn();
		const handler = registerBtw(undefined, appendUsage);

		await handler("q", makeCtx({ provider: "e2e-faux", id: "faux-1" }));
		await settle();

		expect(append.appendBtwTurn).not.toHaveBeenCalled();
		expect(appendUsage.mock.calls.map(([record]) => record)).toStrictEqual(RECORDS);
	});

	it("on fork, records the usage after the fork file is written and before the switch", async () => {
		const order: string[] = [];
		side.runSideSession.mockResolvedValue(RUN);
		overlay.runBtwOverlay.mockImplementation(startsRunThen({ action: "fork", messages: RUN.messages }));
		fork.forkBtwTurn.mockImplementation(async () => {
			order.push("fork");
			return "/path/to/fork.jsonl";
		});
		fork.performForkSwitch.mockImplementation(async () => {
			order.push("switch");
		});
		const handler = registerBtw(
			undefined,
			vi.fn((record: { provider: string }) => order.push(`usage:${record.provider}`)),
		);

		await handler("q", makeCtx({ provider: "e2e-faux", id: "faux-1" }));

		expect(order).toEqual(["fork", "usage:prov-a", "usage:prov-b", "switch"]);
	});

	it("records the usage and does not switch when no fork file could be made", async () => {
		side.runSideSession.mockResolvedValue(RUN);
		overlay.runBtwOverlay.mockImplementation(startsRunThen({ action: "fork", messages: RUN.messages }));
		fork.forkBtwTurn.mockResolvedValue(undefined);
		const appendUsage = vi.fn();
		const handler = registerBtw(undefined, appendUsage);

		await handler("q", makeCtx({ provider: "e2e-faux", id: "faux-1" }));

		expect(fork.performForkSwitch).not.toHaveBeenCalled();
		expect(appendUsage.mock.calls.map(([record]) => record)).toStrictEqual(RECORDS);
	});

	it("records the usage when forking throws, and lets the failure through", async () => {
		side.runSideSession.mockResolvedValue(RUN);
		overlay.runBtwOverlay.mockImplementation(startsRunThen({ action: "fork", messages: RUN.messages }));
		fork.forkBtwTurn.mockRejectedValue(new Error("disk full"));
		const appendUsage = vi.fn();
		const handler = registerBtw(undefined, appendUsage);

		await expect(handler("q", makeCtx({ provider: "e2e-faux", id: "faux-1" }))).rejects.toThrow("disk full");

		expect(fork.performForkSwitch).not.toHaveBeenCalled();
		expect(appendUsage.mock.calls.map(([record]) => record)).toStrictEqual(RECORDS);
	});

	it("records the usage when the overlay returns fork without messages", async () => {
		side.runSideSession.mockResolvedValue(RUN);
		overlay.runBtwOverlay.mockImplementation(startsRunThen({ action: "fork" }));
		const appendUsage = vi.fn();
		const handler = registerBtw(undefined, appendUsage);

		await handler("q", makeCtx({ provider: "e2e-faux", id: "faux-1" }));
		await settle();

		expect(fork.forkBtwTurn).not.toHaveBeenCalled();
		expect(appendUsage.mock.calls.map(([record]) => record)).toStrictEqual(RECORDS);
	});

	describe("with a stale pi", () => {
		let warn: ReturnType<typeof vi.spyOn>;
		beforeEach(() => {
			warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		});
		afterEach(() => {
			warn.mockRestore();
		});

		it("drops the record that throws with a warning, tries the next one and still appends", async () => {
			side.runSideSession.mockResolvedValue(RUN);
			overlay.runBtwOverlay.mockImplementation(startsRunThen({ action: "append", answer: "ANSWER" }));
			const appendUsage = vi.fn((record: { provider: string }) => {
				if (record.provider === "prov-a") throw new Error("stale extension context");
			});
			const handler = registerBtw(undefined, appendUsage);

			await expect(handler("q", makeCtx({ provider: "e2e-faux", id: "faux-1" }))).resolves.toBeUndefined();

			expect(appendUsage).toHaveBeenCalledTimes(2);
			expect(warn).toHaveBeenCalledWith(
				"[btw] child usage not recorded for prov-a/model-a: stale extension context",
			);
			expect(append.appendBtwTurn).toHaveBeenCalledTimes(1);
		});
	});

	it("reports an overlay-incapable host", async () => {
		overlay.runBtwOverlay.mockResolvedValue(undefined);
		const handler = registerBtw();
		const ctx = makeCtx({ provider: "e2e-faux", id: "faux-1" });

		await handler("q", ctx);

		expect(ctx.ui.notify).toHaveBeenCalledWith("/btw: side-question overlay is unavailable in this mode", "warning");
	});
});
