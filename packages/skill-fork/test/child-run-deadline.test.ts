import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChildRunManager } from "@gigamori/pi-child-session-core";
import skillForkExtension from "../src/index.js";
import { createSkillForkExtension } from "../src/skill-fork.js";

const state = vi.hoisted(() => ({
	filePath: "",
	behavior: "complete" as "complete" | "error" | "hang" | "partial",
	servicesBuilt: 0,
	servicesError: false,
	sessions: [] as any[],
	cache: undefined as Map<string, any> | undefined,
	model: undefined as any,
	runtime: {} as any,
	leaseFlags: [] as unknown[],
	events: [] as string[],
	servicesGate: undefined as Promise<void> | undefined,
	sessionGate: undefined as Promise<void> | undefined,
	sessionRequests: 0,
	modelError: false,
	profiles: [] as unknown[],
}));

vi.mock("../src/skill-fork-registry.js", () => ({
	ForkableSkillRegistry: class {
		getByName(name: string) {
			return name === "worker" ? fixtureEntry() : undefined;
		}
		getByPath(filePath: string) {
			return filePath === state.filePath ? fixtureEntry() : undefined;
		}
	},
}));

function fixtureEntry() {
	return {
		name: "worker",
		filePath: state.filePath,
		skillDir: path.dirname(state.filePath),
		scope: "user",
		declaration: {},
	};
}

vi.mock("../src/resolve-fork-model.js", () => ({
	resolveForkModel: (args: any) => {
		state.profiles.push(args.executionProfiles);
		if (state.modelError) throw new Error("model failed");
		return { model: state.model, thinkingLevel: undefined, warnings: [] };
	},
}));

vi.mock("@gigamori/pi-child-session-core", async (importOriginal) => {
	const core = await importOriginal<any>();
	return {
		...core,
		applyToolClamp: () => [],
		syncHostProviders: () => {},
		getChildServices: async (cache: Map<string, any>, opts: any) => {
			state.leaseFlags.push(opts.lease);
			if (state.servicesGate) await state.servicesGate;
			if (state.servicesError) throw new Error("services failed");
			state.cache = cache;
			const key = core.buildChildServicesKey(opts.cwd, opts.systemPrompt, opts.extensionIds, opts.projectTrusted);
			if (!cache.has(key)) {
				cache.set(key, { modelRuntime: state.runtime });
				state.servicesBuilt++;
			}
			return cache.get(key);
		},
		releaseChildServices: () => {
			state.events.push("release");
		},
	};
});

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => ({
	...(await importOriginal<any>()),
	createAgentSessionFromServices: async (args: any) => {
		state.sessionRequests++;
		if (state.sessionGate) await state.sessionGate;
		const listeners = new Set<(event: any) => void>();
		let finish: (() => void) | undefined;
		const session = {
			sessionId: args.sessionManager.getSessionId(),
			sessionFile: args.sessionManager.getSessionFile(),
			sessionManager: args.sessionManager,
			subscribe: (listener: (event: any) => void) => {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
			clearQueue: () => {},
			abortCompaction: () => {},
			abort: async () => {
				state.events.push("abort");
			},
			finish: () => finish?.(),
			prompt: async () => {
				if (state.behavior === "partial") {
					for (const listener of listeners) listener({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "partial" }], stopReason: "pending" } });
				}
				if (state.behavior === "hang" || state.behavior === "partial") {
					await new Promise<void>((resolve) => { finish = resolve; });
				}
				if (state.behavior === "error") throw new Error("provider failed");
				const message = { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" };
				for (const listener of listeners) listener({ type: "message_end", message });
			},
		};
		state.sessions.push(session);
		return { session };
	},
}));

let directory: string;
let input: (event: any, ctx: any) => Promise<any>;
let toolResult: (event: any, ctx: any) => Promise<any>;
let sessionStart: (event: any, ctx: any) => unknown;
let sendMessage: ReturnType<typeof vi.fn>;
const ctx = {
	cwd: process.cwd(),
	isProjectTrusted: () => true,
	sessionManager: { getSessionId: () => "host", getSessionFile: () => undefined },
	model: undefined,
	modelRegistry: {},
	thinkingLevel: undefined,
	signal: undefined as AbortSignal | undefined,
};

