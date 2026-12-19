import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSkillForkExtension } from "../src/skill-fork.js";

const SDK = "@gigamori/pi-claude-agent-sdk";
const PROVIDER = "pi-claude-agent-sdk";
const CHANNEL = "@gigamori/pi-claude-agent-sdk:web-tools:prepare";
const WEB = ["claude_web_search", "claude_web_fetch"];
const BUILTINS = ["read", "bash", "edit", "write", "grep", "find", "ls"];

type Listener = (data: unknown) => void;

const state = vi.hoisted(() => ({
	filePath: "",
	declaration: {} as Record<string, unknown>,
	entryAgent: undefined as string | undefined,
	agents: [] as any[],
	mode: "auto" as "auto" | "confirm" | "off",
	modeReads: [] as Array<[string, boolean]>,
	servicesBuilt: [] as Array<{ key: string; extensionIds: string[] }>,
	buses: new Map<object, { emit(channel: string, data: unknown): void; on(channel: string, fn: (data: unknown) => void): () => void }>(),
	lateTools: undefined as undefined | { afterReads: number; names: string[] },
	candidateReads: 0,
	sessions: [] as any[],
	createArgs: [] as any[],
	events: [] as string[],
	behavior: "complete" as "complete" | "web-then-hang",
	model: { id: "claude-sonnet", provider: "pi-claude-agent-sdk", api: "anthropic-messages" } as any,
	childModel: undefined as any,
	cliCatalogCalls: [] as any[],
}));

const fake = vi.hoisted(() => ({
	records: [] as any[],
	prepares: [] as any[],
	staleServicesToken: undefined as string | undefined,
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
		declaration: state.declaration,
		...(state.entryAgent ? { agent: state.entryAgent } : {}),
	};
}

vi.mock("../src/agents.js", () => ({
	discoverAgents: () => state.agents,
}));

vi.mock("../src/resolve-fork-model.js", () => ({
	resolveForkModel: () => ({ model: state.model, thinkingLevel: undefined, warnings: [] }),
}));

vi.mock("@gigamori/pi-child-session-core", async (importOriginal) => {
	const core = await importOriginal<any>();
	const { EventEmitter } = await import("node:events");
	return {
		...core,
		buildCliChildExtensionCatalog: async (opts: any) => {
			state.cliCatalogCalls.push(opts);
			return [{ id: "@x/a" }];
		},
		syncHostProviders: () => {},
		readChildWebToolsMode: (cwd: string, trusted: boolean) => {
			state.modeReads.push([cwd, trusted]);
			return state.mode;
		},
		getChildServices: async (cache: Map<string, any>, opts: any) => {
			const key = core.buildChildServicesKey(opts.cwd, opts.systemPrompt, opts.extensionIds, opts.projectTrusted);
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
							return { extensions: [{ tools: new Map(late.map((n) => [n, {}])) }] };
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
		const index = state.createArgs.length;
		const custom = new Map<string, any>((args.customTools ?? []).map((t: any) => [t.name, t]));
		let active = ["read", "bash", "edit", "write"];
		const listeners = new Set<(event: any) => void>();
		let finish: (() => void) | undefined;
		const session: any = {
			sessionId: manager.getSessionId(),
			sessionFile: manager.getSessionFile(),
			sessionManager: manager,
			model: args.model ?? state.childModel,
			subscribe: (listener: (event: any) => void) => {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
			clearQueue: () => {},
			abortCompaction: () => {},
			abort: async () => {
				state.events.push(`abort#${index}`);
			},
			getAllTools: () => [...new Set([...BUILTINS, ...custom.keys()])].map((name) => ({ name })),
			getToolDefinition: (name: string) => custom.get(name),
			getActiveToolNames: () => [...active],
			setActiveToolsByName: (names: string[]) => {
				active = [...names];
			},
			finish: () => finish?.(),
			prompt: async () => {
				session.activeAtPrompt = [...active];
				if (state.behavior === "web-then-hang") {
					void custom.get("claude_web_fetch")?.execute("t1", { url: "u", prompt: "p" }, undefined, undefined, { sessionManager: manager });
					await new Promise<void>((resolve) => { finish = resolve; });
				}
				const message = { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" };
				for (const listener of listeners) listener({ type: "message_end", message });
			},
		};
		state.sessions.push(session);
		return { session };
	},
}));

function installFakeSdk(bus: { on(channel: string, fn: (data: unknown) => void): () => void }, nonce: string) {
	bus.on(CHANNEL, (data) => {
		const request = data as any;
		fake.prepares.push(request);
		const taken = new Set<string>([...request.collisionNames, ...request.readCandidateNames()]);
		const record: any = { manager: request.sessionManager, released: false, running: new Set<AbortController>(), gates: 0 };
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
				const collisions = record.definitions.map((d: any) => d.name).filter((n: string) => candidates.has(n));
				if (collisions.length) return { ok: false, retry: true, collisions, warnings: [] };
				record.target = target;
				return { ok: true, owned: record.definitions.map((d: any) => d.name), warnings: [] };
			},
			gate: () => {
				record.gates++;
				if (record.target.getModel()?.provider === PROVIDER) return;
				const owned = new Set(record.definitions.map((d: any) => d.name));
				record.target.setActiveToolsByName(record.target.getActiveToolNames().filter((n: string) => !owned.has(n)));
			},
			release: async () => {
				record.released = true;
				for (const controller of record.running) controller.abort();
				state.events.push("release");
			},
		});
	});
}

