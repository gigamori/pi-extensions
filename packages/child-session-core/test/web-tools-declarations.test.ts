import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import * as provider from "../../claude-agent-sdk/web-tools.ts";
import { buildCatalog, selectExtensions } from "../src/catalog.js";
import { applyToolClamp } from "../src/clamp.js";
import { createChildRunScope } from "../src/run-control.js";
import { buildChildServicesKey, getChildServices, getChildServicesEventBus } from "../src/services.js";
import {
	buildToolClampAllowlist,
	formatUnhonoredDenyWarnings,
	formatWidenedToolWarnings,
	resolveDeclaredDenylist,
	resolveDeclaredTools,
} from "../src/tool-names.js";
import {
	applyWebToolsExtensionDeclaration,
	CLAUDE_AGENT_SDK_PACKAGE_ID,
	createChildSessionWithWebTools,
	DEFAULT_WEB_TOOLS_MODE,
	declaresWebTools,
	prepareChildWebTools,
	readWebToolsFromConfigFile,
	readWebToolsSetting,
	WEB_FETCH_TOOL_NAME,
	WEB_SEARCH_TOOL_NAME,
	WEB_TOOL_NAMES,
	WEB_TOOLS_PREPARE_CHANNEL,
	WEB_TOOLS_PROTOCOL_VERSION,
	WEB_TOOLS_SETTING_KEY,
	type WebToolsMode,
	type WebToolsPrepareReply,
	type WebToolsPrepareRequest,
	type WebToolsSettingInput,
} from "../src/web-tools.js";

const SDK = CLAUDE_AGENT_SDK_PACKAGE_ID;
const PROVIDER_ID = "pi-claude-agent-sdk";
const BUILTINS = ["read", "bash", "edit", "write", "grep", "find", "ls"];

describe("CC Web names map to the SDK tool names", () => {
	it("allowlist: WebSearch/WebFetch go to customNames as claude_web_*, case and specifier ignored", () => {
		const r = resolveDeclaredTools(["Read", "WebSearch", "webfetch", "WebFetch(domain:example.com)"]);
		expect(r.tools).toEqual(["read"]);
		expect(r.customNames).toEqual([WEB_SEARCH_TOOL_NAME, WEB_FETCH_TOOL_NAME]);
		expect(r.widened.map((w) => w.raw)).toEqual(["WebFetch(domain:example.com)"]);
	});

	it("the clamp resolves them against a registry holding the SDK tools, and drops them without", () => {
		const { allowedTools } = buildToolClampAllowlist(["WebSearch", "read"]);
		const withWeb = { getAllTools: () => [...BUILTINS, WEB_SEARCH_TOOL_NAME].map((name) => ({ name })), setActiveToolsByName: vi.fn() };
		expect(applyToolClamp(withWeb, { allowedTools, inheritAll: true, warn: () => {} })?.sort()).toEqual([WEB_SEARCH_TOOL_NAME, "read"].sort());
		const warns: string[] = [];
		const without = { getAllTools: () => BUILTINS.map((name) => ({ name })), setActiveToolsByName: vi.fn() };
		expect(applyToolClamp(without, { allowedTools, inheritAll: true, warn: (m) => warns.push(m) })).toEqual(["read"]);
		expect(warns).toEqual([`unresolved tool names: ${WEB_SEARCH_TOOL_NAME} — ignored`]);
	});

	it("denylist: a bare CC Web name denies the SDK tool; a specifier entry is reported, not applied", () => {
		expect(resolveDeclaredDenylist(["WebSearch", "WEBFETCH"]).disallowedTools).toEqual([WEB_SEARCH_TOOL_NAME, WEB_FETCH_TOOL_NAME]);
		const spec = resolveDeclaredDenylist(["WebFetch(domain:x)"]);
		expect(spec.disallowedTools).toEqual([]);
		expect(formatUnhonoredDenyWarnings(spec.unhonoredSpecifiers, [WEB_FETCH_TOOL_NAME])).toEqual([
			`denial NOT applied: 'WebFetch(domain:x)' — pi cannot restrict tool arguments; to deny the whole tool, use '${WEB_FETCH_TOOL_NAME}'`,
		]);
		const registry = { getAllTools: () => [...BUILTINS, WEB_SEARCH_TOOL_NAME].map((name) => ({ name })), setActiveToolsByName: vi.fn() };
		const active = applyToolClamp(registry, { disallowedTools: resolveDeclaredDenylist(["WebSearch"]).disallowedTools, inheritAll: true, warn: () => {} });
		expect(active).not.toContain(WEB_SEARCH_TOOL_NAME);
	});

	it("widened warning names the SDK tool the child actually holds", () => {
		const r = resolveDeclaredTools(["WebFetch(domain:example.com)"]);
		expect(formatWidenedToolWarnings(r.widened, [WEB_FETCH_TOOL_NAME])).toEqual([
			`permission WIDENED: 'WebFetch(domain:example.com)' granted as '${WEB_FETCH_TOOL_NAME}' — pi has no argument-level tool restriction, so the specifier could not be honoured`,
		]);
		expect(formatWidenedToolWarnings(r.widened, ["read"])).toEqual([]);
	});
});