function install(stopGraceSeconds = 0.02) {
	sendMessage = vi.fn();
	const handlers = new Map<string, any>();
	createSkillForkExtension({ childExtensions: { entries: [], defaultAll: false }, stopGraceSeconds })({
		on: (name: string, handler: any) => handlers.set(name, handler),
		sendMessage,
	} as any);
	input = handlers.get("input");
	toolResult = handlers.get("tool_result");
	sessionStart = handlers.get("session_start");
}

const readEvent = () => ({ toolName: "read", input: { path: state.filePath }, isError: false, content: [{ type: "text", text: "---\ncontext: fork\n---\nBody" }] });

beforeEach(() => {
	directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-fork-deadline-"));
	state.filePath = path.join(directory, "SKILL.md");
	fs.writeFileSync(state.filePath, "---\ncontext: fork\n---\nBody");
	state.behavior = "complete";
	state.sessions.length = 0;
	state.servicesBuilt = 0;
	state.servicesError = false;
	state.cache = undefined;
	state.model = undefined;
	state.runtime = {};
	state.leaseFlags.length = 0;
	state.events.length = 0;
	state.servicesGate = undefined;
	state.sessionGate = undefined;
	state.sessionRequests = 0;
	state.modelError = false;
	state.profiles.length = 0;
	install();
});

afterEach(async () => {
	for (const session of state.sessions) session.finish();
	await new Promise<void>((resolve) => setImmediate(resolve));
	fs.rmSync(directory, { recursive: true, force: true });
});

describe("skill-fork child-run outcome", () => {
	it("keeps an ordinary read tag and input output unchanged", async () => {
		const read = await toolResult(readEvent(), ctx);
		expect(read.content[0].text).toMatch(/^<skill-fork-result name="worker">\nok\n<\/skill-fork-result>$/);
		await input({ text: "/skill:worker", source: "interactive" }, ctx);
		expect(sendMessage.mock.calls[0][0].content).toBe("ok");
		expect(sendMessage.mock.calls[0][0].details.termination.outcome).toBe("completed");
	});

	it("marks a read-side provider exception as error with a run id and message", async () => {
		state.behavior = "error";
		const read = await toolResult(readEvent(), ctx);
		expect(read.content[0].text).toMatch(/^<skill-fork-result name="worker" outcome="error" run="[^"]+">\nprovider failed\n<\/skill-fork-result>$/);
	});

	it("starts the input error message with an outcome and persists termination details", async () => {
		state.behavior = "error";
		await input({ text: "/skill:worker", source: "interactive" }, ctx);
		const payload = sendMessage.mock.calls[0][0];
		expect(payload.content.split("\n")[0]).toMatch(/^\[skill-fork\] outcome=error .*error=provider failed$/);
		expect(payload.details.termination.errorMessage).toBe("provider failed");
	});

	it("reports a setup rejection as error without starting a child", async () => {
		state.servicesError = true;
		const read = await toolResult(readEvent(), ctx);
		expect(read.content[0].text).toContain('<skill-fork-result name="worker" outcome="error">\nservices failed');
		await input({ text: "/skill:worker", source: "interactive" }, ctx);
		const payload = sendMessage.mock.calls[0][0];
		expect(payload.content.split("\n")[0]).toMatch(/^\[skill-fork\] outcome=error .*error=services failed$/);
		expect(payload.details.termination.errorMessage).toBe("services failed");
		expect(state.sessions).toHaveLength(0);
	});

	it("includes cancel and run in the read tag only after the child settles", async () => {
		state.behavior = "hang";
		const controller = new AbortController();
		const pending = toolResult(readEvent(), { ...ctx, signal: controller.signal });
		await new Promise<void>((resolve) => setImmediate(resolve));
		controller.abort();
		state.sessions[0].finish();
		const read = await pending;
		expect(read.content[0].text).toMatch(/^<skill-fork-result name="worker" outcome="stopped" cause="cancel" run="[^"]+">/);
	});

	it("marks an unconfirmed stop, keeps partial output, and evicts the affected cache key", async () => {
		state.behavior = "partial";
		const controller = new AbortController();
		const pending = toolResult(readEvent(), { ...ctx, signal: controller.signal });
		await new Promise<void>((resolve) => setImmediate(resolve));
		state.cache?.set("unrelated", {});
		controller.abort();
		const read = await pending;
		expect(read.content[0].text).toMatch(/^<skill-fork-result name="worker" outcome="stop_unconfirmed" cause="cancel" run="[^"]+">/);
		expect(read.content[0].text).toContain("(partial output before stop)\npartial");
		expect(state.cache?.has("unrelated")).toBe(true);
		expect(state.cache?.size).toBe(1);
	});
});

