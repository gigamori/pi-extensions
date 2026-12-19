import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSubagentTool } from "../src/subagent.js";

const SDK = "@gigamori/pi-claude-agent-sdk";
const PROVIDER = "pi-claude-agent-sdk";
const CHANNEL = "@gigamori/pi-claude-agent-sdk:web-tools:prepare";
const WEB = ["claude_web_search", "claude_web_fetch"];
const BUILTINS = ["read", "bash", "edit", "write", "grep", "find", "ls"];

type Listener = (data: unknown) => void;

const state = vi.hoisted(() => ({
	agents: [] as any[],
	mode: "auto" as "auto" | "confirm" | "off",
	modeReads: [] as Array<[string, boolean]>,
	servicesBuilt: [] as Array<{ key: string; extensionIds: string[] }>,
	buses: new Map<object, { emit(channel: string, data: unknown): void; on(channel: string, fn: (data: unknown) => void): () => void }>(),
	extensionTools: [] as string[],
	lateTools: undefined as undefined | { afterReads: number; names: string[] },
	candidateReads: 0,
	sessions: [] as any[],
	createArgs: [] as any[],
	events: [] as string[],
	behavior: "complete" as "complete" | "hang" | "web-then-hang",
	childModel: undefined as undefined | { id: string; provider: string; api: string },
}));

vi.mock("../src/agents.js", () => ({
	discoverAgents: () => ({ agents: state.agents, projectAgentsDir: null }),
}));

