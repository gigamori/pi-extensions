import { describe, expect, it } from "vitest";
import { createSubagentTool } from "../src/subagent.js";

const executionProfiles = {
	ultra: { candidates: [{ model: "unavailable-model", thinking: "high" }] },
};

const context = {
	cwd: process.cwd(),
	isProjectTrusted: () => true,
	sessionManager: { getSessionId: () => "test-parent" },
};

async function execute(params: Record<string, unknown>) {
	return createSubagentTool({
		contextMode: "none",
		nested: false,
		depthLimit: 2,
		executionProfiles,
	}).execute("test", { operation: "run", ...params }, undefined, undefined, context as any);
}

describe("execution profile runtime", () => {
	it("rejects top-level effort for parallel mode before starting a child", async () => {
		const result = await execute({
			effort: "ultra",
			tasks: [{ agent: "general-purpose", task: "work", effort: "ultra" }],
		});
		expect(result.details?.results).toEqual([]);
		expect((result.content[0] as { text: string }).text).toContain("tasks[].effort");
	});

	it("rejects top-level effort for chain mode before starting a child", async () => {
		const result = await execute({
			effort: "ultra",
			chain: [{ agent: "general-purpose", task: "work", effort: "ultra" }],
		});
		expect(result.details?.results).toEqual([]);
		expect((result.content[0] as { text: string }).text).toContain("chain[].effort");
	});

	it("records item-level effort for parallel and chain children", async () => {
		const parallel = await execute({
			tasks: [{ agent: "general-purpose", task: "work", effort: "ultra" }],
		});
		const chain = await execute({
			chain: [{ agent: "general-purpose", task: "work", effort: "ultra" }],
		});
		expect(parallel.details?.results[0]?.requestedEffort).toBe("ultra");
		expect(chain.details?.results[0]?.requestedEffort).toBe("ultra");
	});

	it("records requested effort when an agent is unknown", async () => {
		const result = await execute({ agent: "missing", task: "work", effort: "ultra" });
		expect(result.details?.results[0]?.requestedEffort).toBe("ultra");
	});

	it("records requested effort when cwd is rejected", async () => {
		const result = await execute({
			agent: "general-purpose",
			task: "work",
			cwd: `${process.cwd()}/other`,
			effort: "ultra",
		});
		expect(result.details?.results[0]?.requestedEffort).toBe("ultra");
	});
});
