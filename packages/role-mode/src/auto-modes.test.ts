import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { buildInjection, detectSlugs, validateConfig } from "./index.js";

const path = join(dirname(fileURLToPath(import.meta.url)), "default-modes.yaml");
const config = parseYaml(readFileSync(path, "utf8"));
const inject = (mode: string) => buildInjection(detectSlugs(`mode:${mode}`), config);

describe("built-in auto modes and decision gates", () => {
	it("includes the three new modes without aliases and validates", () => {
		expect(Object.keys(config.modes)).toHaveLength(15);
		for (const mode of ["auto-plan", "auto-execute", "auto-survey"]) {
			expect(config.modes[mode].aliases).toBeUndefined();
		}
		expect(validateConfig(config)).toEqual({ ok: true, errors: [] });
	});

	it.each(["auto-plan", "auto-execute", "auto-survey"])("injects AUTO for %s", (mode) => {
		const output = inject(mode);
		expect(output).toContain(`mode: ${mode}`);
		expect(output).toContain("- AUTO: one viable path");
		expect(output).not.toContain("- ASK: unresolved material ambiguity");
	});

	it.each(["plan", "execute", "survey", "implement"])("injects ASK for %s", (mode) => {
		const output = inject(mode);
		expect(output).toContain(`mode: ${mode}`);
		expect(output).toContain("- ASK: unresolved material ambiguity");
		expect(output).not.toContain("- AUTO: one viable path");
	});

	it("includes the execute-class declaration only for auto-execute", () => {
		expect(inject("auto-execute")).toContain("- EXECUTE-CLASS:");
		expect(inject("auto-plan")).not.toContain("- EXECUTE-CLASS:");
		expect(inject("auto-survey")).not.toContain("- EXECUTE-CLASS:");
	});

	it("does not inject an unknown auto mode", () => {
		expect(inject("auto-debug")).toBe("");
	});
});
