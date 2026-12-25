/**
 * Conversion of one models.dev upstream provider into pi models: which models are kept,
 * which protocol and base URL each one uses, which destinations (origins) may receive the
 * user's key, and which environment variable holds the key. A pure function: pins and
 * settings come in, the values to pin come out.
 */

import type { Api, Model } from "@earendil-works/pi-ai";
import { googleCompat } from "./google-compat.js";
import {
	hasModelsDevShape,
	type ModelsDevApi,
	type ModelsDevModel,
	type ModelsDevV2Provider,
	modelsDevCost,
	normalizeModelsDevModel,
	PROTOCOLS,
	type Protocol,
} from "./models-dev.js";
import { completionsSendsNativeEffort, getEffortThinkingLevelMap } from "./reasoning.js";

/** The prefix of every provider id this package registers. */
export const PROVIDER_ID_PREFIX = "models-dev/";

/** The allowlist entry of one upstream provider (`providers.<id>` of the config file). */
export interface UpstreamSettings {
	protocols?: readonly Protocol[];
	apiKeyEnv?: string;
	origins?: readonly string[];
	includeDeprecated?: boolean;
}

/** What is pinned for one upstream provider: where its key may be sent and which variable holds it. */
export interface PinValues {
	origins: readonly string[];
	apiKeyEnv: string | null;
}

export interface ConvertResult {
	models: Model<Api>[];
	/** The origins the user's key may be sent to. */
	allowedOrigins: string[];
	/** The environment variable that holds the key, if any. */
	keyEnv: string | null;
	/** The values to keep pinned; undefined while nothing is pinned yet. */
	pin: PinValues | undefined;
	/** Whether the caller has to write `pin`: a new pin, a pin the config replaced, or nothing. */
	pinAction: "none" | "create" | "replace";
	warnings: string[];
}

const DEFAULT_PROTOCOL_ORDER: readonly Protocol[] = PROTOCOLS;

const API_OF_PROTOCOL: Record<Protocol, Api> = {
	"chat-completions": "openai-completions",
	messages: "anthropic-messages",
	responses: "openai-responses",
	"generate-content": "google-generative-ai",
};

const DEFAULT_LIMIT = 4096;

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const KEY_ENV_NAME = /(^|_)(API_?KEY|KEY|TOKEN|PAT)$/iu;

const LOOPBACK_HOSTS: readonly string[] = ["127.0.0.1", "[::1]", "localhost"];

/**
 * Converts the upstream provider `id` of the models.dev catalog. `pin` is what an earlier
 * run pinned for it, if anything.
 */
export function convertModelsDevProvider(
	id: string,
	upstream: ModelsDevV2Provider,
	settings: UpstreamSettings,
	pin: PinValues | undefined,
): ConvertResult {
	const warnings: string[] = [];
	const configuredOrigins = settings.origins ?? pin?.origins;
	const isAllowed = (origin: string) =>
		configuredOrigins ? configuredOrigins.includes(origin) : isInitialOrigin(origin);
	const order = settings.protocols ?? DEFAULT_PROTOCOL_ORDER;

	const models: Model<Api>[] = [];
	const selectedOrigins = new Set<string>();
	const refusedOrigins = new Map<string, number>();
	let malformed = 0;
	for (const entry of Object.values(upstream.models ?? {})) {
		if (!hasModelsDevShape(entry)) {
			malformed++;
			continue;
		}
		const source = normalizeModelsDevModel(entry);
		if (source.type !== "chat" || !source.toolCall) continue;
		if (!settings.includeDeprecated && source.status === "deprecated") continue;
		const choice = chooseProtocol(source, order, isAllowed);
		for (const origin of choice.refused) refusedOrigins.set(origin, (refusedOrigins.get(origin) ?? 0) + 1);
		if (!choice.chosen) continue;
		selectedOrigins.add(choice.chosen.origin);
		models.push(buildModel(id, source, choice.chosen));
	}

	if (malformed > 0) warnings.push(`${malformed} model(s) with an unexpected shape were skipped.`);
	if (refusedOrigins.size > 0) {
		const listed = [...refusedOrigins].map(([origin, count]) => `${origin} (${count})`).join(", ");
		warnings.push(
			`models.dev lists destinations that are not accepted: ${listed}. Add the origin to "origins" in the config to accept it.`,
		);
	}
	if (models.length === 0) warnings.push("no model is registered.");

	const chosenEnv = chooseKeyEnv(upstream.env);
	const keyEnv = settings.apiKeyEnv ?? (pin ? pin.apiKeyEnv : chosenEnv);
	if (pin && settings.apiKeyEnv === undefined && chosenEnv !== pin.apiKeyEnv) {
		warnings.push(
			`models.dev now lists ${chosenEnv ?? "no key variable"} for the key, but ${pin.apiKeyEnv ?? "no variable"} stays in use. To change it, set "apiKeyEnv" in the config.`,
		);
	}

	const allowedOrigins = configuredOrigins ? [...configuredOrigins] : [...selectedOrigins];
	return {
		models,
		allowedOrigins,
		keyEnv,
		...pinOutcome(pin, settings, allowedOrigins, keyEnv),
		warnings,
	};
}

