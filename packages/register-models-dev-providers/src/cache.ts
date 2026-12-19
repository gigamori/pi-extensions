/**
 * The cache of the models.dev entries of the allowlisted providers, kept raw (before
 * conversion) so a change of conversion rules or `protocols` needs no new fetch.
 */

import { readJsonFile, writeJsonAtomic } from "./json-file.js";
import type { ModelsDevV2Provider } from "./models-dev.js";

export interface CatalogCache {
	version: 1;
	source: string;
	etag?: string;
	checkedAt: number;
	/** When a blocking fetch at startup last failed; 0 if never. */
	blockingFetchFailedAt: number;
	providers: Record<string, ModelsDevV2Provider>;
	/** Allowlisted ids the catalog did not have. */
	absent: string[];
}

/** An empty cache for `source`. */
export function emptyCache(source: string): CatalogCache {
	return { version: 1, source, checkedAt: 0, blockingFetchFailedAt: 0, providers: {}, absent: [] };
}

/**
 * Reads the cache at `path`. A file that is missing gives undefined silently; one that
 * is unreadable, of another version or of another source gives undefined with a warning.
 */
export function readCache(path: string, source: string, warn: (message: string) => void): CatalogCache | undefined {
	const read = readJsonFile(path);
	if (read.kind === "missing") return undefined;
	if (read.kind === "invalid") {
		warn(`the cache file is unreadable and is ignored (${read.reason}).`);
		return undefined;
	}
	const value = read.value as Partial<CatalogCache> | null;
	if (
		value?.version !== 1 ||
		value.source !== source ||
		typeof value.checkedAt !== "number" ||
		typeof value.providers !== "object" ||
		value.providers === null ||
		!Array.isArray(value.absent)
	) {
		warn("the cache file is of another version or source and is ignored.");
		return undefined;
	}
	return { ...value, blockingFetchFailedAt: value.blockingFetchFailedAt ?? 0 } as CatalogCache;
}

/** Writes the cache; returns the reason when that fails. */
export function writeCache(path: string, cache: CatalogCache): string | undefined {
	return writeJsonAtomic(path, cache);
}

/** Whether every allowlisted id is either cached or known to be absent from the catalog. */
export function coversAllowlist(cache: CatalogCache, allowlist: readonly string[]): boolean {
	return allowlist.every((id) => id in cache.providers || cache.absent.includes(id));
}
