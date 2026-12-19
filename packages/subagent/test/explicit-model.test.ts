import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { registerApiProvider } from "@earendil-works/pi-ai/compat";
import { buildSubagentDescription } from "../src/description.js";
import { createSubagentTool, resetBridgedWarn } from "../src/subagent.js";
import { buildSubagentParams } from "../src/types.js";
import type { ExplicitModelChannel } from "../src/types.js";

const { fakeRuntime } = vi.hoisted(() => {
	const childModels = [
		{ id: "m1", provider: "p1", api: "faux" },
		{ id: "ext-1", provider: "p-ext", api: "ext-api" },
		{ id: "orphan-1", provider: "p-orphan", api: "orphan-api" },
		{ id: "virt-1", provider: "p-virt", api: "pi-virtual" },
	];
	const providerIds = new Set(["p1", "p-ext", "p-orphan", "p-virt"]);
	return {
		fakeRuntime: {
			getAvailableSnapshot: () => childModels,
			getModel: (provider: string, id: string) =>
				childModels.find((m) => m.provider === provider && m.id === id),
			getPhysicalModel: (provider: string, id: string) =>
				childModels.find((m) => m.provider === provider && m.id === id && m.api !== "pi-virtual"),
			getProvider: (id: string) => (providerIds.has(id) ? { id } : undefined),
			getRegisteredProviderConfig: (id: string) =>
				id === "p-ext" ? { api: "ext-api", streamSimple: () => undefined } : undefined,
			getRegisteredNativeProvider: () => undefined,
		},
	};
});

vi.mock("@gigamori/pi-child-session-core", async (importOriginal) => ({
	...(await importOriginal<object>()),
	getChildServices: async () => ({ modelRuntime: fakeRuntime }),
}));

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => ({
	...(await importOriginal<object>()),
	createAgentSessionFromServices: async (args: any) => ({
		session: {
			sessionId: args.sessionManager.getSessionId(),
			sessionFile: args.sessionManager.getSessionFile(),
			sessionManager: args.sessionManager,
			clearQueue: () => {},
			model: args.model,
			thinkingLevel: args.thinkingLevel,
			state: { messages: [] },
			subscribe: () => () => {},
			prompt: async () => {},
			abort: async () => {},
			getAllTools: () => [],
			setActiveToolsByName: () => {},
			abortCompaction: () => {},
			abortBranchSummary: () => {},
			abortBash: () => {},
		},
	}),
}));

registerApiProvider({
	api: "faux",
	stream: (() => {
		throw new Error("streams must not open in unit tests");
	}) as any,
	streamSimple: (() => {
		throw new Error("streams must not open in unit tests");
	}) as any,
} as any);

const REGISTRY: ExplicitModelChannel = { source: "registry" };
const LIST: ExplicitModelChannel = { source: "list", models: [{ model: "m1", provider: "p1" }, { model: "m2" }] };

const executionProfiles = {
	ultra: { candidates: [{ model: "unavailable-model", thinking: "high" }] },
};

const context = {
	cwd: process.cwd(),
	isProjectTrusted: () => true,
	sessionManager: { getSessionId: () => "test-parent" },
	thinkingLevel: "low",
	model: undefined,
	modelRegistry: undefined,
};

async function execute(params: Record<string, unknown>, options: Record<string, unknown> = {}) {
	return createSubagentTool({
		contextMode: "none",
		nested: false,
		depthLimit: 2,
		executionProfiles,
		...options,
	}).execute("test", { operation: "run", ...params }, undefined, undefined, context as any);
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.map((c) => (c.type === "text" ? (c.text ?? "") : ""))
		.join("\n");
}