vi.mock("@gigamori/pi-child-session-core", async (importOriginal) => {
	const core = await importOriginal<any>();
	const { EventEmitter } = await import("node:events");
	return {
		...core,
		readChildWebToolsMode: (cwd: string, trusted: boolean) => {
			state.modeReads.push([cwd, trusted]);
			return state.mode;
		},
		getChildServices: async (cache: Map<string, any>, opts: any) => {
			const key = core.buildChildServicesKey(opts.cwd, opts.systemPrompt, opts.extensionIds, opts.projectTrusted, opts.loadSkills);
			if (!cache.has(key)) {
				state.servicesBuilt.push({ key, extensionIds: [...(opts.extensionIds ?? [])] });
				const emitter = new EventEmitter();
				const bus = {
					emit: (channel: string, data: unknown) => emitter.emit(channel, data),
					on: (channel: string, fn: Listener) => {
						emitter.on(channel, fn);
						return () => emitter.off(channel, fn);
					},
				};
				const services = {
					modelRuntime: {},
					resourceLoader: {
						getExtensions: () => {
							state.candidateReads++;
							const late = state.lateTools && state.candidateReads > state.lateTools.afterReads ? state.lateTools.names : [];
							return { extensions: [{ tools: new Map([...state.extensionTools, ...late].map((n) => [n, {}])) }] };
						},
					},
				};
				state.buses.set(services, bus);
				if ((opts.extensionIds ?? []).includes(SDK)) installFakeSdk(bus, `nonce-${state.servicesBuilt.length}`);
				cache.set(key, services);
			}
			return cache.get(key);
		},
		getChildServicesEventBus: (services: object) => state.buses.get(services),
	};
});

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => ({
	...(await importOriginal<any>()),
	createAgentSessionFromServices: async (args: any) => {
		state.createArgs.push(args);
		const manager = args.sessionManager;
		manager.appendCustomEntry("test-model-change", { n: state.createArgs.length });
		state.events.push(`create#${state.createArgs.length}`);
		const custom = new Map<string, any>((args.customTools ?? []).map((t: any) => [t.name, t]));
		const extensionTools = [...(args.services.resourceLoader?.getExtensions?.().extensions ?? [])].flatMap((e: any) => [...e.tools.keys()]);
		let active = ["read", "bash", "edit", "write", ...extensionTools];
		const listeners = new Set<(event: any) => void>();
		let finish: (() => void) | undefined;
		const index = state.createArgs.length;
		const session: any = {
			sessionId: manager.getSessionId(),
			sessionFile: manager.getSessionFile(),
			sessionManager: manager,
			model: state.childModel ?? args.model,
			thinkingLevel: args.thinkingLevel,
			state: { messages: [] },
			subscribe: (listener: (event: any) => void) => {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
			clearQueue: () => {},
			abortCompaction: () => {},
			abortBranchSummary: () => {},
			abortBash: () => {},
			abort: async () => {
				state.events.push(`abort#${index}`);
			},
			getAllTools: () => [...new Set([...BUILTINS, ...extensionTools, ...custom.keys()])].map((name) => ({ name })),
			getToolDefinition: (name: string) => custom.get(name),
			getActiveToolNames: () => [...active],
			setActiveToolsByName: (names: string[]) => {
				active = [...names];
			},
			finish: () => finish?.(),
			prompt: async () => {
				for (const listener of listeners) listener({ type: "agent_start" });
				session.activeAtPrompt = [...active];
				if (state.behavior === "web-then-hang") {
					void custom.get("claude_web_search")?.execute("t1", { query: "q" }, undefined, undefined, { sessionManager: manager });
				}
				if (state.behavior !== "complete") await new Promise<void>((resolve) => { finish = resolve; });
				const message = { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop", usage: { totalTokens: 0 } };
				for (const listener of listeners) listener({ type: "message_end", message });
			},
		};
		state.sessions.push(session);
		return { session };
	},
}));

type Record_ = { manager: object; target?: any; released: boolean; running: Set<AbortController>; gates: number; definitions: any[] };
const fake = vi.hoisted(() => ({
	records: [] as Array<Record_>,
	prepares: [] as any[],
	staleServicesToken: undefined as string | undefined,
	onPrepare: undefined as undefined | (() => void),
}));

function installFakeSdk(bus: { on(channel: string, fn: (data: unknown) => void): () => void }, nonce: string) {
	bus.on(CHANNEL, (data) => {
		const request = data as any;
		fake.prepares.push(request);
		fake.onPrepare?.();
		const taken = new Set<string>([...request.collisionNames, ...request.readCandidateNames()]);
		const record: Record_ = { manager: request.sessionManager, released: false, running: new Set(), gates: 0, definitions: [] };
		record.definitions = WEB.filter((name) => !taken.has(name)).map((name) => ({
			name,
			label: name,
			description: name,
			parameters: {},
			execute: async (_id: string, _params: unknown, _signal: unknown, _u: unknown, ctx: any) => {
				if (record.released || ctx.sessionManager !== record.manager) return { content: [{ type: "text", text: "refused" }], isError: true };
				const controller = new AbortController();
				record.running.add(controller);
				state.events.push("web-query-start");
				await new Promise<void>((resolve) => controller.signal.addEventListener("abort", () => resolve(), { once: true }));
				state.events.push("web-query-aborted");
				return { content: [{ type: "text", text: "aborted" }], isError: true };
			},
		}));
		fake.records.push(record);
		request.reply({
			version: 1,
			requestToken: request.requestToken,
			servicesToken: fake.staleServicesToken ?? request.servicesToken,
			nonce,
			ok: true,
			definitions: record.definitions,
			warnings: [],
			attach: (target: any) => {
				const candidates = new Set<string>(request.readCandidateNames());
				const collisions = record.definitions.map((d) => d.name).filter((n) => candidates.has(n));
				if (collisions.length) return { ok: false, retry: true, collisions, warnings: [] };
				record.target = target;
				return { ok: true, owned: record.definitions.filter((d) => target.getToolDefinition(d.name) === d).map((d) => d.name), warnings: [] };
			},
			gate: () => {
				record.gates++;
				const target = record.target;
				if (target.getModel()?.provider === PROVIDER) return;
				const owned = new Set(record.definitions.map((d) => d.name));
				target.setActiveToolsByName(target.getActiveToolNames().filter((n: string) => !owned.has(n)));
			},
			release: async () => {
				record.released = true;
				for (const controller of record.running) controller.abort();
				state.events.push("release");
			},
		});
	});
}

const ctx = {
	cwd: process.cwd(),
	isProjectTrusted: () => true,
	sessionManager: { getSessionId: () => "root-run" },
	model: { id: "claude-sonnet", provider: PROVIDER, api: "anthropic-messages" },
	modelRegistry: {},
	thinkingLevel: "low",
};

function agent(fields: Record<string, unknown>) {
	return { name: "worker", description: "Test worker", systemPrompt: "role", source: "user", filePath: "worker.md", ...fields };
}

function tool(
	opts: {
		entries?: Array<{ id: string }>;
		defaultAll?: boolean;
		nested?: boolean;
		stopGraceSeconds?: number;
		readWebToolsMode?: (cwd: string, projectTrusted: boolean) => "auto" | "confirm" | "off";
	} = {},
	cache?: Map<string, any>,
) {
	return createSubagentTool(
		{
			contextMode: "none",
			nested: opts.nested ?? false,
			depthLimit: 2,
			childExtensions: {
				entries: opts.entries ?? [{ id: SDK }, { id: "@x/other" }],
				defaultAll: opts.defaultAll ?? false,
				...(opts.readWebToolsMode ? { readWebToolsMode: opts.readWebToolsMode } : {}),
			},
			...(opts.stopGraceSeconds ? { stopGraceSeconds: opts.stopGraceSeconds } : {}),
		},
		0,
		cache,
	);
}

function text(result: any): string {
	return result.content[0].text;
}

function customNames(index = 0): string[] {
	return (state.createArgs[index]?.customTools ?? []).map((t: any) => t.name);
}

beforeEach(() => {
	state.agents = [];
	state.mode = "auto";
	state.modeReads.length = 0;
	state.servicesBuilt.length = 0;
	state.buses.clear();
	state.extensionTools = [];
	state.lateTools = undefined;
	state.candidateReads = 0;
	state.sessions.length = 0;
	state.createArgs.length = 0;
	state.events.length = 0;
	state.behavior = "complete";
	state.childModel = undefined;
	fake.records.length = 0;
	fake.prepares.length = 0;
	fake.staleServicesToken = undefined;
	fake.onPrepare = undefined;
});

afterEach(async () => {
	for (const session of state.sessions) session.finish();
	await new Promise<void>((resolve) => setImmediate(resolve));
});

describe("subagent: implicit SDK delivery and the prepare → create → attach → clamp → gate → run → release order", () => {
	it("tools: WebSearch with extensions omitted (CLI defaultAll false) loads only the SDK and presents the clamped Web tool", async () => {
		state.agents = [agent({ tools: ["WebSearch", "read"] })];
		const result = await tool().execute("call", { operation: "run", agent: "worker", task: "hi" }, undefined, undefined, ctx as any);
		expect(text(result)).toBe("ok");
		expect(state.servicesBuilt.map((s) => s.extensionIds)).toEqual([[SDK]]);
		expect(state.modeReads).toEqual([[ctx.cwd, true]]);
		expect(fake.prepares).toHaveLength(1);
		expect(fake.prepares[0].role).toBe("child");
		expect(fake.prepares[0].cwd).toBe(ctx.cwd);
		expect(fake.prepares[0].projectTrusted).toBe(true);
		expect(fake.prepares[0].sessionManager).toBe(state.createArgs[0].sessionManager);
		expect(customNames()).toEqual(WEB);
		expect(fake.records[0]!.target.getSessionId()).toBe(state.sessions[0].sessionId);
		expect(fake.records[0]!.gates).toBe(1);
		expect(state.sessions[0].activeAtPrompt.sort()).toEqual(["claude_web_search", "read"]);
		expect(state.events, "core run termination (abort, no dispose) first, then the Web record release").toEqual(["create#1", "abort#1", "release"]);
	});

	it("off: no implicit SDK, no prepare, customTools unchanged, and the Web name is reported unresolved", async () => {
		state.mode = "off";
		state.agents = [agent({ tools: ["WebSearch", "read"] })];
		const result = await tool().execute("call", { operation: "run", agent: "worker", task: "hi" }, undefined, undefined, ctx as any);
		expect(state.servicesBuilt.map((s) => s.extensionIds)).toEqual([[]]);
		expect(fake.prepares).toHaveLength(0);
		expect(customNames()).toEqual([]);
		expect(text(result)).toContain("[subagent] warning: unresolved tool names: claude_web_search — ignored");
	});

	it("the embedder's webTools reader decides the implicit SDK declaration instead of settings.json", async () => {
		state.agents = [agent({ tools: ["WebSearch", "read"] })];
		const hostReads: Array<[string, boolean]> = [];
		state.mode = "auto";
		await tool({
			readWebToolsMode: (cwd, trusted) => {
				hostReads.push([cwd, trusted]);
				return "off";
			},
		}).execute("call", { operation: "run", agent: "worker", task: "hi" }, undefined, undefined, ctx as any);
		expect(hostReads).toEqual([[ctx.cwd, true]]);
		expect(state.modeReads, "settings.json is not read when the embedder supplies a reader").toEqual([]);
		expect(state.servicesBuilt.map((s) => s.extensionIds)).toEqual([[]]);
		expect(fake.prepares).toHaveLength(0);

		state.mode = "off";
		await tool({ readWebToolsMode: () => "auto" }).execute("call", { operation: "run", agent: "worker", task: "hi" }, undefined, undefined, ctx as any);
		expect(state.servicesBuilt.map((s) => s.extensionIds).at(-1)).toEqual([SDK]);
		expect(fake.prepares).toHaveLength(1);
	});

	it("no Web name: no mode read, no SDK, no prepare (existing behaviour)", async () => {
		state.agents = [agent({ tools: ["read"] })];
		await tool().execute("call", { operation: "run", agent: "worker", task: "hi" }, undefined, undefined, ctx as any);
		expect(state.modeReads).toEqual([]);
		expect(state.servicesBuilt.map((s) => s.extensionIds)).toEqual([[]]);
		expect(fake.prepares).toHaveLength(0);
	});

	it("defaultAll true with extensions omitted keeps the whole default set", async () => {
		state.agents = [agent({ tools: ["WebSearch"] })];
		await tool({ defaultAll: true }).execute("call", { operation: "run", agent: "worker", task: "hi" }, undefined, undefined, ctx as any);
		expect(state.servicesBuilt.map((s) => s.extensionIds)).toEqual([[SDK, "@x/other"]]);
		expect(fake.prepares).toHaveLength(1);
	});

	it("a catalog without the SDK warns 'not available' and leaves the Web name unresolved; nothing is prepared", async () => {
		state.agents = [agent({ tools: ["WebSearch"] })];
		const result = await tool({ entries: [{ id: "@x/other" }] }).execute("call", { operation: "run", agent: "worker", task: "hi" }, undefined, undefined, ctx as any);
		expect(text(result)).toContain(`declared extension '${SDK}' is not available in this environment — ignored`);
		expect(text(result)).toContain("unresolved tool names: claude_web_search");
		expect(fake.prepares).toHaveLength(0);
	});

	it("tools: [] keeps the child at its consumer tools only: Web never rides on alwaysAllow", async () => {
		state.agents = [agent({ tools: [], extensions: [SDK] })];
		await tool({ nested: true }).execute("call", { operation: "run", agent: "worker", task: "hi" }, undefined, undefined, ctx as any);
		expect(customNames()).toEqual(["subagent", ...WEB]);
		expect(fake.prepares[0].collisionNames).toContain("subagent");
		expect(state.sessions[0].activeAtPrompt).toEqual(["subagent"]);
	});

	it("a bare CC deny removes the SDK tool; inherit-all keeps the other", async () => {
		state.agents = [agent({ extensions: [SDK], disallowedTools: ["WebFetch"] })];
		await tool().execute("call", { operation: "run", agent: "worker", task: "hi" }, undefined, undefined, ctx as any);
		expect(state.sessions[0].activeAtPrompt).toContain("claude_web_search");
		expect(state.sessions[0].activeAtPrompt).not.toContain("claude_web_fetch");
	});

	it("a non-SDK child model: the removal-only gate takes the Web tools away before the run", async () => {
		state.agents = [agent({ tools: ["WebSearch", "read"] })];
		state.childModel = { id: "gpt", provider: "openai", api: "openai-completions" };
		await tool().execute("call", { operation: "run", agent: "worker", task: "hi" }, undefined, undefined, ctx as any);
		expect(state.sessions[0].activeAtPrompt).toEqual(["read"]);
	});

	it("unspecified model: creation gets no model, the child default is SDK, and the gate reads the session model", async () => {
		state.agents = [agent({ tools: ["WebSearch", "read"] })];
		state.childModel = { id: "claude-default", provider: PROVIDER, api: "anthropic-messages" };
		const result = await tool().execute("call", { operation: "run", agent: "worker", task: "hi" }, undefined, undefined, { ...ctx, model: undefined } as any);
		expect(state.createArgs[0].model).toBeUndefined();
		expect(result.details?.results?.[0]?.modelSource).toBe("child-default");
		expect(state.sessions[0].activeAtPrompt.sort()).toEqual(["claude_web_search", "read"]);
	});

	it("unspecified model with a non-SDK child default: the gate removes the Web tool", async () => {
		state.agents = [agent({ tools: ["WebSearch", "read"] })];
		state.childModel = { id: "gpt-default", provider: "openai", api: "openai-completions" };
		await tool().execute("call", { operation: "run", agent: "worker", task: "hi" }, undefined, undefined, { ...ctx, model: undefined } as any);
		expect(state.createArgs[0].model).toBeUndefined();
		expect(state.sessions[0].activeAtPrompt).toEqual(["read"]);
	});

	it("an extension tool of the same name is not delivered over it", async () => {
		state.extensionTools = ["claude_web_search"];
		state.agents = [agent({ tools: ["WebSearch", "WebFetch"] })];
		await tool().execute("call", { operation: "run", agent: "worker", task: "hi" }, undefined, undefined, ctx as any);
		expect(customNames()).toEqual(["claude_web_fetch"]);
	});
});

describe("subagent: cached services, generations and parallel children", () => {
	it("two consecutive children on the same cached services both receive a reply", async () => {
		state.agents = [agent({ tools: ["WebSearch"] })];
		const cache = new Map();
		await tool({}, cache).execute("call", { operation: "run", chain: [{ agent: "worker", task: "a" }, { agent: "worker", task: "b {previous}" }] }, undefined, undefined, ctx as any);
		expect(state.servicesBuilt).toHaveLength(1);
		expect(fake.prepares).toHaveLength(2);
		expect(customNames(0)).toEqual(WEB);
		expect(customNames(1)).toEqual(WEB);
		expect(state.events.filter((e) => e === "release")).toHaveLength(2);
	});

	it("after stop_unconfirmed the next child gets new services and a reply from the new generation; the running Web query was aborted at release", async () => {
		state.agents = [agent({ tools: ["WebSearch"] })];
		const cache = new Map();
		state.behavior = "web-then-hang";
		const stopped = await tool({ stopGraceSeconds: 0.02 }, cache).execute("call", { operation: "run", agent: "worker", task: "a", timeout: 0.01 }, undefined, undefined, ctx as any);
		expect(text(stopped)).toContain("outcome=stop_unconfirmed");
		expect(state.events).toContain("web-query-start");
		expect(state.events.indexOf("web-query-aborted")).toBeGreaterThan(-1);
		expect(state.events.indexOf("release")).toBeLessThan(state.events.indexOf("web-query-aborted"));
		state.behavior = "complete";
		await tool({}, cache).execute("call", { operation: "run", agent: "worker", task: "b" }, undefined, undefined, ctx as any);
		expect(state.servicesBuilt).toHaveLength(2);
		expect(customNames(1)).toEqual(WEB);
	});

	it("a reply for other services (stale replier) gives no Web tool and a visible warning", async () => {
		state.agents = [agent({ tools: ["WebSearch", "read"] })];
		fake.staleServicesToken = "old-services-token";
		const result = await tool().execute("call", { operation: "run", agent: "worker", task: "hi" }, undefined, undefined, ctx as any);
		expect(customNames()).toEqual([]);
		expect(text(result)).toContain("web tools: prepare reply for other services — no web tool");
		expect(state.events).toContain("release");
	});

	it("parallel A/B: each prepare and attach is bound to its own manager and session", async () => {
		state.agents = [agent({ tools: ["WebSearch"] })];
		await tool().execute("call", { operation: "run", tasks: [{ agent: "worker", task: "a" }, { agent: "worker", task: "b" }] }, undefined, undefined, ctx as any);
		expect(fake.records).toHaveLength(2);
		const [a, b] = fake.records;
		expect(a!.manager).not.toBe(b!.manager);
		for (const record of fake.records) {
			const session = state.sessions.find((s) => s.sessionManager === record.manager);
			expect(record.target.getSessionId()).toBe(session.sessionId);
		}
		const sessionB = state.sessions.find((s) => s.sessionManager === b!.manager);
		const before = sessionB.getActiveToolNames();
		a!.target.setActiveToolsByName([]);
		expect(sessionB.getActiveToolNames(), "changing A through its own target leaves B alone").toEqual(before);
	});
});

describe("subagent: stop before start", () => {
	it("a cancel during prepare returns not_started, creates nothing, and still releases the provider record", async () => {
		state.agents = [agent({ tools: ["WebSearch"] })];
		const controller = new AbortController();
		fake.onPrepare = () => controller.abort();
		const result = await tool().execute("call", { operation: "run", agent: "worker", task: "hi" }, controller.signal, undefined, ctx as any);
		expect(result.details?.results?.[0]?.termination?.outcome).toBe("not_started");
		expect(state.createArgs).toHaveLength(0);
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(fake.records[0]!.released).toBe(true);
	});
});

describe("subagent: discard and retry before attach", () => {
	it("a Web name that appears before attach discards the unstarted session (cleanup first) and recreates on the same manager", async () => {
		state.agents = [agent({ tools: ["WebSearch", "WebFetch"] })];
		state.lateTools = { afterReads: 2, names: ["claude_web_fetch"] };
		const result = await tool().execute("call", { operation: "run", agent: "worker", task: "hi" }, undefined, undefined, ctx as any);
		expect(text(result)).toContain("ok");
		expect(state.createArgs, "reads are helper prepare, fake SDK prepare, attach: the fetch name appears at attach").toHaveLength(2);
		expect(state.createArgs[0].sessionManager).toBe(state.createArgs[1].sessionManager);
		expect(state.events.slice(0, 4), "discard (abort + cleanup) and release of the first record finish before the second creation").toEqual(["create#1", "abort#1", "release", "create#2"]);
		const entries = state.createArgs[1].sessionManager.getEntries().filter((e: any) => e.customType === "test-model-change");
		expect(entries).toHaveLength(2);
		expect(customNames(1)).toEqual(["claude_web_search"]);
		expect(text(result)).toContain("a tool name appeared before attach");
	});
});
