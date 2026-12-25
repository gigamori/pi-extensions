/**
 * Google model ID checks: which Gemini and Gemma IDs take `thinkingLevel`, and which are Gemini 3 or later.
 *
 * Ported from pi's `packages/ai/src/api/google-model-id.ts` (MIT, Copyright (c) 2026 Earendil Inc.), pi v1.11.0
 * (`968e938`). pi-ai exports the file as `@earendil-works/pi-ai/api/google-model-id`, but pi's extension loader
 * aliases no `api/*` subpath, so an extension that imports it fails to load; the file is copied instead. A change
 * to the ID patterns there must be copied here. pi calls its own fallback temporary.
 */

/** Whether the model ID names a model that takes `thinkingLevel`: Gemini 3 Pro or Flash, Gemini 4+, Gemma 4. */
export function usesThinkingLevelById(modelId: string): boolean {
	const id = modelId.toLowerCase();
	return (
		// Match Gemini 3 Pro/Flash IDs with or without a minor version, such as
		// gemini-3-flash-preview, gemini-3.1-pro-preview, and gemini-3.8-flash.
		/gemini-3(?:\.\d+)?-(?:pro|flash)/.test(id) ||
		// Match Gemini 4 and later, such as gemini-4-argon (#10890).
		(getGeminiMajorVersion(id) ?? 0) >= 4 ||
		id === "gemini-flash-latest" ||
		id === "gemini-flash-lite-latest" ||
		// Match both hosted Gemma 4 naming forms: gemma-4-* and gemma4-*.
		/gemma-?4/.test(id)
	);
}

/** Whether the model ID names Gemini 3 or later by its version, such as gemini-3.1-pro or vendor-gemini-4-argon. */
export function isGemini3OrLaterById(modelId: string): boolean {
	return (getGeminiMajorVersion(modelId) ?? 0) >= 3;
}

/** The major version in a Gemini model ID, such as 4 for gemini-4-argon; undefined without one. */
export function getGeminiMajorVersion(modelId: string): number | undefined {
	// Unanchored: some hosts prefix the ID, e.g. randomprefix-gemini-4-argon (#12321).
	const match = modelId.toLowerCase().match(/gemini(?:-live)?-(\d+)/);
	if (!match) return undefined;
	return Number.parseInt(match[1], 10);
}
