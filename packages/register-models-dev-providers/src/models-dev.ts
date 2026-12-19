/**
 * The models.dev v2 catalog as this package reads it: the raw types, and the
 * normalization of one model. The schema is published as experimental, so everything
 * downstream goes through `normalizeModelsDevModel`.
 *
 * Ported from pi's `packages/ai/catalog/sources/models-dev.ts` (MIT, Copyright (c) 2026
 * Earendil Inc.): `normalizeModelsDevModel`, `normalizeCost` and `modelsDevCost`.
 */

import type { ModelCost } from "@earendil-works/pi-ai";

/** The catalog this package reads. */
export const MODELS_DEV_URL = "https://models.dev/experimental/v2.0/api.json";

/** The API protocols of models.dev that pi can speak. */
export const PROTOCOLS = ["chat-completions", "messages", "responses", "generate-content"] as const;

export type Protocol = (typeof PROTOCOLS)[number];

export type ModelsDevReasoningOption =
	| { type: "toggle" }
	| {
			type: "effort";
			values: Array<"none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "default" | null>;
	  }
	| { type: "budget_tokens"; min?: number; max?: number };

type ModelsDevEffort = Extract<ModelsDevReasoningOption, { type: "effort" }>["values"][number];

interface V2CachePrices {
	read?: number;
	write?: number | Record<string, number>;
	explicit?: { read?: number; write?: number | Record<string, number> };
}

interface V2CostOverride {
	when: Record<string, unknown>;
	price?: number;
	cache?: V2CachePrices;
}

interface V2ModalityCost {
	input?: { unit?: string; price: number; cache?: V2CachePrices; overrides?: V2CostOverride[] };
	output?: { unit?: string; price: number; overrides?: V2CostOverride[] };
}

interface V2ApiEntry {
	base_url: string;
	compatibility?: Record<string, unknown>;
}

/** The subset of a models.dev v2 model this package reads. */
export interface ModelsDevV2Model {
	id: string;
	type: string;
	name: string;
	status?: string;
	modalities: { input: string[]; output: string[] };
	capabilities: {
		tools: { supported: boolean };
		reasoning: {
			supported: boolean;
			toggle?: boolean;
			effort?: ModelsDevEffort[];
			budget?: { min?: number; max?: number };
		};
	};
	limit?: { context?: number; input?: number; output?: number };
	cost?: { text?: V2ModalityCost };
	api: Record<string, V2ApiEntry>;
}

/** One upstream provider of the v2 catalog. */
export interface ModelsDevV2Provider {
	id: string;
	name: string;
	env?: string[];
	models?: Record<string, ModelsDevV2Model>;
}

/** Prices as models.dev lists them. Missing prices stay undefined. */
export interface ModelsDevCost {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	/** Context-size tiers. Unlisted rates fall back to the base rates. */
	tiers?: Array<{ above: number; input?: number; output?: number; cacheRead?: number; cacheWrite?: number }>;
}

/** One API a model is served on, in the order models.dev lists them. */
export interface ModelsDevApi {
	protocol: string;
	baseUrl: string;
	compatibility?: Record<string, unknown>;
}

/** A models.dev model normalized for conversion. */
export interface ModelsDevModel {
	id: string;
	name: string;
	type: string;
	status?: string;
	toolCall: boolean;
	reasoning: boolean;
	/** Undefined when the model does not reason. */
	reasoningOptions?: ModelsDevReasoningOption[];
	imageInput: boolean;
	contextWindow?: number;
	maxTokens?: number;
	cost: ModelsDevCost;
	apis: ModelsDevApi[];
}

/**
 * Whether the entry has the fields conversion reads. The catalog is third-party data
 * whose schema is experimental, so an entry that lacks them is skipped, not guessed.
 */
export function hasModelsDevShape(model: unknown): model is ModelsDevV2Model {
	const entry = model as Partial<ModelsDevV2Model> | null | undefined;
	return (
		typeof entry?.id === "string" &&
		typeof entry.type === "string" &&
		Array.isArray(entry.modalities?.input) &&
		typeof entry.api === "object" &&
		entry.api !== null
	);
}

function firstPrice(write: number | Record<string, number> | undefined): number | undefined {
	return typeof write === "object" ? Object.values(write)[0] : write;
}

