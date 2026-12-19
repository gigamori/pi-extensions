/**
 * Thinking levels of a converted model: the effort values models.dev lists, mapped to
 * pi's levels, and whether the host an `openai-completions` model talks to receives them.
 *
 * `getEffortThinkingLevelMap` is ported from pi's `packages/ai/catalog/reasoning.ts`
 * (MIT, Copyright (c) 2026 Earendil Inc.).
 */

import type { ThinkingLevel, ThinkingLevelMap } from "@earendil-works/pi-ai";
import type { ModelsDevReasoningOption } from "./models-dev.js";

const THINKING_LEVELS: readonly ThinkingLevel[] = ["minimal", "low", "medium", "high", "xhigh", "max"];

/**
 * Converts models.dev verified effort values into Pi's selectable thinking levels.
 * Values without a Pi equivalent (`default` and JSON `null`) are intentionally
 * omitted.
 */
export function getEffortThinkingLevelMap(options: readonly ModelsDevReasoningOption[]): ThinkingLevelMap | undefined {
	const effortValues = options.flatMap((option) => (option.type === "effort" ? option.values : []));
	if (effortValues.length === 0) return undefined;

	const supported = new Set(effortValues);
	if (!THINKING_LEVELS.some((level) => supported.has(level)) && !supported.has("none")) return undefined;

	const map: ThinkingLevelMap = { off: supported.has("none") ? "none" : null };
	for (const level of THINKING_LEVELS) {
		map[level] = supported.has(level) ? level : null;
	}
	return map;
}

/**
 * URL fragments for which pi's `openai-completions` API does not send `reasoning_effort`
 * in its default form: the host changes how thinking is sent (`thinkingFormat`) or is
 * known to reject the field (`supportsReasoningEffort: false`). A copy of the nine host
 * checks of `detectCompat` in pi's `packages/ai/src/api/openai-completions.ts`
 * (DeepSeek, Ant Ling, Z.ai, Together, OpenRouter, xAI, Moonshot, Cloudflare AI Gateway,
 * NVIDIA); `detectCompat` is not exported, so a change there must be copied here.
 */
const NON_DEFAULT_EFFORT_HOSTS: readonly string[] = [
	"api.ant-ling.com",
	"api.z.ai",
	"open.bigmodel.cn",
	"api.together.ai",
	"api.together.xyz",
	"openrouter.ai",
	"api.x.ai",
	"api.moonshot.",
	"gateway.ai.cloudflare.com",
	"integrate.api.nvidia.com",
];

/** Whether pi sends the thinking level as `reasoning_effort` to this `openai-completions` base URL. */
export function completionsSendsNativeEffort(baseUrl: string): boolean {
	// pi lowercases the URL for the DeepSeek check only.
	if (baseUrl.toLowerCase().includes("deepseek.com")) return false;
	return !NON_DEFAULT_EFFORT_HOSTS.some((host) => baseUrl.includes(host));
}
