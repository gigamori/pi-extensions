import { describe, expect, it, vi } from "vitest";
import { applyToolClamp, computeResolvedToolNames, isToolDeclaredChild } from "../src/clamp.js";
import * as core from "../src/index.js";

interface FakeTool {
	name: string;
	exposure?: string;
}

const TOOLS: FakeTool[] = [
	{ name: "read" },
	{ name: "bash", exposure: "direct" },
	{ name: "ask", exposure: "model-only" },
	{ name: "mcp__s__code", exposure: "codemode" },
	{ name: "mcp__s__lazy", exposure: "deferred" },
	{ name: "mcp__s__off", exposure: "hidden" },
];

function bareSession(tools: FakeTool[] = TOOLS) {
	const calls: string[][] = [];
	const session = {
		getAllTools: () => tools,
		setActiveToolsByName: (names: string[]) => {
			calls.push(names);
		},
	};
	return { session, calls };
}

function fakeSession(tools: FakeTool[] = TOOLS, sessionManager: unknown = {}) {
	const bare = bareSession(tools);
	return { calls: bare.calls, session: { ...bare.session, sessionManager }, sessionManager };
}

describe("applyToolClamp records declared children", () => {
	it("records a child that declared an allowlist and keeps the names it listed", () => {
		const f = fakeSession();
		const resolved = applyToolClamp(f.session, { allowedTools: ["read"], inheritAll: true });
		expect(resolved).toEqual(["read"]);
		expect(f.calls).toEqual([["read"]]);
		expect(isToolDeclaredChild(f.sessionManager)).toBe(true);
	});

	it("records a child that declared an empty allowlist", () => {
		const f = fakeSession();
		const resolved = applyToolClamp(f.session, { allowedTools: [], alwaysAllow: ["ask"], inheritAll: true });
		expect(resolved).toEqual(["ask"]);
		expect(isToolDeclaredChild(f.sessionManager)).toBe(true);
	});

	it("records a child that declared only a non-empty denylist and narrows its base", () => {
		const f = fakeSession();
		const resolved = applyToolClamp(f.session, { disallowedTools: ["bash"], inheritAll: true });
		expect(resolved).toEqual(["read", "ask"]);
		expect(isToolDeclaredChild(f.sessionManager)).toBe(true);
	});

	it("records a declared child whether or not inheritAll is set", () => {
		const f = fakeSession();
		applyToolClamp(f.session, { allowedTools: ["read"] });
		expect(isToolDeclaredChild(f.sessionManager)).toBe(true);
	});

	it("does not record a child without a declaration and narrows what it inherits", () => {
		const f = fakeSession();
		const resolved = applyToolClamp(f.session, { inheritAll: true });
		expect(resolved).toEqual(["read", "bash", "ask"]);
		expect(isToolDeclaredChild(f.sessionManager)).toBe(false);
		const plain = fakeSession();
		expect(applyToolClamp(plain.session, {})).toBeUndefined();
		expect(plain.calls).toEqual([]);
		expect(isToolDeclaredChild(plain.sessionManager)).toBe(false);
	});

	it("does not record a child whose denylist is empty and narrows what it inherits", () => {
		const f = fakeSession();
		const resolved = applyToolClamp(f.session, { disallowedTools: [], inheritAll: true });
		expect(resolved).toEqual(["read", "bash", "ask"]);
		expect(isToolDeclaredChild(f.sessionManager)).toBe(false);
	});

	it("records only the session manager of the declaring child", () => {
		const declared = fakeSession();
		const inherited = fakeSession();
		applyToolClamp(declared.session, { allowedTools: ["read"], inheritAll: true });
		applyToolClamp(inherited.session, { inheritAll: true });
		expect(isToolDeclaredChild(declared.sessionManager)).toBe(true);
		expect(isToolDeclaredChild(inherited.sessionManager)).toBe(false);
		expect(isToolDeclaredChild({})).toBe(false);
	});

	it("returns the narrowed result for a session that has no session manager", () => {
		const f = bareSession();
		expect("sessionManager" in f.session).toBe(false);
		expect(applyToolClamp(f.session, { disallowedTools: ["bash"], inheritAll: true })).toEqual(["read", "ask"]);
		expect(applyToolClamp(f.session, { allowedTools: ["read"], inheritAll: true })).toEqual(["read"]);
		expect(applyToolClamp(f.session, { inheritAll: true })).toEqual(["read", "bash", "ask"]);
		expect(isToolDeclaredChild(undefined)).toBe(false);
	});

	it.each([null, "manager", 42, true])("returns the narrowed result when the session manager is %j", (manager) => {
		const f = fakeSession(TOOLS, manager);
		expect(applyToolClamp(f.session, { disallowedTools: ["bash"], inheritAll: true })).toEqual(["read", "ask"]);
		expect(isToolDeclaredChild(manager)).toBe(false);
	});

	it("shows the record through the package entry point", () => {
		const f = fakeSession();
		core.applyToolClamp(f.session, { allowedTools: ["read"], inheritAll: true });
		expect(core.isToolDeclaredChild(f.sessionManager)).toBe(true);
		expect(core.isToolDeclaredChild({})).toBe(false);
	});

	it("shares the record between separately loaded copies of the module", async () => {
		vi.resetModules();
		const writer = await import("../src/clamp.js");
		vi.resetModules();
		const reader = await import("../src/clamp.js");
		expect(writer.applyToolClamp).not.toBe(reader.applyToolClamp);
		const f = fakeSession();
		writer.applyToolClamp(f.session, { allowedTools: ["read"], inheritAll: true });
		expect(reader.isToolDeclaredChild(f.sessionManager)).toBe(true);
		expect(reader.isToolDeclaredChild({})).toBe(false);
	});
});

