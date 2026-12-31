import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DelegationContract, delegationRevision, delegationSettings, type DelegationPolicy, THINKING_LEVELS } from "@gigamori/pi-child-session-core";
import Value from "typebox/value";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDelegationContractTool } from "../src/delegation.js";

const models = ["worker-1", "worker-2"].map((id) => ({
	id, provider: "test", api: "test", name: id, reasoning: true, thinkingLevels: ["off", "low", "high"],
})) as unknown as Model<any>[];

let root: string;
let previousAgentDir: string | undefined;
beforeEach(() => {
	const tmp = join(process.cwd(), "tmp");
	mkdirSync(tmp, { recursive: true });
	root = realpathSync(mkdtempSync(join(tmp, "delegation-tool-thinking-")));
	mkdirSync(join(root, "agent", "agents"), { recursive: true });
	mkdirSync(join(root, "project"));
	writeFileSync(join(root, "agent", "agents", "tool-worker.md"), "---\nname: tool-worker\ndescription: Schema worker\ntools: []\n---\nWorker.\n");
	previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(root, "agent");
});
afterEach(() => {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(root, { recursive: true, force: true });
});

function setup(channel: boolean) {
	const cwd = join(root, "project");
	const policy: DelegationPolicy = {
		scope: "tool-test-host",
		routes: { native: { state: "available", reason: "tool test entry" } },
		settings: delegationSettings({}),
		...(channel ? { explicitModels: { source: "registry" as const } } : {}),
		constraints: { cwd, nested: false, depthLimit: 2, maxParallelTasks: 8, maxConcurrency: 4,
			maxTimeoutSeconds: 2147483, defaultTimeoutSeconds: null, stopGraceSeconds: 30, skills: "enabled", tools: "agent-declaration-clamp" },
	};
	const ctx = {
		cwd, sessionManager: { getSessionId: () => "parent" }, isProjectTrusted: () => true, thinkingLevel: "low",
		modelRegistry: { getAvailable: () => models, find: (provider: string, id: string) => models.find((model) => model.provider === provider && model.id === id) },
	} as unknown as ExtensionContext;
	return { policy, ctx, tool: createDelegationContractTool(new DelegationContract(() => policy)) };
}

async function resolve(tool: ReturnType<typeof setup>["tool"], ctx: ExtensionContext, request: Record<string, unknown>) {
	const result = await tool.execute("resolve", { operation: "resolve", agent: "tool-worker", requiredEffort: "pro", request } as any, undefined, undefined, ctx);
	return (result.details as any).result;
}

describe("delegation_contract request.thinking", () => {
	it("declares model, effort and thinking as the string fields of the request schema", () => {
		const { tool } = setup(true);
		const fields = (tool.parameters as any).properties.request.properties;
		expect(Object.keys(fields).sort()).toEqual(["effort", "model", "thinking"]);
		expect(fields).toMatchObject({ model: { type: "string" }, effort: { type: "string" }, thinking: { type: "string" } });
	});

	it("exposes thinking in the request schema with the shared level vocabulary", () => {
		const { tool } = setup(true);
		const thinking = (tool.parameters as any).properties.request.properties.thinking;
		expect(thinking.enum).toEqual([...THINKING_LEVELS]);
		expect(thinking.enum).not.toContain("inherit");
	});

	it("accepts a level and rejects inherit and unknown values at the schema", () => {
		const { tool } = setup(true);
		expect(Value.Check(tool.parameters, { operation: "resolve", agent: "tool-worker", requiredEffort: "pro", request: { model: "worker-1", thinking: "high" } })).toBe(true);
		expect(Value.Check(tool.parameters, { operation: "resolve", agent: "tool-worker", requiredEffort: "pro", request: { effort: "pro", thinking: "max" } })).toBe(true);
		expect(Value.Check(tool.parameters, { operation: "resolve", agent: "tool-worker", requiredEffort: "pro", request: { model: "worker-1", thinking: "inherit" } })).toBe(false);
		expect(Value.Check(tool.parameters, { operation: "resolve", agent: "tool-worker", requiredEffort: "pro", request: { model: "worker-1", thinking: "ultra" } })).toBe(false);
	});

	it("describes when to pass request.thinking and that it is never clamped", () => {
		const { tool } = setup(true);
		expect(tool.description).toContain("request.thinking only for a level the user named");
		expect(tool.description).toContain("your instructions");
		expect(tool.description).toContain("pair with the model or effort they select");
		expect(tool.description).toContain("never choose a level yourself");
		expect(tool.description).toContain("explicit model channel");
		expect(tool.description).toContain("never clamped");
	});

	it("carries a requested level through execute into a fixed binding, where a bare model request inherits", async () => {
		const { tool, ctx } = setup(true);
		const inherited = await resolve(tool, ctx, { model: "worker-1" });
		expect(inherited.binding.thinking).toMatchObject({ policy: "host-inherited", level: "low" });
		const requested = await resolve(tool, ctx, { model: "worker-1", thinking: "high" });
		expect(requested.state).toBe("resolved");
		expect(requested.binding.thinking).toMatchObject({ policy: "fixed", level: "high" });
	});

	it("blocks a thinking request without the explicit model channel", async () => {
		const { tool, ctx } = setup(false);
		const blocked = await resolve(tool, ctx, { model: "worker-1", thinking: "high" });
		expect(blocked.state).toBe("blocked");
		expect(blocked.reason).toContain("Explicit model channel is not configured");
	});

	it("publishes requestFields in observe without changing the revision", async () => {
		const { tool, ctx, policy } = setup(true);
		const observed = (await tool.execute("observe", { operation: "observe" }, undefined, undefined, ctx)).details as any;
		expect(observed.result.requestFields).toEqual(["model", "effort", "thinking"]);
		expect(observed.result.revision).toBe(delegationRevision(policy));
	});
});
