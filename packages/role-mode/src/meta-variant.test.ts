import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { buildInjection, mergeConfig, validateConfig } from "./index.js";

const CONFIG = {
	meta: "META_ROLELESS",
	meta_role: "META_ROLE",
	common: "COMMON",
	modes: { plan: { body: "PLAN_BODY" } },
};

describe("buildInjection — header variant selection", () => {
	it("mode-only turn gets the role-less header", () => {
		const out = buildInjection({ mode: "plan" }, CONFIG);
		expect(out.startsWith("META_ROLELESS\n\n")).toBe(true);
		expect(out).toContain("PLAN_BODY");
		expect(out).not.toContain("META_ROLE\n");
	});

	it("role-only turn gets the two-axis header", () => {
		const out = buildInjection({ role: "engineer" }, CONFIG);
		expect(out).toBe("META_ROLE\n\nrole: engineer");
	});

	it("mode + role turn gets the two-axis header", () => {
		const out = buildInjection({ mode: "plan", role: "engineer" }, CONFIG);
		expect(out.startsWith("META_ROLE\n\n")).toBe(true);
		expect(out).toContain("role: engineer");
		expect(out).toContain("mode: plan");
		expect(out).toContain("PLAN_BODY");
	});

	it("role + unknown mode still gets the role variant", () => {
		const out = buildInjection({ mode: "nope", role: "engineer" }, CONFIG);
		expect(out).toBe("META_ROLE\n\nrole: engineer");
	});

	it("stale pre-split config (no meta_role) degrades to meta for role turns", () => {
		const stale = { meta: "OLD_BOTH_AXES", common: "COMMON", modes: CONFIG.modes };
		const out = buildInjection({ role: "engineer" }, stale);
		expect(out).toBe("OLD_BOTH_AXES\n\nrole: engineer");
	});
});

describe("mergeConfig — pre-split single-`meta` overlay back-compat", () => {
	it("overlay with only meta supplies BOTH variants", () => {
		const merged = mergeConfig(CONFIG, { meta: "CUSTOM" });
		expect(merged.meta).toBe("CUSTOM");
		expect(merged.meta_role).toBe("CUSTOM");
	});

	it("overlay with both fields keeps each", () => {
		const merged = mergeConfig(CONFIG, { meta: "CUSTOM", meta_role: "CUSTOM_ROLE" });
		expect(merged.meta).toBe("CUSTOM");
		expect(merged.meta_role).toBe("CUSTOM_ROLE");
	});

	it("overlay with only meta_role keeps base meta", () => {
		const merged = mergeConfig(CONFIG, { meta_role: "CUSTOM_ROLE" });
		expect(merged.meta).toBe("META_ROLELESS");
		expect(merged.meta_role).toBe("CUSTOM_ROLE");
	});
});

describe("validateConfig — meta_role is required", () => {
	it("missing meta_role fails loudly", () => {
		const { ok, errors } = validateConfig({ meta: "M", common: "C", modes: CONFIG.modes });
		expect(ok).toBe(false);
		expect(errors).toContain("meta_role is missing or empty");
	});

	it("both variants present passes", () => {
		const { ok } = validateConfig(CONFIG);
		expect(ok).toBe(true);
	});
});

describe("default-modes.yaml — boundary contract (both fields, distinct variants)", () => {
	const yamlPath = join(dirname(fileURLToPath(import.meta.url)), "default-modes.yaml");
	const parsed = parseYaml(readFileSync(yamlPath, "utf8")) as {
		meta?: string;
		meta_role?: string;
	};

	it("carries both meta and meta_role", () => {
		expect(typeof parsed.meta).toBe("string");
		expect(typeof parsed.meta_role).toBe("string");
	});

	it("meta is the role-less variant (Mode axis only)", () => {
		expect(parsed.meta).toContain("Precedence: Mode > User.");
		expect(parsed.meta).not.toContain("Role");
	});

	it("meta_role is the two-axis variant", () => {
		expect(parsed.meta_role).toContain("Role: WHO you are");
		expect(parsed.meta_role).toContain("Precedence: Mode > User > Role.");
	});
});
