import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerHandlers } from "../src/handlers.js";
import type { RunHookOptions } from "../src/hook-runner.js";

const fixture = vi.hoisted(() => ({
	entries: [] as unknown[],
	modes: new Map<string, string>(),
	ran: [] as string[],
	stdins: [] as Record<string, unknown>[],
	cwds: [] as string[],
	events: [] as string[],
	timeouts: [] as number[],
	shortTimeoutMs: 300,
}));

vi.mock("../src/events.js", () => ({ EVENTS: fixture.entries }));

vi.mock("../src/hook-runner.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/hook-runner.js")>();
	const path = await import("node:path");
	const url = await import("node:url");
	const fixturesDir = path.join(path.dirname(url.fileURLToPath(import.meta.url)), "fixtures");
	return {
		...actual,
		runHook: (scriptRel: string, stdin: unknown, opts: RunHookOptions) => {
			fixture.ran.push(scriptRel);
			fixture.stdins.push(stdin as Record<string, unknown>);
			fixture.cwds.push(opts.cwd);
			fixture.timeouts.push(opts.timeoutMs);
			fixture.events.push(`start:${scriptRel}`);
			const mode = fixture.modes.get(scriptRel) ?? "empty";
			return actual
				.runHook("dummy-hook.mjs", stdin, {
				...opts,
				vendorRoot: fixturesDir,
				command: mode === "nospawn" ? "this-launcher-does-not-exist-anywhere" : process.execPath,
				commandArgs: [],
				env: { DUMMY_HOOK_MODE: mode },
				timeoutMs: mode === "sleep" ? fixture.shortTimeoutMs : opts.timeoutMs,
			})
				.finally(() => fixture.events.push(`end:${scriptRel}`));
		},
	};
});

const FIXTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), "fixtures");

function entry(piEvent: string, scripts: string[], accepts: string[] = ["none"]) {
	return {
		piEvent,
		ccEvent: "PostToolUse",
		match: () => true,
		scripts,
		accepts,
		apply: (outcome: { kind: string; text?: string }) =>
			outcome.kind === "context" ? { kind: "appendText", text: outcome.text } : { kind: "none" },
		modes: ["full"],
	};
}

function fakePi() {
	const handlers = new Map<string, (event: any, ctx: any) => any>();
	const sent: [any, any][] = [];
	return {
		pi: {
			on: (event: string, handler: any) => handlers.set(event, handler),
			sendMessage: (message: any, options: any) => sent.push([message, options]),
		} as any,
		handlers,
		sent,
	};
}

function fakeCtx(signal?: AbortSignal) {
	return {
		cwd: FIXTURES_DIR,
		sessionManager: { getSessionId: () => "session-1", getSessionFile: () => undefined },
		signal,
	} as any;
}

function writeResult() {
	return {
		type: "tool_result",
		toolCallId: "t1",
		toolName: "write",
		input: { path: "a.md", content: "hello" },
		content: [],
		isError: false,
	};
}

function register(pi: any, log: (level: string, message: string) => void = () => {}) {
	registerHandlers(pi, { vendorRoot: FIXTURES_DIR, env: undefined, mode: "full", onProjectResolved: undefined, log });
}

beforeEach(() => {
	fixture.entries.length = 0;
	fixture.modes.clear();
	fixture.ran.length = 0;
	fixture.stdins.length = 0;
	fixture.cwds.length = 0;
	fixture.events.length = 0;
	fixture.timeouts.length = 0;
});

describe("hook timeout", () => {
	it("gives every hook the value of the hookTimeoutMs getter, read at each run", async () => {
		fixture.entries.push(entry("tool_result", ["hooks/a.py"]));
		const { pi, handlers } = fakePi();
		let timeoutMs: number | undefined = 1234;
		registerHandlers(pi, {
			vendorRoot: FIXTURES_DIR,
			env: undefined,
			mode: "full",
			onProjectResolved: undefined,
			log: () => {},
			hookTimeoutMs: () => timeoutMs,
		});
		await handlers.get("tool_result")?.(writeResult(), fakeCtx());
		timeoutMs = undefined;
		await handlers.get("tool_result")?.(writeResult(), fakeCtx());
		expect(fixture.timeouts).toEqual([1234, 600_000]);
	});

	it("uses the default timeout when no getter is given", async () => {
		fixture.entries.push(entry("tool_result", ["hooks/a.py"]));
		const { pi, handlers } = fakePi();
		register(pi);
		await handlers.get("tool_result")?.(writeResult(), fakeCtx());
		expect(fixture.timeouts).toEqual([600_000]);
	});
});

