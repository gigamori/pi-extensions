import { describe, expect, it } from "vitest";
import { buildSubagentDescription } from "../src/description.js";
import { EFFORT_LEVELS } from "@gigamori/pi-child-session-core";
import { buildSubagentParams } from "../src/types.js";

const THINKING_LEVELS = ["inherit", "off", "minimal", "low", "medium", "high", "xhigh", "max"];

describe("effort vocabulary", () => {
	it("is basic/pro/ultra and shares no token with the thinking levels", () => {
		expect([...EFFORT_LEVELS]).toEqual(["basic", "pro", "ultra"]);
		for (const effort of EFFORT_LEVELS) {
			expect(THINKING_LEVELS).not.toContain(effort);
		}
	});

	it("states a difficulty criterion for every configured level in the description", () => {
		const description = buildSubagentDescription([], "user", false, [...EFFORT_LEVELS]);
		expect(description).toContain("## Execution effort (optional)");
		expect(description).toContain(
			"- `basic`: mechanical extraction, formatting, or simple transformation with no ambiguity to judge",
		);
		expect(description).toContain("- `pro`: normal analysis, implementation, or writing; use this when uncertain");
		expect(description).toContain("- `ultra`: design, diagnosis, critical review, or replanning");
	});

	it("lists only the configured levels, not the whole vocabulary", () => {
		const description = buildSubagentDescription([], "user", false, ["basic"]);
		expect(description).toContain("- `basic`:");
		expect(description).not.toContain("- `pro`:");
		expect(description).not.toContain("- `ultra`:");
	});

	it("states a difficulty criterion for every level in the schema description", () => {
		const schema = buildSubagentParams([...EFFORT_LEVELS]) as any;
		const text = schema.properties.effort.description as string;
		expect(text).toContain("basic: mechanical extraction or transformation");
		expect(text).toContain("pro: normal analysis, implementation, or writing");
		expect(text).toContain("ultra: design, diagnosis, or critical review");
	});

	it("omits effort with no profiles and exposes configured values in every mode", () => {
		const withoutProfiles = buildSubagentParams([]) as any;
		const withBasic = buildSubagentParams(["basic"]) as any;
		expect(withoutProfiles.properties.effort).toBeUndefined();
		expect(withBasic.properties.effort.enum).toEqual(["basic"]);
		expect(withBasic.properties.tasks.items.properties.effort.enum).toEqual(["basic"]);
		expect(withBasic.properties.chain.items.properties.effort.enum).toEqual(["basic"]);
	});
});
