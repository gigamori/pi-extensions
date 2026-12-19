import type { Model } from "@earendil-works/pi-ai";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => ({ query: vi.fn(), createSdkMcpServer: vi.fn() }));
vi.mock("@anthropic-ai/claude-agent-sdk", () => sdk);

import {
	WEB_FETCH_TOOL_NAME,
	WEB_SEARCH_TOOL_NAME,
	WEB_TOOLS_PREPARE_CHANNEL,
	WEB_TOOLS_PROTOCOL_VERSION,
	WebToolsController,
	type WebQueryOutcome,
	type WebToolsAttachTarget,
	type WebToolsControllerDeps,
	type WebToolsMode,
	type WebToolsPrepareReply,
	type WebToolsPrepareRequest,
} from "../web-tools.ts";

const PROVIDER = "pi-claude-agent-sdk";
const sdkModel = { id: "claude-sonnet-5-5", provider: PROVIDER, api: PROVIDER } as unknown as Model<any>;
const sdkOpus = { id: "claude-opus-5-5", provider: PROVIDER, api: PROVIDER } as unknown as Model<any>;
const otherModel = { id: "gpt-x", provider: "openai", api: "openai" } as unknown as Model<any>;
const S = WEB_SEARCH_TOOL_NAME;
const F = WEB_FETCH_TOOL_NAME;

type Def = { name: string; parameters: unknown; defaultActive?: boolean; exposure?: string; execute?: (...args: any[]) => Promise<any> };
type Handler = (event: any, ctx: any) => unknown;

class FakeRuntime {
	extensions: Array<{ id: string; tools: Map<string, Def> }> = [];
	customTools: Def[] = [];
	builtins = ["read", "bash"];
	allowed?: Set<string>;
	excluded?: Set<string>;
	active: string[] = [];
	bound = false;
	handlers: Array<{ ext: string; event: string; fn: Handler }> = [];
	busHandlers = new Map<string, Array<(data: unknown) => void>>();
	registerToolCalls: Array<{ ext: string; name: string }> = [];
	setActiveCalls = 0;

	isAllowed(name: string) {
		return (!this.allowed || this.allowed.has(name)) && !this.excluded?.has(name);
	}
	registry(): Map<string, Def> {
		const map = new Map<string, Def>();
		for (const name of this.builtins) if (this.isAllowed(name)) map.set(name, { name, parameters: {} });
		const firstWins = new Map<string, Def>();
		for (const ext of this.extensions) for (const def of ext.tools.values()) if (!firstWins.has(def.name)) firstWins.set(def.name, def);
		for (const def of [...firstWins.values(), ...this.customTools]) if (this.isAllowed(def.name)) map.set(def.name, def);
		return map;
	}
	bind(activeNames?: string[]) {
		this.bound = true;
		const reg = this.registry();
		if (activeNames) this.active = activeNames.filter((n) => reg.has(n));
		else if (this.allowed) this.active = [...reg.keys()].filter((n) => this.allowed!.has(n));
		else this.active = [...reg.values()].filter((d) => d.defaultActive !== false && (d.exposure ?? "direct") !== "hidden").map((d) => d.name);
	}
	refresh(newDef?: Def) {
		const reg = this.registry();
		this.active = this.active.filter((n) => reg.has(n));
		if (this.allowed) {
			for (const name of reg.keys()) if (this.allowed.has(name) && !this.active.includes(name)) this.active.push(name);
		} else if (newDef && reg.get(newDef.name) === newDef && newDef.defaultActive !== false && !this.active.includes(newDef.name)) {
			this.active.push(newDef.name);
		}
	}
	addExtension(id: string) {
		const ext = { id, tools: new Map<string, Def>() };
		this.extensions.push(ext);
		return ext;
	}
	api(extId: string) {
		const ext = this.extensions.find((e) => e.id === extId) ?? this.addExtension(extId);
		return {
			on: (event: string, fn: Handler) => {
				this.handlers.push({ ext: extId, event, fn });
			},
			registerProvider: () => {},
			registerTool: (def: Def) => {
				this.registerToolCalls.push({ ext: extId, name: def.name });
				ext.tools.set(def.name, def);
				if (this.bound) this.refresh(def);
			},
			getAllTools: () => [...this.registry().values()].map((d) => ({ name: d.name, description: "", parameters: d.parameters, exposure: d.exposure ?? "direct", sourceInfo: {} })),
			getActiveTools: () => [...this.active],
			setActiveTools: (names: string[]) => {
				this.setActiveCalls++;
				const reg = this.registry();
				this.active = names.filter((n) => reg.has(n) && (reg.get(n)!.exposure ?? "direct") !== "hidden");
			},
			events: {
				on: (channel: string, fn: (data: unknown) => void) => {
					this.busHandlers.set(channel, [...(this.busHandlers.get(channel) ?? []), fn]);
					return () => {};
				},
				emit: (channel: string, data: unknown) => {
					for (const fn of this.busHandlers.get(channel) ?? []) fn(data);
				},
			},
		};
	}
	async emit(event: string, payload: unknown, ctx: unknown) {
		for (const h of this.handlers.filter((x) => x.event === event)) await h.fn(payload, ctx);
	}
	sdkDef(name: string): Def | undefined {
		return this.extensions.find((e) => e.id === "sdk")?.tools.get(name);
	}
}

