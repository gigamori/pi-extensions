import { describe, expect, it } from "vitest";
import { hasModelsDevShape, modelsDevCost, normalizeModelsDevModel } from "../src/models-dev.js";
import { v2Model } from "./fixtures.js";

describe("hasModelsDevShape", () => {
	it("accepts an entry with the fields conversion reads", () => {
		expect(hasModelsDevShape(v2Model({ id: "m", api: {} }))).toBe(true);
	});

	it.each([
		["a missing id", { type: "chat", modalities: { input: [] }, api: {} }],
		["missing modalities", { id: "m", type: "chat", api: {} }],
		["a missing api", { id: "m", type: "chat", modalities: { input: [] } }],
		["null", null],
	])("rejects an entry with %s", (_name, entry) => {
		expect(hasModelsDevShape(entry)).toBe(false);
	});
});

describe("normalizeModelsDevModel", () => {
	it("skips api entries without a base URL", () => {
		const entry = v2Model({ id: "m", api: { "chat-completions": { base_url: "https://a.example/v1" } } });
		(entry.api as Record<string, unknown>).responses = {};
		expect(normalizeModelsDevModel(entry).apis.map((api) => api.protocol)).toEqual(["chat-completions"]);
	});

	it("reads image modalities with a subtype", () => {
		expect(normalizeModelsDevModel(v2Model({ id: "m", image: true, api: {} })).imageInput).toBe(true);
		expect(normalizeModelsDevModel(v2Model({ id: "m", api: {} })).imageInput).toBe(false);
	});
});

describe("modelsDevCost", () => {
	it("treats missing rates as free and fills tier gaps from the base rates", () => {
		expect(modelsDevCost({})).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		expect(modelsDevCost({ input: 1, output: 2, tiers: [{ above: 10, input: 3 }] }).tiers).toEqual([
			{ inputTokensAbove: 10, input: 3, output: 2, cacheRead: 0, cacheWrite: 0 },
		]);
	});
});
