/**
 * The classifier provider of one decision server. It follows pi's built-in llama.cpp
 * provider: a native provider whose models answer through the TypeSafe System One API
 * at `<url>/v1/systemone`, with the key from pi's credential store and `"local"` when
 * there is none.
 */

import type { ApiKeyCredential, ClassifierModel, Provider, ProviderStreamOptions } from "@earendil-works/pi-ai";
import { typesafeSystemOneApi } from "@earendil-works/pi-ai/api/typesafe-system-one.lazy";
import { stream, streamSimple } from "@earendil-works/pi-ai/compat";
import type { DecisionServerConfig } from "./config.js";

/**
 * Marks providers made here. `Symbol.for` so that a copy of this package loaded by
 * another extension (or a child session's copy of a host provider) still recognizes it.
 */
const DECISION_SERVER_PROVIDER = Symbol.for("@gigamori/pi-decision-models/provider");

/**
 * Context window reported for the registered models. The server is not asked for it,
 * so the value is informational only.
 */
export const DEFAULT_CONTEXT_WINDOW = 8192;

/** Key used when no credential is stored, as pi's llama.cpp provider does. */
export const KEYLESS_API_KEY = "local";

/** `<url>/v1`, the base URL the System One API appends `systemone` to. */
export function decisionServerInferenceUrl(url: string): string {
	return `${url.replace(/\/+$/u, "")}/v1`;
}

/** Whether a registered provider was made by this package. */
export function isDecisionServerProvider(provider: unknown): boolean {
	return (
		typeof provider === "object" &&
		provider !== null &&
		(provider as { [DECISION_SERVER_PROVIDER]?: unknown })[DECISION_SERVER_PROVIDER] === true
	);
}

/** The native provider for `server`, listing each of its models as a classifier. */
export function createDecisionServerProvider(server: DecisionServerConfig): Provider {
	const baseUrl = decisionServerInferenceUrl(server.url);
	const classifiers: ClassifierModel<"typesafe-system-one">[] = server.models.map((id) => ({
		type: "classifier",
		id,
		name: id,
		api: "typesafe-system-one",
		provider: server.name,
		baseUrl,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: DEFAULT_CONTEXT_WINDOW,
	}));
	const decisionClassifier = typesafeSystemOneApi();
	const provider: Provider & { readonly [DECISION_SERVER_PROVIDER]: true } = {
		[DECISION_SERVER_PROVIDER]: true,
		id: server.name,
		name: `${server.name} (decision server)`,
		baseUrl,
		auth: {
			apiKey: {
				name: `${server.name} decision server`,
				login: async (interaction): Promise<ApiKeyCredential> => {
					const key = (await interaction.prompt({ type: "secret", message: "API key (optional)" })).trim();
					return { type: "api_key", key: key || undefined };
				},
				// Keyless servers are always usable; a stored key only replaces "local".
				check: async () => ({ type: "api_key", source: "decision-models" }),
				resolve: async ({ credential }) => ({
					auth: { apiKey: credential?.key || KEYLESS_API_KEY },
					source: credential?.key ? "stored credential" : "keyless",
				}),
			},
		},
		getModels: () => [],
		getAllModels: () => classifiers,
		// The provider lists no chat models, so these are never reached; the interface requires them.
		stream: (model, context, options) => stream(model, context, options as ProviderStreamOptions | undefined),
		streamSimple: (model, context, options) => streamSimple(model, context, options),
		classify: (model, context, options) => decisionClassifier.classify(model, context, options),
	};
	return provider;
}