// models.dev lists one cache write price per TTL; the first is the host's default.
function cacheWritePrice(cache: V2CachePrices | undefined): number | undefined {
	return firstPrice(cache?.write) ?? firstPrice(cache?.explicit?.write);
}

function contextThreshold(when: Record<string, unknown>): number | undefined {
	const keys = Object.keys(when);
	if (keys.length !== 1 || keys[0] !== "context") return undefined;
	const context = when.context as { gt?: unknown; gte?: unknown };
	const size = context.gt ?? context.gte;
	return typeof size === "number" ? size : undefined;
}

function normalizeCost(cost: ModelsDevV2Model["cost"]): ModelsDevCost {
	const input = cost?.text?.input;
	const output = cost?.text?.output;
	const perToken = (unit: string | undefined) => unit === undefined || unit === "token";
	if (!input || !output || !perToken(input.unit) || !perToken(output.unit)) return {};

	// Only context-size overrides map onto pi's cost tiers. Region, service-tier,
	// and time-based prices have no pi equivalent.
	const tiers = new Map<number, NonNullable<ModelsDevCost["tiers"]>[number]>();
	const tier = (above: number) => {
		let entry = tiers.get(above);
		if (!entry) {
			entry = { above };
			tiers.set(above, entry);
		}
		return entry;
	};
	for (const override of input.overrides ?? []) {
		const above = contextThreshold(override.when);
		if (above === undefined) continue;
		const entry = tier(above);
		if (override.price !== undefined) entry.input = override.price;
		if (override.cache?.read !== undefined) entry.cacheRead = override.cache.read;
		const cacheWrite = cacheWritePrice(override.cache);
		if (cacheWrite !== undefined) entry.cacheWrite = cacheWrite;
	}
	for (const override of output.overrides ?? []) {
		const above = contextThreshold(override.when);
		if (above === undefined) continue;
		if (override.price !== undefined) tier(above).output = override.price;
	}

	return {
		input: input.price,
		output: output.price,
		cacheRead: input.cache?.read,
		cacheWrite: cacheWritePrice(input.cache),
		...(tiers.size > 0 ? { tiers: [...tiers.values()] } : {}),
	};
}

function reasoningOptions(reasoning: ModelsDevV2Model["capabilities"]["reasoning"]): ModelsDevReasoningOption[] {
	const options: ModelsDevReasoningOption[] = [];
	if (reasoning.toggle) options.push({ type: "toggle" });
	if (reasoning.effort !== undefined) options.push({ type: "effort", values: reasoning.effort });
	if (reasoning.budget !== undefined) options.push({ type: "budget_tokens", ...reasoning.budget });
	return options;
}

/** Normalizes one entry that passed `hasModelsDevShape`. */
export function normalizeModelsDevModel(model: ModelsDevV2Model): ModelsDevModel {
	const reasoning = model.capabilities?.reasoning;
	return {
		id: model.id,
		name: model.name,
		type: model.type,
		status: model.status,
		toolCall: model.capabilities?.tools?.supported === true,
		reasoning: reasoning?.supported === true,
		reasoningOptions: reasoning?.supported ? reasoningOptions(reasoning) : undefined,
		imageInput: model.modalities.input.some((modality) => modality === "image" || modality.startsWith("image/")),
		contextWindow: model.limit?.context,
		maxTokens: model.limit?.output,
		cost: normalizeCost(model.cost),
		apis: Object.entries(model.api)
			.filter(([, entry]) => typeof entry?.base_url === "string")
			.map(([protocol, entry]) => ({ protocol, baseUrl: entry.base_url, compatibility: entry.compatibility })),
	};
}

/** Converts models.dev prices to pi's cost shape. Missing rates are free. */
export function modelsDevCost(cost: ModelsDevCost): ModelCost {
	const base = {
		input: cost.input || 0,
		output: cost.output || 0,
		cacheRead: cost.cacheRead || 0,
		cacheWrite: cost.cacheWrite || 0,
	};
	const tiers = cost.tiers?.map((tier) => ({
		inputTokensAbove: tier.above,
		input: tier.input ?? base.input,
		output: tier.output ?? base.output,
		cacheRead: tier.cacheRead ?? base.cacheRead,
		cacheWrite: tier.cacheWrite ?? base.cacheWrite,
	}));
	return tiers && tiers.length > 0 ? { ...base, tiers } : base;
}
