import { describe, expect, it } from "vitest";
import { buildCatalog, selectExtensions } from "../src/catalog.js";
import { applyToolClamp, computeResolvedToolNames } from "../src/clamp.js";
import { parseAgentDeclaration, parseForkSkillDeclaration, parseModelList } from "../src/declarations.js";
import { buildChildServicesKey, getChildServices } from "../src/services.js";
import {
	buildToolClampAllowlist,
	formatUnhonoredDenyWarnings,
	formatWidenedToolWarnings,
	resolveDeclaredDenylist,
	resolveDeclaredTools,
	splitToolSpecifier,
} from "../src/tool-names.js";

const REGISTRY = ["read", "bash", "edit", "write", "grep", "find", "ls", "wiki_write"];

describe("computeResolvedToolNames", () => {
	it("no allow/deny → no clamp (inherit all)", () => {
		const r = computeResolvedToolNames(REGISTRY, {});
		expect(r.resolved).toBeUndefined();
		expect(r.unresolved).toEqual([]);
	});

	it("allowlist resolves against the registry, extension tools included", () => {
		const r = computeResolvedToolNames(REGISTRY, { allowedTools: ["read", "wiki_write"] });
		expect(r.resolved).toEqual(["read", "wiki_write"]);
	});

	it("denylist alone subtracts from the full registry", () => {
		const r = computeResolvedToolNames(REGISTRY, { disallowedTools: ["bash", "write"] });
		expect(r.resolved).toEqual(["read", "edit", "grep", "find", "ls", "wiki_write"]);
	});

	it("resolved = (tools ?? all) − disallowedTools", () => {
		const r = computeResolvedToolNames(REGISTRY, {
			allowedTools: ["read", "bash", "wiki_write"],
			disallowedTools: ["bash"],
		});
		expect(r.resolved).toEqual(["read", "wiki_write"]);
	});

	it("unresolved names are reported, not silently dropped", () => {
		const r = computeResolvedToolNames(REGISTRY, { allowedTools: ["read", "no_such_tool"] });
		expect(r.unresolved).toEqual(["no_such_tool"]);
		expect(r.resolved).toEqual(["read"]);
	});

	it("alwaysAllow rides on top of the allowlist but still yields to deny", () => {
		const r = computeResolvedToolNames(REGISTRY, {
			allowedTools: ["read"],
			alwaysAllow: ["subagent", "bash"],
			disallowedTools: ["bash"],
		});
		expect(r.resolved).toEqual(["read", "subagent"]);
	});
});

describe("declaration parsing — per-artifact key dialects", () => {
	it("agent def uses camelCase keys", () => {
		const d = parseAgentDeclaration({
			tools: "read, wiki_write",
			disallowedTools: ["bash"],
			extensions: ["@gigamori/pi-llm-wiki"],
		});
		expect(d.tools).toEqual(["read", "wiki_write"]);
		expect(d.disallowedTools).toEqual(["bash"]);
		expect(d.extensions).toEqual(["@gigamori/pi-llm-wiki"]);
	});

	it("fork SKILL.md uses kebab-case keys", () => {
		const d = parseForkSkillDeclaration({
			"allowed-tools": ["read", "bash"],
			"disallowed-tools": "bash",
			extensions: "@gigamori/pi-llm-wiki",
		});
		expect(d.tools).toEqual(["read", "bash"]);
		expect(d.disallowedTools).toEqual(["bash"]);
		expect(d.extensions).toEqual(["@gigamori/pi-llm-wiki"]);
	});

	it("absent keys stay undefined (undefined ≠ empty list)", () => {
		const d = parseAgentDeclaration({});
		expect(d.tools).toBeUndefined();
		expect(d.disallowedTools).toBeUndefined();
		expect(d.extensions).toBeUndefined();
	});
});

