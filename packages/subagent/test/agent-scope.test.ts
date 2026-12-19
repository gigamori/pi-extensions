import { describe, it, expect } from "vitest";
import { createSubagentTool, resolveEffectiveAgentScope } from "../src/subagent.js";

function fakeCtx(isProjectTrusted: boolean, cwd = process.cwd()): any {
	return {
		cwd,
		isProjectTrusted: () => isProjectTrusted,
		sessionManager: { getSessionId: () => "test-parent" },
		modelRegistry: {},
		model: undefined,
	};
}

describe("resolveEffectiveAgentScope — C1 resolution order", () => {
	it("param wins over opts default", () => {
		const { scope } = resolveEffectiveAgentScope("user", "both", () => true);
		expect(scope).toBe("user");
	});

	it("opts default used when param omitted", () => {
		const { scope } = resolveEffectiveAgentScope(undefined, "project", () => true);
		expect(scope).toBe("project");
	});

	it("falls back to \"user\" when both param and opts are omitted", () => {
		const { scope } = resolveEffectiveAgentScope(undefined, undefined, () => true);
		expect(scope).toBe("user");
	});
});

describe("resolveEffectiveAgentScope — C2 trust gate (scope x trust matrix)", () => {
	it("user scope, trusted -> user, no warning", () => {
		const { scope, warnings } = resolveEffectiveAgentScope("user", undefined, () => true);
		expect(scope).toBe("user");
		expect(warnings).toEqual([]);
	});

	it("user scope, untrusted -> user, no warning (never touches project)", () => {
		const { scope, warnings } = resolveEffectiveAgentScope("user", undefined, () => false);
		expect(scope).toBe("user");
		expect(warnings).toEqual([]);
	});

	it("project scope, trusted -> project, no warning", () => {
		const { scope, warnings } = resolveEffectiveAgentScope("project", undefined, () => true);
		expect(scope).toBe("project");
		expect(warnings).toEqual([]);
	});

	it("project scope, untrusted -> downgraded to user, warning emitted", () => {
		const { scope, warnings } = resolveEffectiveAgentScope("project", undefined, () => false);
		expect(scope).toBe("user");
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("project");
	});

	it("both scope, trusted -> both, no warning", () => {
		const { scope, warnings } = resolveEffectiveAgentScope("both", undefined, () => true);
		expect(scope).toBe("both");
		expect(warnings).toEqual([]);
	});

	it("both scope, untrusted -> downgraded to user, warning emitted", () => {
		const { scope, warnings } = resolveEffectiveAgentScope("both", undefined, () => false);
		expect(scope).toBe("user");
		expect(warnings).toHaveLength(1);
	});

	it("isProjectTrusted is not called for a user-only resolution (short-circuit)", () => {
		let called = false;
		const { scope } = resolveEffectiveAgentScope("user", undefined, () => {
			called = true;
			return false;
		});
		expect(scope).toBe("user");
		expect(called).toBe(false);
	});
});

describe("subagent execute() — F1 scope-warning aggregate prepend", () => {
	it("invalid-params path: warning prepended and recorded in details.scopeWarnings", async () => {
		const tool = createSubagentTool();
		const result = await tool.execute(
			"call-1",
			{ operation: "run", agentScope: "both" },
			undefined,
			undefined,
			fakeCtx(false),
		);
		const text = result.content.map((c: any) => c.text).join("\n");
		expect(text).toContain("[subagent] warning: agentScope 'both' requested but the project is not trusted");
		expect(text).toContain("Invalid parameters");
		expect(result.details?.scopeWarnings).toHaveLength(1);
	});

	it("untrusted x unknown-agent (single mode): E2E-1-1 regression — both the downgrade warning and Unknown agent must appear", async () => {
		const tool = createSubagentTool();
		const result = await tool.execute(
			"call-2",
			{ operation: "run", agent: "definitely-not-a-real-agent-xyz", task: "do something", agentScope: "project" },
			undefined,
			undefined,
			fakeCtx(false),
		);
		const text = result.content.map((c: any) => c.text).join("\n");
		expect(text).toContain("[subagent] warning: agentScope 'project' requested but the project is not trusted");
		expect(text).toContain("Unknown agent: definitely-not-a-real-agent-xyz");
		expect(result.details?.scopeWarnings).toHaveLength(1);
	});

	it("trusted, valid scope: no warning prepended, details.scopeWarnings absent", async () => {
		const tool = createSubagentTool();
		const result = await tool.execute(
			"call-3",
			{ operation: "run", agent: "definitely-not-a-real-agent-xyz", task: "do something", agentScope: "project" },
			undefined,
			undefined,
			fakeCtx(true),
		);
		const text = result.content.map((c: any) => c.text).join("\n");
		expect(text).not.toContain("[subagent] warning:");
		expect(result.details?.scopeWarnings).toBeUndefined();
	});
});
