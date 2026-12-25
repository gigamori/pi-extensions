/**
 * Decision servers declared in pi's `models.json`: a provider with at least one
 * `{ "type": "classifier", "api": "typesafe-system-one" }` entry.
 *
 * pi reads `models.json` from the agent directory only, so a server declared there is
 * user-wide. This module reads such servers and writes them (the `/decision-models` command
 * uses it; the `servers` list of config.json is the older, deprecated form). The file is
 * parsed the way pi parses it (comments and trailing commas allowed); a rewrite drops them,
 * so a writer refuses unless the caller says the loss is accepted.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import type { DecisionServerConfig } from "./config.js";
import { DEFAULT_CONTEXT_WINDOW, decisionServerInferenceUrl, KEYLESS_API_KEY } from "./provider.js";

/** The API of a decision server's classifier entries. */
export const DECISION_SERVER_API = "typesafe-system-one";

/**
 * What a writer tells the user before changing `models.json`: a pi older than 1.11 that
 * reads the same file does not know classifier entries.
 */
export const OLDER_PI_WARNING =
	"A pi CLI older than 1.11 that reads the same models.json does not know classifier entries and treats them as chat models.";

/** `<agentDir>/models.json`. */
export function modelsJsonPath(agentDir: string): string {
	return path.join(agentDir, "models.json");
}

