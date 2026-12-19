/**
 * Standalone pi CLI entry of register-models-dev-providers: registers the models.dev
 * providers listed in `<agentDir>/extensions/register-models-dev-providers/config.json`
 * as native providers `models-dev/<id>`.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createRegisterModelsDevProvidersExtension } from "./extension.js";

export { type RegisterModelsDevConfig, readRegisterModelsDevConfig } from "./config.js";
export { convertModelsDevProvider } from "./convert.js";
export { createRegisterModelsDevProvidersExtension, type RegisterModelsDevProvidersOptions } from "./extension.js";

export default function (pi: ExtensionAPI): Promise<void> {
	return createRegisterModelsDevProvidersExtension()(pi);
}
