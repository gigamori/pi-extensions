import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "vitest";
import { THINKING_LOCKED_MODEL_IDS, isThinkingLockedModel } from "../thinking-locked.ts";





const OBSERVED: { value: string; resolvedModel: string; stripped: boolean }[] = [
	{ value: "default", resolvedModel: "claude-opus-5-5", stripped: true },
	{ value: "opus", resolvedModel: "claude-opus-5-5", stripped: true },
	{ value: "opus", resolvedModel: "claude-opus-5-6", stripped: true },
	{ value: "sonnet", resolvedModel: "claude-sonnet-5-5", stripped: true },
	{ value: "claude-fable-5-1", resolvedModel: "claude-fable-5-1", stripped: true },
	{ value: "claude-fable-5", resolvedModel: "claude-fable-5", stripped: true },
	{ value: "haiku", resolvedModel: "claude-haiku-5-5", stripped: true },
	{ value: "haiku", resolvedModel: "claude-haiku-4-5-20251001", stripped: false },
	{ value: "claude-sonnet-5", resolvedModel: "claude-sonnet-5", stripped: false },
	{ value: "claude-opus-5", resolvedModel: "claude-opus-5", stripped: false },
	{ value: "claude-opus-4-8", resolvedModel: "claude-opus-4-8", stripped: false },
	{ value: "claude-opus-4-7", resolvedModel: "claude-opus-4-7", stripped: false },
	{ value: "claude-opus-4-6", resolvedModel: "claude-opus-4-6", stripped: false },
	{ value: "claude-sonnet-4-6", resolvedModel: "claude-sonnet-4-6", stripped: false },
];

function modelInfo(value: string, resolvedModel?: string): ModelInfo {
	return { value, displayName: value, description: value, ...(resolvedModel ? { resolvedModel } : {}) };
}

describe("isThinkingLockedModel", () => {
	it.each(OBSERVED)("$value -> $resolvedModel: locked=$stripped", ({ value, resolvedModel, stripped }) => {
		expect(isThinkingLockedModel(modelInfo(value, resolvedModel))).toBe(stripped);
	});

	it("matches on the alias alone when no resolvedModel is reported", () => {
		expect(isThinkingLockedModel(modelInfo("claude-fable-5-1"))).toBe(true);
		expect(isThinkingLockedModel(modelInfo("claude-opus-5"))).toBe(false);
	});

	it("matches on resolvedModel alone when the alias says nothing", () => {
		expect(isThinkingLockedModel(modelInfo("default", "claude-sonnet-5-5"))).toBe(true);
	});

	it("tolerates a context-window suffix and letter case", () => {
		expect(isThinkingLockedModel(modelInfo("default", "claude-opus-5-5[1m]"))).toBe(true);
		expect(isThinkingLockedModel(modelInfo("Claude-Fable-5"))).toBe(true);
	});

	it("does not let the opus-5 family match the opus-5-5 entry", () => {
		expect(isThinkingLockedModel(modelInfo("opus[1m]", "claude-opus-5[1m]"))).toBe(false);
	});
});

describe("THINKING_LOCKED_MODEL_IDS", () => {
	it("lists exactly the model families observed to strip thinking", () => {
		expect([...THINKING_LOCKED_MODEL_IDS].sort()).toEqual(["fable", "haiku-5-5", "opus-5-5", "opus-5-6", "sonnet-5-5"]);
	});
});