function makeCtx(over: Partial<{ model: Model<any> | undefined; cwd: string; trusted: boolean; hasUI: boolean; confirm: (...a: any[]) => Promise<boolean>; sessionId: string; manager: object }> = {}) {
	let sessionId = over.sessionId ?? "s1";
	const manager = (over.manager as any) ?? { getSessionId: () => sessionId };
	const ctx = {
		cwd: over.cwd ?? cwd,
		model: "model" in over ? over.model : sdkModel,
		hasUI: over.hasUI ?? true,
		ui: { confirm: over.confirm ?? (async () => true) },
		sessionManager: manager,
		isProjectTrusted: () => over.trusted ?? true,
		setSessionId: (id: string) => {
			sessionId = id;
		},
	};
	return ctx;
}

let agentDir: string;
let cwd: string;
let previousAgent: string | undefined;
let previousExe: string | undefined;
let webCalls: Array<{ prompt: string; options: Record<string, any> }>;
let warnSpy: ReturnType<typeof vi.spyOn>;

function setWebTools(mode: WebToolsMode | undefined) {
	const dir = path.join(agentDir, "extensions", "claude-agent-sdk");
	mkdirSync(dir, { recursive: true });
	writeFileSync(path.join(dir, "config.json"), JSON.stringify(mode ? { webTools: mode } : {}));
}

function successScript(args: { options: Record<string, any> }) {
	const tool = args.options.allowedTools[0];
	const input = tool === "WebSearch" ? JSON.parse(String((args as any).prompt).split("\n")[1]) : JSON.parse(String((args as any).prompt).split("\n")[1]);
	const structured =
		tool === "WebSearch" ? { query: input.query, results: [{ tool_use_id: "x", content: [{ title: "Hit", url: "https://example.com/hit" }] }] } : { code: 200, bytes: 3, result: "Body" };
	const steps = [
		{ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: "u1", name: tool, input }] } },
		{ type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: "u1", content: "raw" }] }, tool_use_result: structured },
		{ type: "result", subtype: "error_during_execution", is_error: true, usage: { input_tokens: 1 }, modelUsage: {} },
	];
	return {
		interrupt: vi.fn(async () => {}),
		close: vi.fn(),
		async *[Symbol.asyncIterator]() {
			for (const step of steps) yield step;
		},
	};
}

beforeEach(() => {
	previousAgent = process.env.PI_CODING_AGENT_DIR;
	previousExe = process.env.CLAUDE_CODE_EXECUTABLE;
	agentDir = mkdtempSync(path.join(tmpdir(), "pi-web-gate-agent-"));
	cwd = mkdtempSync(path.join(tmpdir(), "pi-web-gate-cwd-"));
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.CLAUDE_CODE_EXECUTABLE = path.join(agentDir, "claude-stub");
	webCalls = [];
	sdk.query.mockReset();
	sdk.query.mockImplementation((args: any) => {
		if (typeof args.prompt !== "string") {
			return {
				supportedModels: async () => [{ value: "sonnet", displayName: "Sonnet", description: "Sonnet" }],
				initializationResult: async () => ({}),
				return: async () => ({ done: true }),
				close: () => {},
			};
		}
		webCalls.push(args);
		return successScript(args);
	});
	warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
	setWebTools(undefined);
});

afterEach(() => {
	warnSpy.mockRestore();
	if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgent;
	if (previousExe === undefined) delete process.env.CLAUDE_CODE_EXECUTABLE;
	else process.env.CLAUDE_CODE_EXECUTABLE = previousExe;
});

const warnings = () => warnSpy.mock.calls.map((c) => String(c[0]));

async function loadIndex() {
	return await import("../index.ts");
}

async function cliRuntime(order: string[], setup: Record<string, (api: ReturnType<FakeRuntime["api"]>) => void> = {}) {
	const index = await loadIndex();
	const rt = new FakeRuntime();
	for (const id of order) {
		const api = rt.api(id);
		if (id === "sdk") index.default(api as never);
		else setup[id]?.(api);
	}
	return { rt, index };
}

const searchLikeParameters = () => ({ type: "object", properties: { query: { type: "string" } }, required: ["query"] });