describe("skill-fork services lease", () => {
	function releases(): number {
		return state.events.filter((event) => event === "release").length;
	}

	it("takes the bundle with a lease and releases it once, after the child is terminated", async () => {
		await input({ text: "/skill:worker", source: "interactive" }, ctx);
		expect(sendMessage.mock.calls[0][0].details.termination.outcome).toBe("completed");
		expect(state.leaseFlags).toEqual([true]);
		expect(releases()).toBe(1);
		expect(state.events.at(-1)).toBe("release");
		expect(state.events).toContain("abort");
	});

	it("releases once when the child ends in error", async () => {
		state.behavior = "error";
		await toolResult(readEvent(), ctx);
		expect(releases()).toBe(1);
		expect(state.events.at(-1)).toBe("release");
	});

	it("releases once when the child is stopped and settles within grace", async () => {
		state.behavior = "hang";
		const controller = new AbortController();
		const pending = toolResult(readEvent(), { ...ctx, signal: controller.signal });
		await new Promise<void>((resolve) => setImmediate(resolve));
		controller.abort();
		state.sessions[0].finish();
		await pending;
		expect(releases()).toBe(1);
		expect(state.events.at(-1)).toBe("release");
	});

	it("keeps the lease after an unconfirmed stop, since the child may still run", async () => {
		state.behavior = "partial";
		const controller = new AbortController();
		const pending = toolResult(readEvent(), { ...ctx, signal: controller.signal });
		await new Promise<void>((resolve) => setImmediate(resolve));
		controller.abort();
		const read = await pending;
		expect(read.content[0].text).toContain('outcome="stop_unconfirmed"');
		expect(releases()).toBe(0);
	});

	it("releases a bundle whose acquisition lands after a stop won the race", async () => {
		let openGate!: () => void;
		state.servicesGate = new Promise<void>((resolve) => {
			openGate = resolve;
		});
		const controller = new AbortController();
		const pending = toolResult(readEvent(), { ...ctx, signal: controller.signal });
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(state.leaseFlags).toEqual([true]);
		controller.abort();
		const read = await pending;
		expect(read.content[0].text).toContain('outcome="not_started"');
		expect(releases()).toBe(0);
		openGate();
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(releases()).toBe(1);
		expect(state.sessions).toHaveLength(0);
	});

	it("keeps the lease when a stop wins the race against session creation", async () => {
		let openGate!: () => void;
		state.sessionGate = new Promise<void>((resolve) => {
			openGate = resolve;
		});
		const controller = new AbortController();
		const pending = toolResult(readEvent(), { ...ctx, signal: controller.signal });
		await vi.waitFor(() => {
			expect(state.sessionRequests).toBe(1);
		});
		controller.abort();
		const read = await pending;
		expect(read.content[0].text).toContain('outcome="not_started"');
		openGate();
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(releases()).toBe(0);
	});

	it("releases once when the fork fails after the bundle is taken and before a session exists", async () => {
		state.modelError = true;
		const read = await toolResult(readEvent(), ctx);
		expect(read.content[0].text).toContain("model failed");
		expect(state.leaseFlags).toEqual([true]);
		expect(releases()).toBe(1);
		expect(state.sessions).toHaveLength(0);
	});
});

