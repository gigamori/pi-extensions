/**
 * Fetching the models.dev catalog into the cache: one fetch shared by every provider of the
 * process, revalidated by ETag, at most once in four hours.
 */

import { type CatalogCache, coversAllowlist, emptyCache, readCache, writeCache } from "./cache.js";
import type { ModelsDevV2Provider } from "./models-dev.js";
import { cachePath } from "./paths.js";

export interface CatalogSourceContext {
	agentDir: string;
	url: string;
	/** The ids of the upstream providers to keep. */
	allowlist: readonly string[];
	fetch: typeof fetch;
	now: () => number;
	/** Whether the network is off (`PI_OFFLINE`). */
	offline: () => boolean;
	warn: (message: string) => void;
}

export interface RefreshRequest {
	signal?: AbortSignal;
	/** Fetch even when the cache is fresh. */
	force?: boolean;
}

/** The same freshness window as pi's own remote catalog. */
export const FRESH_MS = 4 * 60 * 60 * 1000;

/** How long after a failed blocking fetch at startup the next process does not block again. */
export const BLOCKING_RETRY_MS = 15 * 60 * 1000;

/** How long the first fetch at startup is waited for. */
export const BLOCKING_FETCH_TIMEOUT_MS = 10_000;

interface Flight {
	controller: AbortController;
	promise: Promise<CatalogCache | undefined>;
	waiters: number;
	settled: boolean;
}

const FLIGHTS = Symbol.for("@gigamori/pi-register-models-dev-providers:catalog");

/** Shared through `globalThis` so a second instance of this module joins the same fetch. */
function flights(): Map<string, Flight> {
	const holder = globalThis as { [FLIGHTS]?: Map<string, Flight> };
	holder[FLIGHTS] ??= new Map();
	return holder[FLIGHTS];
}

/** The cache on disk, or undefined when there is none or it is unusable. */
export function loadCache(context: CatalogSourceContext): CatalogCache | undefined {
	return readCache(cachePath(context.agentDir), context.url, context.warn);
}

/**
 * Brings the cache up to date and returns it. Fetches only when the cache does not cover
 * the allowlist or is older than four hours (or `force`), and never while offline. Returns
 * the cache as it is when no fetch is needed and undefined when there is no cache, or when
 * the caller's signal aborted the wait. Throws when the fetch fails.
 */
export async function refreshCatalog(
	context: CatalogSourceContext,
	request: RefreshRequest = {},
): Promise<CatalogCache | undefined> {
	const cache = loadCache(context);
	if (context.offline() || request.signal?.aborted) return cache;
	if (cache && !request.force && isFresh(cache, context)) return cache;

	const key = [cachePath(context.agentDir), context.url, ...[...context.allowlist].sort()].join("\0");
	const running = flights();
	let flight = running.get(key);
	if (!flight) {
		flight = startFlight(context, cache);
		running.set(key, flight);
		const started = flight;
		void started.promise.then(
			() => running.delete(key),
			() => running.delete(key),
		);
	}
	return joinFlight(flight, request.signal);
}

function isFresh(cache: CatalogCache, context: CatalogSourceContext): boolean {
	return coversAllowlist(cache, context.allowlist) && context.now() - cache.checkedAt < FRESH_MS;
}

function startFlight(context: CatalogSourceContext, cache: CatalogCache | undefined): Flight {
	const controller = new AbortController();
	const flight: Flight = {
		controller,
		waiters: 0,
		settled: false,
		promise: fetchCatalog(context, cache, controller.signal).finally(() => {
			flight.settled = true;
		}),
	};
	return flight;
}

/** Waits for the shared fetch; the fetch stops when the last waiter leaves. */
async function joinFlight(flight: Flight, signal: AbortSignal | undefined): Promise<CatalogCache | undefined> {
	flight.waiters++;
	try {
		if (!signal) return await flight.promise;
		return await new Promise<CatalogCache | undefined>((resolve, reject) => {
			const onAbort = () => resolve(undefined);
			signal.addEventListener("abort", onAbort, { once: true });
			flight.promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
		});
	} finally {
		flight.waiters--;
		if (flight.waiters === 0 && !flight.settled) flight.controller.abort();
	}
}

