/**
 * The native pi provider of one upstream models.dev provider: the models of its current
 * view, API keys from pi's credential store or one environment variable, a login that
 * shows where the key goes, and a refresh that follows the shared catalog cache.
 */

import type {
	Api,
	ApiKeyCredential,
	AuthCheck,
	AuthResult,
	Model,
	Provider,
	ProviderStreams,
	RefreshModelsContext,
} from "@earendil-works/pi-ai";
import { createProvider } from "@earendil-works/pi-ai";
import {
	anthropicMessagesApi,
	googleGenerativeAIApi,
	openAICompletionsApi,
	openAIResponsesApi,
} from "@earendil-works/pi-ai/compat";
import { PROVIDER_ID_PREFIX } from "./convert.js";

/** What a provider shows and uses at one moment. */
export interface ProviderView {
	models: readonly Model<Api>[];
	/** The destinations the key may be sent to. */
	allowedOrigins: readonly string[];
	/** The variable that holds the key, if any. */
	keyEnv: string | null;
}

export interface ModelsDevProviderInit {
	upstreamId: string;
	upstreamName: string;
	view: ProviderView;
	/**
	 * Derives the view again from the cache and pins on disk. Undefined when the cache has
	 * nothing for this provider; a view with no models when models.dev no longer lists it.
	 */
	reload(): ProviderView | undefined;
	/** Waits for the shared catalog fetch (throws when it fails). */
	fetchCatalog(request: { signal: AbortSignal; force: boolean }): Promise<void>;
	/** Records the destinations the user entered a key for; returns the reason when that fails. */
	confirmOrigins(origins: readonly string[]): string | undefined;
	warn(message: string): void;
	/** The API implementations by `model.api`; defaults to pi's. Tests pass fakes. */
	apis?: Partial<Record<Api, ProviderStreams>>;
}

const SHOWN_ORIGINS = 3;

/** The native provider `models-dev/<upstreamId>`. */
export function createModelsDevProvider(init: ModelsDevProviderInit): Provider {
	let view = init.view;
	const id = `${PROVIDER_ID_PREFIX}${init.upstreamId}`;
	const base = createProvider({
		id,
		name: displayName(init.upstreamName, init.view.allowedOrigins),
		auth: { apiKey: apiKeyAuth(init, () => view) },
		models: [],
		api: init.apis ?? defaultApis(),
	});

	const adopt = (context: RefreshModelsContext, next: ProviderView | undefined): Promise<boolean> => {
		if (!next) return Promise.resolve(true);
		if (next.models.length === 0 && view.models.length > 0) {
			init.warn(`no model remains for ${init.upstreamId} after the catalog update; its models are removed.`);
		}
		return context.publish({
			update: () => {
				view = next;
			},
		});
	};

	return {
		...base,
		getModels: () => view.models,
		getAllModels: () => view.models,
		refreshModels: async (context) => {
			if (!context.allowNetwork || context.signal.aborted) {
				await adopt(context, init.reload());
				return;
			}
			await init.fetchCatalog({ signal: context.signal, force: context.force === true });
			if (context.signal.aborted) return;
			await adopt(context, init.reload());
		},
	};
}

/** The name pi lists the provider under: the upstream name and where its requests go. */
function displayName(upstreamName: string, origins: readonly string[]): string {
	if (origins.length === 0) return `${upstreamName} (models.dev)`;
	const hosts = origins.map((origin) => new URL(origin).host);
	const more = hosts.length > 1 ? ` +${hosts.length - 1}` : "";
	return `${upstreamName} (models.dev · ${hosts[0]}${more})`;
}

function defaultApis(): Partial<Record<Api, ProviderStreams>> {
	return {
		"openai-completions": openAICompletionsApi(),
		"openai-responses": openAIResponsesApi(),
		"anthropic-messages": anthropicMessagesApi(),
		"google-generative-ai": googleGenerativeAIApi(),
	};
}

type ApiKeyAuth = NonNullable<Provider["auth"]["apiKey"]>;

function apiKeyAuth(init: ModelsDevProviderInit, currentView: () => ProviderView): ApiKeyAuth {
	// A missing key is "not configured" (undefined), never an error: a provider without a key
	// must not make every model refresh fail.
	const find = async (
		ctx: { env(name: string): Promise<string | undefined> },
		credential: ApiKeyCredential | undefined,
	): Promise<{ key: string; source: string } | undefined> => {
		if (credential?.key) return { key: credential.key, source: "stored credential" };
		const keyEnv = currentView().keyEnv;
		if (!keyEnv) return undefined;
		const value = await ctx.env(keyEnv);
		return value ? { key: value, source: keyEnv } : undefined;
	};
	return {
		name: `${init.upstreamName} API key (models.dev)`,
		check: async ({ ctx, credential }): Promise<AuthCheck | undefined> => {
			const found = await find(ctx, credential);
			return found ? { type: "api_key", source: found.source } : undefined;
		},
		resolve: async ({ ctx, credential }): Promise<AuthResult | undefined> => {
			const found = await find(ctx, credential);
			return found ? { auth: { apiKey: found.key }, source: found.source } : undefined;
		},
		login: async (interaction): Promise<ApiKeyCredential> => {
			const { allowedOrigins, keyEnv } = currentView();
			const destinations = allowedOrigins.length > 0 ? allowedOrigins.join(", ") : "none (no model is registered)";
			interaction.notify({
				type: "info",
				message:
					`${init.upstreamName}: key sent only to ${destinations}.` +
					(keyEnv ? ` Env: ${keyEnv}.` : "") +
					` Change: "origins" in the config.`,
			});
			const key = (
				await interaction.prompt({ type: "secret", message: keyPrompt(init.upstreamName, allowedOrigins) })
			).trim();
			if (!key) throw new Error("Login cancelled");
			const reason = init.confirmOrigins(allowedOrigins);
			if (reason) init.warn(`the confirmed destinations of ${init.upstreamId} could not be recorded (${reason}).`);
			return { type: "api_key", key };
		},
	};
}

function keyPrompt(upstreamName: string, origins: readonly string[]): string {
	if (origins.length === 0)
		return `API key for ${upstreamName} (models.dev). No model is registered, so there is no destination.`;
	const shown = origins.slice(0, SHOWN_ORIGINS).join(", ");
	const rest = origins.length > SHOWN_ORIGINS ? `, +${origins.length - SHOWN_ORIGINS} more` : "";
	return `API key for ${upstreamName} (models.dev). Sent only to: ${shown}${rest}`;
}