describe("explicit model schema gating", () => {
	it("omits model everywhere when the channel is off, with or without efforts", () => {
		const off = buildSubagentParams([]) as any;
		const offWithEfforts = buildSubagentParams(["pro"]) as any;
		expect(off.properties.model).toBeUndefined();
		expect(offWithEfforts.properties.model).toBeUndefined();
		expect(offWithEfforts.properties.tasks.items.properties.model).toBeUndefined();
		expect(offWithEfforts.properties.chain.items.properties.model).toBeUndefined();
	});

	it("exposes model on the top level and on both item kinds in registry mode without enumerating", () => {
		const schema = buildSubagentParams(["pro"], REGISTRY) as any;
		expect(schema.properties.model.type).toBe("string");
		expect(schema.properties.model.description).toContain("Do not invent a model ID");
		expect(schema.properties.tasks.items.properties.model.type).toBe("string");
		expect(schema.properties.chain.items.properties.model.type).toBe("string");
		expect(schema.properties.model.description, "the registry is dynamic, so the schema must not enumerate it").not.toContain(
			"Configured models",
		);
	});

	it("describes the three channel states in the tool description", () => {
		const off = buildSubagentDescription([], "user", false, [], undefined);
		expect(off).toContain("## Explicit model (not configured)");
		const registry = buildSubagentDescription([], "user", false, [], REGISTRY);
		expect(registry).toContain("## Explicit model (optional)");
		expect(registry, "registry mode must not enumerate a dynamic set").not.toContain("Configured models:");
		const list = buildSubagentDescription([], "user", false, [], LIST);
		expect(list).toContain("- `p1/m1`");
		expect(list).toContain("- `m2`");
	});
});

describe("explicit model params validation", () => {
	it("rejects top-level effort and model together before starting a child", async () => {
		const result = await execute({ agent: "general-purpose", task: "work", effort: "ultra", model: "m1" });
		expect(textOf(result)).toContain("Pass either effort or model, not both.");
	});

	it("rejects a top-level model for parallel and chain modes like the top-level effort rejection", async () => {
		const parallel = await execute({ tasks: [{ agent: "general-purpose", task: "work" }], model: "m1" });
		expect(textOf(parallel)).toContain("tasks[].model");
		const chain = await execute({ chain: [{ agent: "general-purpose", task: "work" }], model: "m1" });
		expect(textOf(chain)).toContain("chain[].model");
	});

	it("rejects effort and model on the same item for both item kinds", async () => {
		const parallel = await execute({
			tasks: [{ agent: "general-purpose", task: "work", effort: "ultra", model: "m1" }],
		});
		expect(textOf(parallel)).toContain("Pass either effort or model on each task, not both.");
		const chain = await execute({
			chain: [{ agent: "general-purpose", task: "work", effort: "ultra", model: "m1" }],
		});
		expect(textOf(chain)).toContain("Pass either effort or model on each chain step, not both.");
	});
});

describe("ordinary effort runtime branch", () => {
	it("reports a saved unavailable candidate without starting a child", async () => {
		const result = await execute({ agent: "general-purpose", task: "work", effort: "ultra" });
		const row = result.details?.results[0];
		expect(row).toMatchObject({ exitCode: 1, delegation: { startState: "never_started", dispatched: [] } });
		expect(row?.errorMessage).toContain("effort 'ultra'");
		expect(row?.errorMessage).toContain('"unavailable-model" (thinking: high)');
		expect(textOf(result)).toContain(
			"Reselect an available model and compatible thinking level for this effort in child session settings.",
		);
	});
});