async function fetchCatalog(
	context: CatalogSourceContext,
	cache: CatalogCache | undefined,
	signal: AbortSignal,
): Promise<CatalogCache | undefined> {
	const headers: Record<string, string> = {};
	if (cache?.etag && coversAllowlist(cache, context.allowlist)) headers["If-None-Match"] = cache.etag;
	let response: Response;
	try {
		response = await context.fetch(context.url, { headers, signal });
	} catch (error) {
		if (signal.aborted) return undefined;
		throw error;
	}
	if (response.status === 304 && cache) return store(context, { ...cache, checkedAt: context.now() });
	if (!response.ok) {
		if (cache) store(context, { ...cache, checkedAt: context.now() });
		throw new Error(`models.dev responded ${response.status}`);
	}
	let catalog: Record<string, ModelsDevV2Provider>;
	try {
		catalog = (await response.json()) as Record<string, ModelsDevV2Provider>;
	} catch (error) {
		if (signal.aborted) return undefined;
		throw error;
	}
	if (typeof catalog !== "object" || catalog === null) throw new Error("models.dev returned an unexpected catalog");
	const providers: Record<string, ModelsDevV2Provider> = {};
	const absent: string[] = [];
	for (const id of context.allowlist) {
		if (catalog[id]) providers[id] = catalog[id];
		else absent.push(id);
	}
	const etag = response.headers.get("etag") ?? undefined;
	return store(context, {
		version: 1,
		source: context.url,
		...(etag ? { etag } : {}),
		checkedAt: context.now(),
		blockingFetchFailedAt: 0,
		providers,
		absent,
	});
}

/** Writes the cache; a failed write is reported once and the value is used from memory. */
function store(context: CatalogSourceContext, cache: CatalogCache): CatalogCache {
	const reason = writeCache(cachePath(context.agentDir), cache);
	if (reason) context.warn(`the cache file cannot be written (${reason}); the catalog is kept in memory only.`);
	return cache;
}

/** Whether startup has to wait for a first fetch: the cache lacks an allowlisted provider and the last wait did not just fail. */
export function needsBlockingFetch(context: CatalogSourceContext, cache: CatalogCache | undefined): boolean {
	if (context.allowlist.length === 0 || context.offline()) return false;
	if (cache && coversAllowlist(cache, context.allowlist)) return false;
	return !cache || context.now() - cache.blockingFetchFailedAt >= BLOCKING_RETRY_MS;
}

/**
 * Fetches the catalog for startup, waiting at most ten seconds. A failure is recorded in
 * the cache so that processes started within fifteen minutes do not wait again. Returns the
 * cache that is usable afterwards, if any.
 */
export async function blockingFetch(context: CatalogSourceContext): Promise<CatalogCache | undefined> {
	try {
		const cache = await refreshCatalog(context, { signal: AbortSignal.timeout(BLOCKING_FETCH_TIMEOUT_MS) });
		if (cache && coversAllowlist(cache, context.allowlist)) return cache;
		return recordBlockingFailure(context, `no answer within ${BLOCKING_FETCH_TIMEOUT_MS / 1000} seconds`);
	} catch (error) {
		return recordBlockingFailure(context, error instanceof Error ? error.message : String(error));
	}
}

function recordBlockingFailure(context: CatalogSourceContext, reason: string): CatalogCache | undefined {
	const cache = loadCache(context) ?? emptyCache(context.url);
	store(context, { ...cache, blockingFetchFailedAt: context.now() });
	context.warn(
		`the catalog could not be fetched at startup (${reason}); providers without a cache are not registered.`,
	);
	return cache.checkedAt > 0 ? cache : undefined;
}