function pinOutcome(
	pin: PinValues | undefined,
	settings: UpstreamSettings,
	allowedOrigins: readonly string[],
	keyEnv: string | null,
): Pick<ConvertResult, "pin" | "pinAction"> {
	if (!pin) {
		if (allowedOrigins.length === 0) return { pin: undefined, pinAction: "none" };
		return { pin: { origins: allowedOrigins, apiKeyEnv: keyEnv }, pinAction: "create" };
	}
	const originsChanged = settings.origins !== undefined && !sameSet(settings.origins, pin.origins);
	const keyChanged = settings.apiKeyEnv !== undefined && settings.apiKeyEnv !== pin.apiKeyEnv;
	if (!originsChanged && !keyChanged) return { pin, pinAction: "none" };
	return { pin: { origins: allowedOrigins, apiKeyEnv: keyEnv }, pinAction: "replace" };
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
	return new Set(a).size === new Set(b).size && a.every((value) => b.includes(value));
}

/** The origin of a URL, or undefined when it is not one. */
function originOf(url: string): string | undefined {
	try {
		const origin = new URL(url).origin;
		return origin === "null" ? undefined : origin;
	} catch {
		return undefined;
	}
}

/** The origins accepted before anything is pinned: https, or http on this machine. */
function isInitialOrigin(origin: string): boolean {
	const url = new URL(origin);
	return url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.includes(url.hostname));
}

interface ChosenApi {
	protocol: Protocol;
	baseUrl: string;
	origin: string;
	api: ModelsDevApi;
}

interface ProtocolChoice {
	chosen: ChosenApi | undefined;
	/** The origins that cost this model a protocol it would have used. */
	refused: string[];
}

function chooseProtocol(
	source: ModelsDevModel,
	order: readonly Protocol[],
	isAllowed: (origin: string) => boolean,
): ProtocolChoice {
	const refused: string[] = [];
	for (const protocol of order) {
		const api = source.apis.find((entry) => entry.protocol === protocol);
		if (!api || api.baseUrl.includes("${")) continue;
		const origin = originOf(api.baseUrl);
		if (origin === undefined) continue;
		if (!isAllowed(origin)) {
			refused.push(origin);
			continue;
		}
		if (protocol === "messages") {
			// pi's Anthropic API appends /v1/messages itself.
			const stripped = api.baseUrl.replace(/\/v1\/?$/u, "");
			if (stripped === api.baseUrl) continue;
			return { chosen: { protocol, baseUrl: stripped, origin, api }, refused };
		}
		return { chosen: { protocol, baseUrl: api.baseUrl, origin, api }, refused };
	}
	return { chosen: undefined, refused };
}

function buildModel(upstreamId: string, source: ModelsDevModel, chosen: ChosenApi): Model<Api> {
	const api = API_OF_PROTOCOL[chosen.protocol];
	const thinkingLevelMap = shouldMapEffort(api, chosen.baseUrl)
		? getEffortThinkingLevelMap(source.reasoningOptions ?? [])
		: undefined;
	const maxTokensField = chosen.api.compatibility?.max_tokens_field;
	// pi v1.11.0 reads all three flags and falls back to the model ID without them;
	// pi v1.8.0 to v1.10.0 read only supportsStrictMode.
	const google =
		chosen.protocol === "generate-content" ? googleCompat(source.id, source.reasoningOptions ?? []) : undefined;
	const model = {
		id: source.id,
		name: source.name || source.id,
		api,
		provider: `${PROVIDER_ID_PREFIX}${upstreamId}`,
		baseUrl: chosen.baseUrl,
		reasoning: source.reasoning,
		input: source.imageInput ? ["text", "image"] : ["text"],
		cost: modelsDevCost(source.cost),
		contextWindow: source.contextWindow || DEFAULT_LIMIT,
		maxTokens: source.maxTokens || DEFAULT_LIMIT,
		...(thinkingLevelMap ? { thinkingLevelMap } : {}),
		...(chosen.protocol === "chat-completions" &&
		(maxTokensField === "max_tokens" || maxTokensField === "max_completion_tokens")
			? { compat: { maxTokensField } }
			: {}),
		...(google ? { compat: google } : {}),
	};
	// The type of `compat` depends on `api`, which is a plain value here.
	return model as Model<Api>;
}

/**
 * Whether the effort values reach the host as listed. The Responses API always sends the
 * level; pi's `openai-completions` API sends it unless the host is one of those it treats
 * differently. The other APIs derive their levels elsewhere.
 */
function shouldMapEffort(api: Api, baseUrl: string): boolean {
	if (api === "openai-responses") return true;
	return api === "openai-completions" && completionsSendsNativeEffort(baseUrl);
}

/** The variable that holds the key, from the names models.dev lists; null when none looks like one. */
function chooseKeyEnv(env: readonly string[] | undefined): string | null {
	const names = (env ?? []).filter((name) => typeof name === "string" && ENV_NAME.test(name));
	if (names.length <= 1) return names[0] ?? null;
	return names.find((name) => KEY_ENV_NAME.test(name)) ?? null;
}