describe("skill-fork child model runnability", () => {
	const warnLog: string[] = [];

	const childRuntime = {
		getProvider: (id: string) => (["p-ext", "p-orphan"].includes(id) ? { id } : undefined),
		getRegisteredProviderConfig: (id: string) =>
			id === "p-ext" ? { api: "ext-api", streamSimple: () => undefined } : undefined,
		getRegisteredNativeProvider: () => undefined,
	};

	beforeEach(() => {
		warnLog.length = 0;
		vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
			warnLog.push(String(args[0]));
		});
		state.runtime = childRuntime;
		sessionStart({}, ctx);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("does not warn for a model whose custom api only the provider's own stream handles", async () => {
		state.model = { id: "ext-1", provider: "p-ext", api: "ext-api" };
		await input({ text: "/skill:worker", source: "interactive" }, ctx);
		expect(sendMessage.mock.calls[0][0].content).toBe("ok");
		expect(warnLog).toEqual([]);
	});

	it("still warns once when the api is neither handled by the provider nor registered", async () => {
		state.model = { id: "orphan-1", provider: "p-orphan", api: "orphan-api" };
		await input({ text: "/skill:worker", source: "interactive" }, ctx);
		expect(warnLog).toEqual([
			"[skill-fork] no API provider registered for api 'orphan-api' (model 'orphan-1') — the fork may yield no output",
		]);
	});

	it("warns naming the provider when the child runtime does not know it", async () => {
		state.model = { id: "ghost-1", provider: "p-missing", api: "ext-api" };
		await input({ text: "/skill:worker", source: "interactive" }, ctx);
		expect(warnLog).toEqual([
			"[skill-fork] provider 'p-missing' is not registered in the child model runtime (model 'ghost-1') — the fork may yield no output",
		]);
	});
});

describe("skill-fork runs on the core run manager", () => {
	let childRuns: ReturnType<typeof createChildRunManager>;
	let handlersByName: Map<string, any>;

	function installWith(options: Record<string, unknown>) {
		sendMessage = vi.fn();
		handlersByName = new Map<string, any>();
		createSkillForkExtension({ childExtensions: { entries: [], defaultAll: false }, ...options })({
			on: (name: string, handler: any) => handlersByName.set(name, handler),
			sendMessage,
		} as any);
		input = handlersByName.get("input");
		toolResult = handlersByName.get("tool_result");
	}

	beforeEach(() => {
		childRuns = createChildRunManager({ stopGraceSeconds: 0.02 });
		installWith({ childRuns });
	});

	it("records a finished fork as a skill-fork run of the parent, whichever entry started it", async () => {
		await input({ text: "/skill:worker", source: "interactive" }, ctx);
		await toolResult(readEvent(), ctx);
		const runs = childRuns.list("host");
		expect(runs.map((run) => [run.kind, run.label, run.state])).toEqual([
			["skill-fork", "worker", "completed"],
			["skill-fork", "worker", "completed"],
		]);
		expect(childRuns.status("host", runs[0]!.runId)?.result).toMatchObject({ output: "ok", termination: { outcome: "completed" } });
		expect(childRuns.list("another-parent")).toEqual([]);
	});

	it("shows a running fork through the manager before it ends, with its child session", async () => {
		state.behavior = "hang";
		const pending = toolResult(readEvent(), ctx);
		await vi.waitFor(() => expect(state.sessions).toHaveLength(1));
		await new Promise<void>((resolve) => setImmediate(resolve));
		const [run] = childRuns.list("host");
		expect(run).toMatchObject({ kind: "skill-fork", state: "running" });
		expect(childRuns.status("host", run!.runId)).toMatchObject({ childSessionId: state.sessions[0].sessionId });
		state.sessions[0].finish();
		expect((await pending).content[0].text).toContain("ok");
		expect(childRuns.list("host")[0]?.state).toBe("completed");
	});

	it("stops a fork at the deadline taken from the host's timeout, and keeps a fork under it running to the end", async () => {
		installWith({ timeoutSeconds: 0.03, stopGraceSeconds: 0.02 });
		state.behavior = "hang";
		const pending = toolResult(readEvent(), ctx);
		await vi.waitFor(() => expect(state.events).toContain("abort"));
		state.sessions[0].finish();
		expect((await pending).content[0].text).toMatch(/^<skill-fork-result name="worker" outcome="stopped" cause="deadline" run="[^"]+">/);

		state.behavior = "complete";
		const ok = await toolResult(readEvent(), ctx);
		expect(ok.content[0].text).toMatch(/^<skill-fork-result name="worker">\nok\n/);
	});

	it("stops the forks of the parent that shuts down, and only that parent's", async () => {
		state.behavior = "hang";
		const mine = toolResult(readEvent(), ctx);
		const theirs = toolResult(readEvent(), { ...ctx, sessionManager: { getSessionId: () => "other", getSessionFile: () => undefined } });
		await vi.waitFor(() => expect(state.sessions).toHaveLength(2));
		await new Promise<void>((resolve) => setImmediate(resolve));
		const shutdown = handlersByName.get("session_shutdown");
		expect(shutdown).toBeTypeOf("function");
		const stopping = shutdown({ type: "session_shutdown", reason: "new" }, ctx);
		await vi.waitFor(() => expect(state.events).toContain("abort"));
		state.sessions[0].finish();
		await stopping;
		expect((await mine).content[0].text).toMatch(/outcome="stopped" cause="cancel"/);
		expect(childRuns.list("host").map((run) => run.state)).toEqual(["stopped"]);
		expect(childRuns.list("other").map((run) => run.state)).toEqual(["running"]);
		state.sessions[1].finish();
		expect((await theirs).content[0].text).toContain("ok");
	});

	it("retires the services cache when the parent shuts down on quit", async () => {
		const dispose = vi.fn(async () => {});
		state.runtime = { dispose, settleCredentialWrites: vi.fn(async () => {}) };
		await toolResult(readEvent(), ctx);
		expect(state.servicesBuilt).toBe(1);
		expect(dispose).not.toHaveBeenCalled();

		await handlersByName.get("session_shutdown")({ type: "session_shutdown", reason: "quit" }, ctx);

		expect(dispose).toHaveBeenCalledTimes(1);
		expect(state.cache?.size).toBe(0);
	});

	it("builds its own manager from the host's settings when none is given", async () => {
		installWith({ stopGraceSeconds: 0.02 });
		const read = await toolResult(readEvent(), ctx);
		expect(read.content[0].text).toMatch(/^<skill-fork-result name="worker">\nok\n/);
	});
});