type Case = { name: string; global: unknown; project: unknown; projectTrusted: boolean; expected: WebToolsMode };
const fixture = JSON.parse(
	readFileSync(path.join(__dirname, "..", "..", "claude-agent-sdk", "test", "fixtures", "web-tools-settings-cases.json"), "utf-8"),
) as { cases: Case[] };

function writeSettings(file: string, value: unknown): void {
	if (value === null || value === undefined) return;
	mkdirSync(path.dirname(file), { recursive: true });
	writeFileSync(file, typeof value === "string" && value.startsWith("__raw__:") ? value.slice("__raw__:".length) : JSON.stringify(value));
}

function globalConfigFile(agentDir: string): string {
	return path.join(agentDir, "extensions", "claude-agent-sdk", "config.json");
}

function projectConfigFile(cwd: string): string {
	return path.join(cwd, ".pi", "extensions", "claude-agent-sdk", "config.json");
}

function makeRoot(): { agentDir: string; cwd: string } {
	const root = mkdtempSync(path.join(tmpdir(), "pi-child-web-settings-"));
	const agentDir = path.join(root, "agent");
	const cwd = path.join(root, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	return { agentDir, cwd };
}

function setUpCase(c: Pick<Case, "global" | "project" | "projectTrusted">): WebToolsSettingInput {
	const { agentDir, cwd } = makeRoot();
	writeSettings(globalConfigFile(agentDir), c.global);
	writeSettings(projectConfigFile(cwd), c.project);
	return { cwd, projectTrusted: c.projectTrusted, agentDir, configDirName: ".pi" };
}

describe("the child's contract copies equal the provider's values", () => {
	it("package id, tool names, setting key, default, protocol version and channel", () => {
		expect(CLAUDE_AGENT_SDK_PACKAGE_ID).toBe(provider.SDK_PACKAGE_ID);
		expect(WEB_SEARCH_TOOL_NAME).toBe(provider.WEB_SEARCH_TOOL_NAME);
		expect(WEB_FETCH_TOOL_NAME).toBe(provider.WEB_FETCH_TOOL_NAME);
		expect([...WEB_TOOL_NAMES]).toEqual([...provider.WEB_TOOL_NAMES]);
		expect(WEB_TOOLS_SETTING_KEY).toBe(provider.WEB_TOOLS_SETTING_KEY);
		expect(DEFAULT_WEB_TOOLS_MODE).toBe(provider.DEFAULT_WEB_TOOLS_MODE);
		expect(WEB_TOOLS_PROTOCOL_VERSION).toBe(provider.WEB_TOOLS_PROTOCOL_VERSION);
		expect(WEB_TOOLS_PREPARE_CHANNEL).toBe(provider.WEB_TOOLS_PREPARE_CHANNEL);
	});

	it("the package id is the provider package.json name", () => {
		const pkg = JSON.parse(readFileSync(path.join(__dirname, "..", "..", "claude-agent-sdk", "package.json"), "utf-8"));
		expect(pkg.name).toBe(CLAUDE_AGENT_SDK_PACKAGE_ID);
	});

	it("the child reader gives the provider reader's value, which is the expected one, for every shared case", () => {
		expect(fixture.cases.length).toBeGreaterThanOrEqual(11);
		const rows = fixture.cases.map((c) => {
			const input = setUpCase(c);
			return { name: c.name, child: readWebToolsSetting(input), provider: provider.readWebToolsSetting(input), expected: c.expected };
		});
		expect(rows.filter((r) => r.child !== r.provider || r.child !== r.expected)).toEqual([]);
	});

	it("reads each child's own cwd (two trusted projects, different values)", () => {
		const root = mkdtempSync(path.join(tmpdir(), "pi-child-web-cwd-"));
		const agentDir = path.join(root, "agent");
		writeSettings(globalConfigFile(agentDir), { webTools: "auto" });
		const a = path.join(root, "a");
		const b = path.join(root, "b");
		writeSettings(projectConfigFile(a), { webTools: "confirm" });
		writeSettings(projectConfigFile(b), { webTools: "off" });
		expect(readWebToolsSetting({ cwd: a, projectTrusted: true, agentDir, configDirName: ".pi" })).toBe("confirm");
		expect(readWebToolsSetting({ cwd: b, projectTrusted: true, agentDir, configDirName: ".pi" })).toBe("off");
	});
});

describe("the child's webTools reader reads the provider's config.json", () => {
	it("takes webTools from the top level of a config file", () => {
		const { agentDir } = makeRoot();
		const file = globalConfigFile(agentDir);
		writeSettings(file, { webTools: "confirm", residentSession: "on" });
		expect(readWebToolsFromConfigFile(file)).toBe("confirm");
	});

	it.each([
		["a missing file", undefined],
		["a file without the key", { residentSession: "on" }],
		["an invalid value", { webTools: "OFF" }],
		["malformed JSON", "__raw__:{not json"],
		["null at the top level", "__raw__:null"],
		["the value nested in a provider block", { claudeAgentSdkProvider: { webTools: "off" } }],
	])("gives no value for %s", (_label, content) => {
		const { agentDir } = makeRoot();
		const file = globalConfigFile(agentDir);
		writeSettings(file, content);
		expect(readWebToolsFromConfigFile(file)).toBeUndefined();
	});

	it("lets a trusted project replace the global value, and ignores the project when untrusted", () => {
		const { agentDir, cwd } = makeRoot();
		writeSettings(globalConfigFile(agentDir), { webTools: "confirm" });
		writeSettings(projectConfigFile(cwd), { webTools: "off" });
		const input = { cwd, agentDir, configDirName: ".pi" };
		expect(readWebToolsSetting({ ...input, projectTrusted: true })).toBe("off");
		expect(readWebToolsSetting({ ...input, projectTrusted: false })).toBe("confirm");
	});

	it("does not use a value in settings.json, global or project, and uses the same value in config.json", () => {
		const { agentDir, cwd } = makeRoot();
		writeSettings(path.join(agentDir, "settings.json"), { claudeAgentSdkProvider: { webTools: "off" } });
		writeSettings(path.join(cwd, ".pi", "settings.json"), { claudeAgentSdkProvider: { webTools: "confirm" } });
		const input = { cwd, projectTrusted: true, agentDir, configDirName: ".pi" };
		expect(readWebToolsSetting(input)).toBe("auto");
		writeSettings(globalConfigFile(agentDir), { webTools: "off" });
		expect(readWebToolsSetting(input)).toBe("off");
		writeSettings(projectConfigFile(cwd), { webTools: "confirm" });
		expect(readWebToolsSetting(input)).toBe("confirm");
	});
});

describe("implicit SDK declaration", () => {
	const auto = () => "auto" as WebToolsMode;

	it("a concrete list gains the SDK id once", () => {
		expect(applyWebToolsExtensionDeclaration(["@x/other"], { tools: ["WebSearch"], defaultAll: false, readMode: auto })).toEqual({ extensions: ["@x/other", SDK], implicit: true });
		expect(applyWebToolsExtensionDeclaration(["@x/other", SDK], { tools: ["WebSearch"], defaultAll: false, readMode: auto }).extensions).toEqual(["@x/other", SDK]);
	});

	it("an explicit [] gains the SDK id (the Web declaration is the reason)", () => {
		expect(applyWebToolsExtensionDeclaration([], { tools: ["WebFetch"], defaultAll: false, readMode: () => "confirm" }).extensions).toEqual([SDK]);
	});

	it("undefined × defaultAll false → [SDK id]; undefined × defaultAll true → unchanged", () => {
		expect(applyWebToolsExtensionDeclaration(undefined, { tools: ["WebSearch"], defaultAll: false, readMode: auto }).extensions).toEqual([SDK]);
		const readMode = vi.fn(auto);
		expect(applyWebToolsExtensionDeclaration(undefined, { tools: ["WebSearch"], defaultAll: true, readMode })).toEqual({ extensions: undefined, implicit: false });
		expect(readMode).not.toHaveBeenCalled();
	});

	it("no Web name in the allowlist, an omitted allowlist, or off: unchanged", () => {
		const readMode = vi.fn(auto);
		expect(applyWebToolsExtensionDeclaration(undefined, { tools: undefined, defaultAll: false, readMode }).extensions).toBeUndefined();
		expect(applyWebToolsExtensionDeclaration([], { tools: ["read", "claude_web_search"], defaultAll: false, readMode }).extensions).toEqual([]);
		expect(readMode).not.toHaveBeenCalled();
		expect(applyWebToolsExtensionDeclaration(undefined, { tools: ["WebSearch"], defaultAll: false, readMode: () => "off" }).extensions).toBeUndefined();
		expect(applyWebToolsExtensionDeclaration(["@x/other"], { tools: ["WebSearch"], defaultAll: false, readMode: () => "off" }).extensions).toEqual(["@x/other"]);
	});

	it("a specifier form counts; the denylist is never passed in", () => {
		expect(declaresWebTools(["WebFetch(domain:example.com)"])).toBe(true);
		expect(declaresWebTools(["Read", "Bash(git:*)"])).toBe(false);
		expect(declaresWebTools(undefined)).toBe(false);
	});

	it("feeds selectExtensions: CLI gets only the SDK, pi-studio keeps its default set, and the cache key changes", () => {
		const catalog = buildCatalog([{ id: SDK, paths: ["/sdk"] }, { id: "@x/other", paths: ["/other"] }]);
		const cli = applyWebToolsExtensionDeclaration(undefined, { tools: ["WebSearch"], defaultAll: false, readMode: auto }).extensions;
		expect(selectExtensions(catalog, cli, { defaultAll: false, warn: () => {} }).ids).toEqual([SDK]);
		const studio = applyWebToolsExtensionDeclaration(undefined, { tools: ["WebSearch"], defaultAll: true, readMode: auto }).extensions;
		expect(selectExtensions(catalog, studio, { defaultAll: true, warn: () => {} }).ids).toEqual([SDK, "@x/other"]);
		expect(buildChildServicesKey("/w", "role", [SDK])).not.toBe(buildChildServicesKey("/w", "role", []));
	});

	it("CLI inheritance (SDK declared-only): an omitted declaration keeps the default set and adds the SDK", () => {
		const catalog = buildCatalog([
			{ id: SDK, paths: ["/sdk"], declaredOnly: true },
			{ id: "@x/router", paths: ["/router"] },
			{ id: "@gigamori/pi-subagent", paths: ["/self"] },
		]);
		const opts = { tools: ["WebFetch"], defaultAll: true, catalog, excludedIds: ["@gigamori/pi-subagent"] };
		const declared = applyWebToolsExtensionDeclaration(undefined, { ...opts, readMode: auto });
		expect(declared).toEqual({ extensions: ["@x/router", SDK], implicit: true });
		expect(selectExtensions(catalog, declared.extensions, { defaultAll: true, warn: () => {} }).ids).toEqual(["@x/router", SDK]);
		expect(applyWebToolsExtensionDeclaration(undefined, { ...opts, readMode: () => "off" }).extensions).toBeUndefined();
		expect(applyWebToolsExtensionDeclaration(undefined, { ...opts, tools: ["read"], readMode: auto }).extensions).toBeUndefined();
	});

	it("a catalog without the SDK keeps the existing 'not available' warning", () => {
		const warnings: string[] = [];
		const ids = selectExtensions(buildCatalog([{ id: "@x/other" }]), [SDK], { defaultAll: false, warn: (m) => warnings.push(m) }).ids;
		expect(ids).toEqual([]);
		expect(warnings).toEqual([`declared extension '${SDK}' is not available in this environment — ignored`]);
	});
});

const ECHO_EXTENSION = path.join(__dirname, "fixtures", "web-prepare-echo-extension.js");

function replyOf(bus: { emit(channel: string, data: unknown): void }): WebToolsPrepareReply[] {
	const replies: WebToolsPrepareReply[] = [];
	bus.emit(WEB_TOOLS_PREPARE_CHANNEL, {
		version: WEB_TOOLS_PROTOCOL_VERSION,
		requestToken: "r",
		servicesToken: "s",
		reply: (reply: WebToolsPrepareReply) => replies.push(reply),
	});
	return replies;
}

describe("getChildServices event bus sidecar", () => {
	it("each new services bundle has its own bus, reaching its own extension factory call; a cache hit reuses both", async () => {
		const cache = new Map();
		const a = await getChildServices(cache, { cwd: process.cwd(), systemPrompt: "a", additionalExtensionPaths: [ECHO_EXTENSION], projectTrusted: true });
		const b = await getChildServices(cache, { cwd: process.cwd(), systemPrompt: "b", additionalExtensionPaths: [ECHO_EXTENSION], projectTrusted: true });
		const busA = getChildServicesEventBus(a);
		const busB = getChildServicesEventBus(b);
		expect(busA).toBeDefined();
		expect(busB).toBeDefined();
		expect(busA).not.toBe(busB);
		const fromA = replyOf(busA!);
		const fromB = replyOf(busB!);
		expect(fromA).toHaveLength(1);
		expect(fromB).toHaveLength(1);
		expect(fromA[0]!.nonce).not.toBe(fromB[0]!.nonce);
		const again = await getChildServices(cache, { cwd: process.cwd(), systemPrompt: "a", additionalExtensionPaths: [ECHO_EXTENSION], projectTrusted: true });
		expect(again).toBe(a);
		expect(getChildServicesEventBus(again)).toBe(busA);
		expect(replyOf(busA!)[0]!.nonce).toBe(fromA[0]!.nonce);
	});

	it("a bundle not built by getChildServices has no bus", () => {
		expect(getChildServicesEventBus({})).toBeUndefined();
	});

	it("provider double registration: the child's own registration and the host sync leave one entry, host values on top", async () => {
		const hostConfig = { baseUrl: "host-provider", apiKey: "none", api: "openai-completions", models: [] };
		const host = {
			getRegisteredProviderIds: () => [PROVIDER_ID],
			getRegisteredProviderConfig: (id: string) => (id === PROVIDER_ID ? hostConfig : undefined),
		};
		const services = await getChildServices(new Map(), {
			cwd: process.cwd(),
			systemPrompt: "double-registration",
			additionalExtensionPaths: [ECHO_EXTENSION],
			hostModelRegistry: host as never,
			projectTrusted: true,
			warn: () => {},
		});
		const runtime = services.modelRuntime as unknown as {
			getRegisteredProviderIds(): readonly string[];
			getRegisteredProviderConfig(id: string): { baseUrl?: string } | undefined;
		};
		expect(runtime.getRegisteredProviderIds().filter((id) => id === PROVIDER_ID)).toHaveLength(1);
		expect(runtime.getRegisteredProviderConfig(PROVIDER_ID)?.baseUrl).toBe("host-provider");
	});
});

type FakeSession = ReturnType<typeof fakeSession>;

function fakeSession(customTools: Array<{ name: string }>, model: { provider: string; id: string }, manager: object & { getSessionId(): string }) {
	const definitions = new Map(customTools.map((t) => [t.name, t]));
	let active = ["read", "bash", "edit", "write"];
	return {
		sessionManager: manager,
		get sessionId() {
			return manager.getSessionId();
		},
		model: model as never,
		getAllTools: () => [...BUILTINS, ...definitions.keys()].map((name) => ({ name }) as never),
		getToolDefinition: (name: string) => definitions.get(name) as never,
		getActiveToolNames: () => [...active],
		setActiveToolsByName: (names: string[]) => {
			active = [...names];
		},
		abort: vi.fn(async () => {}),
	};
}

function manager(id: string) {
	return { getSessionId: () => id };
}

function controller(runQuery?: provider.WebToolsControllerDeps["runQuery"]) {
	const c = new provider.WebToolsController(
		{
			providerId: PROVIDER_ID,
			readMode: () => "auto",
			runQuery: runQuery ?? (async () => ({ ok: false, kind: "search", model: "m", reason: "sdk-error", message: "unused", usage: { status: "unavailable" }, warnings: [] }) as never),
			warn: () => {},
			cleanupWaitMs: 20,
		},
		"default",
	);
	return c;
}

function prepareOptions(bus: ReturnType<typeof createEventBus>, services: object, sessionManager: object, extra: Partial<Parameters<typeof prepareChildWebTools>[0]> = {}) {
	const warnings: string[] = [];
	return {
		warnings,
		options: {
			eventBus: bus,
			services,
			sessionManager,
			cwd: process.cwd(),
			projectTrusted: true,
			customToolNames: ["subagent"],
			readCandidateNames: () => [] as string[],
			warn: (m: string) => warnings.push(m),
			timeoutMs: 50,
			...extra,
		},
	};
}

describe("prepare protocol: child helper × provider WebToolsController", () => {
	it("prepare → attach → clamp → removal-only gate; executes through the attached session; release aborts the running query", async () => {
		const bus = createEventBus();
		let seenSignal: AbortSignal | undefined;
		let started = () => {};
		const running = new Promise<void>((resolve) => {
			started = resolve;
		});
		const sdk = controller(async (_input, run) => {
			seenSignal = run.signal;
			started();
			await new Promise<void>((resolve) => run.signal.addEventListener("abort", () => resolve(), { once: true }));
			return { ok: false, kind: "search", model: run.model.id, reason: "aborted", message: "aborted", usage: { status: "unavailable" }, warnings: [] } as never;
		});
		bus.on(provider.WEB_TOOLS_PREPARE_CHANNEL, sdk.receivePrepare);
		const m = manager("child-1");
		const { options, warnings } = prepareOptions(bus, {}, m);
		const web = await prepareChildWebTools(options);
		expect(web.definitions.map((d) => d.name)).toEqual([WEB_SEARCH_TOOL_NAME, WEB_FETCH_TOOL_NAME]);
		const session = fakeSession(web.definitions, { provider: PROVIDER_ID, id: "claude-sonnet" }, m);
		expect(web.attach(session)).toBe("attached");
		applyToolClamp(session, { allowedTools: buildToolClampAllowlist(["WebSearch", "read"]).allowedTools, inheritAll: true, warn: () => {} });
		web.gate(session);
		expect(session.getActiveToolNames().sort()).toEqual([WEB_SEARCH_TOOL_NAME, "read"].sort());

		const search = web.definitions.find((d) => d.name === WEB_SEARCH_TOOL_NAME)!;
		const ctx = { cwd: process.cwd(), model: session.model, sessionManager: m, isProjectTrusted: () => true, hasUI: false };
		const result = search.execute("call-1", { query: "q" } as never, undefined, undefined, ctx as never);
		await running;
		expect(seenSignal?.aborted).toBe(false);
		await web.release();
		expect(seenSignal?.aborted).toBe(true);
		await result;
		const after = (await search.execute("call-2", { query: "q" } as never, undefined, undefined, ctx as never)) as { isError?: boolean; content: Array<{ text: string }> };
		expect(after.isError).toBe(true);
		expect(after.content[0]!.text, "the released record is gone: the definition no longer runs in this session").toContain("cannot run: this session has no web tools record");
		expect(warnings).toEqual([]);
	});

	it("the child gate only removes: a non-SDK child model loses the Web tools, and an SDK child is never widened past its clamp", async () => {
		const bus = createEventBus();
		bus.on(provider.WEB_TOOLS_PREPARE_CHANNEL, controller().receivePrepare);
		const m1 = manager("child-other");
		const other = await prepareChildWebTools(prepareOptions(bus, {}, m1).options);
		const s1 = fakeSession(other.definitions, { provider: "openai", id: "gpt" }, m1);
		other.attach(s1);
		applyToolClamp(s1, { inheritAll: true });
		expect(s1.getActiveToolNames()).toContain(WEB_FETCH_TOOL_NAME);
		other.gate(s1);
		expect(s1.getActiveToolNames()).not.toContain(WEB_FETCH_TOOL_NAME);
		expect(s1.getActiveToolNames()).not.toContain(WEB_SEARCH_TOOL_NAME);

		const m2 = manager("child-sdk");
		const sdkChild = await prepareChildWebTools(prepareOptions(bus, {}, m2).options);
		const s2 = fakeSession(sdkChild.definitions, { provider: PROVIDER_ID, id: "claude" }, m2);
		sdkChild.attach(s2);
		applyToolClamp(s2, { allowedTools: [], inheritAll: true });
		sdkChild.gate(s2);
		expect(s2.getActiveToolNames()).toEqual([]);
	});

	it("two consecutive children on the same services both get a reply (same provider nonce)", async () => {
		const bus = createEventBus();
		bus.on(provider.WEB_TOOLS_PREPARE_CHANNEL, controller().receivePrepare);
		const services = {};
		const first = await prepareChildWebTools(prepareOptions(bus, services, manager("c1")).options);
		const second = await prepareChildWebTools(prepareOptions(bus, services, manager("c2")).options);
		expect(first.definitions).toHaveLength(2);
		expect(second.definitions).toHaveLength(2);
		expect(second.definitions[0]).not.toBe(first.definitions[0]);
	});

	it("a changed provider nonce for the same services is an old generation: no tool; new services accept the new provider", async () => {
		const services = {};
		const busOld = createEventBus();
		busOld.on(provider.WEB_TOOLS_PREPARE_CHANNEL, controller().receivePrepare);
		expect((await prepareChildWebTools(prepareOptions(busOld, services, manager("c1")).options)).definitions).toHaveLength(2);
		const busNew = createEventBus();
		busNew.on(provider.WEB_TOOLS_PREPARE_CHANNEL, controller().receivePrepare);
		const stale = prepareOptions(busNew, services, manager("c2"));
		expect((await prepareChildWebTools(stale.options)).definitions).toEqual([]);
		expect(stale.warnings.join("\n")).toContain("old provider generation");
		expect((await prepareChildWebTools(prepareOptions(busNew, {}, manager("c3")).options)).definitions).toHaveLength(2);
	});

	it("a reply carrying another services token (stale replier) is refused", async () => {
		const bus = createEventBus();
		bus.on(WEB_TOOLS_PREPARE_CHANNEL, (data) => {
			const request = data as WebToolsPrepareRequest;
			request.reply({ version: 1, requestToken: request.requestToken, servicesToken: "old-services", nonce: "n", ok: true, definitions: [], warnings: [], attach: () => ({ ok: true, owned: [], warnings: [] }), gate: () => {}, release: async () => {} });
		});
		const { options, warnings } = prepareOptions(bus, {}, manager("c"));
		expect((await prepareChildWebTools(options)).definitions).toEqual([]);
		expect(warnings.join("\n")).toContain("other services");
	});

	it("duplicate replies give no tool and release every replier's record", async () => {
		const bus = createEventBus();
		const a = controller();
		const b = controller();
		bus.on(provider.WEB_TOOLS_PREPARE_CHANNEL, a.receivePrepare);
		bus.on(provider.WEB_TOOLS_PREPARE_CHANNEL, b.receivePrepare);
		const m = manager("dup");
		const { options, warnings } = prepareOptions(bus, {}, m);
		expect((await prepareChildWebTools(options)).definitions).toEqual([]);
		expect(warnings.join("\n")).toContain("2 prepare replies");
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(a.hasRecord(m)).toBe(false);
		expect(b.hasRecord(m)).toBe(false);
	});

	it("no reply within the bound, an unknown version, or no bus: no tool and a warning", async () => {
		const silent = prepareOptions(createEventBus(), {}, manager("x"), { timeoutMs: 10 });
		expect((await prepareChildWebTools(silent.options)).definitions).toEqual([]);
		expect(silent.warnings.join("\n")).toContain("no prepare reply");

		const bus = createEventBus();
		bus.on(WEB_TOOLS_PREPARE_CHANNEL, (data) => {
			const request = data as WebToolsPrepareRequest;
			request.reply({ version: 2, requestToken: request.requestToken, servicesToken: request.servicesToken, nonce: "n", ok: true, definitions: [], warnings: [] });
		});
		const versioned = prepareOptions(bus, {}, manager("y"));
		expect((await prepareChildWebTools(versioned.options)).definitions).toEqual([]);
		expect(versioned.warnings.join("\n")).toContain("unsupported prepare reply version 2");

		const noBus = prepareOptions(createEventBus(), {}, manager("z"), { eventBus: undefined });
		expect((await prepareChildWebTools(noBus.options)).definitions).toEqual([]);
		expect(noBus.warnings.join("\n")).toContain("no event bus");
	});

	it("collision names (extension candidates, consumer customTools) are not delivered", async () => {
		const bus = createEventBus();
		bus.on(provider.WEB_TOOLS_PREPARE_CHANNEL, controller().receivePrepare);
		const fromCandidates = await prepareChildWebTools(prepareOptions(bus, {}, manager("c1"), { readCandidateNames: () => [WEB_FETCH_TOOL_NAME] }).options);
		expect(fromCandidates.definitions.map((d) => d.name)).toEqual([WEB_SEARCH_TOOL_NAME]);
		const fromCustom = await prepareChildWebTools(prepareOptions(bus, {}, manager("c2"), { customToolNames: [WEB_SEARCH_TOOL_NAME] }).options);
		expect(fromCustom.definitions.map((d) => d.name)).toEqual([WEB_FETCH_TOOL_NAME]);
	});

	it("unattached delivered tools are made inactive by the gate (never presented)", async () => {
		const bus = createEventBus();
		bus.on(provider.WEB_TOOLS_PREPARE_CHANNEL, controller().receivePrepare);
		const m = manager("unattached");
		const web = await prepareChildWebTools(prepareOptions(bus, {}, m).options);
		const session = fakeSession(web.definitions, { provider: PROVIDER_ID, id: "claude" }, m);
		applyToolClamp(session, { inheritAll: true });
		expect(session.getActiveToolNames()).toContain(WEB_SEARCH_TOOL_NAME);
		web.gate(session);
		expect(session.getActiveToolNames()).not.toContain(WEB_SEARCH_TOOL_NAME);
		expect(session.getActiveToolNames()).not.toContain(WEB_FETCH_TOOL_NAME);
	});
});

describe("createChildSessionWithWebTools discard and retry", () => {
	function setUp(candidatesByCall: string[][]) {
		const bus = createEventBus();
		bus.on(provider.WEB_TOOLS_PREPARE_CHANNEL, controller().receivePrepare);
		const m = manager("retry-child");
		const entries: string[] = [];
		const events: string[] = [];
		let call = 0;
		let readIndex = 0;
		const readCandidateNames = () => candidatesByCall[Math.min(readIndex++, candidatesByCall.length - 1)]!;
		const sessions: FakeSession[] = [];
		return {
			bus,
			m,
			entries,
			events,
			sessions,
			run: () =>
				createChildSessionWithWebTools({
					scope: createChildRunScope({ parentKey: "root" }),
					web: { eventBus: bus, services: {}, sessionManager: m, cwd: process.cwd(), projectTrusted: true, readCandidateNames, warn: (msg) => events.push(`warn:${msg}`), timeoutMs: 50 },
					customTools: [{ name: "subagent" } as never],
					create: async (tools) => {
						call++;
						entries.push(`model_change#${call}`);
						events.push(`create#${call}`);
						const session = fakeSession(tools, { provider: PROVIDER_ID, id: "claude" }, m);
						session.abort.mockImplementation(async () => {
							events.push(`discard#${call}`);
						});
						sessions.push(session);
						return session as never;
					},
					sessionId: m.getSessionId(),
				}),
		};
	}

	it("a Web name that appears before attach discards the session (cleanup first) and recreates on the same manager", async () => {
		const t = setUp([[], [], [WEB_FETCH_TOOL_NAME], [WEB_FETCH_TOOL_NAME], [WEB_FETCH_TOOL_NAME], [WEB_FETCH_TOOL_NAME]]);
		const result = await t.run();
		expect(result.session, "the reader is consulted at prepare and again at attach, three reads per attempt: the fetch name appears at the first attach").toBe(t.sessions[1]);
		expect(t.sessions[0]!.sessionManager).toBe(t.sessions[1]!.sessionManager);
		expect(t.events.filter((e) => !e.startsWith("warn:"))).toEqual(["create#1", "discard#1", "create#2"]);
		expect(t.entries, "the retry is visible as a duplicated model/thinking entry on the one manager").toEqual(["model_change#1", "model_change#2"]);
		expect(result.web.definitions.map((d) => d.name)).toEqual([WEB_SEARCH_TOOL_NAME]);
		expect(result.web.attach(t.sessions[1]!)).toBe("attached");
	});

	it("a second change before attach refuses the start after discarding both sessions", async () => {
		const t = setUp([[], [], [WEB_FETCH_TOOL_NAME], [WEB_FETCH_TOOL_NAME], [WEB_FETCH_TOOL_NAME], [WEB_FETCH_TOOL_NAME, WEB_SEARCH_TOOL_NAME]]);
		await expect(t.run()).rejects.toThrow("not started");
		expect(t.events.filter((e) => !e.startsWith("warn:"))).toEqual(["create#1", "discard#1", "create#2", "discard#2"]);
	});

	it("without the SDK selected, creation gets the consumer's customTools array unchanged and no prepare runs", async () => {
		const own = [{ name: "subagent" } as never];
		const create = vi.fn(async (tools: unknown[]) => fakeSession(tools as never, { provider: "x", id: "y" }, manager("plain")) as never);
		const result = await createChildSessionWithWebTools({ scope: createChildRunScope({ parentKey: "root" }), web: undefined, customTools: own, create, sessionId: "plain" });
		expect(create).toHaveBeenCalledTimes(1);
		expect(create.mock.calls[0]![0]).toBe(own);
		expect(result.web.definitions).toEqual([]);
	});

	it("a stop requested before prepare returns not_started without creating", async () => {
		const scope = createChildRunScope({ parentKey: "root" });
		scope.requestStop("cancel");
		const create = vi.fn();
		const result = await createChildSessionWithWebTools({
			scope,
			web: { eventBus: createEventBus(), services: {}, sessionManager: manager("s"), cwd: process.cwd(), projectTrusted: true, warn: () => {} },
			customTools: [],
			create,
			sessionId: "s",
		});
		expect(result.termination?.outcome).toBe("not_started");
		expect(create).not.toHaveBeenCalled();
	});
});

describe("binding to the right session (A/B) and unattached tools", () => {
	it("parallel A/B: each child's gate acts on its own session through its own target", async () => {
		const bus = createEventBus();
		bus.on(provider.WEB_TOOLS_PREPARE_CHANNEL, controller().receivePrepare);
		const services = {};
		const mA = manager("child-A");
		const mB = manager("child-B");
		const webA = await prepareChildWebTools(prepareOptions(bus, services, mA).options);
		const webB = await prepareChildWebTools(prepareOptions(bus, services, mB).options);
		const sA = fakeSession(webA.definitions, { provider: "openai", id: "gpt" }, mA);
		const sB = fakeSession(webB.definitions, { provider: PROVIDER_ID, id: "claude" }, mB);
		expect(webA.attach(sA)).toBe("attached");
		expect(webB.attach(sB)).toBe("attached");
		applyToolClamp(sA, { inheritAll: true });
		applyToolClamp(sB, { inheritAll: true });
		webB.gate(sB);
		webA.gate(sA);
		expect(sA.getActiveToolNames(), "A runs a non-SDK model, so its gate removes the Web names").not.toContain(WEB_SEARCH_TOOL_NAME);
		expect(sB.getActiveToolNames(), "B runs an SDK model, so its gate keeps the Web names").toContain(WEB_SEARCH_TOOL_NAME);
		expect(sB.getActiveToolNames()).toContain(WEB_FETCH_TOOL_NAME);
	});

	it("ownership is by object identity: look-alike copies in the session are not owned, are left alone, and are warned", async () => {
		const bus = createEventBus();
		bus.on(provider.WEB_TOOLS_PREPARE_CHANNEL, controller().receivePrepare);
		const m = manager("not-owned");
		const { options, warnings } = prepareOptions(bus, {}, m);
		const web = await prepareChildWebTools(options);
		const session = fakeSession(web.definitions.map((d) => ({ ...d })), { provider: PROVIDER_ID, id: "claude" }, m);
		expect(web.attach(session)).toBe("attached");
		applyToolClamp(session, { inheritAll: true });
		web.gate(session);
		expect(warnings.join("\n")).toContain("is not the delivered definition");
		const copy = session.getToolDefinition(WEB_SEARCH_TOOL_NAME) as unknown as { execute: (...args: unknown[]) => Promise<{ isError?: boolean }> };
		const ctx = { cwd: process.cwd(), model: session.model, sessionManager: m, isProjectTrusted: () => true };
		expect(
			(await copy.execute("c", { query: "q" }, undefined, undefined, ctx)).isError,
			"the provider owns nothing here: its gate leaves the copies alone because they could be another extension's tools, and its execute guard refuses to run one",
		).toBe(true);
	});

	it("a failed attach leaves the delivered tools inactive after the gate", async () => {
		const bus = createEventBus();
		bus.on(provider.WEB_TOOLS_PREPARE_CHANNEL, controller().receivePrepare);
		const m = manager("failed-attach");
		const web = await prepareChildWebTools(prepareOptions(bus, {}, m).options);
		const session = fakeSession(web.definitions, { provider: PROVIDER_ID, id: "claude" }, m);
		await prepareChildWebTools(prepareOptions(bus, {}, m).options);
		expect(web.attach(session), "another prepare for the same manager replaced the record, so this attach is refused").toBe("failed");
		applyToolClamp(session, { inheritAll: true });
		expect(session.getActiveToolNames()).toContain(WEB_SEARCH_TOOL_NAME);
		web.gate(session);
		expect(session.getActiveToolNames()).not.toContain(WEB_SEARCH_TOOL_NAME);
		expect(session.getActiveToolNames()).not.toContain(WEB_FETCH_TOOL_NAME);
	});

	it("a stop that wins against an in-flight prepare releases the provider record when the reply lands", async () => {
		const bus = createEventBus();
		const sdk = controller();
		const scope = createChildRunScope({ parentKey: "root" });
		const m = manager("stopped-in-prepare");
		bus.on(provider.WEB_TOOLS_PREPARE_CHANNEL, (data) => {
			sdk.receivePrepare(data);
			scope.requestStop("cancel");
		});
		const create = vi.fn();
		const result = await createChildSessionWithWebTools({
			scope,
			web: { eventBus: bus, services: {}, sessionManager: m, cwd: process.cwd(), projectTrusted: true, readCandidateNames: () => [], warn: () => {}, timeoutMs: 50 },
			customTools: [],
			create,
			sessionId: "stopped-in-prepare",
		});
		expect(result.termination?.outcome).toBe("not_started");
		expect(create).not.toHaveBeenCalled();
		expect(sdk.hasRecord(m)).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(sdk.hasRecord(m)).toBe(false);
	});
});