describe("explicit model runtime branch", () => {
	it("fails closed with the effort-symmetric guard when a stray model arrives with the channel off", async () => {
		const result = await execute({ agent: "general-purpose", task: "work", model: "m1" });
		const record = result.details?.results[0] as any;
		expect(record.exitCode).toBe(1);
		expect(record.errorMessage).toBe("Explicit model channel is not configured.");
		expect(record.requestedModel).toBe("m1");
		expect(record.modelSource, "the stray model must not cascade to the declared or parent model").toBeUndefined();
	});

	it("returns a candidate-listing error instead of falling back when nothing resolves", async () => {
		const result = await execute(
			{ agent: "general-purpose", task: "work", model: "ghost" },
			{ explicitModels: { source: "list", models: [{ model: "ghost", provider: "p" }] } },
		);
		const record = result.details?.results[0] as any;
		expect(record.exitCode).toBe(1);
		expect(record.errorMessage).toContain("ghost");
		expect(record.errorMessage).toContain("empty palette");
		expect(record.requestedModel).toBe("ghost");
		expect(record.modelSource).toBeUndefined();
	});

	it("records the explicit resolution with parent-inherited thinking when a model resolves", async () => {
		const result = await execute(
			{ agent: "general-purpose", task: "work", model: "m1" },
			{ explicitModels: LIST },
		);
		const record = result.details?.results[0] as any;
		expect(record.exitCode).toBe(0);
		expect(record.model).toBe("m1");
		expect(record.modelProvider).toBe("p1");
		expect(record.modelSource).toBe("explicit");
		expect(record.requestedModel).toBe("m1");
		expect(record.thinkingPolicy).toBe("inherit");
		expect(record.thinkingLevel, "the child inherits the ctx thinking level, not a child default").toBe("low");
	});

	it("treats a blank model input as unspecified, matching the omitted-model run", async () => {
		const ctx = { ...context, model: { id: "parent-model", provider: "p1", api: "faux" } };
		const run = async (params: Record<string, unknown>) =>
			createSubagentTool({ contextMode: "none", nested: false, depthLimit: 2, explicitModels: LIST }).execute(
				"test",
				{ operation: "run", ...params },
				undefined,
				undefined,
				ctx as any,
			);
		const omitted = await run({ agent: "general-purpose", task: "work" });
		const blank = await run({ agent: "general-purpose", task: "work", model: "  " });
		const omittedRecord = omitted.details?.results[0] as any;
		const record = blank.details?.results[0] as any;
		expect(record.exitCode).toBe(0);
		expect(record.modelSource, "a blank model cascades like an omitted one — never through the channel").toBe("parent");
		expect(record.requestedModel, "a blank model must not be recorded as requested").toBeUndefined();
		expect(record.model, "the blank run must land on the same resolution as the omitted run").toBe(omittedRecord.model);
		expect(record.modelProvider).toBe(omittedRecord.modelProvider);
	});
});