describe("skill-fork execution profiles", () => {
	const first = { pro: { candidates: [{ model: "first", thinking: "low" as const }] } };
	const second = { ultra: { candidates: [{ model: "second", thinking: "high" as const }] } };

	function installWith(options: Record<string, unknown>) {
		const handlers = new Map<string, any>();
		createSkillForkExtension({ childExtensions: { entries: [], defaultAll: false }, stopGraceSeconds: 0.02, ...options })({
			on: (name: string, handler: any) => handlers.set(name, handler),
			sendMessage: vi.fn(),
		} as any);
		toolResult = handlers.get("tool_result");
		input = handlers.get("input");
	}

	it("reads the profiles from the provider at each fork, on both entries", async () => {
		let current: Record<string, unknown> = first;
		installWith({ executionProfilesProvider: () => current });
		await toolResult(readEvent(), ctx);
		current = second;
		await input({ text: "/skill:worker", source: "interactive" }, ctx);
		expect(state.profiles).toEqual([first, second]);
	});

	it("uses fixed profiles over the provider, and none when neither is given", async () => {
		installWith({ executionProfiles: first, executionProfilesProvider: () => second });
		await toolResult(readEvent(), ctx);
		installWith({});
		await toolResult(readEvent(), ctx);
		expect(state.profiles).toEqual([first, {}]);
	});
});

