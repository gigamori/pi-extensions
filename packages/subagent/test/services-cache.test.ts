import { describe, expect, it } from "vitest";
import { buildSubagentServicesKey } from "../src/subagent.js";

describe("buildSubagentServicesKey — cwd, declared extensions and system prompt", () => {
	it("produces distinct keys for distinct inputs and stable keys for equal inputs", () => {
		expect(buildSubagentServicesKey("/a", "p")).toBe(buildSubagentServicesKey("/a", "p"));
		expect(buildSubagentServicesKey("/a", "p")).not.toBe(buildSubagentServicesKey("/b", "p"));
		expect(buildSubagentServicesKey("/a", "p")).not.toBe(buildSubagentServicesKey("/a", "q"));
		expect(buildSubagentServicesKey("/a", "role A"), "the system prompt is part of the key, so two roles never share a services bundle").not.toBe(buildSubagentServicesKey("/a", "role B"));
	});

	it("differs by declared extensions and is order-insensitive", () => {
		expect(buildSubagentServicesKey("/a", "p", ["x", "y"])).toBe(buildSubagentServicesKey("/a", "p", ["y", "x"]));
		expect(buildSubagentServicesKey("/a", "p", ["x"])).not.toBe(buildSubagentServicesKey("/a", "p"));
		expect(buildSubagentServicesKey("/a", "p", ["x"])).not.toBe(buildSubagentServicesKey("/a", "p", ["x", "y"]));
	});
});

describe("buildSubagentServicesKey — skills", () => {
	it("is the key a skills-enabled child bundle is cached under, so a delete by this key reaches the bundle", async () => {
		const core = await import("@gigamori/pi-child-session-core");
		expect(buildSubagentServicesKey("/a", "p", ["x"], true)).toBe(core.buildChildServicesKey("/a", "p", ["x"], true, true));
		expect(buildSubagentServicesKey("/a", "p", ["x"], true)).not.toBe(core.buildChildServicesKey("/a", "p", ["x"], true));
	});
});
