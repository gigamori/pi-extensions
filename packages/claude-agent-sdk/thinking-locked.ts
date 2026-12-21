// Which models cannot have extended thinking turned off, extracted from index.ts so a test can
// pin it (same reason model-fallback.ts is its own module). A model matched here is registered
// with `thinkingLevelMap: { off: null }`, so pi's picker drops a level the CLI would discard.

import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";

// Models whose extended thinking cannot be turned off through this SDK. Wire-verified:
// `thinking: {type:"disabled"}`, `settings.alwaysThinkingEnabled: false`, and both together
// all produce an identical request with the `thinking` field stripped and an
// `output_config.effort` substituted by the CLI. From CLI 2.1.302 (SDK 0.3.302, 2026-10-19) the field
// is replaced by `{type:"adaptive",display:"updates"}` instead of stripped, with the same effort.
//   fable       effort "high"    (2026-08-02; re-verified 2026-10-01 on claude-fable-5-1 and claude-fable-5)
//   opus-5-5    effort "medium"  (2026-10-01; what `default` and `opus` resolved to)
//   opus-5-6    effort "medium"  (2026-12-22, CLI 2.1.354; what `opus` resolves to, and the model
//                                 of the requests a `default` call sent)
//   sonnet-5-5  effort "medium"  (2026-10-01; what `sonnet` resolves to)
//   haiku-5-5   effort "medium"  (2026-10-10, CLI 2.1.295; what `haiku` resolves to)
// claude-opus-5, claude-sonnet-5, claude-opus-4-x, claude-sonnet-4-6 and claude-haiku-4-5 keep
// `thinking: {type:"disabled"}` on the wire (2026-10-01; claude-haiku-4-5 2026-10-10, CLI 2.1.286,
// when `haiku` still resolved to it), so they are not listed. ModelInfo
// exposes no capability flag for this (only supportsEffort / supportedEffortLevels /
// supportsAdaptiveThinking / supportsFastMode / supportsAutoMode), so the list is matched by id
// — same convention as the haiku/sonnet checks in index.ts. pi's own model catalog encodes the
// same fact as `thinkingLevelMap: { off: null }`.
export const THINKING_LOCKED_MODEL_IDS = ["fable", "opus-5-5", "opus-5-6", "sonnet-5-5", "haiku-5-5"];

// `value` may be an alias ("default") whose `resolvedModel` names the real model
// ("claude-opus-5[1m]"). Both are checked so an account whose default resolves to a
// thinking-locked model is still caught.
export function isThinkingLockedModel(info: ModelInfo): boolean {
	const id = info.value.toLowerCase();
	const resolved = info.resolvedModel?.toLowerCase() ?? "";
	return THINKING_LOCKED_MODEL_IDS.some((needle) => id.includes(needle) || resolved.includes(needle));
}