let directory: string;
let toolResult: (event: any, ctx: any) => Promise<any>;
const baseCtx = {
	cwd: process.cwd(),
	isProjectTrusted: () => true,
	sessionManager: { getSessionId: () => "host", getSessionFile: () => undefined },
	model: undefined,
	modelRegistry: {},
	thinkingLevel: undefined,
	signal: undefined as AbortSignal | undefined,
};

function install(
	childExtensions: {
		entries: Array<{ id: string }>;
		defaultAll: boolean;
		readWebToolsMode?: (cwd: string, projectTrusted: boolean) => "auto" | "confirm" | "off";
	} = { entries: [{ id: SDK }, { id: "@x/other" }], defaultAll: false },
) {
	const handlers = new Map<string, any>();
	createSkillForkExtension({ childExtensions, stopGraceSeconds: 0.02 })({
		on: (name: string, handler: any) => handlers.set(name, handler),
		sendMessage: vi.fn(),
	} as any);
	toolResult = handlers.get("tool_result");
}

const readEvent = () => ({ toolName: "read", input: { path: state.filePath }, isError: false, content: [{ type: "text", text: "---\ncontext: fork\n---\nBody" }] });

async function fork(ctx: Record<string, unknown> = {}): Promise<string> {
	const result = await toolResult(readEvent(), { ...baseCtx, ...ctx });
	return result.content[0].text;
}

function customNames(index = 0): string[] | undefined {
	return state.createArgs[index]?.customTools?.map((t: any) => t.name);
}

beforeEach(() => {
	directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-fork-web-"));
	state.filePath = path.join(directory, "SKILL.md");
	fs.writeFileSync(state.filePath, "---\ncontext: fork\n---\nBody");
	state.declaration = {};
	state.entryAgent = undefined;
	state.agents = [];
	state.mode = "auto";
	state.modeReads.length = 0;
	state.servicesBuilt.length = 0;
	state.buses.clear();
	state.lateTools = undefined;
	state.candidateReads = 0;
	state.sessions.length = 0;
	state.createArgs.length = 0;
	state.events.length = 0;
	state.behavior = "complete";
	state.model = { id: "claude-sonnet", provider: PROVIDER, api: "anthropic-messages" };
	state.childModel = undefined;
	fake.records.length = 0;
	fake.prepares.length = 0;
	fake.staleServicesToken = undefined;
	install();
});

afterEach(async () => {
	for (const session of state.sessions) session.finish();
	await new Promise<void>((resolve) => setImmediate(resolve));
	fs.rmSync(directory, { recursive: true, force: true });
});

