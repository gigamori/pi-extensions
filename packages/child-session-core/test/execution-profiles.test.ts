import { describe, expect, it } from "vitest";
import { parseExecutionProfiles, resolveExecutionCandidate } from "../src/execution-profiles.js";

function registry(models: any[]) {
	return {
		find: (provider: string, id: string) => models.find((model) => model.provider === provider && model.id === id),
		getAvailable: () => models,
	} as any;
}

describe("execution profiles", () => {
	it("preserves candidate order and per-candidate thinking policies", () => {
		const result = parseExecutionProfiles({
			ultra: {
				candidates: [
					{ model: "primary", thinking: "high" },
					{ model: "fallback", thinking: "medium" },
				],
			},
		});
		expect(result.errors).toEqual([]);
		expect(result.profiles.ultra?.candidates).toEqual([
			{ model: "primary", thinking: "high" },
			{ model: "fallback", thinking: "medium" },
		]);
	});

	it("rejects malformed profiles without retaining a partial profile", () => {
		const result = parseExecutionProfiles({
			basic: { candidates: [{ model: "", thinking: "low" }] },
			unknown: { candidates: [{ model: "x", thinking: "low" }] },
		});
		expect(result.profiles).toEqual({});
		expect(result.errors).toHaveLength(2);
	});

	it("uses a later candidate when the earlier candidate lacks the requested thinking level", () => {
		const profile = parseExecutionProfiles({
			ultra: {
				candidates: [
					{ model: "first", thinking: "high" },
					{ model: "second", thinking: "medium" },
				],
			},
		}).profiles.ultra!;
		const resolved = resolveExecutionCandidate(
			profile,
			registry([
				{ id: "first", provider: "test", reasoning: false },
				{ id: "second", provider: "test", reasoning: true },
			]),
			undefined,
		);
		expect(resolved?.model.id).toBe("second");
		expect(resolved?.thinkingLevel).toBe("medium");
	});

	it("uses inherited thinking only when the host supplied a level", () => {
		const profile = parseExecutionProfiles({
			pro: { candidates: [{ model: "worker", thinking: "inherit" }] },
		}).profiles.pro!;
		const models = [{ id: "worker", provider: "test", reasoning: true }];
		expect(resolveExecutionCandidate(profile, registry(models), undefined)).toBeUndefined();
		expect(resolveExecutionCandidate(profile, registry(models), "high")?.thinkingLevel).toBe("high");
	});
});
