/**
 * Standalone pi CLI entry of model-prompts: append system prompt fragments from
 * `<agentDir>/model-prompts/*.md` whose frontmatter `provider` / `model` globs match
 * the session's selected model (nothing is appended otherwise).
 *
 * Global-only by design: this entry never reads a project's `.pi/model-prompts/`,
 * whatever permissions the session has (`--approve` included). Hosts that gate
 * project resources on trust (pi-studio) import `createModelPromptsExtension` and
 * pass `{ exploreProject: true }` instead of loading this entry.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createModelPromptsExtension } from "./model-prompts.js";

export {
	createModelPromptsExtension,
	type GlobList,
	globToRegExp,
	MODEL_PROMPTS_DIR,
	type ModelPromptRule,
	type ModelPromptsOptions,
	mergeModelPromptFiles,
	parseModelPromptFile,
	ruleMatches,
} from "./model-prompts.js";

export default function (pi: ExtensionAPI): void {
	createModelPromptsExtension()(pi);
}