describe("hook failure handling", () => {
	it("keeps running the entry's later scripts and later events after a hook times out", async () => {
		fixture.entries.push(
			entry("tool_result", ["hooks/slow.py", "hooks/after-slow.py"]),
			entry("session_compact", ["hooks/next-event.py"]),
		);
		fixture.modes.set("hooks/slow.py", "sleep");
		const { pi, handlers } = fakePi();
		register(pi);
		await handlers.get("tool_result")?.(writeResult(), fakeCtx());
		await handlers.get("session_compact")?.({ type: "session_compact" }, fakeCtx());
		expect(fixture.ran).toEqual(["hooks/slow.py", "hooks/after-slow.py", "hooks/next-event.py"]);
	});

	it("warns the user once per session about timeouts and logs every timeout", async () => {
		fixture.entries.push(entry("tool_result", ["hooks/slow.py"]));
		fixture.modes.set("hooks/slow.py", "sleep");
		const { pi, handlers, sent } = fakePi();
		const log = vi.fn();
		register(pi, log);
		await handlers.get("tool_result")?.(writeResult(), fakeCtx());
		await handlers.get("tool_result")?.(writeResult(), fakeCtx());
		expect(fixture.ran).toEqual(["hooks/slow.py", "hooks/slow.py"]);
		expect(sent.filter(([message]) => message.display === true)).toHaveLength(1);
		const timeoutLogs = log.mock.calls.filter(([level, message]) => level === "warn" && message.includes("timed out"));
		expect(timeoutLogs).toHaveLength(2);
	});

	it("treats a timed-out last script as no output", async () => {
		fixture.entries.push(entry("tool_result", ["hooks/context.py", "hooks/slow.py"], ["context"]));
		fixture.modes.set("hooks/context.py", "context");
		fixture.modes.set("hooks/slow.py", "sleep");
		const { pi, handlers } = fakePi();
		register(pi);
		const result = await handlers.get("tool_result")?.(writeResult(), fakeCtx());
		expect(fixture.ran).toEqual(["hooks/context.py", "hooks/slow.py"]);
		expect(result).toBeUndefined();
	});

	it("disables every later hook in the session after a spawn failure", async () => {
		fixture.entries.push(
			entry("tool_result", ["hooks/no-launcher.py", "hooks/after-no-launcher.py"]),
			entry("session_compact", ["hooks/next-event.py"]),
		);
		fixture.modes.set("hooks/no-launcher.py", "nospawn");
		const { pi, handlers, sent } = fakePi();
		register(pi);
		await handlers.get("tool_result")?.(writeResult(), fakeCtx());
		await handlers.get("session_compact")?.({ type: "session_compact" }, fakeCtx());
		expect(fixture.ran).toEqual(["hooks/no-launcher.py"]);
		expect(sent.filter(([message]) => message.customType === "taskflow-hook-error")).toHaveLength(1);
	});

	it("runs the hook to completion and keeps hooks enabled when ctx.signal is already aborted", async () => {
		fixture.entries.push(
			entry("tool_result", ["hooks/context.py"], ["context"]),
			entry("session_compact", ["hooks/next-event.py"]),
		);
		fixture.modes.set("hooks/context.py", "context");
		const { pi, handlers, sent } = fakePi();
		register(pi);
		const controller = new AbortController();
		controller.abort();
		const result = await handlers.get("tool_result")?.(writeResult(), fakeCtx(controller.signal));
		await handlers.get("session_compact")?.({ type: "session_compact" }, fakeCtx());
		expect(result).toEqual({ content: [{ type: "text", text: "dummy context" }] });
		expect(fixture.ran).toEqual(["hooks/context.py", "hooks/next-event.py"]);
		expect(sent).toEqual([]);
	});
});

describe("tool_result structuredContent", () => {
	const structuredContent = { output: "ok", truncated: false, exit_code: 0, wall_time_seconds: 0.1 };

	function bashResult(extra: Record<string, unknown>) {
		return {
			...writeResult(),
			toolName: "bash",
			input: { command: "ls" },
			content: [{ type: "text", text: "ok" }],
			...extra,
		};
	}

	it("returns the structuredContent of the result it appends context to", async () => {
		fixture.entries.push(entry("tool_result", ["hooks/context.py"], ["context"]));
		fixture.modes.set("hooks/context.py", "context");
		const { pi, handlers } = fakePi();
		register(pi);
		const result = await handlers.get("tool_result")?.(bashResult({ structuredContent }), fakeCtx());
		expect(result).toEqual({
			content: [
				{ type: "text", text: "ok" },
				{ type: "text", text: "dummy context" },
			],
			structuredContent,
		});
	});

	it("adds no structuredContent key to a result that has none", async () => {
		fixture.entries.push(entry("tool_result", ["hooks/context.py"], ["context"]));
		fixture.modes.set("hooks/context.py", "context");
		const { pi, handlers } = fakePi();
		register(pi);
		const result = await handlers.get("tool_result")?.(bashResult({}), fakeCtx());
		expect(result).toEqual({
			content: [
				{ type: "text", text: "ok" },
				{ type: "text", text: "dummy context" },
			],
		});
		expect(Object.keys(result ?? {})).toEqual(["content"]);
	});
});