/** The server's root URL for a base URL: trailing slashes and a trailing `/v1` removed. */
export function decisionServerRootUrl(baseUrl: string): string {
	return baseUrl.trim().replace(/\/+$/u, "").replace(/\/v1$/u, "");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isHttpUrl(value: string): boolean {
	try {
		const url = new URL(value);
		return url.protocol === "http:" || url.protocol === "https:";
	} catch {
		return false;
	}
}

/** Removes comments and trailing commas outside strings, as pi does before it parses the file. */
function relaxJson(text: string): string {
	let withoutComments = "";
	let inString = false;
	for (let i = 0; i < text.length; ) {
		const c = text[i] as string;
		const next = text[i + 1];
		if (inString) {
			withoutComments += c;
			if (c === "\\") {
				withoutComments += next ?? "";
				i += 2;
				continue;
			}
			if (c === '"') inString = false;
			i++;
			continue;
		}
		if (c === '"') {
			inString = true;
			withoutComments += c;
			i++;
		} else if (c === "/" && next === "/") {
			while (i < text.length && text[i] !== "\n") i++;
		} else if (c === "/" && next === "*") {
			i += 2;
			while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
			i += 2;
		} else {
			withoutComments += c;
			i++;
		}
	}
	let out = "";
	inString = false;
	for (let i = 0; i < withoutComments.length; i++) {
		const c = withoutComments[i] as string;
		if (inString) {
			out += c;
			if (c === "\\") {
				out += withoutComments[i + 1] ?? "";
				i++;
			} else if (c === '"') inString = false;
			continue;
		}
		if (c === '"') {
			inString = true;
			out += c;
		} else if (c === ",") {
			let j = i + 1;
			while (j < withoutComments.length && /\s/u.test(withoutComments[j] as string)) j++;
			if (withoutComments[j] !== "]" && withoutComments[j] !== "}") out += c;
		} else {
			out += c;
		}
	}
	return out;
}

/**
 * Parses the text of a `models.json`. `relaxed` is true when strict JSON failed and the text
 * parsed only after comments or trailing commas were removed: a rewrite would lose them.
 * Throws when the text is not JSON either way.
 */
export function parseModelsJson(text: string): { value: unknown; relaxed: boolean } {
	const bare = text.replace(/^\uFEFF/u, "");
	try {
		return { value: JSON.parse(bare), relaxed: false };
	} catch {
		return { value: JSON.parse(relaxJson(bare)), relaxed: true };
	}
}

/** Whether a `models[]` entry is a decision server's classifier entry. */
export function isDecisionClassifierEntry(entry: unknown): entry is Record<string, unknown> {
	return isRecord(entry) && entry.type === "classifier" && entry.api === DECISION_SERVER_API;
}

/** A decision server declared in `models.json`. */
export interface ModelsJsonDecisionServer extends DecisionServerConfig {
	/** Whether the provider holds an `apiKey` of its own. */
	hasApiKey: boolean;
}

/**
 * The decision servers of a `models.json` file: its providers with a classifier entry on the
 * System One API. The URL is the base URL in effect (the first such entry's `baseUrl`, else the
 * provider's) without `/v1`. A missing file lists none; an unreadable file is reported and lists none.
 */
export function readModelsJsonDecisionServers(
	file: string,
	warn: (message: string) => void = () => {},
): ModelsJsonDecisionServer[] {
	if (!existsSync(file)) return [];
	let root: unknown;
	try {
		root = parseModelsJson(readFileSync(file, "utf-8")).value;
	} catch (error) {
		warn(`${file}: could not be read (${error instanceof Error ? error.message : String(error)}); ignored.`);
		return [];
	}
	if (!isRecord(root) || !isRecord(root.providers)) return [];
	const servers: ModelsJsonDecisionServer[] = [];
	for (const [name, provider] of Object.entries(root.providers)) {
		if (!isRecord(provider) || !Array.isArray(provider.models)) continue;
		const entries = provider.models.filter(isDecisionClassifierEntry);
		if (entries.length === 0) continue;
		const own = entries.find((entry) => typeof entry.baseUrl === "string" && entry.baseUrl.trim() !== "");
		const base = (own?.baseUrl ?? provider.baseUrl) as unknown;
		if (typeof base !== "string" || !isHttpUrl(base.trim())) {
			warn(`${file}: provider "${name}" has decision models but no http or https base URL; ignored.`);
			continue;
		}
		const models = [
			...new Set(entries.map((entry) => entry.id).filter((id): id is string => typeof id === "string" && id !== "")),
		];
		servers.push({
			name,
			url: decisionServerRootUrl(base),
			models,
			hasApiKey: typeof provider.apiKey === "string" && provider.apiKey.trim() !== "",
		});
	}
	return servers;
}

/** The classifier entry written for a model id. */
export function buildDecisionClassifierEntry(id: string): Record<string, unknown> {
	return { type: "classifier", id, api: DECISION_SERVER_API, contextWindow: DEFAULT_CONTEXT_WINDOW };
}

export interface WriteDecisionServerOptions {
	/**
	 * `replace`: the provider's decision entries become exactly `server.models` (Check).
	 * `merge`: `server.models` are added to the provider's decision entries (Move).
	 */
	mode: "replace" | "merge";
	/** Write `"apiKey": "local"` on a provider that has none (Move). Check leaves the key alone. */
	addKeylessKey: boolean;
	/** The caller accepts that comments and trailing commas of the file are dropped. */
	allowRewriteComments?: boolean;
	/** The caller accepts `"apiKey": "local"` on a provider that also serves other models. */
	allowKeyForOtherModels?: boolean;
	/** Whether `name` is a provider id that is not in the file and must not be taken (a built-in). */
	isReserved?: (name: string) => boolean;
}

export type WriteDecisionServerResult =
	| { ok: true; created: boolean; addedKey: boolean }
	| {
			ok: false;
			reason:
				| "reserved"
				| "different_base_url"
				| "has_comments"
				| "needs_key_confirmation"
				| "invalid_file"
				| "write_failed";
			detail: string;
	  };

/**
 * Writes one decision server into `models.json` as a provider named `server.name` with
 * classifier entries (see the module header). Every other provider, unknown field and
 * non-decision entry is kept. The write is atomic (a temporary file, then a rename).
 *
 * An existing provider of that name is reused only when its base URL points at the same server;
 * otherwise the write is refused, since an entry-level URL would send the provider's key to
 * another host.
 */
export function writeDecisionServerToModelsJson(
	file: string,
	server: DecisionServerConfig,
	options: WriteDecisionServerOptions,
): WriteDecisionServerResult {
	let root: Record<string, unknown> = {};
	if (existsSync(file)) {
		let parsed: { value: unknown; relaxed: boolean };
		try {
			parsed = parseModelsJson(readFileSync(file, "utf-8"));
		} catch (error) {
			return {
				ok: false,
				reason: "invalid_file",
				detail: `${file} is not valid JSON (${error instanceof Error ? error.message : String(error)})`,
			};
		}
		if (!isRecord(parsed.value)) {
			return { ok: false, reason: "invalid_file", detail: `${file} does not hold a JSON object` };
		}
		if (parsed.relaxed && !options.allowRewriteComments) {
			return {
				ok: false,
				reason: "has_comments",
				detail: `${file} has comments or trailing commas, which a rewrite drops`,
			};
		}
		root = parsed.value;
	}
	if (root.providers !== undefined && !isRecord(root.providers)) {
		return { ok: false, reason: "invalid_file", detail: `"providers" in ${file} is not an object` };
	}
	const providers: Record<string, unknown> = isRecord(root.providers) ? { ...root.providers } : {};
	const existing = providers[server.name];
	const wanted = [...new Set(server.models)];
	let created = false;
	let addedKey = false;

	if (existing === undefined) {
		if (options.isReserved?.(server.name)) {
			return {
				ok: false,
				reason: "reserved",
				detail: `"${server.name}" is the id of another provider; rename the server`,
			};
		}
		created = true;
		providers[server.name] = {
			baseUrl: decisionServerInferenceUrl(server.url),
			...(options.addKeylessKey ? { apiKey: KEYLESS_API_KEY } : {}),
			models: wanted.map(buildDecisionClassifierEntry),
		};
		addedKey = options.addKeylessKey;
	} else {
		if (!isRecord(existing) || (existing.models !== undefined && !Array.isArray(existing.models))) {
			return { ok: false, reason: "invalid_file", detail: `provider "${server.name}" in ${file} is not valid` };
		}
		const baseUrl = typeof existing.baseUrl === "string" ? existing.baseUrl : "";
		if (baseUrl === "" || decisionServerRootUrl(baseUrl) !== decisionServerRootUrl(server.url)) {
			return {
				ok: false,
				reason: "different_base_url",
				detail: `provider "${server.name}" in ${file} has the base URL "${baseUrl}", not ${server.url}; rename the server`,
			};
		}
		const models = (existing.models ?? []) as unknown[];
		const others = models.filter((entry) => !isDecisionClassifierEntry(entry));
		const oldDecisions = models.filter(isDecisionClassifierEntry);
		const kept = wanted.map(
			(id) => oldDecisions.find((entry) => entry.id === id) ?? buildDecisionClassifierEntry(id),
		);
		const rest = options.mode === "merge" ? oldDecisions.filter((entry) => !wanted.includes(entry.id as string)) : [];
		const next: Record<string, unknown> = { ...existing, models: [...others, ...kept, ...rest] };
		const hasKey = typeof existing.apiKey === "string" && existing.apiKey.trim() !== "";
		if (options.addKeylessKey && !hasKey) {
			if (others.length > 0 && !options.allowKeyForOtherModels) {
				return {
					ok: false,
					reason: "needs_key_confirmation",
					detail: `provider "${server.name}" also serves other models, and "apiKey": "${KEYLESS_API_KEY}" would apply to them too`,
				};
			}
			next.apiKey = KEYLESS_API_KEY;
			addedKey = true;
		}
		providers[server.name] = next;
	}

	const tmp = `${file}.${process.pid}.tmp`;
	try {
		mkdirSync(path.dirname(file), { recursive: true });
		writeFileSync(tmp, `${JSON.stringify({ ...root, providers }, null, 2)}\n`, "utf-8");
		renameSync(tmp, file);
	} catch (error) {
		rmSync(tmp, { force: true });
		return {
			ok: false,
			reason: "write_failed",
			detail: `could not write ${file}: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	return { ok: true, created, addedKey };
}
