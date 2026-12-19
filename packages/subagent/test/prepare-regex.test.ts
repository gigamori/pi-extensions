import { describe, it, expect } from "vitest";
import { buildPrepareArguments } from "../src/prepare.js";

const emptySnapshot = new Set<string>();
const prepare = buildPrepareArguments(emptySnapshot);

describe("Scenario 2: general-purpose name regex", () => {
	it("2-1: GeneralPurpose -> general-purpose", () => {
		const result = prepare({ agent: "GeneralPurpose", task: "test" });
		expect(result.agent).toBe("general-purpose");
	});

	it("2-2: generalPurpose -> general-purpose", () => {
		const result = prepare({ agent: "generalPurpose", task: "test" });
		expect(result.agent).toBe("general-purpose");
	});

	it("2-3: General-Purpose -> general-purpose", () => {
		const result = prepare({ agent: "General-Purpose", task: "test" });
		expect(result.agent).toBe("general-purpose");
	});

	it("2-4: general-purpose stays general-purpose", () => {
		const result = prepare({ agent: "general-purpose", task: "test" });
		expect(result.agent).toBe("general-purpose");
	});

	it("2-5: worker -> general-purpose (CC fallback, empty snapshot)", () => {
		const result = prepare({ agent: "worker", task: "test" });
		expect(result.agent).toBe("general-purpose");
	});

	it("2-6: general -> general-purpose (CC fallback, empty snapshot)", () => {
		const result = prepare({ agent: "general", task: "test" });
		expect(result.agent).toBe("general-purpose");
	});

	it("2-7: default -> general-purpose (CC fallback, empty snapshot)", () => {
		const result = prepare({ agent: "default", task: "test" });
		expect(result.agent).toBe("general-purpose");
	});

	it("2-8: GENERALPURPOSE -> passed through as-is (not matched)", () => {
		const result = prepare({ agent: "GENERALPURPOSE", task: "test" });
		expect(result.agent).toBe("GENERALPURPOSE");
	});

	it("2-9: General-purpose -> general-purpose", () => {
		const result = prepare({ agent: "General-purpose", task: "test" });
		expect(result.agent).toBe("general-purpose");
	});

	it("2-10: general-Purpose -> general-purpose", () => {
		const result = prepare({ agent: "general-Purpose", task: "test" });
		expect(result.agent).toBe("general-purpose");
	});
});