describe("skill-fork: implicit SDK delivery and the prepare → create → attach → clamp → gate → run → release order", () => {
	it("allowed-tools: WebFetch with extensions omitted (CLI) loads only the SDK and presents the clamped Web tool", async () => {
		state.declaration = { tools: ["WebFetch"] };
		const out = await fork();
		expect(out).toContain("ok");
		expect(state.servicesBuilt.map((s) => s.extensionIds)).toEqual([[SDK]]);
		expect(state.modeReads).toEqual([[baseCtx.cwd, true]]);
		expect(fake.prepares).toHaveLength(1);
		expect(fake.prepares[0].role).toBe("child");
		expect(fake.prepares[0].cwd).toBe(baseCtx.cwd);
		expect(fake.prepares[0].sessionManager).toBe(state.createArgs[0].sessionManager);
		expect(customNames()).toEqual(WEB);
		expect(fake.records[0].target.getSessionId()).toBe(state.sessions[0].sessionId);
		expect(state.sessions[0].activeAtPrompt).toEqual(["claude_web_fetch"]);
		expect(state.events).toEqual(["create#1", "abort#1", "release"]);
	});

	it("the agent def's tools and extensions apply when SKILL.md omits them (per-field precedence)", async () => {
		state.entryAgent = "helper";
		state.agents = [{ name: "helper", systemPrompt: "role", tools: ["WebSearch"], extensions: ["@x/other"] }];
		await fork();
		expect(state.servicesBuilt.map((s) => s.extensionIds)).toEqual([["@x/other", SDK]]);
		expect(state.sessions[0].activeAtPrompt).toEqual(["claude_web_search"]);
	});

	it("SKILL.md allowed-tools wins over the agent def: no Web name, no mode read, no SDK", async () => {
		state.entryAgent = "helper";
		state.agents = [{ name: "helper", systemPrompt: "role", tools: ["WebSearch"] }];
		state.declaration = { tools: ["read"] };
		await fork();
		expect(state.modeReads).toEqual([]);
		expect(state.servicesBuilt.map((s) => s.extensionIds)).toEqual([[]]);
		expect(fake.prepares).toHaveLength(0);
	});

	it("without the SDK selected the session gets no customTools key at all (unchanged construction)", async () => {
		state.declaration = { tools: ["read"] };
		await fork();
		expect("customTools" in state.createArgs[0]).toBe(false);
	});

	it("off: no implicit SDK, no prepare, and the Web name is reported unresolved", async () => {
		state.mode = "off";
		state.declaration = { tools: ["WebFetch", "read"] };
		const out = await fork();
		expect(state.servicesBuilt.map((s) => s.extensionIds)).toEqual([[]]);
		expect(fake.prepares).toHaveLength(0);
		expect(out).toContain("[skill-fork] warning: unresolved tool names: claude_web_fetch — ignored");
	});

	it("the embedder's webTools reader decides the implicit SDK declaration instead of settings.json", async () => {
		const hostReads: Array<[string, boolean]> = [];
		install({
			entries: [{ id: SDK }, { id: "@x/other" }],
			defaultAll: false,
			readWebToolsMode: (cwd, trusted) => {
				hostReads.push([cwd, trusted]);
				return "off";
			},
		});
		state.declaration = { tools: ["WebFetch", "read"] };
		await fork();
		expect(hostReads).toEqual([[baseCtx.cwd, true]]);
		expect(state.modeReads, "settings.json is not read when the embedder supplies a reader").toEqual([]);
		expect(state.servicesBuilt.map((s) => s.extensionIds)).toEqual([[]]);
		expect(fake.prepares).toHaveLength(0);

		state.mode = "off";
		install({ entries: [{ id: SDK }, { id: "@x/other" }], defaultAll: false, readWebToolsMode: () => "auto" });
		await fork();
		expect(state.servicesBuilt.map((s) => s.extensionIds).at(-1)).toEqual([SDK]);
		expect(fake.prepares).toHaveLength(1);
	});

	it("an untrusted project: the mode is read and the prepare is sent with projectTrusted false", async () => {
		state.declaration = { tools: ["WebFetch"] };
		await fork({ isProjectTrusted: () => false });
		expect(state.modeReads).toEqual([[baseCtx.cwd, false]]);
		expect(fake.prepares[0].projectTrusted).toBe(false);
	});

	it("allowed-tools: [] with the SDK declared keeps the fork at nothing (no alwaysAllow)", async () => {
		state.declaration = { tools: [], extensions: [SDK] };
		await fork();
		expect(customNames()).toEqual(WEB);
		expect(state.sessions[0].activeAtPrompt).toEqual([]);
	});

	it("a non-SDK fork model: the removal-only gate takes the Web tools away", async () => {
		state.declaration = { tools: ["WebFetch", "read"] };
		state.model = { id: "gpt", provider: "openai", api: "openai-completions" };
		await fork();
		expect(state.sessions[0].activeAtPrompt).toEqual(["read"]);
	});

	it("unspecified model: creation gets no model, the session default is SDK, and the gate reads the session model", async () => {
		state.declaration = { tools: ["WebFetch", "read"] };
		state.model = undefined;
		state.childModel = { id: "claude-default", provider: PROVIDER, api: "anthropic-messages" };
		await fork();
		expect(state.createArgs[0].model).toBeUndefined();
		expect(state.sessions[0].activeAtPrompt.sort()).toEqual(["claude_web_fetch", "read"]);
	});

	it("unspecified model with a non-SDK session default: the gate removes the Web tool", async () => {
		state.declaration = { tools: ["WebFetch", "read"] };
		state.model = undefined;
		state.childModel = { id: "gpt-default", provider: "openai", api: "openai-completions" };
		await fork();
		expect(state.createArgs[0].model).toBeUndefined();
		expect(state.sessions[0].activeAtPrompt).toEqual(["read"]);
	});

	it("a cancelled fork releases its record, aborting the running Web query", async () => {
		state.declaration = { tools: ["WebFetch"] };
		state.behavior = "web-then-hang";
		const controller = new AbortController();
		const pending = toolResult(readEvent(), { ...baseCtx, signal: controller.signal });
		await new Promise<void>((resolve) => setTimeout(resolve, 10));
		expect(state.events).toContain("web-query-start");
		controller.abort();
		const out = (await pending).content[0].text;
		expect(out).toContain('outcome="stop_unconfirmed"');
		expect(state.events).toContain("release");
		expect(state.events).toContain("web-query-aborted");
		expect(state.events.indexOf("release")).toBeLessThan(state.events.indexOf("web-query-aborted"));
	});

	it("a reply for other services (stale replier) gives no Web tool and a visible warning", async () => {
		state.declaration = { tools: ["WebFetch"] };
		fake.staleServicesToken = "old";
		const out = await fork();
		expect(customNames()).toBeUndefined();
		expect(out).toContain("web tools: prepare reply for other services — no web tool");
	});

	it("two consecutive forks on the same cached services both receive a reply", async () => {
		state.declaration = { tools: ["WebFetch"] };
		await fork();
		await fork();
		expect(state.servicesBuilt).toHaveLength(1);
		expect(fake.prepares).toHaveLength(2);
		expect(customNames(0)).toEqual(WEB);
		expect(customNames(1)).toEqual(WEB);
	});

	it("a Web name that appears before attach discards the unstarted session and recreates on the same manager", async () => {
		state.declaration = { tools: ["WebSearch", "WebFetch"] };
		state.lateTools = { afterReads: 2, names: ["claude_web_fetch"] };
		const out = await fork();
		expect(out).toContain("ok");
		expect(state.createArgs).toHaveLength(2);
		expect(state.createArgs[0].sessionManager).toBe(state.createArgs[1].sessionManager);
		expect(state.events.slice(0, 4)).toEqual(["create#1", "abort#1", "release", "create#2"]);
		const entries = state.createArgs[1].sessionManager.getEntries().filter((e: any) => e.customType === "test-model-change");
		expect(entries).toHaveLength(2);
		expect(customNames(1)).toEqual(["claude_web_search"]);
	});
});

