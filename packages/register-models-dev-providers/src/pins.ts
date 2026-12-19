/**
 * The pins: for each upstream provider, the destinations (origins) its key may be sent
 * to and the variable that holds the key, fixed when the provider was first registered,
 * plus the destinations the user confirmed by entering a key at login. The cache is
 * replaced by every fetch; a pin never is.
 */

import { readJsonFile, writeJsonAtomic } from "./json-file.js";

export interface Pin {
	origins: string[];
	apiKeyEnv: string | null;
	pinnedAt: number;
	confirmedOrigins?: string[];
	confirmedAt?: number;
}

export interface PinsFile {
	version: 1;
	providers: Record<string, Pin>;
}

/** The pins, or the reason they cannot be used (then no provider is registered). */
export type PinsRead = { kind: "ok"; pins: PinsFile } | { kind: "broken"; reason: string };

/** Reads the pins; a file that is not there is an empty set of pins. */
export function readPins(path: string): PinsRead {
	const read = readJsonFile(path);
	if (read.kind === "missing") return { kind: "ok", pins: { version: 1, providers: {} } };
	if (read.kind === "invalid") return { kind: "broken", reason: read.reason };
	const value = read.value as Partial<PinsFile> | null;
	if (value?.version !== 1 || typeof value.providers !== "object" || value.providers === null) {
		return { kind: "broken", reason: "unknown version or shape" };
	}
	return { kind: "ok", pins: value as PinsFile };
}

/**
 * Changes the pin of one provider: re-reads the file, applies `change` to the pin (or to
 * undefined when there is none) and writes it back. Returns the reason when that fails.
 */
export function updatePin(path: string, id: string, change: (pin: Pin | undefined) => Pin): string | undefined {
	const read = readPins(path);
	if (read.kind === "broken") return `the pins file is unusable (${read.reason})`;
	const pins = read.pins;
	return writeJsonAtomic(path, { ...pins, providers: { ...pins.providers, [id]: change(pins.providers[id]) } });
}
