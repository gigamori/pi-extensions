import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { buildInjection, detectSlugs } from "./index.js";

const CONFIG = {
	meta: "META_ROLELESS",
	meta_role: "META_ROLE",
	common: "COMMON",
	subagent: "SUBAGENT DELEGATION rules",
	modes: {
		survey: { body: "SURVEY_BODY" },
		execute: { body: "EXECUTE_BODY" },
		debug: { body: "DEBUG_BODY", aliases: ["verify"] },
	},
};

const inject = (text: string) => buildInjection(detectSlugs(text), CONFIG);

describe("detectSlugs — suffix segments", () => {
	it("splits the suffix off and lowercases only the mode name", () => {
		expect(detectSlugs("mode:survey/subagent look into it")).toEqual({
			mode: "survey",
			modeSuffix: ["subagent"],
		});
	});

	it("echoes segment case verbatim while the name is normalized", () => {
		expect(detectSlugs("mode:EXECUTE/Opus apply the fix")).toEqual({
			mode: "execute",
			modeSuffix: ["Opus"],
		});
	});

	it("keeps a bare slug free of the new field", () => {
		expect(detectSlugs("mode:survey investigate")).toEqual({ mode: "survey" });
	});

	it("a backticked suffixed slug is a mention, not an invocation", () => {
		expect(detectSlugs("it stopped because of `mode:survey/subagent` rules")).toEqual({});
	});
});

describe("buildInjection — suffix echo and conditional delegation text", () => {
	it("echoes the suffix and injects the delegation rules", () => {
		const out = inject("mode:survey/subagent look into the failure");
		expect(out).toContain("mode: survey/subagent");
		expect(out).toContain("SUBAGENT DELEGATION");
	});

	it("a bare mode slug does not pull in the delegation rules", () => {
		const out = inject("mode:survey investigate the build failure");
		expect(out).toContain("mode: survey");
		expect(out).not.toContain("SUBAGENT DELEGATION");
	});

	it("no-suffix injection is byte-identical to the pre-suffix behaviour", () => {
		expect(
			inject("mode:survey investigate"),
			"a turn that opts into no suffix must receive byte-identical injection",
		).toBe(buildInjection({ mode: "survey" }, CONFIG));
	});

	it("multi-segment suffixes are echoed verbatim", () => {
		const out = inject("mode:execute/subagent/opus apply the fix");
		expect(out).toContain("mode: execute/subagent/opus");
		expect(out).toContain("SUBAGENT DELEGATION");
	});

	it("a model-only suffix still delegates", () => {
		const out = inject("mode:execute/opus apply the fix");
		expect(out).toContain("mode: execute/opus");
		expect(out).toContain("SUBAGENT DELEGATION");
	});

	it("an alias resolves by name but displays as typed, suffix included", () => {
		const out = inject("mode:verify/subagent check this");
		expect(out).toContain("mode: verify/subagent");
		expect(out).toContain("DEBUG_BODY");
		expect(out).toContain("SUBAGENT DELEGATION");
	});

	it("an unresolvable mode drops the suffix along with the name", () => {
		expect(inject("mode:nonexistent/subagent do something")).toBe("");
	});

	it("a suffixed slug at the end of the prompt still injects", () => {
		const out = inject("investigate the build failure mode:survey/subagent");
		expect(out).toContain("mode: survey/subagent");
		expect(out).toContain("SUBAGENT DELEGATION");
	});

	it("role and a suffixed mode combine, keeping the two-axis header", () => {
		const out = inject('role:"senior engineer" mode:survey/subagent hello');
		expect(out.startsWith("META_ROLE\n\n")).toBe(true);
		expect(out).toContain("role: senior engineer");
		expect(out).toContain("mode: survey/subagent");
		expect(out).toContain("SUBAGENT DELEGATION");
	});

	it("the delegation text precedes the strict footer", () => {
		const out = inject("mode:survey/subagent look into it");
		expect(out.indexOf("SUBAGENT DELEGATION")).toBeLessThan(out.indexOf("[STRICT]"));
	});

	it("a defaults file predating the key injects no section at all", () => {
		const { subagent: _dropped, ...stale } = CONFIG;
		const out = buildInjection(detectSlugs("mode:survey/subagent go"), stale);
		expect(out).toContain("mode: survey/subagent");
		expect(out).not.toContain("SUBAGENT DELEGATION");
		expect(
			out,
			"a defaults file predating the key degrades to no section at all, not to an empty block",
		).not.toContain("\n\n\n");
	});
});

describe("default-modes.yaml — boundary contract (the generator carries _subagent)", () => {
	const yamlPath = join(dirname(fileURLToPath(import.meta.url)), "default-modes.yaml");
	const parsed = parseYaml(readFileSync(yamlPath, "utf8")) as { subagent?: string };

	it("carries a non-empty subagent block", () => {
		expect(typeof parsed.subagent).toBe("string");
		expect((parsed.subagent ?? "").trim()).not.toBe("");
	});

	it("the block is the delegation semantics, not some other file", () => {
		expect(parsed.subagent).toContain("SUBAGENT DELEGATION");
	});
});