describe("selectExtensions — omitted = default set, explicit = subset", () => {
	const factory = { name: "wiki", factory: () => {} };
	const catalog = buildCatalog([
		{ id: "@gigamori/pi-llm-wiki", paths: ["/x/llm-wiki/dist/index.js"], factory },
		{ id: "local:permission-gate", factory: { name: "permission-gate", factory: () => {} } },
	]);

	it("declaration omitted + defaultAll → whole catalog (pi-studio parity)", () => {
		const s = selectExtensions(catalog, undefined, { defaultAll: true, warn: () => {} });
		expect(s.ids.sort()).toEqual(["@gigamori/pi-llm-wiki", "local:permission-gate"]);
		expect(s.paths).toEqual(["/x/llm-wiki/dist/index.js"]);
		expect(s.factories).toHaveLength(2);
	});

	it("declaration omitted + !defaultAll → empty (CLI)", () => {
		const s = selectExtensions(catalog, undefined, { defaultAll: false, warn: () => {} });
		expect(s.ids).toEqual([]);
	});

	it("unknown declared id → fail-visible warning, never a silent drop", () => {
		const warnings: string[] = [];
		const s = selectExtensions(catalog, ["@gigamori/pi-nope"], { defaultAll: false, warn: (m) => warnings.push(m) });
		expect(s.ids).toEqual([]);
		expect(s.warnings).toHaveLength(1);
		expect(warnings[0]).toContain("@gigamori/pi-nope");
	});

	it("self id is excluded from the default set and warns when declared", () => {
		const withSelf = buildCatalog([
			{ id: "@gigamori/pi-subagent", paths: ["/x/subagent/dist/index.js"] },
			{ id: "@gigamori/pi-llm-wiki", paths: ["/x/llm-wiki/dist/index.js"] },
		]);
		const opts = { defaultAll: true, excludedIds: ["@gigamori/pi-subagent"], warn: () => {} };
		expect(selectExtensions(withSelf, undefined, opts).ids).toEqual(["@gigamori/pi-llm-wiki"]);
		const declared = selectExtensions(withSelf, ["@gigamori/pi-subagent"], { ...opts, defaultAll: false });
		expect(declared.ids).toEqual([]);
		expect(declared.warnings).toHaveLength(1);
	});
});

describe("selectExtensions mandatory — host-mandated union", () => {
	const factory = { name: "wiki", factory: () => {} };
	const mandatoryFactory = { name: "permission-gate", factory: () => {} };
	const catalog = buildCatalog([
		{ id: "@gigamori/pi-llm-wiki", paths: ["/x/llm-wiki/dist/index.js"], factory },
		{ id: "local:permission-gate", factory: mandatoryFactory, mandatory: true },
	]);

	it("declared subset that omits the mandatory id → mandatory is unioned in, no warn", () => {
		const s = selectExtensions(catalog, ["@gigamori/pi-llm-wiki"], { defaultAll: false, warn: () => {} });
		expect(s.ids.sort()).toEqual(["@gigamori/pi-llm-wiki", "local:permission-gate"]);
		expect(s.warnings).toEqual([]);
	});

	it("declared subset that already includes the mandatory id → no duplicate factory", () => {
		const s = selectExtensions(catalog, ["local:permission-gate"], { defaultAll: false, warn: () => {} });
		expect(s.ids).toEqual(["local:permission-gate"]);
		expect(s.factories).toEqual([mandatoryFactory]);
	});

	it("explicit extensions: [] → mandatory overrides the opt-out AND warns (the sole warn case)", () => {
		const warnings: string[] = [];
		const s = selectExtensions(catalog, [], { defaultAll: true, warn: (m) => warnings.push(m) });
		expect(s.ids).toEqual(["local:permission-gate"]);
		expect(s.warnings).toHaveLength(1);
		expect(warnings[0]).toContain("local:permission-gate");
	});

	it("declaration omitted + !defaultAll (CLI shape) → mandatory still unions in, no warn (R1)", () => {
		const s = selectExtensions(catalog, undefined, { defaultAll: false, warn: () => {} });
		expect(s.ids).toEqual(["local:permission-gate"]);
		expect(s.warnings).toEqual([]);
	});

	it("mandatory id in excludedIds → excluded wins (excluded > mandatory); not a reachable production path today ; asserted as a defensive invariant for future embedders", () => {
		const s = selectExtensions(catalog, [], {
			defaultAll: true,
			excludedIds: ["local:permission-gate"],
			warn: () => {},
		});
		expect(s.ids).toEqual([]);
	});

	it("CLI-shaped catalog entries (no mandatory flag) are unaffected", () => {
		const cliCatalog = buildCatalog([{ id: "@gigamori/pi-llm-wiki", paths: ["/x"] }]);
		const s = selectExtensions(cliCatalog, [], { defaultAll: true, warn: () => {} });
		expect(s.ids).toEqual([]);
		expect(s.warnings).toEqual([]);
	});

	it("mandatory entries are placed first (catalog order), ahead of declared ids", () => {
		const s = selectExtensions(catalog, ["@gigamori/pi-llm-wiki"], { defaultAll: false, warn: () => {} });
		expect(s.ids).toEqual(["local:permission-gate", "@gigamori/pi-llm-wiki"]);
	});
});

