import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import subagentExtension from "../src/index.js";

const state = vi.hoisted(() => ({
	sessions: [] as any[],
	promptsEntered: 0,
	runtimes: [] as any[],
}));

vi.mock("../src/agents.js", () => ({
	discoverAgents: () => ({
		agents: [{ name: "worker", description: "Test worker", systemPrompt: "role", source: "user", filePath: "worker.md" }],
		projectAgentsDir: null,
	}),
}));

vi.mock("@gigamori/pi-child-session-core", async (importOriginal) => {
	const core = await importOriginal<any>();
	return {
		...core,
		getChildServices: async (cache: Map<string, any>, opts: any) => {
			const key = core.buildChildServicesKey(opts.cwd, opts.systemPrompt, opts.extensionIds, opts.projectTrusted, opts.loadSkills);
			if (!cache.has(key)) {
				const modelRuntime = { dispose: vi.fn(async () => {}), settleCredentialWrites: vi.fn(async () => {}) };
				state.runtimes.push(modelRuntime);
				cache.set(key, { modelRuntime });
			}
			return cache.get(key);
		},
		releaseChildServices: () => {},
	};
});

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => ({
	...(await importOriginal<any>()),
	createAgentSessionFromServices: async (args: any) => {
		const listeners = new Set<(event: any) => void>();
		let finish: (() => void) | undefined;
		const session = {
			sessionId: args.sessionManager.getSessionId(),
			sessionFile: args.sessionManager.getSessionFile(),
			sessionManager: args.sessionManager,
			model: args.model,
			thinkingLevel: args.thinkingLevel,
			state: { messages: [] },
			customTools: args.customTools,
			subscribe: (listener: (event: any) => void) => {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
			clearQueue: () => {},
			abortCompaction: () => {},
			abortBranchSummary: () => {},
			abortBash: () => {},
			abort: async () => {
				finish?.();
			},
			steer: async () => {},
			getAllTools: () => [],
			setActiveToolsByName: () => {},
			finish: () => finish?.(),
			prompt: async () => {
				state.promptsEntered++;
				await new Promise<void>((resolve) => { finish = resolve; });
				const message = { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop", usage: { totalTokens: 0 } };
				for (const listener of listeners) listener({ type: "message_end", message });
			},
		};
		state.sessions.push(session);
		return { session };
	},
}));

function createFakePi() {
	const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
	const allTools: any[] = [];
	const sendMessage = vi.fn();
	const pi = {
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		registerTool: (tool: { name: string }) => {
			const existing = allTools.findIndex((entry) => entry.name === tool.name);
			if (existing >= 0) allTools[existing] = tool;
			else allTools.push(tool);
		},
		getActiveTools: () => allTools.map((tool) => tool.name),
		registerCommand: (_name: string, _opts: unknown) => {},
		sendMessage,
	};
	return { pi: pi as any, handlers, allTools, sendMessage };
}

let agentDir: string;
let savedEnv: string | undefined;

beforeAll(() => {
	agentDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pi-sub-runs-agentdir-")));
	savedEnv = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
});

afterAll(() => {
	if (savedEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = savedEnv;
	fs.rmSync(agentDir, { recursive: true, force: true });
});

function writeConfig(config: Record<string, unknown> | undefined, pkg = "child-session"): void {
	const dir = path.join(agentDir, "extensions", pkg);
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, "config.json");
	if (config === undefined) fs.rmSync(file, { force: true });
	else fs.writeFileSync(file, JSON.stringify(config));
}

const ctx = {
	cwd: process.cwd(),
	sessionManager: { getSessionId: () => "parent-session" },
	isProjectTrusted: () => true,
	modelRegistry: {},
	model: { id: "parent", provider: "test", api: "openai-completions" },
	thinkingLevel: "off",
};

beforeEach(() => {
	state.sessions.length = 0;
	state.promptsEntered = 0;
	state.runtimes.length = 0;
});

afterEach(async () => {
	for (const session of state.sessions) session.finish();
	await new Promise<void>((resolve) => setImmediate(resolve));
	writeConfig(undefined);
	writeConfig(undefined, "subagent");
});

async function observed(allTools: any[]): Promise<any> {
	const observer = allTools.find((tool) => tool.name === "delegation_contract");
	const result = await observer.execute("observe", { operation: "observe" }, undefined, undefined, ctx);
	return (result.structuredContent as any).result.constraints;
}

describe("delegation_contract timeouts", () => {
	it("publish the core default as both the default and the maximum when nothing is configured", async () => {
		writeConfig(undefined);
		const { pi, allTools } = createFakePi();
		subagentExtension(pi);
		expect(await observed(allTools)).toMatchObject({ defaultTimeoutSeconds: 3300, maxTimeoutSeconds: 3300 });
	});

	it("publish the configured pi.childSession.timeoutSeconds as both", async () => {
		writeConfig({ timeoutSeconds: 1200 });
		const { pi, allTools } = createFakePi();
		subagentExtension(pi);
		expect(await observed(allTools)).toMatchObject({ defaultTimeoutSeconds: 1200, maxTimeoutSeconds: 1200 });
	});

	it("follow the setting for a pinned call too, and the tool states the same limit", async () => {
		writeConfig({ timeoutSeconds: 1200 });
		const { pi, allTools } = createFakePi();
		subagentExtension(pi);
		const subagent = allTools.find((tool) => tool.name === "subagent");
		expect(subagent.description).toContain("delegation limit (1200)");
		const over = await subagent.execute("call", { agent: "worker", task: "hi", timeout: 1201 }, undefined, undefined, ctx);
		expect(over.content[0].text).toContain("exceeds the delegation limit of 1200 seconds");
		expect(state.sessions).toHaveLength(0);
	});
});

describe("settings read at session_start", () => {
	it("raise the limit for the next run, while a run started before stays reachable and is stopped at shutdown", async () => {
		writeConfig({ timeoutSeconds: 1200, stopGraceSeconds: 1 });
		const { pi, allTools, handlers } = createFakePi();
		subagentExtension(pi);
		const subagent = () => allTools.find((tool) => tool.name === "subagent");
		const early = await subagent().execute("call", { operation: "start", agent: "worker", task: "a" }, undefined, undefined, ctx);
		await vi.waitFor(() => expect(state.promptsEntered).toBe(1));

		writeConfig({ timeoutSeconds: 2400, stopGraceSeconds: 1 });
		handlers.get("session_start")![0]!({ type: "session_start", reason: "reload" }, ctx);
		expect(await observed(allTools)).toMatchObject({ defaultTimeoutSeconds: 2400, maxTimeoutSeconds: 2400 });
		expect(subagent().description).toContain("delegation limit (2400)");
		const late = await subagent().execute("call", { operation: "start", agent: "worker", task: "b", timeout: 2000 }, undefined, undefined, ctx);
		expect(late.details.run.status).toMatchObject({ timeoutSeconds: 2000 });
		await vi.waitFor(() => expect(state.promptsEntered).toBe(2));

		const statusOf = async (runId: string) =>
			JSON.parse((await subagent().execute("call", { operation: "status", runId }, undefined, undefined, ctx)).content[0].text.split("\n")[0]);
		expect(early.details.run.status).toMatchObject({ timeoutSeconds: 1200 });
		expect((await statusOf(early.details.run.runId)).state).toBe("running");
		const aborts = state.sessions.map((session) => vi.spyOn(session, "abort"));
		await handlers.get("session_shutdown")![0]!({ type: "session_shutdown", reason: "quit" }, ctx);
		for (const abort of aborts) expect(abort).toHaveBeenCalled();
		expect((await statusOf(late.details.run.runId)).state).toBe("stopped");
	});

	it("apply a nesting setting that neither the description nor the parameters show, without registering again", async () => {
		const { pi, allTools, handlers } = createFakePi();
		const register = vi.spyOn(pi, "registerTool");
		subagentExtension(pi);
		const registrations = () => register.mock.calls.filter(([tool]: any[]) => tool.name === "subagent").length;
		const nestedTool = (index: number) =>
			(state.sessions[index].customTools ?? []).some((tool: { name: string }) => tool.name === "subagent");
		const subagent = allTools.find((tool) => tool.name === "subagent");
		const run = (task: string) =>
			subagent.execute("call", { operation: "start", agent: "worker", task, nested: true }, undefined, undefined, ctx);

		writeConfig({ nested: true }, "subagent");
		await run("a");
		await vi.waitFor(() => expect(state.promptsEntered).toBe(1));
		expect(nestedTool(0), "the file is not read again before session_start").toBe(false);

		handlers.get("session_start")![0]!({ type: "session_start", reason: "reload" }, ctx);
		expect(registrations()).toBe(1);
		await run("b");
		await vi.waitFor(() => expect(state.promptsEntered).toBe(2));
		expect(nestedTool(1)).toBe(true);
	});
});

describe("runs started through the extension", () => {
	it("are stopped, and not delivered, when the parent session shuts down", async () => {
		writeConfig({ stopGraceSeconds: 1 });
		const { pi, allTools, handlers, sendMessage } = createFakePi();
		subagentExtension(pi);
		const subagent = allTools.find((tool) => tool.name === "subagent");
		const started = await subagent.execute("call", { operation: "start", agent: "worker", task: "hi" }, undefined, undefined, ctx);
		const runId = started.details.run.runId as string;
		await vi.waitFor(() => expect(state.promptsEntered).toBe(1));
		expect(handlers.get("session_shutdown")).toHaveLength(1);
		await handlers.get("session_shutdown")![0]!({ type: "session_shutdown", reason: "quit" }, ctx);
		const status = await subagent.execute("call", { operation: "status", runId }, undefined, undefined, ctx);
		expect(JSON.parse(status.content[0].text.split("\n")[0])).toMatchObject({ state: "stopped", stop: { requestedBy: "parent_shutdown" }, delivery: { state: "parent_gone" } });
		expect(sendMessage).not.toHaveBeenCalled();
	});

	it("retire the services cache on shutdown and wait for the credential writes of its bundles on quit", async () => {
		writeConfig({ stopGraceSeconds: 1 });
		const { pi, allTools, handlers } = createFakePi();
		subagentExtension(pi);
		const subagent = allTools.find((tool) => tool.name === "subagent");
		await subagent.execute("call", { operation: "start", agent: "worker", task: "hi" }, undefined, undefined, ctx);
		await vi.waitFor(() => expect(state.promptsEntered).toBe(1));
		let release!: () => void;
		state.runtimes[0].dispose.mockImplementation(() => new Promise<void>((resolve) => { release = resolve; }));

		let done = false;
		const shutdown = Promise.resolve(handlers.get("session_shutdown")![0]!({ type: "session_shutdown", reason: "quit" }, ctx)).then(() => {
			done = true;
		});
		await vi.waitFor(() => expect(state.runtimes[0].dispose).toHaveBeenCalledTimes(1));
		await new Promise<void>((resolve) => setTimeout(resolve, 50));
		expect(done).toBe(false);
		release();
		await shutdown;
		expect(done).toBe(true);
	});

	it("shut down only the runs of the session that ends", async () => {
		writeConfig({ stopGraceSeconds: 1 });
		const { pi, allTools, handlers } = createFakePi();
		subagentExtension(pi);
		const subagent = allTools.find((tool) => tool.name === "subagent");
		const other = { ...ctx, sessionManager: { getSessionId: () => "other-session" } };
		const mine = await subagent.execute("call", { operation: "start", agent: "worker", task: "a" }, undefined, undefined, ctx);
		const theirs = await subagent.execute("call", { operation: "start", agent: "worker", task: "b" }, undefined, undefined, other);
		await vi.waitFor(() => expect(state.promptsEntered).toBe(2));
		await handlers.get("session_shutdown")![0]!({ type: "session_shutdown", reason: "new" }, ctx);
		const state1 = JSON.parse((await subagent.execute("call", { operation: "status", runId: mine.details.run.runId }, undefined, undefined, ctx)).content[0].text.split("\n")[0]).state;
		const state2 = JSON.parse((await subagent.execute("call", { operation: "status", runId: theirs.details.run.runId }, undefined, undefined, other)).content[0].text.split("\n")[0]).state;
		expect([state1, state2]).toEqual(["stopped", "running"]);
	});

	it("deliver their result to the parent as a follow-up message when nobody waits", async () => {
		writeConfig(undefined);
		const { pi, allTools, sendMessage } = createFakePi();
		subagentExtension(pi);
		const subagent = allTools.find((tool) => tool.name === "subagent");
		await subagent.execute("call", { operation: "start", agent: "worker", task: "hi" }, undefined, undefined, ctx);
		await vi.waitFor(() => expect(state.promptsEntered).toBe(1));
		state.sessions[0].finish();
		await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
		expect(sendMessage.mock.calls[0]![0]).toMatchObject({ customType: "subagent-result" });
		expect(sendMessage.mock.calls[0]![1]).toEqual({ triggerTurn: true, deliverAs: "followUp" });
	});
});
