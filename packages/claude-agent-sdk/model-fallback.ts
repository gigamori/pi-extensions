// Bootstrap model list, extracted from index.ts so a test can pin it (same reason paths.ts
// is its own module). This list is what pi's model picker — and with it the thinking-level
// gate — is built from until the async supportedModels() refresh lands, so an entry that
// under-declares a model silently narrows the picker at every startup.

import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";

// Minimal static fallback (mirrors observed supportedModels() under subscription auth) used
// until the async refresh resolves, or if it fails.
export const FALLBACK_MODEL_INFOS: ModelInfo[] = [
	{
		value: "default",
		displayName: "Claude (default)",
		description: "Default Claude model",
		supportsEffort: true,
		supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
		supportsAdaptiveThinking: true,
		supportsAutoMode: true,
	},
	{
		value: "sonnet",
		displayName: "Claude Sonnet",
		description: "Claude Sonnet",
		supportsEffort: true,
		supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
		supportsAdaptiveThinking: true,
	},
	{
		value: "haiku",
		displayName: "Claude Haiku",
		description: "Claude Haiku",
		supportsEffort: true,
		supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
		supportsAdaptiveThinking: true,
	},
];