describe("applyToolClamp narrows the inherited base by exposure", () => {
	it("keeps unset, direct and model-only tools and drops codemode, deferred and hidden ones", () => {
		const f = fakeSession();
		expect(applyToolClamp(f.session, { inheritAll: true })).toEqual(["read", "bash", "ask"]);
		expect(f.calls).toEqual([["read", "bash", "ask"]]);
	});

	it("keeps alwaysAllow names in the inherited base even when their exposure is not direct", () => {
		const f = fakeSession();
		expect(applyToolClamp(f.session, { inheritAll: true, alwaysAllow: ["mcp__s__off", "extra"] })).toEqual([
			"read",
			"bash",
			"ask",
			"mcp__s__off",
			"extra",
		]);
	});

	it("keeps alwaysAllow names in a denylist-only base and still applies the denylist to them", () => {
		const f = fakeSession();
		expect(
			applyToolClamp(f.session, {
				disallowedTools: ["bash", "extra"],
				alwaysAllow: ["mcp__s__off", "extra"],
				warn: () => {},
			}),
		).toEqual(["read", "ask", "mcp__s__off"]);
	});

	it("keeps every non-direct name an explicit allowlist lists, records the child, and reports nothing unresolved", () => {
		const f = fakeSession();
		const warnings: string[] = [];
		const resolved = applyToolClamp(f.session, {
			allowedTools: ["read", "mcp__s__code", "mcp__s__lazy", "mcp__s__off"],
			inheritAll: true,
			warn: (m) => warnings.push(m),
		});
		expect(resolved).toEqual(["read", "mcp__s__code", "mcp__s__lazy", "mcp__s__off"]);
		expect(warnings).toEqual([]);
		expect(isToolDeclaredChild(f.sessionManager)).toBe(true);
	});

	it("does not report a denied non-direct name as unresolved", () => {
		const f = fakeSession();
		const warnings: string[] = [];
		const resolved = applyToolClamp(f.session, {
			disallowedTools: ["mcp__s__off", "ghost"],
			inheritAll: true,
			warn: (m) => warnings.push(m),
		});
		expect(resolved).toEqual(["read", "bash", "ask"]);
		expect(warnings).toEqual(["unresolved tool names: ghost — ignored"]);
	});

	it("treats a session whose tools carry no exposure as fully direct", () => {
		const tools = [{ name: "read" }, { name: "bash" }, { name: "edit" }];
		const f = fakeSession(tools);
		expect(applyToolClamp(f.session, { inheritAll: true })).toEqual(["read", "bash", "edit"]);
		const g = fakeSession(tools);
		expect(applyToolClamp(g.session, { disallowedTools: ["edit"] })).toEqual(["read", "bash"]);
		expect(isToolDeclaredChild(f.sessionManager)).toBe(false);
		expect(isToolDeclaredChild(g.sessionManager)).toBe(true);
	});
});

describe("computeResolvedToolNames with an inheritable subset", () => {
	const registry = ["a", "b", "c"];

	it("uses the subset only as the base of a denylist and resolves allowlists against the whole registry", () => {
		expect(computeResolvedToolNames(registry, { disallowedTools: ["a"] }, ["a", "c"])).toEqual({
			resolved: ["c"],
			unresolved: [],
		});
		expect(computeResolvedToolNames(registry, { allowedTools: ["b", "z"] }, ["a"])).toEqual({
			resolved: ["b"],
			unresolved: ["z"],
		});
	});
});