describe("buildChildServicesKey", () => {
	it("differs by declared extensions and is order-insensitive", () => {
		const a = buildChildServicesKey("/cwd", "role", ["b", "a"]);
		const b = buildChildServicesKey("/cwd", "role", ["a", "b"]);
		const c = buildChildServicesKey("/cwd", "role", ["a"]);
		const d = buildChildServicesKey("/cwd", "role");
		expect(a).toBe(b);
		expect(a).not.toBe(c);
		expect(c).not.toBe(d);
	});

	it("does not alias across fields when a cwd contains spaces", () => {
		expect(buildChildServicesKey("/a b", "c"), "a non-space delimiter keeps these apart; without it both flatten to the same key").not.toBe(buildChildServicesKey("/a", "c", ["b"]));
		expect(buildChildServicesKey("/a b", "c")).not.toBe(buildChildServicesKey("/a", "b c"));
	});

	it("differs by projectTrusted, and omitted defaults to the trusted (true) key", () => {
		const trusted = buildChildServicesKey("/cwd", "role", ["a"], true);
		const untrusted = buildChildServicesKey("/cwd", "role", ["a"], false);
		const omitted = buildChildServicesKey("/cwd", "role", ["a"]);
		expect(trusted).not.toBe(untrusted);
		expect(omitted).toBe(trusted);
	});
});

describe("getChildServices — projectTrusted threads into the child settingsManager", () => {
	it("projectTrusted: false makes the child settingsManager report untrusted", async () => {
		const services = await getChildServices(new Map(), {
			cwd: process.cwd(),
			systemPrompt: "",
			projectTrusted: false,
		});
		expect(services.settingsManager.isProjectTrusted()).toBe(false);
	});

	it("projectTrusted: true (or omitted) keeps the child settingsManager trusted", async () => {
		const trusted = await getChildServices(new Map(), { cwd: process.cwd(), systemPrompt: "", projectTrusted: true });
		const omitted = await getChildServices(new Map(), { cwd: process.cwd(), systemPrompt: "" });
		expect(trusted.settingsManager.isProjectTrusted()).toBe(true);
		expect(omitted.settingsManager.isProjectTrusted()).toBe(true);
	});
});

describe("absent = default, empty enumeration = empty set", () => {
	it("toNameList preserves an explicit empty array (allow nothing / bring nothing)", () => {
		expect(parseAgentDeclaration({ tools: [] }).tools).toEqual([]);
		expect(parseForkSkillDeclaration({ "allowed-tools": [] }).tools).toEqual([]);
		expect(parseAgentDeclaration({ extensions: [] }).extensions).toEqual([]);
	});

	it("null / empty comma-string still mean unspecified", () => {
		expect(parseAgentDeclaration({ tools: null as unknown }).tools).toBeUndefined();
		expect(parseAgentDeclaration({ tools: "" }).tools).toBeUndefined();
		expect(parseAgentDeclaration({ tools: " , " }).tools).toBeUndefined();
	});

	it("clamp: allowedTools [] allows nothing but alwaysAllow", () => {
		const r = computeResolvedToolNames(REGISTRY, { allowedTools: [], alwaysAllow: ["subagent"] });
		expect(r.resolved).toEqual(["subagent"]);
		const bare = computeResolvedToolNames(REGISTRY, { allowedTools: [] });
		expect(bare.resolved).toEqual([]);
	});

	it("clamp: disallowedTools [] is equivalent to no denylist", () => {
		const r = computeResolvedToolNames(REGISTRY, { disallowedTools: [] });
		expect(r.resolved).toBeUndefined();
	});

	it("catalog: declared [] loads nothing even under parity defaults", () => {
		const catalog = buildCatalog([{ id: "@gigamori/pi-llm-wiki", paths: ["/x"] }]);
		const s = selectExtensions(catalog, [], { defaultAll: true, warn: () => {} });
		expect(s.ids).toEqual([]);
		expect(s.warnings).toEqual([]);
	});
});

