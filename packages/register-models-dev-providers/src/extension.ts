/**
 * The extension: reads the config, brings the catalog cache up to date (waiting for a
 * first fetch only when a configured provider has no cached data), registers one native
 * provider per configured upstream, and at session start removes providers of upstreams
 * the config no longer lists and reports the warnings collected so far.
 *
 * Registration happens in the factory, not at session start: the models must exist before
 * pi resolves `--model`, `--list-models` and the model of a restored session. The factory
 * has no context, so project trust cannot be decided there and only the user's config is read.
 */

import { existsSync } from "node:fs";
import { CONFIG_DIR_NAME, type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import {
	blockingFetch,
	type CatalogSourceContext,
	loadCache,
	needsBlockingFetch,
	refreshCatalog,
} from "./catalog-source.js";
import { readRegisterModelsDevConfig, workspaceConfigPath } from "./config.js";
import { type ConvertResult, convertModelsDevProvider, PROVIDER_ID_PREFIX, type UpstreamSettings } from "./convert.js";
import { MODELS_DEV_URL } from "./models-dev.js";
import { pinsPath } from "./paths.js";
import { type Pin, readPins, updatePin } from "./pins.js";
import { createModelsDevProvider, type ProviderView } from "./provider.js";

export interface RegisterModelsDevProvidersOptions {
	/** Where the config, cache and pins live; defaults to pi's agent directory. */
	agentDir?: string;
	/** The catalog to read; for tests, never a user setting. */
	catalogUrl?: string;
	/** For tests. */
	fetch?: typeof fetch;
	/** For tests. */
	now?: () => number;
	/** Receives warnings; defaults to console.warn. */
	log?: (message: string) => void;
}

/** The extension factory. */
export function createRegisterModelsDevProvidersExtension(options: RegisterModelsDevProvidersOptions = {}) {
	return async (pi: ExtensionAPI): Promise<void> => {
		const log = options.log ?? ((message: string) => console.warn(message));
		const now = options.now ?? Date.now;
		const emitted = new Set<string>();
		const pending: string[] = [];
		let sessionStarted = false;
		const warn = (message: string) => {
			const text = `[register-models-dev-providers] ${message}`;
			if (emitted.has(text)) return;
			emitted.add(text);
			if (sessionStarted) log(text);
			else pending.push(text);
		};

		const agentDir = options.agentDir ?? getAgentDir();
		const pinsFile = pinsPath(agentDir);
		const config = readRegisterModelsDevConfig(agentDir, warn);
		const allowlist = Object.keys(config.providers);
		const registered = new Set<string>();

		if (allowlist.length > 0) {
			await registerProviders(pi, {
				agentDir,
				pinsFile,
				now,
				warn,
				registered,
				allowlist,
				settings: config.providers,
				source: {
					agentDir,
					url: options.catalogUrl ?? MODELS_DEV_URL,
					allowlist,
					fetch: options.fetch ?? fetch,
					now,
					offline: () => process.env.PI_OFFLINE !== undefined,
					warn,
				},
			});
		}

		pi.on("session_start", (_event, ctx) => {
			for (const id of ctx.modelRegistry.getRegisteredProviderIds()) {
				if (id.startsWith(PROVIDER_ID_PREFIX) && !registered.has(id)) pi.unregisterProvider(id);
			}
			for (const id of allowlist) {
				if (ctx.modelRegistry.getProvider(id)) {
					warn(
						`pi already has a provider "${id}"; ${PROVIDER_ID_PREFIX}${id} repeats its models and lacks pi's per-family adjustments.`,
					);
				}
			}
			if (ctx.isProjectTrusted() && existsSync(workspaceConfigPath(ctx.cwd, CONFIG_DIR_NAME))) {
				warn("the workspace has a config file for this extension; it is ignored, only the user's config is read.");
			}
			sessionStarted = true;
			for (const text of pending.splice(0)) log(text);
		});
	};
}

interface Registration {
	agentDir: string;
	pinsFile: string;
	now: () => number;
	warn: (message: string) => void;
	registered: Set<string>;
	allowlist: readonly string[];
	settings: Record<string, UpstreamSettings>;
	source: CatalogSourceContext;
}

async function registerProviders(pi: ExtensionAPI, registration: Registration): Promise<void> {
	const { pinsFile, now, warn, registered, allowlist, settings, source } = registration;
	const pinsRead = readPins(pinsFile);
	if (pinsRead.kind === "broken") {
		warn(`the pins file is unusable (${pinsRead.reason}); nothing is registered. Fix or delete ${pinsFile}.`);
		return;
	}
	let cache = loadCache(source);
	if (needsBlockingFetch(source, cache)) cache = (await blockingFetch(source)) ?? loadCache(source);

	// A pin that could not be written is kept here so the run stays consistent.
	const unwritten = new Map<string, Pin>();
	const pinOf = (id: string): Pin | undefined => {
		const read = readPins(pinsFile);
		return (read.kind === "ok" ? read.pins.providers[id] : undefined) ?? unwritten.get(id);
	};

	for (const id of allowlist) {
		const upstream = cache?.providers[id];
		if (!upstream) {
			warn(
				cache?.absent.includes(id)
					? `${id}: models.dev has no provider with this id.`
					: `${id}: no catalog data is available yet; it is not registered.`,
			);
			continue;
		}
		const pin = pinsRead.pins.providers[id];
		const result = convertModelsDevProvider(id, upstream, settings[id], pin);
		for (const message of result.warnings) warn(`${id}: ${message}`);
		recordPin(id, pin, result, { ...registration, unwritten });

		const provider = createModelsDevProvider({
			upstreamId: id,
			upstreamName: upstream.name || id,
			view: { models: result.models, allowedOrigins: result.allowedOrigins, keyEnv: result.keyEnv },
			reload: () => reloadView(id, settings[id], source, pinOf, warn),
			fetchCatalog: async (request) => {
				await refreshCatalog(source, request);
			},
			confirmOrigins: (origins) =>
				updatePin(pinsFile, id, (current) => ({
					...(current ??
						unwritten.get(id) ?? { origins: [...origins], apiKeyEnv: result.keyEnv, pinnedAt: now() }),
					confirmedOrigins: [...origins],
					confirmedAt: now(),
				})),
			warn: (message) => warn(`${id}: ${message}`),
		});
		pi.registerProvider(provider);
		registered.add(provider.id);
	}
}

/** The provider's view from the cache and pins on disk now. */
function reloadView(
	id: string,
	settings: UpstreamSettings,
	source: CatalogSourceContext,
	pinOf: (id: string) => Pin | undefined,
	warn: (message: string) => void,
): ProviderView | undefined {
	const cache = loadCache(source);
	if (!cache) return undefined;
	const pin = pinOf(id);
	const upstream = cache.providers[id];
	if (!upstream) {
		return { models: [], allowedOrigins: pin ? [...pin.origins] : [], keyEnv: pin?.apiKeyEnv ?? null };
	}
	const result = convertModelsDevProvider(id, upstream, settings, pin);
	for (const message of result.warnings) warn(`${id}: ${message}`);
	return { models: result.models, allowedOrigins: result.allowedOrigins, keyEnv: result.keyEnv };
}

/** Writes a new or replaced pin and tells the user what was fixed. */
function recordPin(
	id: string,
	previous: Pin | undefined,
	result: ConvertResult,
	context: Registration & { unwritten: Map<string, Pin> },
): void {
	const next = result.pin;
	if (result.pinAction === "none" || !next) return;
	const pinnedAt = previous?.pinnedAt ?? context.now();
	const written: Pin = { ...previous, origins: [...next.origins], apiKeyEnv: next.apiKeyEnv, pinnedAt };
	const reason = updatePin(context.pinsFile, id, () => written);
	if (reason) {
		context.unwritten.set(id, written);
		context.warn(
			`${id}: the pin could not be written (${reason}); the destinations are fixed again from models.dev at the next start.`,
		);
	}
	if (result.pinAction === "create") {
		context.warn(
			`${id}: fixed the destinations (${next.origins.join(", ")}) and the key variable (${next.apiKeyEnv ?? "none"}) from models.dev. To change them, set "origins" or "apiKeyEnv" for ${id} in the config.`,
		);
		return;
	}
	const confirmed = previous?.confirmedOrigins;
	const added = confirmed ? next.origins.filter((origin) => !confirmed.includes(origin)) : [];
	if (confirmed && added.length > 0) {
		context.warn(
			`${id}: the key is now also sent to ${added.join(", ")} (the destinations confirmed at login: ${confirmed.join(", ")}).`,
		);
	}
}