describe("skill-fork: childExtensionsProvider", () => {
	it("reads the host's extension set at each fork, so a set changed after install reaches the next fork", async () => {
		let entries = [{ id: "@x/a" }];
		const cwds: string[] = [];
		const handlers = new Map<string, any>();
		createSkillForkExtension({
			childExtensionsProvider: async (cwd) => {
				cwds.push(cwd);
				return { entries, defaultAll: true };
			},
			stopGraceSeconds: 0.02,
		})({ on: (name: string, handler: any) => handlers.set(name, handler), sendMessage: vi.fn() } as any);
		toolResult = handlers.get("tool_result");
		state.declaration = { tools: ["read"] };

		await fork();
		entries = [{ id: "@x/a" }, { id: "@x/b" }];
		await fork();

		expect(state.servicesBuilt.map((s) => s.extensionIds)).toEqual([["@x/a"], ["@x/a", "@x/b"]]);
		expect(cwds).toEqual([baseCtx.cwd, baseCtx.cwd]);
	});

	it("without a host set (CLI), forks inherit the parent's catalog by default, resolved with the parent's trust", async () => {
		const handlers = new Map<string, any>();
		createSkillForkExtension({ stopGraceSeconds: 0.02 })({ on: (name: string, handler: any) => handlers.set(name, handler), sendMessage: vi.fn() } as any);
		toolResult = handlers.get("tool_result");
		state.declaration = { tools: ["read"] };
		state.cliCatalogCalls.length = 0;

		await fork({ isProjectTrusted: () => false });

		expect(state.servicesBuilt.map((s) => s.extensionIds)).toEqual([["@x/a"]]);
		expect(state.cliCatalogCalls).toEqual([{ cwd: baseCtx.cwd, projectTrusted: false }]);
	});

	it("a static childExtensions wins over the provider", async () => {
		const provider = vi.fn(async () => ({ entries: [{ id: "@x/b" }], defaultAll: true }));
		const handlers = new Map<string, any>();
		createSkillForkExtension({
			childExtensions: { entries: [{ id: "@x/a" }], defaultAll: true },
			childExtensionsProvider: provider,
			stopGraceSeconds: 0.02,
		})({ on: (name: string, handler: any) => handlers.set(name, handler), sendMessage: vi.fn() } as any);
		toolResult = handlers.get("tool_result");
		state.declaration = { tools: ["read"] };

		await fork();

		expect(state.servicesBuilt.map((s) => s.extensionIds)).toEqual([["@x/a"]]);
		expect(provider).not.toHaveBeenCalled();
	});
});