describe("CLI single parent (default export)", { timeout: 30000 }, () => {
	it("registers both tools at session_start with defaultActive false, then the gate presents them for an SDK model", async () => {
		const { rt } = await cliRuntime(["sdk"]);
		rt.bind();
		expect(rt.registerToolCalls).toEqual([]);
		const ctx = makeCtx();
		await rt.emit("session_start", { reason: "startup" }, ctx);
		expect(rt.registerToolCalls.map((c) => c.name)).toEqual([S, F]);
		expect(rt.sdkDef(S)?.defaultActive).toBe(false);
		expect((rt.sdkDef(S) as any).executionMode).toBe("sequential");
		expect((rt.sdkDef(S) as any).promptSnippet).toBeUndefined();
		expect(rt.active).toEqual(["read", "bash", S, F]);
		const info = rt.api("probe").getAllTools().find((t) => t.name === S);
		expect(info?.parameters).toBe(rt.sdkDef(S)?.parameters);
	});

	it("does not present the tools for another provider or with webTools off, and the other names keep their order", async () => {
		for (const [mode, model] of [["auto", otherModel], ["off", sdkModel]] as const) {
			setWebTools(mode);
			const { rt } = await cliRuntime(["sdk"]);
			rt.bind(["bash", "read"]);
			await rt.emit("session_start", { reason: "startup" }, makeCtx({ model }));
			expect(rt.active).toEqual(["bash", "read"]);
			expect(rt.setActiveCalls).toBe(0);
		}
	});

	for (const order of [["mcp", "sdk"], ["sdk", "mcp"]]) {
		it(`warm cache (${order.join(" before ")}): an existing same-name tool stays and the SDK does not register that name`, async () => {
			const foreign = { name: S, parameters: searchLikeParameters(), execute: vi.fn() };
			const { rt } = await cliRuntime(order, { mcp: (api) => api.registerTool(foreign) });
			rt.bind();
			await rt.emit("session_start", { reason: "startup" }, makeCtx());
			expect(rt.registerToolCalls.filter((c) => c.ext === "sdk").map((c) => c.name)).toEqual([F]);
			expect(rt.registry().get(S)).toBe(foreign);
			expect(warnings().some((w) => w.includes(`tool '${S}' is already registered`))).toBe(true);
		});
	}

	it("an existing hidden or inactive same-name tool also counts as existing", async () => {
		const hidden = { name: S, parameters: searchLikeParameters(), exposure: "hidden", defaultActive: false };
		const { rt } = await cliRuntime(["mcp", "sdk"], { mcp: (api) => api.registerTool(hidden) });
		rt.bind();
		await rt.emit("session_start", { reason: "startup" }, makeCtx());
		expect(rt.registerToolCalls.filter((c) => c.ext === "sdk").map((c) => c.name)).toEqual([F]);
	});

	it("cold cache, MCP first: the later MCP registration wins by load order and the SDK fails closed for that name", async () => {
		const { rt } = await cliRuntime(["mcp", "sdk"]);
		rt.bind();
		const ctx = makeCtx();
		await rt.emit("session_start", { reason: "startup" }, ctx);
		const sdkSearch = rt.sdkDef(S)!;
		expect(rt.active).toContain(S);
		const foreign = { name: S, parameters: JSON.parse(JSON.stringify(sdkSearch.parameters)), execute: vi.fn() };
		rt.api("mcp").registerTool(foreign);
		expect(rt.registry().get(S)).toBe(foreign);
		await rt.emit("before_agent_start", { messageType: "user", systemPrompt: "x" }, ctx);
		expect(
			warnings().some((w) => w.includes(`'${S}' is now provided by another extension`)),
			"parameters equal by JSON but a different object are not this extension's definition: ownership is object identity",
		).toBe(true);
		const result = await sdkSearch.execute!("c1", { query: "q" }, undefined, undefined, ctx);
		expect(result.isError).toBe(true);
		expect(webCalls).toHaveLength(0);
		setWebTools("off");
		await rt.emit("model_select", { model: sdkModel }, ctx);
		expect(rt.active, "off must not remove a name this extension no longer owns").toContain(S);
		expect(rt.active).not.toContain(F);
	});

	it("cold cache, SDK first: the SDK definition stays and the later MCP registration is hidden (documented residual)", async () => {
		const { rt } = await cliRuntime(["sdk", "mcp"]);
		rt.bind();
		const ctx = makeCtx();
		await rt.emit("session_start", { reason: "startup" }, ctx);
		const sdkSearch = rt.sdkDef(S)!;
		rt.api("mcp").registerTool({ name: S, parameters: searchLikeParameters() });
		expect(rt.registry().get(S)).toBe(sdkSearch);
		await rt.emit("before_agent_start", { messageType: "user", systemPrompt: "x" }, ctx);
		expect(warnings().some((w) => w.includes("is now provided by another extension"))).toBe(false);
		const result = await sdkSearch.execute!("c1", { query: "q" }, undefined, undefined, ctx);
		expect(result.isError).toBeUndefined();
		expect(webCalls).toHaveLength(1);
	});

	it("allow-excluded (--tools read) and deny-excluded names are neither presented nor run", async () => {
		for (const filter of ["allow", "deny"] as const) {
			const { rt } = await cliRuntime(["sdk"]);
			if (filter === "allow") rt.allowed = new Set(["read"]);
			else rt.excluded = new Set([S, F]);
			rt.bind();
			const ctx = makeCtx();
			await rt.emit("session_start", { reason: "startup" }, ctx);
			await rt.emit("before_agent_start", { messageType: "user", systemPrompt: "x" }, ctx);
			expect(rt.active).not.toContain(S);
			expect(rt.active).not.toContain(F);
			const result = await rt.sdkDef(S)!.execute!("c1", { query: "q" }, undefined, undefined, ctx);
			expect(result.isError).toBe(true);
			expect(
				warnings().some((w) => w.includes("is now provided by another extension")),
				`a name excluded by the ${filter} filter is not an ownership loss`,
			).toBe(false);
		}
		expect(webCalls).toHaveLength(0);
	});

	it("--tools read,claude_web_search: an unrelated post-bind registration re-activates an off Web tool and before_agent_start removes it again", async () => {
		setWebTools("off");
		const { rt } = await cliRuntime(["sdk", "other"]);
		rt.allowed = new Set(["read", S]);
		rt.bind();
		const ctx = makeCtx();
		await rt.emit("session_start", { reason: "startup" }, ctx);
		expect(rt.active).toEqual(["read"]);
		rt.api("other").registerTool({ name: "unrelated", parameters: {} });
		expect(rt.active, "control: the refresh re-activates the off Web tool").toContain(S);
		await rt.emit("before_agent_start", { messageType: "user", systemPrompt: "x" }, ctx);
		expect(rt.active).toEqual(["read"]);
		expect(
			warnings().some((w) => w.includes("is now provided by another extension")),
			"claude_web_fetch is missing from the registry because --tools filtered it, not because another extension took it",
		).toBe(false);
	});

	it("a Web tool removed by someone else under an SDK model is not restored by a later model switch", async () => {
		const { rt } = await cliRuntime(["sdk"]);
		rt.bind();
		const ctx = makeCtx();
		await rt.emit("session_start", { reason: "startup" }, ctx);
		expect(rt.active).toEqual(["read", "bash", S, F]);
		rt.api("user").setActiveTools(["read", "bash", F]);
		await rt.emit("model_select", { model: otherModel }, { ...ctx, model: otherModel });
		expect(rt.active).toEqual(["read", "bash"]);
		await rt.emit("model_select", { model: sdkOpus }, { ...ctx, model: sdkOpus });
		expect(rt.active).toEqual(["read", "bash", F]);
		ctx.setSessionId("s2");
		await rt.emit("before_agent_start", { messageType: "user", systemPrompt: "x" }, { ...ctx, model: sdkOpus });
		expect(rt.active, "another logical session on the same manager does not inherit the suppression").toEqual(["read", "bash", F, S]);
	});

	it("does not re-remove a suppressed name that is active again", async () => {
		const { rt } = await cliRuntime(["sdk"]);
		rt.bind();
		const ctx = makeCtx();
		await rt.emit("session_start", { reason: "startup" }, ctx);
		rt.api("user").setActiveTools(["read", "bash", F]);
		await rt.emit("before_agent_start", { messageType: "user", systemPrompt: "x" }, ctx);
		rt.api("user").setActiveTools(["read", "bash", F, S]);
		await rt.emit("model_select", { model: otherModel }, { ...ctx, model: otherModel });
		expect(rt.active).toEqual(["read", "bash", S]);
	});

	it("tolerates a host without tool registration (as in verify's fake pi): no throw, provider handlers intact", async () => {
		const index = await loadIndex();
		const handlers = new Map<string, Handler[]>();
		index.default({ on: (e: string, h: Handler) => handlers.set(e, [...(handlers.get(e) ?? []), h]), registerProvider: () => {} } as never);
		for (const h of handlers.get("session_start") ?? []) await h({ reason: "startup" }, makeCtx());
		for (const h of handlers.get("before_agent_start") ?? []) await h({ messageType: "user", systemPrompt: "x" }, makeCtx());
		expect(warnings().some((w) => w.includes("does not expose tool registration"))).toBe(true);
	});

	it("reads the executing session's project settings for the inner query only when that project is trusted", async () => {
		const block = { settingSources: ["project"], strictMcpConfig: false };
		const projectConfigDir = path.join(cwd, ".pi", "extensions", "claude-agent-sdk");
		mkdirSync(projectConfigDir, { recursive: true });
		writeFileSync(path.join(projectConfigDir, "config.json"), JSON.stringify(block));
		const { rt } = await cliRuntime(["sdk"]);
		rt.bind();
		const manager = { getSessionId: () => "s1" };
		const trustedCtx = makeCtx({ model: sdkOpus, trusted: true, manager });
		await rt.emit("session_start", { reason: "startup" }, trustedCtx);
		await rt.sdkDef(S)!.execute!("c1", { query: "pi news" }, undefined, undefined, trustedCtx);
		await rt.sdkDef(S)!.execute!("c2", { query: "pi news" }, undefined, undefined, makeCtx({ model: sdkOpus, trusted: false, manager }));
		expect(webCalls).toHaveLength(2);
		expect(webCalls[0].options.settingSources).toEqual(["project"]);
		expect(webCalls[0].options.extraArgs).toBeUndefined();
		expect(webCalls[1].options.settingSources).toEqual([]);
		expect(webCalls[1].options.extraArgs).toEqual({ "strict-mcp-config": null });
	});

	it("runs the inner query with the session's model and only the built-in tool, and returns the structured result", async () => {
		const { rt } = await cliRuntime(["sdk"]);
		rt.bind();
		const ctx = makeCtx({ model: sdkOpus });
		await rt.emit("session_start", { reason: "startup" }, ctx);
		const result = await rt.sdkDef(S)!.execute!("c1", { query: "pi news", allowed_domains: ["example.com"] }, undefined, undefined, ctx);
		expect(result.isError).toBeUndefined();
		expect(result.content[0].text).toContain("Hit — https://example.com/hit");
		expect(result.details).toMatchObject({ kind: "search", model: "claude-opus-5-5", toolUseId: "u1", terminal: "error_during_execution" });
		expect(webCalls).toHaveLength(1);
		const { options } = webCalls[0];
		expect(options.model).toBe("claude-opus-5-5");
		expect(options.tools).toEqual(["WebSearch"]);
		expect(options.allowedTools).toEqual(["WebSearch"]);
		expect(options.includePartialMessages).toBe(false);
		expect(options).not.toHaveProperty("mcpServers");
		expect(options.persistSession).toBe(false);
		expect(options.title).toBe("s1");
		expect(options.cwd).toBe(cwd);
		expect(options.settingSources).toEqual([]);
		expect(options.permissionMode).toBe("dontAsk");
		expect(options.thinking).toEqual({ type: "disabled" });
	});
});