describe("child model runnability", () => {
	const warnLog: string[] = [];

	beforeEach(() => {
		warnLog.length = 0;
		resetBridgedWarn();
		vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
			warnLog.push(String(args[0]));
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	async function runWithParentModel(model: { id: string; provider: string; api: string }) {
		const ctx = { ...context, model };
		return createSubagentTool({ contextMode: "none", nested: false, depthLimit: 2 }).execute(
			"test",
			{ operation: "run", agent: "general-purpose", task: "work" },
			undefined,
			undefined,
			ctx as any,
		);
	}

	it("does not warn for a parent model whose custom api only the provider's own stream handles", async () => {
		const result = await runWithParentModel({ id: "ext-1", provider: "p-ext", api: "ext-api" });
		expect((result.details?.results[0] as any).exitCode).toBe(0);
		expect(warnLog).toEqual([]);
	});

	it("selects a model of such a provider through the registry channel", async () => {
		const result = await execute(
			{ agent: "general-purpose", task: "work", model: "ext-1" },
			{ explicitModels: REGISTRY },
		);
		const record = result.details?.results[0] as any;
		expect(record.exitCode).toBe(0);
		expect(record.model).toBe("ext-1");
		expect(record.modelProvider).toBe("p-ext");
		expect(record.modelSource).toBe("explicit");
	});

	it("selects the same model through the list channel", async () => {
		const result = await execute(
			{ agent: "general-purpose", task: "work", model: "ext-1" },
			{ explicitModels: { source: "list", models: [{ model: "ext-1", provider: "p-ext" }] } },
		);
		const record = result.details?.results[0] as any;
		expect(record.exitCode).toBe(0);
		expect(record.modelSource).toBe("explicit");
		expect(warnLog).toEqual([]);
	});

	it("still warns once when the api is neither handled by the provider nor registered", async () => {
		const result = await runWithParentModel({ id: "orphan-1", provider: "p-orphan", api: "orphan-api" });
		expect((result.details?.results[0] as any).exitCode).toBe(0);
		expect(warnLog).toEqual([
			"[subagent] no API provider registered for api 'orphan-api' (model 'orphan-1') — the subagent may yield no output",
		]);
	});

	it("keeps such a model out of the registry channel", async () => {
		const result = await execute(
			{ agent: "general-purpose", task: "work", model: "orphan-1" },
			{ explicitModels: REGISTRY },
		);
		const record = result.details?.results[0] as any;
		expect(record.exitCode).toBe(1);
		expect(record.errorMessage).toContain("matched no model");
	});

	it("selects a virtual model the child runtime registered through the registry channel", async () => {
		const result = await execute(
			{ agent: "general-purpose", task: "work", model: "virt-1" },
			{ explicitModels: REGISTRY },
		);
		const record = result.details?.results[0] as any;
		expect(record.exitCode).toBe(0);
		expect(record.model).toBe("virt-1");
		expect(record.modelSource).toBe("explicit");
		expect(warnLog).toEqual([]);
	});

	it("still warns for a virtual model the child runtime did not register", async () => {
		const result = await runWithParentModel({ id: "vghost", provider: "p-orphan", api: "pi-virtual" });
		expect((result.details?.results[0] as any).exitCode).toBe(0);
		expect(warnLog).toEqual([
			"[subagent] no API provider registered for api 'pi-virtual' (model 'vghost') — the subagent may yield no output",
		]);
	});

	it("warns naming the provider when the child runtime does not know it", async () => {
		const result = await runWithParentModel({ id: "ghost-1", provider: "p-missing", api: "faux" });
		expect((result.details?.results[0] as any).exitCode).toBe(0);
		expect(warnLog).toEqual([
			"[subagent] provider 'p-missing' is not registered in the child model runtime (model 'ghost-1') — the subagent may yield no output",
		]);
	});
});

describe("/subagent command — model token", () => {
	let agentDir: string;
	let savedEnv: string | undefined;
	const notifications: Array<{ message: string; kind: string }> = [];

	beforeAll(() => {
		agentDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pi-sub-explicit-")));
		savedEnv = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agentDir;
	});

	afterAll(() => {
		if (savedEnv === undefined) {
			delete process.env.PI_CODING_AGENT_DIR;
		} else {
			process.env.PI_CODING_AGENT_DIR = savedEnv;
		}
		fs.rmSync(agentDir, { recursive: true, force: true });
	});

	function writeConfig(json: unknown): void {
		const dir = path.join(agentDir, "extensions", "subagent");
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify(json));
	}

	async function runCommand(args: string): Promise<void> {
		notifications.length = 0;
		const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
		let commandHandler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
		const pi = {
			on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
				const list = handlers.get(event) ?? [];
				list.push(handler);
				handlers.set(event, list);
			},
			registerTool: (_tool: unknown) => {},
			registerCommand: (_name: string, opts: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
				commandHandler = opts.handler;
			},
			sendMessage: async () => {},
		};
		const extension = (await import("../src/index.js")).default;
		extension(pi as any);
		expect(commandHandler, "the extension must register the /subagent command").toBeDefined();
		await commandHandler!(args, {
			cwd: process.cwd(),
			isProjectTrusted: () => true,
			sessionManager: { getSessionId: () => "test-command-parent" },
			ui: {
				notify: (message: string, kind: string) => notifications.push({ message, kind }),
				onTerminalInput: () => () => {},
				setStatus: () => {},
			},
		});
	}

	it("rejects model: with the channel-off notice parsed from the token, before any child starts", async () => {
		writeConfig({});
		await runCommand("model:m1 -- work");
		expect(notifications).toEqual([{ message: "Explicit model channel is not configured.", kind: "error" }]);
	});

	it("accepts the token once the config supplies a channel", async () => {
		writeConfig({ explicitModels: "registry" });
		await runCommand("model:m1 -- work");
		expect(notifications).toEqual([]);
	});

	it("does not take the channel from the shared child-session config", async () => {
		writeConfig({});
		const shared = path.join(agentDir, "extensions", "child-session");
		fs.mkdirSync(shared, { recursive: true });
		fs.writeFileSync(path.join(shared, "config.json"), JSON.stringify({ explicitModels: "registry" }));
		try {
			await runCommand("model:m1 -- work");
			expect(notifications).toEqual([{ message: "Explicit model channel is not configured.", kind: "error" }]);
		} finally {
			fs.rmSync(shared, { recursive: true, force: true });
		}
	});
});