describe("parseModelList (MF1-MF3: ordered model fallback list)", () => {
	it("single string normalizes to a one-element list (backward compatible)", () => {
		expect(parseModelList("opus")).toEqual(["opus"]);
	});

	it("comma string and array both preserve declaration ORDER (fallback priority)", () => {
		expect(parseModelList("claude-opus-4-8, opus, gemini-3-flash-preview")).toEqual([
			"claude-opus-4-8",
			"opus",
			"gemini-3-flash-preview",
		]);
		expect(parseModelList(["z-last", "a-first"])).toEqual(["z-last", "a-first"]);
	});

	it("empty array / absent / non-string mean UNSPECIFIED (MF3: inherit flow, not decision-17 empty set)", () => {
		expect(parseModelList([])).toBeUndefined();
		expect(parseModelList(undefined)).toBeUndefined();
		expect(parseModelList(null)).toBeUndefined();
		expect(parseModelList("")).toBeUndefined();
		expect(parseModelList(42)).toBeUndefined();
	});
});

describe("applyToolClamp inheritAll (F1)", () => {
	function fakeSession(registry: string[]) {
		const calls: string[][] = [];
		return {
			calls,
			session: {
				getAllTools: () => registry.map((name) => ({ name })),
				setActiveToolsByName: (names: string[]) => calls.push(names),
			},
		};
	}

	it("no declaration → activates the full registry ∪ alwaysAllow", () => {
		const f = fakeSession(["read", "bash"]);
		const resolved = applyToolClamp(f.session, { inheritAll: true, alwaysAllow: ["subagent"] });
		expect(resolved?.sort()).toEqual(["bash", "read", "subagent"]);
		expect(f.calls).toHaveLength(1);
	});

	it("explicit empty allowlist → activates alwaysAllow only", () => {
		const f = fakeSession(["read", "bash", "subagent"]);
		const resolved = applyToolClamp(f.session, { allowedTools: [], alwaysAllow: ["subagent"], inheritAll: true });
		expect(resolved).toEqual(["subagent"]);
	});
});

describe("splitToolSpecifier", () => {
	it("an entry without a specifier keeps its name and reports none", () => {
		expect(splitToolSpecifier("Read")).toEqual({ raw: "Read", name: "Read" });
	});

	it("splits the leading name from the specifier and keeps the specifier verbatim", () => {
		expect(splitToolSpecifier("Bash(git:*)")).toEqual({ raw: "Bash(git:*)", name: "Bash", specifier: "git:*" });
	});

	it("a specifier containing spaces stays whole", () => {
		expect(splitToolSpecifier("Bash(uv run python *)").specifier).toBe("uv run python *");
	});

	it("nested parens are tracked to the matching close", () => {
		expect(splitToolSpecifier("Bash(foo(bar))").specifier).toBe("foo(bar)");
	});

	it("an unbalanced opening paren degrades instead of throwing", () => {
		expect(splitToolSpecifier("Bash(git:*")).toEqual({ raw: "Bash(git:*", name: "Bash", specifier: "git:*" });
	});

	it("an empty specifier is still a specifier (distinguishable from none)", () => {
		expect(splitToolSpecifier("Bash()").specifier).toBe("");
	});
});

describe("tool entry splitting — whitespace outside parens", () => {
	it("Claude Code's space-separated allowed-tools splits per tool, specifiers intact", () => {
		const d = parseForkSkillDeclaration({
			"allowed-tools": "Bash(uv run python *) Bash(mv *) Read Write Edit",
		});
		expect(d.tools).toEqual(["Bash(uv run python *)", "Bash(mv *)", "Read", "Write", "Edit"]);
	});

	it("comma-separated declarations split exactly as before", () => {
		expect(parseAgentDeclaration({ tools: "read,bash" }).tools).toEqual(["read", "bash"]);
		expect(parseAgentDeclaration({ tools: "Bash(git:*), Read" }).tools).toEqual(["Bash(git:*)", "Read"]);
	});

	it("array elements are split with the same rule", () => {
		expect(parseForkSkillDeclaration({ "allowed-tools": ["Read Write", "Bash(mv *)"] }).tools).toEqual([
			"Read",
			"Write",
			"Bash(mv *)",
		]);
	});

	it("empty-declaration semantics survive the splitter", () => {
		expect(parseAgentDeclaration({ tools: [] }).tools).toEqual([]);
		expect(parseAgentDeclaration({ tools: "" }).tools).toBeUndefined();
		expect(parseAgentDeclaration({}).tools).toBeUndefined();
	});

	it("extensions and model are NOT whitespace-split (npm names / model ids carry no specifier)", () => {
		expect(parseAgentDeclaration({ extensions: "@gigamori/pi-llm-wiki" }).extensions).toEqual([
			"@gigamori/pi-llm-wiki",
		]);
		expect(parseModelList("claude-opus-5[1m]")).toEqual(["claude-opus-5[1m]"]);
	});
});