describe("skill-fork default entry", () => {
	let root: string;
	let agentDir: string;
	let projectDir: string;
	let savedEnv: string | undefined;
	let handlers: Map<string, any>;

	beforeEach(() => {
		root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pi-fork-entry-")));
		agentDir = path.join(root, "agent");
		projectDir = path.join(root, "project");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(projectDir, { recursive: true });
		savedEnv = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agentDir;
	});

	afterEach(() => {
		if (savedEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedEnv;
		fs.rmSync(root, { recursive: true, force: true });
	});

	function writeJson(base: string, value: unknown): void {
		const file = path.join(base, "extensions", "child-session", "config.json");
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, JSON.stringify(value));
	}

	function installEntry(): void {
		handlers = new Map<string, any>();
		skillForkExtension({
			on: (name: string, handler: any) => {
				if (name === "session_start" && handlers.has(name)) {
					const previous = handlers.get(name);
					handlers.set(name, async (event: any, eventCtx: any) => {
						await previous(event, eventCtx);
						await handler(event, eventCtx);
					});
				} else {
					handlers.set(name, handler);
				}
			},
			sendMessage: vi.fn(),
			appendUsage: () => {},
		} as any);
		toolResult = handlers.get("tool_result");
	}

	const sessionCtx = (trusted: boolean) => ({ ...ctx, cwd: projectDir, isProjectTrusted: () => trusted });

	async function forkOutcome(trusted: boolean): Promise<"completed" | "stopped at the deadline"> {
		state.behavior = "hang";
		state.events.length = 0;
		const before = state.sessions.length;
		const pending = toolResult(readEvent(), sessionCtx(trusted));
		await vi.waitFor(() => expect(state.sessions).toHaveLength(before + 1));
		const until = Date.now() + 150;
		while (!state.events.includes("abort") && Date.now() < until) await new Promise<void>((resolve) => setTimeout(resolve, 5));
		state.sessions[before].finish();
		const text: string = (await pending).content[0].text;
		if (text.startsWith('<skill-fork-result name="worker">\nok')) return "completed";
		if (/outcome="stopped" cause="deadline"/.test(text) && state.events.includes("abort")) return "stopped at the deadline";
		throw new Error(`unexpected fork result: ${text}`);
	}

	it("takes the workspace profiles of a trusted project at session_start, and only the global ones otherwise", async () => {
		const globalProfiles = { basic: { candidates: [{ model: "global", thinking: "low" }] } };
		const workspaceProfiles = { pro: { candidates: [{ model: "workspace", thinking: "medium" }] } };
		writeJson(agentDir, { profiles: globalProfiles });
		writeJson(path.join(projectDir, ".pi"), { profiles: workspaceProfiles });
		installEntry();
		state.behavior = "complete";
		await toolResult(readEvent(), sessionCtx(true));
		await handlers.get("session_start")({ type: "session_start", reason: "startup" }, sessionCtx(true));
		await toolResult(readEvent(), sessionCtx(true));
		await handlers.get("session_start")({ type: "session_start", reason: "startup" }, sessionCtx(false));
		await toolResult(readEvent(), sessionCtx(false));
		expect(state.profiles).toEqual([globalProfiles, workspaceProfiles, globalProfiles]);
	});

	it("stops a fork at a shorter workspace deadline of a trusted project, and lets it finish otherwise", async () => {
		writeJson(agentDir, { stopGraceSeconds: 1 });
		writeJson(path.join(projectDir, ".pi"), { timeoutSeconds: 0.05 });
		installEntry();
		await handlers.get("session_start")({ type: "session_start", reason: "startup" }, sessionCtx(true));
		expect(await forkOutcome(true)).toBe("stopped at the deadline");
		installEntry();
		await handlers.get("session_start")({ type: "session_start", reason: "startup" }, sessionCtx(false));
		expect(await forkOutcome(false)).toBe("completed");
	});

	it("lets a fork finish under a longer workspace deadline of a trusted project, and stops it at the global one otherwise", async () => {
		writeJson(agentDir, { timeoutSeconds: 0.05, stopGraceSeconds: 1 });
		writeJson(path.join(projectDir, ".pi"), { timeoutSeconds: 30 });
		installEntry();
		await handlers.get("session_start")({ type: "session_start", reason: "startup" }, sessionCtx(true));
		expect(await forkOutcome(true)).toBe("completed");
		installEntry();
		await handlers.get("session_start")({ type: "session_start", reason: "startup" }, sessionCtx(false));
		expect(await forkOutcome(false)).toBe("stopped at the deadline");
	});

	it("uses the global deadline before the first session_start", async () => {
		writeJson(agentDir, { timeoutSeconds: 0.05, stopGraceSeconds: 1 });
		writeJson(path.join(projectDir, ".pi"), { timeoutSeconds: 30 });
		installEntry();
		expect(await forkOutcome(true)).toBe("stopped at the deadline");
	});
});