describe("entry routes", () => {
	it("the named entry has no CLI route: no registration and no Web tool without a prepare", async () => {
		const index = await loadIndex();
		const rt = new FakeRuntime();
		index.createPiClaudeAgentExtension()(rt.api("sdk") as never);
		rt.bind();
		await rt.emit("session_start", { reason: "startup" }, makeCtx());
		await rt.emit("before_agent_start", { messageType: "user", systemPrompt: "x" }, makeCtx());
		expect(rt.registerToolCalls).toEqual([]);
		expect(rt.active).toEqual(["read", "bash"]);
		expect(rt.busHandlers.size).toBe(0);
	});

	it("the default entry receives the prepare on pi.events, and a manager with a record is managed (no CLI registration)", async () => {
		const index = await loadIndex();
		const rt = new FakeRuntime();
		index.default(rt.api("sdk") as never);
		const manager = { getSessionId: () => "child-1" };
		let reply: WebToolsPrepareReply | undefined;
		rt.api("consumer").events.emit(WEB_TOOLS_PREPARE_CHANNEL, prepareRequest(manager, { role: "child", reply: (r) => (reply = r) }));
		expect(reply?.ok).toBe(true);
		expect(reply?.definitions.map((d) => d.name)).toEqual([S, F]);
		rt.bind();
		await rt.emit("session_start", { reason: "startup" }, makeCtx({ manager }));
		expect(rt.registerToolCalls).toEqual([]);
	});

	it("the named entry receives the prepare through the consumer handle", async () => {
		const index = await loadIndex();
		let receiver: ((request: WebToolsPrepareRequest) => void) | undefined;
		const rt = new FakeRuntime();
		index.createPiClaudeAgentExtension({ webToolsPrepareHandle: { bind: (r) => (receiver = r) } })(rt.api("sdk") as never);
		expect(receiver).toBeTypeOf("function");
		let reply: WebToolsPrepareReply | undefined;
		receiver!(prepareRequest({}, { reply: (r) => (reply = r) }));
		expect(reply?.ok).toBe(true);
		expect(rt.busHandlers.size).toBe(0);
	});

	it("the named entry with receivePrepareOnEvents receives a child prepare on pi.events and still registers nothing", async () => {
		const index = await loadIndex();
		const rt = new FakeRuntime();
		index.createPiClaudeAgentExtension({ receivePrepareOnEvents: true })(rt.api("sdk") as never);
		const manager = { getSessionId: () => "child-1" };
		let reply: WebToolsPrepareReply | undefined;
		rt.api("consumer").events.emit(WEB_TOOLS_PREPARE_CHANNEL, prepareRequest(manager, { role: "child", reply: (r) => (reply = r) }));
		expect(reply?.ok).toBe(true);
		expect(reply?.definitions.map((d) => d.name)).toEqual([S, F]);
		rt.bind();
		await rt.emit("session_start", { reason: "startup" }, makeCtx());
		expect(rt.registerToolCalls).toEqual([]);
	});

	it("a child factory built with receivePrepareOnEvents does not take over the main factory's handle", async () => {
		const index = await loadIndex();
		const receivers: Array<(request: WebToolsPrepareRequest) => void> = [];
		const handle = { bind: (r: (request: WebToolsPrepareRequest) => void) => receivers.push(r) };
		const main = new FakeRuntime();
		index.createPiClaudeAgentExtension({ webToolsPrepareHandle: handle })(main.api("sdk") as never);
		const child = new FakeRuntime();
		index.createPiClaudeAgentExtension({ receivePrepareOnEvents: true })(child.api("sdk") as never);
		expect(receivers).toHaveLength(1);
		expect(main.busHandlers.size).toBe(0);
		expect(child.busHandlers.get(WEB_TOOLS_PREPARE_CHANNEL)).toHaveLength(1);
		let mainReply: WebToolsPrepareReply | undefined;
		receivers[0]!(prepareRequest({}, { reply: (r) => (mainReply = r) }));
		let childReply: WebToolsPrepareReply | undefined;
		child.api("consumer").events.emit(WEB_TOOLS_PREPARE_CHANNEL, prepareRequest({}, { role: "child", reply: (r) => (childReply = r) }));
		expect(mainReply?.ok).toBe(true);
		expect(childReply?.ok).toBe(true);
		expect(childReply?.nonce).not.toBe(mainReply?.nonce);
	});
});

