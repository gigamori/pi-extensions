import { describe, expect, it } from "vitest";
import { pickLatestByVersion, resolveModelCascade, resolveModelSpec, resolveModelSpecStrict } from "../src/models.js";

interface FakeModel {
	id: string;
	provider?: string;
}

function fakeRegistry(models: FakeModel[]) {
	return {
		getAvailable: () => models,
		find: (provider: string, id: string) => models.find((m) => m.provider === provider && m.id === id),
	} as any;
}

describe("pickLatestByVersion", () => {
	it("picks the highest numeric version among prefix matches", () => {
		const picked = pickLatestByVersion([{ id: "claude-opus-4-1" }, { id: "claude-opus-4-8" }, { id: "claude-opus-4-5" }]);
		expect(picked?.id).toBe("claude-opus-4-8");
	});

	it("strips bracketed variant suffixes before comparing", () => {
		const picked = pickLatestByVersion([{ id: "claude-opus-4-8" }, { id: "claude-opus-4-8[1m]" }]);
		expect(picked?.id, "the bracketed variant suffix must be stripped before comparing; otherwise its digits win").toBe("claude-opus-4-8");
	});

	it("breaks an exact version tie by the shorter id regardless of order", () => {
		const picked = pickLatestByVersion([{ id: "claude-opus-4-8[1m]" }, { id: "claude-opus-4-8" }]);
		expect(picked?.id).toBe("claude-opus-4-8");
	});
});

describe("resolveModelSpec", () => {
	const registry = fakeRegistry([
		{ id: "claude-opus-4-1", provider: "anthropic" },
		{ id: "claude-opus-4-8", provider: "anthropic" },
		{ id: "claude-opus-4-8[1m]", provider: "anthropic" },
		{ id: "gemini-3-flash", provider: "google" },
	]);

	it("resolves an alias to the latest base model of the generation", () => {
		expect(resolveModelSpec("opus", registry)?.id).toBe("claude-opus-4-8");
	});

	it("resolves an exact id", () => {
		expect(resolveModelSpec("claude-opus-4-8[1m]", registry)?.id).toBe("claude-opus-4-8[1m]");
	});

	it("prefers a provider-qualified find when provider is given (router shape)", () => {
		expect(resolveModelSpec({ provider: "google", model: "gemini-3-flash" }, registry)?.id).toBe("gemini-3-flash");
	});

	it("falls through provider find to id resolution when provider does not match", () => {
		expect(resolveModelSpec({ provider: "nope", model: "claude-opus-4-8" }, registry)?.id).toBe("claude-opus-4-8");
	});

	it("keeps a provider-qualified strict resolution within that provider", () => {
		expect(resolveModelSpecStrict({ provider: "nope", model: "claude-opus-4-8" }, registry)).toBeUndefined();
		expect(resolveModelSpecStrict({ provider: "anthropic", model: "opus" }, registry)?.id).toBe("claude-opus-4-8");
	});

	it("returns undefined for absent or unresolvable specs", () => {
		expect(resolveModelSpec(undefined, registry)).toBeUndefined();
		expect(resolveModelSpec("", registry)).toBeUndefined();
		expect(resolveModelSpec("no-such-model", registry)).toBeUndefined();
	});
});

describe.each([
	["resolveModelSpec", resolveModelSpec],
	["resolveModelSpecStrict", resolveModelSpecStrict],
])("%s sonnet alias", (_name, resolve) => {
	const anthropicModels = [
		{ id: "claude-sonnet-4-5", provider: "anthropic" },
		{ id: "claude-sonnet-4-6", provider: "anthropic" },
		{ id: "claude-sonnet-5", provider: "anthropic" },
		{ id: "claude-sonnet-5-5", provider: "anthropic" },
	];

	it("prefers the SDK verbatim sonnet entry over anthropic family matches", () => {
		const sdkModel = { id: "sonnet", provider: "pi-claude-agent-sdk" };
		const registry = fakeRegistry([...anthropicModels, sdkModel]);
		expect(resolve("sonnet", registry)).toBe(sdkModel);
	});

	it("selects the latest sonnet across generations when the SDK entry is absent", () => {
		const registry = fakeRegistry(anthropicModels);
		expect(resolve("sonnet", registry)).toBe(anthropicModels[3]);
	});
});

describe("resolveModelCascade", () => {
	const registry = fakeRegistry([{ id: "claude-opus-4-8", provider: "anthropic" }]);
	const fallback = { id: "ctx-model" } as any;

	it("a present-but-unresolvable spec does not skip later specs (B1)", () => {
		const result = resolveModelCascade(["no-such", "claude-opus-4-8"], registry, fallback);
		expect(result.model?.id).toBe("claude-opus-4-8");
		expect(result.usedFallback).toBe(false);
	});

	it("uses the fallback with usedFallback=true when nothing resolves", () => {
		const result = resolveModelCascade(["no-such", undefined], registry, fallback);
		expect(result.model?.id).toBe("ctx-model");
		expect(result.usedFallback).toBe(true);
	});
});