describe("resolveDeclaredTools", () => {
	it("a specifier resolves to its leading name and is recorded as widened", () => {
		const r = resolveDeclaredTools(["Bash(git:*)", "Read"]);
		expect(r.tools.sort()).toEqual(["bash", "read"]);
		expect(r.customNames).toEqual([]);
		expect(r.widened.map((w) => w.raw)).toEqual(["Bash(git:*)"]);
	});

	it("capitalized and aliased names resolve (the skill-fork gap: raw entries matched nothing)", () => {
		expect(resolveDeclaredTools(["Read"]).tools).toEqual(["read"]);
		expect(resolveDeclaredTools(["readfile", "glob"]).tools.sort()).toEqual(["find", "read"]);
	});

	it("WebFetch maps to the SDK tool name and stays unresolved without it (acceptance criterion: WebFetch → empty set)", () => {
		const r = resolveDeclaredTools(["WebFetch"]);
		expect(r.tools, "the CC Web name is mapped to the SDK tool name, not to a built-in").toEqual([]);
		expect(r.customNames).toEqual(["claude_web_fetch"]);
		expect(computeResolvedToolNames(REGISTRY, { allowedTools: r.customNames }).resolved, "a registry without the Claude Agent SDK tool still yields the empty set").toEqual([]);
	});

	it("extension-registered custom names pass through, specifier stripped", () => {
		const r = resolveDeclaredTools(["read", "wiki_write(page:*)"]);
		expect(r.tools).toEqual(["read"]);
		expect(r.customNames).toEqual(["wiki_write"]);
	});

	it("entries collapsing onto the same tool are deduped", () => {
		expect(resolveDeclaredTools(["Bash(git:*)", "Bash(npm:*)", "bash"]).tools).toEqual(["bash"]);
	});

	it("an alias shadows a same-named extension tool (built-in parity wins)", () => {
		const r = resolveDeclaredTools(["glob"]);
		expect(r.tools, "`glob` always resolves to the built-in `find`; an extension tool named `glob` is unreachable from frontmatter").toEqual(["find"]);
		expect(r.customNames).toEqual([]);
	});

	it("a malformed entry with no name is kept for the clamp's unresolved warning, not dropped silently", () => {
		const r = resolveDeclaredTools(["(x)", "read"]);
		expect(r.tools).toEqual(["read"]);
		expect(r.customNames).toEqual(["(x)"]);
		expect(computeResolvedToolNames(REGISTRY, { allowedTools: [...r.tools, ...r.customNames] }).unresolved).toEqual(
			["(x)"],
		);
	});

	it("absent / empty declaration yields the full built-in set (callers keep undefined vs [] distinct)", () => {
		expect(resolveDeclaredTools(undefined).tools).toEqual([
			"read",
			"bash",
			"edit",
			"write",
			"grep",
			"find",
			"ls",
			"powershell",
		]);
		expect(resolveDeclaredTools([]).tools).toHaveLength(8);
	});

	it("end-to-end: a CC-shaped fork declaration no longer clamps the child to nothing", () => {
		const d = parseForkSkillDeclaration({ "allowed-tools": "Bash(uv run python *) Read Write" });
		const r = resolveDeclaredTools(d.tools);
		const clamped = computeResolvedToolNames(REGISTRY, { allowedTools: [...r.tools, ...r.customNames] });
		expect(clamped.resolved?.sort()).toEqual(["bash", "read", "write"]);
		expect(clamped.unresolved).toEqual([]);
	});
});