function prepareRequest(manager: object, over: Partial<WebToolsPrepareRequest> = {}): WebToolsPrepareRequest {
	return {
		version: WEB_TOOLS_PROTOCOL_VERSION,
		servicesToken: "svc-1",
		requestToken: `req-${Math.random()}`,
		sessionManager: manager,
		role: "parent",
		cwd,
		projectTrusted: true,
		collisionNames: [],
		readCandidateNames: () => [],
		reply: () => {},
		...over,
	};
}

function fakeSession(defs: Def[], opts: { active?: string[]; id?: string; model?: Model<any> } = {}) {
	const byName = new Map(defs.map((d) => [d.name, d]));
	const state = { active: opts.active ?? ["read"], model: opts.model ?? sdkModel, id: opts.id ?? "sid", sets: 0 };
	const target: WebToolsAttachTarget = {
		getAllTools: () => [...byName.values()].map((d) => ({ name: d.name, description: "", parameters: d.parameters as any, exposure: "direct", sourceInfo: {} as any })),
		getToolDefinition: (name) => byName.get(name) as any,
		getActiveToolNames: () => [...state.active],
		setActiveToolsByName: (names) => {
			state.sets++;
			state.active = names.filter((n) => n === "read" || byName.has(n));
		},
		getSessionId: () => state.id,
		getModel: () => state.model,
	};
	return { target, state, byName };
}

