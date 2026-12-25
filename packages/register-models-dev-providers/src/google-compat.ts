/**
 * The Google compat flags of a model converted for pi's `google-generative-ai` API: whether it sends
 * `thinkingLevel` or a token budget, and whether it needs tool call IDs and supports strict tools.
 *
 * Ported from `applyGoogleFamilyRules` in pi's `packages/ai/catalog/families/google.ts` (MIT, Copyright (c) 2026
 * Earendil Inc.), pi v1.11.0 (`968e938`); pi-ai does not export it. pi v1.11.0 reads all three flags and falls
 * back to the model ID without them; pi v1.8.0 to v1.10.0 read only `supportsStrictMode`. Three differences from
 * the original, each to keep a request from getting worse than the one pi sends without the flags:
 * - An ID that names neither Gemini nor Gemma gets no flags. The original writes `requiresToolCallId: false`, but
 *   the fallback sends tool call IDs for `claude-*` and `gpt-oss-*`.
 * - A Gemini ID with a version below 3 is decided by its ID, never by its effort values.
 * - Effort values switch a model to `thinkingLevel` only when they list all of minimal, low, medium and high.
 *   Without a level map pi sends those four as they are, so a missing one would reach the host unlisted.
 */

import { getGeminiMajorVersion, isGemini3OrLaterById, usesThinkingLevelById } from "./google-model-id.js";
import type { ModelsDevReasoningOption } from "./models-dev.js";
import { getEffortThinkingLevelMap } from "./reasoning.js";

/** The levels pi offers a model that has no level map. */
const LEVELS_OFFERED_WITHOUT_MAP = ["minimal", "low", "medium", "high"] as const;

export interface GoogleCompat {
	thinkingConfig: "level" | "budget";
	requiresToolCallId: boolean;
	supportsStrictMode: boolean;
}

/** The flags for a model of the generate-content protocol; undefined when the ID is not a Gemini or Gemma one. */
export function googleCompat(
	modelId: string,
	reasoningOptions: readonly ModelsDevReasoningOption[],
): GoogleCompat | undefined {
	const id = modelId.toLowerCase();
	if (!id.includes("gemini") && !id.includes("gemma")) return undefined;
	const major = getGeminiMajorVersion(modelId);
	const levels = major !== undefined && major < 3 ? undefined : getEffortThinkingLevelMap(reasoningOptions);
	const gemini3OrLater = isGemini3OrLaterById(modelId) || (levels !== undefined && id.includes("gemini"));
	const takesLevel =
		usesThinkingLevelById(modelId) ||
		(levels !== undefined && LEVELS_OFFERED_WITHOUT_MAP.every((level) => levels[level] != null));
	return {
		thinkingConfig: takesLevel ? "level" : "budget",
		requiresToolCallId: gemini3OrLater,
		supportsStrictMode: gemini3OrLater,
	};
}