describe("onProjectResolved", () => {
	let root: string;

	beforeEach(() => {
		root = realpathSync.native(mkdtempSync(join(tmpdir(), "pi-taskflow-handlers-")));
		mkdirSync(join(root, "_projects", "_state"), { recursive: true });
		writeFileSync(join(root, "_projects", "_state", "session-1.json"), JSON.stringify({ project: "pj-a" }));
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("passes the resolved project and the id of the session whose turn started", async () => {
		const onProjectResolved = vi.fn();
		const { pi, handlers } = fakePi();
		registerHandlers(pi, { vendorRoot: FIXTURES_DIR, env: undefined, mode: "full", onProjectResolved, log: () => {} });
		await handlers.get("before_agent_start")?.({ messageType: "user", prompt: "hi" }, { ...fakeCtx(), cwd: root });
		expect(onProjectResolved.mock.calls).toEqual([["pj-a", "session-1"]]);
	});

	it("runs no hook and reports no project for a run started by a custom message", async () => {
		fixture.entries.push(entry("before_agent_start", ["hooks/init.py"]));
		const onProjectResolved = vi.fn();
		const { pi, handlers } = fakePi();
		registerHandlers(pi, { vendorRoot: FIXTURES_DIR, env: undefined, mode: "full", onProjectResolved, log: () => {} });
		const ctx = { ...fakeCtx(), cwd: root };
		const custom = {
			type: "before_agent_start",
			messageType: "custom",
			message: { role: "custom", customType: "next-step", content: "continue", display: true, timestamp: 1 },
		};
		expect(await handlers.get("before_agent_start")?.(custom, ctx)).toBeUndefined();
		expect(fixture.ran).toEqual([]);
		expect(onProjectResolved).not.toHaveBeenCalled();
		await handlers.get("before_agent_start")?.({ type: "before_agent_start", messageType: "user", prompt: "hi" }, ctx);
		expect(fixture.ran, "a user prompt still runs the hook").toEqual(["hooks/init.py"]);
		expect(onProjectResolved.mock.calls).toEqual([["pj-a", "session-1"]]);
	});
});

describe("project-prefixed skill input", () => {
	function inputEvent(text: string, extra: Record<string, unknown> = {}) {
		return { type: "input", text, source: "interactive", ...extra };
	}

	function skillBlock(name: string, args = "") {
		const block = `<skill name="${name}" location="/path/to/${name}/SKILL.md">\nbody\n</skill>`;
		return args ? `${block}\n\n${args}` : block;
	}

	function ctxFor(sessionId: string) {
		return {
			...fakeCtx(),
			sessionManager: { getSessionId: () => sessionId, getSessionFile: () => undefined },
		} as any;
	}

	function lastHookPrompt(): unknown {
		return fixture.stdins.at(-1)?.prompt;
	}

	function setup() {
		fixture.entries.push(entry("before_agent_start", ["hooks/init.py"]));
		const { pi, handlers } = fakePi();
		register(pi);
		return handlers;
	}

	async function startTurn(handlers: Map<string, (event: any, ctx: any) => any>, ctx: any, prompt: string) {
		await handlers.get("before_agent_start")?.({ type: "before_agent_start", messageType: "user", prompt }, ctx);
	}

	it("rewrites a typed project prefix and /progress into the /skill: command", async () => {
		const handlers = setup();
		const result = await handlers.get("input")?.(inputEvent("pj:demo /progress check"), ctxFor("s1"));
		expect(result).toEqual({ action: "transform", text: "/skill:progress check" });
	});

	it.each([
		["/progress check pj:demo", "/skill:progress check"],
		["/skill:progress check pj:demo", "/skill:progress check"],
		["/pj-rules show pj:demo", "/skill:pj-rules show"],
		["/skill:pj-rules show pj:demo", "/skill:pj-rules show"],
	])("rewrites %s and removes the project from the text", async (typed, expected) => {
		const handlers = setup();
		const result = await handlers.get("input")?.(inputEvent(typed), ctxFor("s1"));
		expect(result).toEqual({ action: "transform", text: expected });
	});

	it("puts the project of a command-first input in front of the hook prompt for that turn only", async () => {
		const handlers = setup();
		const ctx = ctxFor("s1");
		await handlers.get("input")?.(inputEvent("/progress check pj:demo"), ctx);
		const prompt = skillBlock("progress", "check");
		await startTurn(handlers, ctx, prompt);
		expect(lastHookPrompt()).toBe(`pj:demo ${prompt}`);
		await startTurn(handlers, ctx, prompt);
		expect(lastHookPrompt()).toBe(prompt);
	});

	it("puts a command-first project in front of the hook prompt of a session whose project is already set", async () => {
		const handlers = setup();
		const ctx = ctxFor("s1");
		await handlers.get("input")?.(inputEvent("pj:other hello"), ctx);
		await startTurn(handlers, ctx, "pj:other hello");
		expect(lastHookPrompt()).toBe("pj:other hello");
		const result = await handlers.get("input")?.(inputEvent("/skill:progress check pj:demo"), ctx);
		expect(result).toEqual({ action: "transform", text: "/skill:progress check" });
		const prompt = skillBlock("progress", "check");
		await startTurn(handlers, ctx, prompt);
		expect(lastHookPrompt()).toBe(`pj:demo ${prompt}`);
	});

	it("leaves a command-first input from an extension or a queued one alone and sets no project", async () => {
		const handlers = setup();
		const ctx = ctxFor("s1");
		const prompt = skillBlock("progress", "check pj:demo");
		expect(
			await handlers.get("input")?.(inputEvent("/progress check pj:demo", { source: "extension" }), ctx),
		).toBeUndefined();
		await startTurn(handlers, ctx, prompt);
		expect(lastHookPrompt()).toBe(prompt);
		expect(
			await handlers.get("input")?.(inputEvent("/progress check pj:demo", { streamingBehavior: "steer" }), ctx),
		).toBeUndefined();
		await startTurn(handlers, ctx, prompt);
		expect(lastHookPrompt()).toBe(prompt);
	});

	it("leaves plain text, extension-sent input and queued streaming input alone", async () => {
		const handlers = setup();
		const ctx = ctxFor("s1");
		expect(await handlers.get("input")?.(inputEvent("hello"), ctx)).toBeUndefined();
		expect(
			await handlers.get("input")?.(inputEvent("pj:demo /progress check", { source: "extension" }), ctx),
		).toBeUndefined();
		expect(
			await handlers.get("input")?.(inputEvent("pj:demo /progress check", { streamingBehavior: "steer" }), ctx),
		).toBeUndefined();
	});

	it("puts the project in front of the hook prompt for the expanded skill turn without changing the event prompt", async () => {
		const handlers = setup();
		const ctx = ctxFor("s1");
		await handlers.get("input")?.(inputEvent("pj:demo /progress check"), ctx);
		const prompt = skillBlock("progress", "check");
		const event = { type: "before_agent_start", messageType: "user", prompt };
		await handlers.get("before_agent_start")?.(event, ctx);
		expect(lastHookPrompt()).toBe(`pj:demo ${prompt}`);
		expect(event.prompt).toBe(prompt);
	});

	it("also prefixes a /skill: command the host did not expand", async () => {
		const handlers = setup();
		const ctx = ctxFor("s1");
		await handlers.get("input")?.(inputEvent("pj:demo /progress check"), ctx);
		await startTurn(handlers, ctx, "/skill:progress check");
		expect(lastHookPrompt()).toBe("pj:demo /skill:progress check");
	});

	it("does not carry the project into a later turn", async () => {
		const handlers = setup();
		const ctx = ctxFor("s1");
		await handlers.get("input")?.(inputEvent("pj:demo /progress check"), ctx);
		await startTurn(handlers, ctx, skillBlock("progress", "check"));
		await startTurn(handlers, ctx, skillBlock("progress", "check"));
		expect(lastHookPrompt()).toBe(skillBlock("progress", "check"));
	});

	it("drops a pending project when the next input is not a project-prefixed skill", async () => {
		const handlers = setup();
		const ctx = ctxFor("s1");
		await handlers.get("input")?.(inputEvent("pj:demo /progress check"), ctx);
		await handlers.get("input")?.(inputEvent("hello"), ctx);
		await startTurn(handlers, ctx, skillBlock("progress", "check"));
		expect(lastHookPrompt()).toBe(skillBlock("progress", "check"));
	});

	it("keeps the projects of two sessions apart", async () => {
		const handlers = setup();
		const first = ctxFor("s1");
		const second = ctxFor("s2");
		await handlers.get("input")?.(inputEvent("pj:alpha /progress check"), first);
		await handlers.get("input")?.(inputEvent("pj:beta /progress audit"), second);
		await startTurn(handlers, first, skillBlock("progress", "check"));
		expect(lastHookPrompt()).toBe(`pj:alpha ${skillBlock("progress", "check")}`);
		await startTurn(handlers, second, skillBlock("progress", "audit"));
		expect(lastHookPrompt()).toBe(`pj:beta ${skillBlock("progress", "audit")}`);
	});

	it("does not prefix a prompt that is plain text or the block of another skill", async () => {
		const handlers = setup();
		const ctx = ctxFor("s1");
		await handlers.get("input")?.(inputEvent("pj:demo /progress check"), ctx);
		await startTurn(handlers, ctx, "hello");
		expect(lastHookPrompt()).toBe("hello");
		await handlers.get("input")?.(inputEvent("pj:demo /progress check"), ctx);
		await startTurn(handlers, ctx, skillBlock("pj-rules"));
		expect(lastHookPrompt()).toBe(skillBlock("pj-rules"));
	});

	it("registers no input handler in child-ledger mode", () => {
		const { pi, handlers } = fakePi();
		registerHandlers(pi, {
			vendorRoot: FIXTURES_DIR,
			env: undefined,
			mode: "child-ledger",
			onProjectResolved: undefined,
			log: () => {},
		});
		expect(handlers.has("input")).toBe(false);
	});
});

describe("child-ledger before_agent_start", () => {
	let root: string;

	beforeEach(() => {
		root = realpathSync.native(mkdtempSync(join(tmpdir(), "pi-taskflow-handlers-child-")));
		mkdirSync(join(root, "_projects", "_state"), { recursive: true });
		writeFileSync(join(root, "_projects", "_state", "child-1.json"), JSON.stringify({ project: "pj-a" }));
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	function contextEntry(script: string, modes: string[]) {
		return {
			piEvent: "before_agent_start",
			ccEvent: "UserPromptSubmit",
			match: () => true,
			scripts: [script],
			accepts: ["context"],
			apply: (outcome: { kind: string; text?: string }) =>
				outcome.kind === "context" ? { kind: "beforeAgentStartContext", text: outcome.text } : { kind: "none" },
			modes,
		};
	}

	function setup(mode: "full" | "child-ledger", onProjectResolved?: (project: string, sessionId: string) => void) {
		fixture.entries.push(
			contextEntry("hooks/init.py", ["full"]),
			contextEntry("hooks/child.py", ["child-ledger"]),
		);
		fixture.modes.set("hooks/init.py", "context");
		fixture.modes.set("hooks/child.py", "context");
		const { pi, handlers, sent } = fakePi();
		registerHandlers(pi, { vendorRoot: FIXTURES_DIR, env: undefined, mode, onProjectResolved, log: () => {} });
		return { handlers, sent };
	}

	function childCtx(entries: unknown[] = []) {
		return {
			...fakeCtx(),
			cwd: root,
			sessionManager: { getSessionId: () => "child-1", getSessionFile: () => undefined, getEntries: () => entries },
		} as any;
	}

	function userRun(prompt: string) {
		return { type: "before_agent_start", messageType: "user", prompt, systemPrompt: "", systemPromptOptions: {} };
	}

	it("runs only the child-ledger row, with the prompt as given, and returns its context as an undisplayed taskflow-child-context message", async () => {
		const { handlers } = setup("child-ledger");
		const result = await handlers.get("before_agent_start")?.(userRun("Task: pj:demo look"), childCtx());
		expect(result).toEqual({
			message: { customType: "taskflow-child-context", content: "dummy context", display: false },
		});
		expect(fixture.ran).toEqual(["hooks/child.py"]);
		expect(fixture.stdins.map((stdin) => [stdin.hook_event_name, stdin.prompt, stdin.session_id])).toEqual([
			["UserPromptSubmit", "Task: pj:demo look", "child-1"],
		]);
	});

	it("runs only the full row in full mode and keeps its taskflow-context message", async () => {
		const { handlers } = setup("full");
		const result = await handlers.get("before_agent_start")?.(userRun("pj:demo look"), childCtx());
		expect(result).toEqual({ message: { customType: "taskflow-context", content: "dummy context", display: false } });
		expect(fixture.ran).toEqual(["hooks/init.py"]);
	});

	it("runs no hook for a run started by a custom message", async () => {
		const { handlers } = setup("child-ledger");
		const custom = {
			type: "before_agent_start",
			messageType: "custom",
			message: { role: "custom", customType: "next-step", content: "continue", display: true, timestamp: 1 },
		};
		expect(await handlers.get("before_agent_start")?.(custom, childCtx())).toBeUndefined();
		expect(fixture.ran).toEqual([]);
	});

	it("runs no hook in a child the Agent tool started", async () => {
		const { handlers } = setup("child-ledger");
		const marker = { type: "custom", id: "m1", parentId: null, timestamp: "t", customType: "taskflow-agent", data: { name: "project-router" } };
		const result = await handlers.get("before_agent_start")?.(userRun("pj:demo {}"), childCtx([marker]));
		expect(result).toBeUndefined();
		expect(fixture.ran).toEqual([]);
	});

	it("still runs the hook when the session holds only other custom entries", async () => {
		const { handlers } = setup("child-ledger");
		const lineage = { type: "custom", id: "l1", parentId: null, timestamp: "t", customType: "session-lineage", data: { parentSessionId: "parent-1" } };
		await handlers.get("before_agent_start")?.(userRun("Task: pj:demo look"), childCtx([lineage]));
		expect(fixture.ran).toEqual(["hooks/child.py"]);
	});

	it("returns nothing when the hook gives no context", async () => {
		const { handlers } = setup("child-ledger");
		fixture.modes.set("hooks/child.py", "empty");
		expect(await handlers.get("before_agent_start")?.(userRun("Task: look"), childCtx())).toBeUndefined();
		expect(fixture.ran).toEqual(["hooks/child.py"]);
	});

	it("reports no project, even when the session has a state file", async () => {
		const onProjectResolved = vi.fn();
		const { handlers } = setup("child-ledger", onProjectResolved);
		await handlers.get("before_agent_start")?.(userRun("Task: pj:demo look"), childCtx());
		expect(onProjectResolved).not.toHaveBeenCalled();
	});

	it("runs no hook once a spawn failure has disabled hooks for the session", async () => {
		const { handlers, sent } = setup("child-ledger");
		fixture.modes.set("hooks/child.py", "nospawn");
		expect(await handlers.get("before_agent_start")?.(userRun("Task: pj:demo"), childCtx())).toBeUndefined();
		expect(await handlers.get("before_agent_start")?.(userRun("Task: pj:demo"), childCtx())).toBeUndefined();
		expect(fixture.ran).toEqual(["hooks/child.py"]);
		expect(sent.filter(([message]) => message.customType === "taskflow-hook-error")).toHaveLength(1);
	});
});

describe("read-only mode (TASKFLOW_READONLY=1) in the handlers", () => {
	let root: string;
	let stateDir: string;

	beforeEach(() => {
		root = realpathSync.native(mkdtempSync(join(tmpdir(), "pi-taskflow-handlers-ro-")));
		stateDir = join(root, "shared-state");
		mkdirSync(stateDir, { recursive: true });
		mkdirSync(join(root, "_projects", "_state"), { recursive: true });
		writeFileSync(join(root, "_projects", "_state", "session-1.json"), JSON.stringify({ project: "owner-pj" }));
		writeFileSync(join(stateDir, "session-1.json"), JSON.stringify({ project: "shared-pj" }));
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	function registerWith(env: Record<string, string> | undefined, onProjectResolved?: (...args: any[]) => void) {
		const { pi, handlers } = fakePi();
		registerHandlers(pi, { vendorRoot: FIXTURES_DIR, env, mode: "full", onProjectResolved, log: () => {} });
		return handlers;
	}

	const readonlyEnv = () => ({ TASKFLOW_READONLY: "1", TASKFLOW_STATE_DIR: stateDir });

	it("reports the project from TASKFLOW_STATE_DIR, not from _projects/_state", async () => {
		const onProjectResolved = vi.fn();
		const handlers = registerWith(readonlyEnv(), onProjectResolved);
		await handlers.get("before_agent_start")?.({ messageType: "user", prompt: "hi" }, { ...fakeCtx(), cwd: root });
		expect(onProjectResolved.mock.calls).toEqual([["shared-pj", "session-1"]]);
	});

	it("reports no project for a session without a file in TASKFLOW_STATE_DIR, though _projects/_state has one", async () => {
		rmSync(join(stateDir, "session-1.json"));
		const onProjectResolved = vi.fn();
		const handlers = registerWith(readonlyEnv(), onProjectResolved);
		await handlers.get("before_agent_start")?.({ messageType: "user", prompt: "hi" }, { ...fakeCtx(), cwd: root });
		expect(onProjectResolved).not.toHaveBeenCalled();
	});

	it("reads _projects/_state when the mode is off (control)", async () => {
		const onProjectResolved = vi.fn();
		const handlers = registerWith({ TASKFLOW_READONLY: "0", TASKFLOW_STATE_DIR: stateDir }, onProjectResolved);
		await handlers.get("before_agent_start")?.({ messageType: "user", prompt: "hi" }, { ...fakeCtx(), cwd: root });
		expect(onProjectResolved.mock.calls).toEqual([["owner-pj", "session-1"]]);
	});

	it.each([
		"pj:demo /progress check",
		"/progress check pj:demo",
		"/skill:progress check pj:demo",
		"pj:demo /pj-rules show",
		"/pj-rules show pj:demo",
		"/skill:pj-rules show pj:demo",
	])("does not rewrite %s into a skill command", async (typed) => {
		const handlers = registerWith(readonlyEnv());
		const result = await handlers.get("input")?.({ type: "input", text: typed, source: "interactive" }, fakeCtx());
		expect(result).toBeUndefined();
	});

	it("does not carry a project into the hook prompt of the next turn", async () => {
		fixture.entries.push(entry("before_agent_start", ["hooks/init.py"]));
		const handlers = registerWith(readonlyEnv());
		await handlers.get("input")?.({ type: "input", text: "pj:demo /progress check", source: "interactive" }, fakeCtx());
		const block = '<skill name="progress" location="/p/SKILL.md">\nbody\n</skill>\n\ncheck';
		await handlers.get("before_agent_start")?.({ type: "before_agent_start", messageType: "user", prompt: block }, fakeCtx());
		expect(fixture.stdins.at(-1)?.prompt).toBe(block);
	});

	it("still rewrites the same input when the mode is off (control)", async () => {
		const handlers = registerWith({ TASKFLOW_READONLY: "0" });
		const result = await handlers.get("input")?.(
			{ type: "input", text: "pj:demo /progress check", source: "interactive" },
			fakeCtx(),
		);
		expect(result).toEqual({ action: "transform", text: "/skill:progress check" });
	});
});

describe("prepareHookView (read-only host seam)", () => {
	let viewRoot: string;
	let viewCounter: number;

	beforeEach(() => {
		viewRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "pi-taskflow-hookview-")));
		viewCounter = 0;
	});

	afterEach(() => {
		rmSync(viewRoot, { recursive: true, force: true });
	});

	const readonlyEnv = { TASKFLOW_READONLY: "1" };

	function views() {
		const calls: [string, boolean][] = [];
		const disposed: string[] = [];
		const prepare = (cwd: string, includeProjectFiles: boolean) => {
			calls.push([cwd, includeProjectFiles]);
			fixture.events.push("prepare");
			viewCounter += 1;
			const dir = join(viewRoot, `view-${viewCounter}`);
			mkdirSync(dir, { recursive: true });
			return {
				cwd: dir,
				dispose: () => {
					fixture.events.push("dispose");
					disposed.push(dir);
				},
			};
		};
		return { prepare, calls, disposed };
	}

	function registerView(
		pi: any,
		prepareHookView: ((cwd: string, includeProjectFiles: boolean) => any) | undefined,
		env: Record<string, string> | null = readonlyEnv,
		mode: "full" | "child-ledger" = "full",
		log: (level: string, message: string) => void = () => {},
	) {
		registerHandlers(pi, {
			vendorRoot: FIXTURES_DIR,
			env: env ?? undefined,
			mode,
			onProjectResolved: undefined,
			log,
			prepareHookView,
		});
	}

	function ctxWithTranscript() {
		return {
			...fakeCtx(),
			sessionManager: {
				getSessionId: () => "session-1",
				getSessionFile: () => join(FIXTURES_DIR, "owner-transcript.jsonl"),
				getEntries: () => [],
			},
		};
	}

	function promptEntry(scripts: string[], ccEvent = "UserPromptSubmit") {
		return { ...entry("before_agent_start", scripts, ["context"]), ccEvent };
	}

	const promptEvent = { type: "before_agent_start", messageType: "user", prompt: "pj:demo hi" };

	it("keeps the session's own cwd and stdin when no callback is given (control)", async () => {
		fixture.entries.push(entry("tool_result", ["hooks/a.py"]));
		const { pi, handlers } = fakePi();
		registerView(pi, undefined, null);
		await handlers.get("tool_result")?.(writeResult(), ctxWithTranscript());
		expect(fixture.cwds).toEqual([FIXTURES_DIR]);
		expect(fixture.stdins[0]).toMatchObject({
			cwd: FIXTURES_DIR,
			transcript_path: join(FIXTURES_DIR, "owner-transcript.jsonl"),
		});
	});

	it("runs the hook in the view with stdin.cwd set to it and a blank transcript_path", async () => {
		fixture.entries.push(entry("tool_result", ["hooks/a.py"]));
		const view = views();
		const { pi, handlers } = fakePi();
		registerView(pi, view.prepare);
		await handlers.get("tool_result")?.(writeResult(), ctxWithTranscript());
		const viewCwd = join(viewRoot, "view-1");
		expect(fixture.cwds).toEqual([viewCwd]);
		expect(fixture.stdins[0]).toMatchObject({ cwd: viewCwd, transcript_path: "", session_id: "session-1" });
		expect(view.calls).toEqual([[FIXTURES_DIR, false]]);
	});

	it("does not mutate the stdin object the handler built for other entries", async () => {
		fixture.entries.push(entry("tool_result", ["hooks/a.py"]), entry("tool_result", ["hooks/b.py"]));
		const view = views();
		const { pi, handlers } = fakePi();
		registerView(pi, view.prepare);
		await handlers.get("tool_result")?.(writeResult(), ctxWithTranscript());
		expect(fixture.cwds).toEqual([join(viewRoot, "view-1"), join(viewRoot, "view-2")]);
		expect(fixture.stdins.map((stdin) => stdin.cwd)).toEqual(fixture.cwds);
	});

	it("acquires the view before the first hook and releases it only after every script has settled", async () => {
		fixture.entries.push(entry("tool_result", ["hooks/a.py", "hooks/slow.py", "hooks/c.py"]));
		fixture.modes.set("hooks/slow.py", "sleep");
		const view = views();
		const { pi, handlers } = fakePi();
		registerView(pi, view.prepare);
		await handlers.get("tool_result")?.(writeResult(), fakeCtx());
		expect(fixture.events).toEqual([
			"prepare",
			"start:hooks/a.py",
			"end:hooks/a.py",
			"start:hooks/slow.py",
			"end:hooks/slow.py",
			"start:hooks/c.py",
			"end:hooks/c.py",
			"dispose",
		]);
		expect(fixture.cwds).toEqual(Array(3).fill(join(viewRoot, "view-1")));
	});

	it("releases the view after a spawn failure too", async () => {
		fixture.entries.push(entry("tool_result", ["hooks/no-launcher.py"]));
		fixture.modes.set("hooks/no-launcher.py", "nospawn");
		const view = views();
		const { pi, handlers } = fakePi();
		registerView(pi, view.prepare);
		await handlers.get("tool_result")?.(writeResult(), fakeCtx());
		expect(view.disposed).toEqual([join(viewRoot, "view-1")]);
		expect(fixture.events.at(-1)).toBe("dispose");
	});

	it("awaits an asynchronous callback and an asynchronous dispose", async () => {
		fixture.entries.push(entry("tool_result", ["hooks/context.py"], ["context"]));
		fixture.modes.set("hooks/context.py", "context");
		const order: string[] = [];
		const prepare = async (_cwd: string) => {
			await new Promise((resolve) => setTimeout(resolve, 20));
			order.push("prepared");
			return {
				cwd: viewRoot,
				dispose: async () => {
					await new Promise((resolve) => setTimeout(resolve, 20));
					order.push("disposed");
				},
			};
		};
		const { pi, handlers } = fakePi();
		registerView(pi, prepare);
		const result = await handlers.get("tool_result")?.(writeResult(), fakeCtx());
		expect(order).toEqual(["prepared", "disposed"]);
		expect(fixture.cwds).toEqual([viewRoot]);
		expect(result).toEqual({ content: [{ type: "text", text: "dummy context" }] });
	});

	it("logs a failing dispose and keeps the hook's outcome", async () => {
		fixture.entries.push(entry("tool_result", ["hooks/context.py"], ["context"]));
		fixture.modes.set("hooks/context.py", "context");
		const log = vi.fn();
		const { pi, handlers, sent } = fakePi();
		registerView(
			pi,
			() => ({
				cwd: viewRoot,
				dispose: () => {
					throw new Error("busy");
				},
			}),
			readonlyEnv,
			"full",
			log,
		);
		const result = await handlers.get("tool_result")?.(writeResult(), fakeCtx());
		expect(result).toEqual({ content: [{ type: "text", text: "dummy context" }] });
		expect(log).toHaveBeenCalledWith("warn", expect.stringContaining("dispose failed (busy)"));
		expect(sent).toEqual([]);
	});

	describe("includeProjectFiles", () => {
		it("is true only for a UserPromptSubmit session_init.py run", async () => {
			fixture.entries.push(promptEntry(["hooks/session_init.py"]), entry("tool_result", ["hooks/a.py"]));
			const view = views();
			const { pi, handlers } = fakePi();
			registerView(pi, view.prepare);
			await handlers.get("before_agent_start")?.(promptEvent, fakeCtx());
			await handlers.get("tool_result")?.(writeResult(), fakeCtx());
			expect(view.calls.map(([, include]) => include)).toEqual([true, false]);
		});

		it("is true for the child-ledger child_context.py row", async () => {
			fixture.entries.push({ ...promptEntry(["hooks/child_context.py"]), modes: ["child-ledger"] });
			const view = views();
			const { pi, handlers } = fakePi();
			registerView(pi, view.prepare, readonlyEnv, "child-ledger");
			await handlers.get("before_agent_start")?.(promptEvent, ctxWithTranscript());
			expect(view.calls.map(([, include]) => include)).toEqual([true]);
		});

		it("is false for a UserPromptSubmit row whose script is not a known project reader", async () => {
			fixture.entries.push(promptEntry(["hooks/session_init.py", "hooks/other.py"]), promptEntry(["hooks/other.py"]));
			const view = views();
			const { pi, handlers } = fakePi();
			registerView(pi, view.prepare);
			await handlers.get("before_agent_start")?.(promptEvent, fakeCtx());
			expect(view.calls.map(([, include]) => include)).toEqual([false, false]);
		});

		it("is false for a known script on a row that is not UserPromptSubmit", async () => {
			fixture.entries.push(promptEntry(["hooks/session_init.py"], "PostToolUse"));
			const view = views();
			const { pi, handlers } = fakePi();
			registerView(pi, view.prepare);
			await handlers.get("before_agent_start")?.(promptEvent, fakeCtx());
			expect(view.calls.map(([, include]) => include)).toEqual([false]);
		});
	});

	describe("fails closed", () => {
		it("runs no hook, calls no callback, and reports once when TASKFLOW_READONLY is not 1", async () => {
			fixture.entries.push(entry("tool_result", ["hooks/a.py"]), entry("session_compact", ["hooks/b.py"]));
			const view = views();
			const { pi, handlers, sent } = fakePi();
			registerView(pi, view.prepare, { TASKFLOW_READONLY: "0" });
			await handlers.get("tool_result")?.(writeResult(), fakeCtx());
			await handlers.get("session_compact")?.({ type: "session_compact" }, fakeCtx());
			expect({ ran: fixture.ran, calls: view.calls }).toEqual({ ran: [], calls: [] });
			const errors = sent.filter(([message]) => message.customType === "taskflow-hook-error");
			expect(errors).toHaveLength(1);
			expect(errors[0][0].content).toContain("requires TASKFLOW_READONLY=1");
		});

		it("runs no hook when no env is given", async () => {
			fixture.entries.push(entry("tool_result", ["hooks/a.py"]));
			const view = views();
			const { pi, handlers } = fakePi();
			registerView(pi, view.prepare, null);
			await handlers.get("tool_result")?.(writeResult(), fakeCtx());
			expect({ ran: fixture.ran, calls: view.calls }).toEqual({ ran: [], calls: [] });
		});

		it.each([
			["throws", () => {
				throw new Error("no space");
			}],
			["rejects", () => Promise.reject(new Error("no space"))],
		])("never falls back to the session's cwd when the callback %s, and disables hooks for the session", async (_name, prepare) => {
			fixture.entries.push(entry("tool_result", ["hooks/a.py"]), entry("session_compact", ["hooks/b.py"]));
			const { pi, handlers, sent } = fakePi();
			registerView(pi, prepare);
			await handlers.get("tool_result")?.(writeResult(), fakeCtx());
			await handlers.get("session_compact")?.({ type: "session_compact" }, fakeCtx());
			expect(fixture.ran).toEqual([]);
			const errors = sent.filter(([message]) => message.customType === "taskflow-hook-error");
			expect(errors).toHaveLength(1);
			expect(errors[0][0].content).toContain("no space");
		});

		it.each([
			["no value", () => undefined],
			["a blank cwd", () => ({ cwd: "", dispose: () => {} })],
			["a non-string cwd", () => ({ cwd: 3, dispose: () => {} })],
			["no dispose", () => ({ cwd: viewRoot })],
		])("runs no hook when the callback returns %s", async (_name, prepare) => {
			fixture.entries.push(entry("tool_result", ["hooks/a.py"]));
			const { pi, handlers, sent } = fakePi();
			registerView(pi, prepare as any);
			await handlers.get("tool_result")?.(writeResult(), fakeCtx());
			expect(fixture.ran).toEqual([]);
			expect(sent.filter(([message]) => message.customType === "taskflow-hook-error")).toHaveLength(1);
		});

		it("still disposes a view that has a dispose but no usable cwd", async () => {
			fixture.entries.push(entry("tool_result", ["hooks/a.py"]));
			const dispose = vi.fn();
			const { pi, handlers } = fakePi();
			registerView(pi, () => ({ cwd: "", dispose }));
			await handlers.get("tool_result")?.(writeResult(), fakeCtx());
			expect(dispose).toHaveBeenCalledTimes(1);
		});
	});

	describe("Grep gate", () => {
		const grepCall = (input: Record<string, unknown>) => ({
			type: "tool_call",
			toolCallId: "g1",
			toolName: "grep",
			input,
		});
		const gateEntry = () => ({
			piEvent: "tool_call",
			ccEvent: "PreToolUse",
			match: (toolName: string | undefined) => toolName === "grep",
			scripts: ["hooks/notes_scan_gate.py"],
			accepts: ["deny"],
			apply: () => ({ kind: "none" }),
			modes: ["full"],
		});
		const toolInput = () => (fixture.stdins[0]?.tool_input ?? {}) as Record<string, unknown>;

		it("names the session's cwd as the searched path when the Grep gives none, so the gate keeps judging it", async () => {
			fixture.entries.push(gateEntry());
			const view = views();
			const { pi, handlers } = fakePi();
			registerView(pi, view.prepare);
			await handlers.get("tool_call")?.(grepCall({ pattern: "x" }), fakeCtx());
			expect(toolInput()).toEqual({ pattern: "x", path: FIXTURES_DIR });
			expect(fixture.stdins[0]?.cwd).toBe(join(viewRoot, "view-1"));
		});

		it("keeps an explicit path, resolved against the session's cwd", async () => {
			fixture.entries.push(gateEntry());
			const view = views();
			const { pi, handlers } = fakePi();
			registerView(pi, view.prepare);
			await handlers.get("tool_call")?.(grepCall({ pattern: "x", path: "sub" }), fakeCtx());
			expect(toolInput()).toEqual({ pattern: "x", path: join(FIXTURES_DIR, "sub") });
		});

		it("leaves a path-less Grep path-less when no callback is given (control)", async () => {
			fixture.entries.push(gateEntry());
			const { pi, handlers } = fakePi();
			registerView(pi, undefined, null);
			await handlers.get("tool_call")?.(grepCall({ pattern: "x" }), fakeCtx());
			expect(toolInput()).toEqual({ pattern: "x" });
		});
	});
});