function controller(over: Partial<WebToolsControllerDeps> = {}) {
	const runs: Array<{ input: unknown; signal: AbortSignal; model: Model<any> }> = [];
	const warns: string[] = [];
	let mode: WebToolsMode = "auto";
	const deps: WebToolsControllerDeps = {
		providerId: PROVIDER,
		readMode: () => mode,
		runQuery: async (input, run) => {
			runs.push({ input, signal: run.signal, model: run.model });
			return { ok: true, kind: input.kind, model: run.model.id, toolUseId: "u1", output: input.kind === "search" ? { query: "q", results: [] } : { code: 200, bytes: 1, result: "r" }, usage: { status: "unavailable" }, warnings: [] } as WebQueryOutcome;
		},
		warn: (m) => warns.push(m),
		cleanupWaitMs: 20,
		...over,
	};
	const c = new WebToolsController(deps, "named");
	return { c, runs, warns, setMode: (m: WebToolsMode) => (mode = m) };
}

function prepare(c: WebToolsController, manager: object, over: Partial<WebToolsPrepareRequest> = {}): WebToolsPrepareReply {
	let reply: WebToolsPrepareReply | undefined;
	c.receivePrepare(prepareRequest(manager, { ...over, reply: (r) => (reply = r) }));
	expect(reply).toBeDefined();
	return reply!;
}

const fakePiNoop = { getAllTools: () => [], getActiveTools: () => [], setActiveTools: vi.fn(), registerTool: vi.fn() } as any;