describe("formatWidenedToolWarnings", () => {
	it("reports a widened grant that the child actually holds", () => {
		const r = resolveDeclaredTools(["Bash(git:*)"]);
		const lines = formatWidenedToolWarnings(r.widened, ["bash", "read"]);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("permission WIDENED");
		expect(lines[0]).toContain("Bash(git:*)");
		expect(lines[0]).toContain("'bash'");
	});

	it("stays silent for a specifier whose tool was dropped by the clamp (no grant to report)", () => {
		const r = resolveDeclaredTools(["WebFetch(https://*)"]);
		expect(formatWidenedToolWarnings(r.widened, ["read"])).toEqual([]);
	});

	it("stays silent when no entry carried a specifier", () => {
		const r = resolveDeclaredTools(["read", "bash"]);
		expect(formatWidenedToolWarnings(r.widened, ["read", "bash"])).toEqual([]);
	});
});

describe("buildToolClampAllowlist — the shared child-session call-site contract", () => {
	it("undefined declaration → no allowlist (inherit every active tool)", () => {
		expect(buildToolClampAllowlist(undefined)).toEqual({ allowedTools: undefined, widened: [] });
	});

	it("explicit empty declaration → empty allowlist, NOT the full built-in set", () => {
		expect(buildToolClampAllowlist([])).toEqual({ allowedTools: [], widened: [] });
	});

	it("a declared list is resolved and carries its widened entries forward", () => {
		const r = buildToolClampAllowlist(["Bash(git:*)", "Read", "wiki_write"]);
		expect(r.allowedTools?.sort()).toEqual(["bash", "read", "wiki_write"]);
		expect(r.widened.map((w) => w.raw)).toEqual(["Bash(git:*)"]);
	});

	it("feeds the clamp end-to-end: declared list survives, widening is reported once", () => {
		const calls: string[][] = [];
		const warns: string[] = [];
		const session = {
			getAllTools: () => REGISTRY.map((name) => ({ name })),
			setActiveToolsByName: (names: string[]) => calls.push(names),
		};
		const { allowedTools, widened } = buildToolClampAllowlist(["Bash(git:*)", "Read", "WebFetch"]);
		const active = applyToolClamp(session, { allowedTools, inheritAll: true, warn: (m) => warns.push(m) });
		for (const line of formatWidenedToolWarnings(widened, active ?? [])) warns.push(line);

		expect(active?.sort()).toEqual(["bash", "read"]);
		expect(calls).toHaveLength(1);
		expect(warns.filter((w) => w.startsWith("unresolved tool names"))).toHaveLength(1);
		expect(warns.filter((w) => w.startsWith("permission WIDENED"))).toHaveLength(1);
	});

	it("empty declaration reaching the clamp keeps the child at nothing (regression guard for the 3-way branch)", () => {
		const calls: string[][] = [];
		const session = {
			getAllTools: () => REGISTRY.map((name) => ({ name })),
			setActiveToolsByName: (names: string[]) => calls.push(names),
		};
		const { allowedTools } = buildToolClampAllowlist([]);
		expect(applyToolClamp(session, { allowedTools, inheritAll: true })).toEqual([]);
	});
});

describe("resolveDeclaredDenylist — disallowedTools normalization", () => {
	it("a capitalized builtin name now resolves — the motivating bug (Read was previously unresolved and the denial did nothing)", () => {
		const r = resolveDeclaredDenylist(["Read"]);
		expect(r.disallowedTools).toEqual(["read"]);
		expect(r.unhonoredSpecifiers).toEqual([]);
	});

	it("aliases resolve the same as the allowlist side", () => {
		expect(resolveDeclaredDenylist(["readfile", "Glob"]).disallowedTools?.sort()).toEqual(["find", "read"]);
	});

	it("a non-builtin name passes through as-written (matches the child registry, not normalized further)", () => {
		expect(resolveDeclaredDenylist(["wiki_write"]).disallowedTools).toEqual(["wiki_write"]);
	});

	it("a specifier is EXCLUDED from disallowedTools, not resolved to its leading name (would deny more than declared)", () => {
		const r = resolveDeclaredDenylist(["Bash(git:*)"]);
		expect(r.disallowedTools).toEqual([]);
		expect(r.unhonoredSpecifiers.map((e) => e.raw)).toEqual(["Bash(git:*)"]);
	});

	it("a specifier on a non-builtin custom name is excluded the same way", () => {
		const r = resolveDeclaredDenylist(["wiki_write(page:*)"]);
		expect(r.disallowedTools).toEqual([]);
		expect(r.unhonoredSpecifiers.map((e) => e.raw)).toEqual(["wiki_write(page:*)"]);
	});

	it("a malformed nameless entry is kept as raw text, NOT treated as a specifier case (mirrors F5: never drop silently)", () => {
		const r = resolveDeclaredDenylist(["(x)", "bash"]);
		expect(r.disallowedTools).toEqual(["(x)", "bash"]);
		expect(r.unhonoredSpecifiers).toEqual([]);
	});

	it("undefined passes through unchanged", () => {
		expect(resolveDeclaredDenylist(undefined)).toEqual({ disallowedTools: undefined, unhonoredSpecifiers: [] });
	});

	it("[] passes through unchanged ([] ≡ no denylist, not the full built-in set)", () => {
		expect(resolveDeclaredDenylist([])).toEqual({ disallowedTools: [], unhonoredSpecifiers: [] });
	});
});

