/**
 * Standalone pi CLI entry of decision-models: registers the decision servers of the older
 * `servers` list in `<agentDir>/extensions/decision-models/config.json` (and of the workspace file in a
 * trusted workspace), offers the `decision_model` codemode tool and the
 * `/decision-models` command.
 *
 * Hosts with their own settings import `createDecisionModelsExtension` and pass
 * `{ config, command: false }` instead of loading this entry. Extensions that use a
 * decision model define the use with `defineDecisionRole`, answer collection requests
 * with `answerDecisionRoles`, and call it with `classifyWithRole`.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createDecisionModelsExtension } from "./extension.js";

export {
	type ClassifyWithRoleOptions,
	classifyWithRole,
	type DecisionClassifyContext,
	type DecisionClassifyOutcome,
	type DecisionFailureCause,
	type DecisionModelRegistry,
	type DecisionResolution,
	type DecisionResolveCause,
	resolveDecisionModel,
} from "./classify.js";
export {
	type DecisionModelsConfig,
	type DecisionRoleBinding,
	type DecisionServerConfig,
	EMPTY_DECISION_MODELS_CONFIG,
	mergeDecisionModelsConfig,
	parseDecisionModelsConfig,
	type ReadDecisionModelsConfigInput,
	readConfigFile,
	readDecisionModelsConfig,
	registrableServers,
	removeServerFromConfigFile,
	userDecisionModelsConfigPath,
	workspaceDecisionModelsConfigPath,
	writeRoleBinding,
	writeServerModels,
} from "./config.js";
export {
	createDecisionModelsExtension,
	DECISION_MODEL_TOOL_NAME,
	type DecisionModelsExtensionOptions,
	type DecisionModelToolResult,
} from "./extension.js";
export {
	buildDecisionClassifierEntry,
	DECISION_SERVER_API,
	decisionServerRootUrl,
	isDecisionClassifierEntry,
	type ModelsJsonDecisionServer,
	modelsJsonPath,
	OLDER_PI_WARNING,
	parseModelsJson,
	readModelsJsonDecisionServers,
	type WriteDecisionServerOptions,
	type WriteDecisionServerResult,
	writeDecisionServerToModelsJson,
} from "./models-json.js";
export {
	createDecisionServerProvider,
	decisionServerInferenceUrl,
	isDecisionServerProvider,
	KEYLESS_API_KEY,
} from "./provider.js";
export {
	answerDecisionRoles,
	collectDecisionRoles,
	DECISION_ROLES_CHANNEL,
	type DecisionRole,
	type DecisionRoleEntry,
	type DecisionRoleMeasured,
	type DecisionRolesRequest,
	defineDecisionRole,
	listDecisionRoles,
} from "./roles.js";
export { checkDecisionServer, type DecisionServerCheck } from "./server-check.js";

export default function (pi: ExtensionAPI): void {
	createDecisionModelsExtension()(pi);
}
