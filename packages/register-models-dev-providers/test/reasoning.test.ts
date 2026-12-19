import { describe, expect, it } from "vitest";
import { completionsSendsNativeEffort, getEffortThinkingLevelMap } from "../src/reasoning.js";

describe("getEffortThinkingLevelMap", () => {
	it("maps listed levels to themselves and the rest to unsupported", () => {
		expect(getEffortThinkingLevelMap([{ type: "effort", values: ["low", "high", "max"] }])).toEqual({
			off: null,
			minimal: null,
			low: "low",
			medium: null,
			high: "high",
			xhigh: null,
			max: "max",
		});
	});

	it("turns thinking off with none when models.dev lists it", () => {
		expect(getEffortThinkingLevelMap([{ type: "effort", values: ["none", "high"] }])?.off).toBe("none");
	});

	it("gives no map for options without effort values or without a level pi knows", () => {
		expect(getEffortThinkingLevelMap([{ type: "toggle" }])).toBeUndefined();
		expect(getEffortThinkingLevelMap([{ type: "effort", values: ["default", null] }])).toBeUndefined();
		expect(getEffortThinkingLevelMap([])).toBeUndefined();
	});
});

describe("completionsSendsNativeEffort", () => {
	it("is true for a host pi does not treat specially and false for the ones it does", () => {
		expect(completionsSendsNativeEffort("https://api.example.com/v1")).toBe(true);
		expect(completionsSendsNativeEffort("https://api.deepseek.com")).toBe(false);
		expect(completionsSendsNativeEffort("https://openrouter.ai/api/v1")).toBe(false);
	});
});
