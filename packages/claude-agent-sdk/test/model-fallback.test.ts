import { describe, expect, it } from "vitest";
import { FALLBACK_MODEL_INFOS } from "../model-fallback.ts";





const OBSERVED: Record<string, { effortLevels: string[]; adaptive: boolean }> = {
	default: { effortLevels: ["low", "medium", "high", "xhigh", "max"], adaptive: true },
	sonnet: { effortLevels: ["low", "medium", "high", "xhigh", "max"], adaptive: true },
	haiku: { effortLevels: ["low", "medium", "high", "xhigh", "max"], adaptive: true },
};

describe("FALLBACK_MODEL_INFOS", () => {
	it("covers the observed models, in order", () => {
		expect(FALLBACK_MODEL_INFOS.map((info) => info.value)).toEqual(Object.keys(OBSERVED));
	});

	it("declares the capabilities observed for each model", () => {
		for (const info of FALLBACK_MODEL_INFOS) {
			const observed = OBSERVED[info.value];
			expect(info.supportedEffortLevels ?? []).toEqual(observed.effortLevels);
			expect(Boolean(info.supportsAdaptiveThinking)).toBe(observed.adaptive);
		}
	});
});
