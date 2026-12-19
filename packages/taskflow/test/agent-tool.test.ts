import { describe, expect, it, vi } from "vitest";
import {
	buildModelSpecs,
	registerAgentTool,
	resolveAgentName,
	resolveChildExtensions,
	SELF_CHILD_LEDGER_EXTENSION_ID,
} from "../src/agent-tool.js";
import type { AgentToolConfig } from "../src/agent-tool.js";
import { resolvePaths } from "../src/paths.js";

const VENDOR_ROOT = resolvePaths().vendorRoot;

describe("resolveAgentName", () => {
	it("strips the taskflow: prefix", () => {
		expect(resolveAgentName("taskflow:project-router")).toBe("project-router");
	});

	it("rejects a subagent_type without the taskflow: prefix", () => {
		expect(() => resolveAgentName("project-router")).toThrow();
	});

	it("rejects a subagent_type from a different namespace", () => {
		expect(() => resolveAgentName("general-purpose")).toThrow();
	});
});

describe("buildModelSpecs", () => {
	it("puts agentModel's result first, then the frontmatter model list, in cascade order", () => {
		const agentModelResult = { provider: "anthropic", model: "claude-opus-4" };
		expect(buildModelSpecs(agentModelResult, "sonnet")).toEqual([agentModelResult, "sonnet"]);
	});

	it("falls through to the frontmatter model alone when agentModel is undefined", () => {
		expect(buildModelSpecs(undefined, "sonnet")).toEqual([undefined, "sonnet"]);
	});

	it("carries only the undefined slot when neither source resolves", () => {
		expect(buildModelSpecs(undefined, undefined)).toEqual([undefined]);
	});

	it("expands a frontmatter model array into the rest of the cascade", () => {
		expect(buildModelSpecs(undefined, ["opus", "sonnet"])).toEqual([undefined, "opus", "sonnet"]);
	});
});

describe("resolveChildExtensions", () => {
	it("falls back to one self-instance factory under the documented default id when none is supplied", () => {
		const selfFactory = () => () => {};
		const result = resolveChildExtensions(undefined, selfFactory);
		expect(result.extensionIds).toEqual([SELF_CHILD_LEDGER_EXTENSION_ID]);
		expect(result.childExtensionFactories).toHaveLength(1);
	});

	it("keeps a host-supplied factory list as-is, with stable positional ids", () => {
		const factoryA = () => {};
		const factoryB = () => {};
		const buildSelfFactory = vi.fn();
		const result = resolveChildExtensions([factoryA, factoryB], buildSelfFactory);
		expect(result.childExtensionFactories).toEqual([factoryA, factoryB]);
		expect(result.extensionIds).toEqual(["taskflow:child-extension-factory-0", "taskflow:child-extension-factory-1"]);
		expect(buildSelfFactory).not.toHaveBeenCalled();
	});
});

function captureAgentTool(overrides: Partial<AgentToolConfig> = {}) {
	let captured: { execute: (...args: unknown[]) => Promise<unknown> } | undefined;
	const pi = {
		registerTool: (tool: unknown) => {
			captured = tool as { execute: (...args: unknown[]) => Promise<unknown> };
		},
		on: () => {},
	} as unknown as Parameters<typeof registerAgentTool>[0];
	registerAgentTool(pi, {
		vendorRoot: "/nonexistent-taskflow-vendor-root",
		agentModel: undefined,
		childExtensionFactories: [],
		extensionIds: [],
		log: () => {},
		...overrides,
	});
	if (!captured) {
		throw new Error("registerTool was not called");
	}
	return captured;
}

function recordingCtx(accessed: string[]) {
	return new Proxy(
		{},
		{
			get: (_target, key) => {
				accessed.push(String(key));
				return undefined;
			},
		},
	);
}

async function executeWithRecordingCtx(subagentType: string) {
	const tool = captureAgentTool({ vendorRoot: VENDOR_ROOT });
	const accessed: string[] = [];
	const outcome = await tool
		.execute("call-1", { subagent_type: subagentType, prompt: "x" }, undefined, undefined, recordingCtx(accessed))
		.then(
			() => "resolved",
			(err: unknown) => (err instanceof Error ? err.message : String(err)),
		);
	return { outcome, accessed };
}

describe("Agent tool execute()", () => {
	it("rejects a subagent_type outside the taskflow: namespace before touching ctx", async () => {
		const tool = captureAgentTool();
		await expect(
			tool.execute("call-1", { subagent_type: "general-purpose", prompt: "x" }, undefined, undefined, {}),
		).rejects.toThrow();
	});

	it("rejects an unknown taskflow agent name", async () => {
		const tool = captureAgentTool();
		await expect(
			tool.execute("call-1", { subagent_type: "taskflow:does-not-exist", prompt: "x" }, undefined, undefined, {}),
		).rejects.toThrow();
	});

	it("rejects a name that climbs out of agents/ before touching ctx", async () => {
		const result = await executeWithRecordingCtx("taskflow:../prompts/project_routing");
		expect(result).toEqual({ outcome: expect.stringContaining("unknown taskflow agent"), accessed: [] });
	});

	it("rejects a backslash path out of agents/ before touching ctx", async () => {
		const result = await executeWithRecordingCtx("taskflow:..\\prompts\\project_routing");
		expect(result).toEqual({ outcome: expect.stringContaining("unknown taskflow agent"), accessed: [] });
	});

	it("accepts the name of an agents/*.md file and goes on to use ctx", async () => {
		const result = await executeWithRecordingCtx("taskflow:project-router");
		expect(result.outcome).not.toContain("unknown taskflow agent");
		expect(result.accessed).toContain("cwd");
	});
});
