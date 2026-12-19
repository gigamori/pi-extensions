import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "vitest";
import { fallbackModelLimits, parseModelsCache } from "../index.ts";

function modelInfo(value: string, resolvedModel?: string): ModelInfo {
	return { value, displayName: value, description: value, ...(resolvedModel ? { resolvedModel } : {}) };
}

describe("fallbackModelLimits", () => {
	it.each([
		{ value: "haiku", resolvedModel: "claude-haiku-5-5", contextWindow: 1_000_000, maxTokens: 128_000 },
		{ value: "haiku", resolvedModel: undefined, contextWindow: 1_000_000, maxTokens: 128_000 },
		{ value: "haiku", resolvedModel: "claude-haiku-4-5-20251001", contextWindow: 200_000, maxTokens: 32_000 },
		{ value: "claude-haiku-4-5-20251001", resolvedModel: undefined, contextWindow: 200_000, maxTokens: 32_000 },
		{ value: "sonnet", resolvedModel: "claude-sonnet-5-5", contextWindow: 967_000, maxTokens: 64_000 },
		{ value: "default", resolvedModel: "claude-opus-5-5", contextWindow: 1_000_000, maxTokens: 64_000 },
	])("$value -> $resolvedModel", ({ value, resolvedModel, contextWindow, maxTokens }) => {
		expect(fallbackModelLimits(modelInfo(value, resolvedModel))).toEqual({ contextWindow, maxTokens });
	});
});

describe("parseModelsCache", () => {
	const models = [modelInfo("haiku", "claude-haiku-5-5")];

	it("returns the list written by the running SDK version", () => {
		expect(parseModelsCache({ sdkVersion: "0.3.295", models }, "0.3.295")).toEqual(models);
	});

	it("ignores a list written by another SDK version", () => {
		expect(parseModelsCache({ sdkVersion: "0.3.286", models }, "0.3.295")).toBeUndefined();
	});

	it("ignores the bare-array form, whose version is unknown", () => {
		expect(parseModelsCache(models, "0.3.295")).toBeUndefined();
	});

	it("ignores entries without value or displayName", () => {
		expect(parseModelsCache({ sdkVersion: "0.3.295", models: [{ value: "haiku" }] }, "0.3.295")).toBeUndefined();
	});
});