describe("managed prepare / attach / gate / release", () => {
	it("echoes the tokens with the factory nonce and refuses a wrong version or a missing reader", () => {
		const { c } = controller();
		const ok = prepare(c, {}, { requestToken: "r1", servicesToken: "s1" });
		expect(ok).toMatchObject({ version: WEB_TOOLS_PROTOCOL_VERSION, requestToken: "r1", servicesToken: "s1", nonce: c.nonce, ok: true });
		expect(prepare(c, {}, { version: 99 })).toMatchObject({ ok: false, definitions: [] });
		expect(prepare(c, {}, { readCandidateNames: undefined as any })).toMatchObject({ ok: false, definitions: [] });
		expect(new WebToolsController({} as any, "named").nonce).not.toBe(c.nonce);
	});

	it("delivers no definition for a colliding name (customTools or extension candidate) and one each otherwise", () => {
		const { c, warns } = controller();
		expect(prepare(c, {}, { collisionNames: [S] }).definitions.map((d) => d.name)).toEqual([F]);
		expect(prepare(c, {}, { readCandidateNames: () => [F] }).definitions.map((d) => d.name)).toEqual([S]);
		const a = prepare(c, {}).definitions;
		const b = prepare(c, {}).definitions;
		expect(a.map((d) => d.name)).toEqual([S, F]);
		expect(a[0]).not.toBe(b[0]);
		expect(a[0].parameters).not.toBe(b[0].parameters);
		expect(a.every((d) => d.defaultActive === false && d.executionMode === "sequential" && d.promptSnippet === undefined)).toBe(true);
		expect(warns.filter((w) => w.includes("already exists"))).toHaveLength(2);
	});

	it("a same-name tool that appears between prepare and attach asks for a new prepare on the same manager", () => {
		const { c } = controller();
		const manager = {};
		const candidates = new Set<string>();
		const first = prepare(c, manager, { readCandidateNames: () => candidates });
		candidates.add(S);
		const s1 = fakeSession(first.definitions as Def[]);
		expect(first.attach!(s1.target)).toMatchObject({ ok: false, retry: true, collisions: [S] });
		const second = prepare(c, manager, { readCandidateNames: () => candidates });
		expect(second.definitions.map((d) => d.name)).toEqual([F]);
		const s2 = fakeSession(second.definitions as Def[]);
		expect(second.attach!(s2.target)).toMatchObject({ ok: true, owned: [F] });
		expect(first.attach!(s1.target)).toMatchObject({ ok: false, retry: false });
	});

	it("does not own a name whose session definition is not the delivered object", () => {
		const { c, warns } = controller();
		const reply = prepare(c, {});
		const copy = reply.definitions.map((d) => ({ ...d }));
		const session = fakeSession(copy as Def[]);
		expect(reply.attach!(session.target)).toMatchObject({ ok: true, owned: [] });
		reply.gate!();
		expect(session.state.active).toEqual(["read"]);
		expect(warns.some((w) => w.includes("not the delivered definition"))).toBe(true);
	});

	it("child gate only removes: nothing is added, an off/other-provider Web is removed and not re-added", async () => {
		const { c, setMode } = controller();
		const manager = { getSessionId: () => "sid" };
		const reply = prepare(c, manager, { role: "child" });
		const session = fakeSession(reply.definitions as Def[], { active: ["read", F] });
		reply.attach!(session.target);
		reply.gate!();
		expect(session.state.active).toEqual(["read", F]);
		setMode("off");
		c.onGateEvent(fakePiNoop, { ...makeCtx({ manager }) } as any);
		expect(session.state.active).toEqual(["read"]);
		setMode("auto");
		c.onGateEvent(fakePiNoop, { ...makeCtx({ manager }) } as any);
		expect(session.state.active).toEqual(["read"]);
	});

	it("parent gate goes through the attached session only (A/B sentinel: the shared runtime pointing at B is never used)", () => {
		const { c } = controller();
		const managerA = { getSessionId: () => "sid" };
		const managerB = { getSessionId: () => "sid" };
		const replyA = prepare(c, managerA);
		const replyB = prepare(c, managerB);
		const a = fakeSession(replyA.definitions as Def[]);
		const b = fakeSession(replyB.definitions as Def[]);
		replyA.attach!(a.target);
		replyB.attach!(b.target);
		const sharedPiBoundToB = { getAllTools: vi.fn(() => []), getActiveTools: vi.fn(() => b.state.active), setActiveTools: vi.fn(), registerTool: vi.fn() } as any;
		c.onGateEvent(sharedPiBoundToB, makeCtx({ manager: managerA }) as any);
		expect(a.state.active).toEqual(["read", S, F]);
		expect(b.state.active).toEqual(["read"]);
		expect(sharedPiBoundToB.setActiveTools).not.toHaveBeenCalled();
		expect(sharedPiBoundToB.getActiveTools).not.toHaveBeenCalled();
		c.onSessionStart(sharedPiBoundToB, makeCtx({ manager: managerB }) as any);
		expect(b.state.active).toEqual(["read", S, F]);
		expect(sharedPiBoundToB.registerTool).not.toHaveBeenCalled();
	});

	it("a new logical session on the same manager does not inherit the previous session's suppression", () => {
		const { c } = controller();
		let sessionId = "sid-1";
		const manager = { getSessionId: () => sessionId };
		const reply = prepare(c, manager);
		const session = fakeSession(reply.definitions as Def[], { id: "sid-1" });
		reply.attach!(session.target);
		reply.gate!();
		expect(session.state.active).toEqual(["read", S, F]);
		session.target.setActiveToolsByName(["read", F]);
		c.onGateEvent(fakePiNoop, makeCtx({ manager }) as any);
		expect(session.state.active).toEqual(["read", F]);
		sessionId = "sid-2";
		c.onGateEvent(fakePiNoop, makeCtx({ manager }) as any);
		expect(session.state.active).toEqual(["read", F, S]);
	});

	it("warns once about a same-name extension tool registered after attach, keeps the SDK tool and does not abort", async () => {
		const { c, warns, runs } = controller();
		const manager = { getSessionId: () => "sid" };
		const candidates = new Set<string>();
		const reply = prepare(c, manager, { readCandidateNames: () => candidates });
		const session = fakeSession(reply.definitions as Def[]);
		reply.attach!(session.target);
		reply.gate!();
		candidates.add(S);
		c.onGateEvent(fakePiNoop, makeCtx({ manager }) as any);
		c.onGateEvent(fakePiNoop, makeCtx({ manager }) as any);
		expect(warns.filter((w) => w.includes(`registered '${S}' after`))).toHaveLength(1);
		expect(session.state.active).toEqual(["read", S, F]);
		const result = await (session.byName.get(S) as any).execute("c1", { query: "q" }, undefined, undefined, makeCtx({ manager }));
		expect(result.isError).toBeUndefined();
		expect(runs).toHaveLength(1);
	});

	it("release aborts a running inner query, waits for it, and later calls are refused", async () => {
		let finish!: () => void;
		const { c } = controller({
			runQuery: (input, run) =>
				new Promise<WebQueryOutcome>((resolve) => {
					finish = () => resolve({ ok: false, kind: input.kind, model: run.model.id, reason: "aborted", message: "aborted", usage: { status: "unavailable" }, warnings: [] });
					run.signal.addEventListener("abort", () => setTimeout(finish, 5));
				}),
		});
		const manager = { getSessionId: () => "sid" };
		const reply = prepare(c, manager, { role: "child" });
		const session = fakeSession(reply.definitions as Def[], { active: ["read", S] });
		reply.attach!(session.target);
		const running = (session.byName.get(S) as any).execute("c1", { query: "q" }, undefined, undefined, makeCtx({ manager }));
		await new Promise((r) => setTimeout(r, 5));
		await reply.release!();
		const result = await running;
		expect(result.isError).toBe(true);
		expect(result.details.failure).toBe("aborted");
		expect(c.hasRecord(manager)).toBe(false);
		const after = await (session.byName.get(S) as any).execute("c2", { query: "q" }, undefined, undefined, makeCtx({ manager }));
		expect(after.isError).toBe(true);
	});

	it("execute guard: other provider, off, not attached, and an old generation's definition are refused without a query", async () => {
		const { c, runs, setMode } = controller();
		const manager = { getSessionId: () => "sid" };
		const old = prepare(c, manager);
		const fresh = prepare(c, manager);
		const session = fakeSession(fresh.definitions as Def[]);
		const notAttached = await (fresh.definitions[0] as any).execute("c", { query: "q" }, undefined, undefined, makeCtx({ manager }));
		expect(notAttached.isError).toBe(true);
		fresh.attach!(session.target);
		const oldGen = await (old.definitions[0] as any).execute("c", { query: "q" }, undefined, undefined, makeCtx({ manager }));
		expect(oldGen.isError).toBe(true);
		const other = await (fresh.definitions[0] as any).execute("c", { query: "q" }, undefined, undefined, makeCtx({ manager, model: otherModel }));
		expect(other.isError).toBe(true);
		setMode("off");
		const off = await (fresh.definitions[0] as any).execute("c", { query: "q" }, undefined, undefined, makeCtx({ manager }));
		expect(off.isError).toBe(true);
		expect(JSON.stringify(off.content)).toContain("webTools = off in extensions/claude-agent-sdk/config.json");
		expect(runs).toHaveLength(0);
	});
});