describe("formatUnhonoredDenyWarnings", () => {
	it("reports a specifier deny whose bare tool is still active (the denial silently did nothing)", () => {
		const r = resolveDeclaredDenylist(["Bash(git:*)"]);
		const lines = formatUnhonoredDenyWarnings(r.unhonoredSpecifiers, ["bash", "read"]);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("denial NOT applied");
		expect(lines[0]).toContain("Bash(git:*)");
		expect(lines[0]).toContain("use 'bash'");
	});

	it("stays silent when the bare tool was never active (nothing to warn about — not a misreport of a working denial)", () => {
		const r = resolveDeclaredDenylist(["Bash(git:*)"]);
		expect(formatUnhonoredDenyWarnings(r.unhonoredSpecifiers, ["read"])).toEqual([]);
	});

	it("stays silent when no deny entry carried a specifier", () => {
		const r = resolveDeclaredDenylist(["read", "bash"]);
		expect(formatUnhonoredDenyWarnings(r.unhonoredSpecifiers, ["read", "bash"])).toEqual([]);
	});

	it("the warning text names the resolved bare tool, not a hardcoded 'bash' (m1: tool-agnostic wording)", () => {
		const r = resolveDeclaredDenylist(["Edit(src/**)"]);
		const lines = formatUnhonoredDenyWarnings(r.unhonoredSpecifiers, ["edit"]);
		expect(lines[0]).toContain("use 'edit'");
	});
});

describe("end-to-end: allow + deny normalization feeding the same clamp, no double warning", () => {
	it("an allow specifier that widens and a deny specifier that fails to narrow each warn exactly once", () => {
		const warns: string[] = [];
		const session = {
			getAllTools: () => REGISTRY.map((name) => ({ name })),
			setActiveToolsByName: () => {},
		};
		const { allowedTools, widened } = buildToolClampAllowlist(["Bash(git:*)", "Read", "Write"]);
		const { disallowedTools, unhonoredSpecifiers } = resolveDeclaredDenylist(["Bash(npm:*)"]);
		const active = applyToolClamp(session, {
			allowedTools,
			disallowedTools,
			inheritAll: true,
			warn: (m) => warns.push(m),
		});

		expect(active?.sort()).toEqual(["bash", "read", "write"]);

		for (const line of formatWidenedToolWarnings(widened, active ?? [])) warns.push(line);
		for (const line of formatUnhonoredDenyWarnings(unhonoredSpecifiers, active ?? [])) warns.push(line);

		expect(warns.filter((w) => w.includes("Bash(git:*)"))).toHaveLength(1);
		expect(warns.filter((w) => w.includes("Bash(npm:*)"))).toHaveLength(1);
		expect(warns, "exactly one warning per specifier entry — the clamp's own unresolved-name warning must not double-report").toHaveLength(2);
	});

	it("Read now denies correctly through the full clamp (regression guard for the original bug)", () => {
		const session = {
			getAllTools: () => REGISTRY.map((name) => ({ name })),
			setActiveToolsByName: () => {},
		};
		const { disallowedTools } = resolveDeclaredDenylist(["Read"]);
		const active = applyToolClamp(session, {
			allowedTools: ["read", "bash", "write"],
			disallowedTools,
			inheritAll: true,
		});
		expect(active?.sort()).toEqual(["bash", "write"]);
	});
});