describe("confirm (webTools = confirm)", () => {
	async function attached(confirm: (...a: any[]) => Promise<boolean>, ctxOver: Parameters<typeof makeCtx>[0] = {}) {
		const env = controller();
		env.setMode("confirm");
		const manager = { getSessionId: () => "sid" };
		const reply = prepare(env.c, manager);
		const session = fakeSession(reply.definitions as Def[]);
		reply.attach!(session.target);
		const ctx = makeCtx({ manager, confirm, ...ctxOver });
		return { ...env, session, ctx };
	}

	it("fetch starts one query after approval and none after refusal; search is not confirmed", async () => {
		const confirm = vi.fn(async () => true);
		const yes = await attached(confirm);
		expect((await (yes.session.byName.get(F) as any).execute("c", { url: "https://e.com", prompt: "p" }, undefined, undefined, yes.ctx)).isError).toBeUndefined();
		expect(yes.runs).toHaveLength(1);
		expect(confirm).toHaveBeenCalledTimes(1);
		expect(String((confirm.mock.calls[0] as any[])[1])).toContain("https://e.com");
		await (yes.session.byName.get(S) as any).execute("c", { query: "q" }, undefined, undefined, yes.ctx);
		expect(confirm).toHaveBeenCalledTimes(1);
		expect(yes.runs).toHaveLength(2);

		const no = await attached(async () => false);
		const refused = await (no.session.byName.get(F) as any).execute("c", { url: "https://e.com", prompt: "p" }, undefined, undefined, no.ctx);
		expect(refused).toMatchObject({ isError: true, details: { refused: "declined" } });
		expect(no.runs).toHaveLength(0);
	});

	it("refuses without UI, on abort during the dialog, and when the model changed while waiting", async () => {
		const noUi = await attached(async () => true, { hasUI: false });
		expect(await (noUi.session.byName.get(F) as any).execute("c", { url: "u", prompt: "p" }, undefined, undefined, noUi.ctx)).toMatchObject({ details: { refused: "no-ui" } });
		expect(noUi.runs).toHaveLength(0);

		const abort = new AbortController();
		const aborting = await attached(async () => {
			abort.abort();
			return true;
		});
		expect(await (aborting.session.byName.get(F) as any).execute("c", { url: "u", prompt: "p" }, abort.signal, undefined, aborting.ctx)).toMatchObject({ details: { refused: "aborted" } });
		expect(aborting.runs).toHaveLength(0);

		let ctxRef: any;
		const switching = await attached(async () => {
			ctxRef.model = sdkOpus;
			return true;
		});
		ctxRef = switching.ctx;
		expect(await (switching.session.byName.get(F) as any).execute("c", { url: "u", prompt: "p" }, undefined, undefined, switching.ctx)).toMatchObject({ details: { refused: "model-changed" } });
		expect(switching.runs).toHaveLength(0);
	});

	it("passes the tool signal to the dialog", async () => {
		const confirm = vi.fn(async () => true);
		const env = await attached(confirm);
		const signal = new AbortController().signal;
		await (env.session.byName.get(F) as any).execute("c", { url: "u", prompt: "p" }, signal, undefined, env.ctx);
		expect((confirm.mock.calls[0] as any[])[2]).toEqual({ signal });
	});
});

describe("CLI confirm through the default export", () => {
	it("confirm false starts no inner query, confirm true starts one", async () => {
		setWebTools("confirm");
		for (const answer of [false, true]) {
			webCalls = [];
			const { rt } = await cliRuntime(["sdk"]);
			rt.bind();
			const ctx = makeCtx({ confirm: async () => answer });
			await rt.emit("session_start", { reason: "startup" }, ctx);
			await rt.sdkDef(F)!.execute!("c", { url: "https://example.com/", prompt: "p" }, undefined, undefined, ctx);
			expect(webCalls).toHaveLength(answer ? 1 : 0);
		}
	});
});

