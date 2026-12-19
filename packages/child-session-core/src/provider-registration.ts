import { createHash } from "node:crypto";
import { delegationModelEndpoint, delegationRevision } from "./delegation.js";

// biome-ignore lint/complexity/noBannedTypes: any callable value found by `typeof value === "function"`
type AnyFunction = Function;

export interface FunctionLeaf {
	path: string[];
	value: AnyFunction;
}

/**
 * Every function reachable from `value` through object properties, `depth` levels down; arrays
 * are not entered. The same walk decides which host fields `syncHostProviders` leaves to the child
 * and which functions the provider registration comparison pairs up.
 */
export function functionLeaves(value: unknown, depth: number, path: string[] = []): FunctionLeaf[] {
	if (typeof value === "function") return [{ path, value }];
	if (depth === 0 || typeof value !== "object" || value === null || Array.isArray(value)) return [];
	return Object.entries(value).flatMap(([key, entry]) => functionLeaves(entry, depth - 1, [...path, key]));
}

export function holdsFunction(value: unknown, depth: number): boolean {
	return functionLeaves(value, depth).length > 0;
}

/** The registration read-back both a host `ModelRegistry` and a child `ModelRuntime` expose. */
export interface ProviderRegistrationSource {
	getRegisteredProviderConfig?: (providerId: string) => unknown;
	getRegisteredNativeProvider?: (providerId: string) => unknown;
}

export type ProviderRegistrationComparison = "same" | "different" | "unobservable";

type RegistrationView =
	| { kind: "unobservable" }
	| { kind: "none" }
	| { kind: "native"; provider: object }
	| { kind: "config"; config: Record<string, unknown> };

function viewRegistration(source: ProviderRegistrationSource, providerId: string): RegistrationView {
	const readConfig = source.getRegisteredProviderConfig;
	const readNative = source.getRegisteredNativeProvider;
	if (typeof readConfig !== "function" || typeof readNative !== "function") return { kind: "unobservable" };
	const native = readNative.call(source, providerId);
	if (typeof native === "object" && native !== null) return { kind: "native", provider: native };
	const config = readConfig.call(source, providerId);
	if (typeof config === "object" && config !== null)
		return { kind: "config", config: config as Record<string, unknown> };
	return { kind: "none" };
}

/**
 * Fields that select an account or a label, not where or how a request is sent. `models` is compared
 * separately through the approved model's entry.
 */
const UNCOMPARED_CONFIG_FIELDS = new Set(["name", "apiKey", "authHeader", "models"]);

function endpointSettings(config: Record<string, unknown>, modelId: string): string {
	const settings = Object.fromEntries(
		Object.entries(config).filter(
			([key, value]) => !UNCOMPARED_CONFIG_FIELDS.has(key) && typeof value !== "function",
		),
	);
	const models = Array.isArray(config.models) ? config.models : [];
	const approved = models
		.filter((entry) => typeof entry === "object" && entry !== null && (entry as { id?: unknown }).id === modelId)
		.map((entry) => delegationModelEndpoint(entry as Record<string, unknown>));
	return delegationRevision({ settings, approved });
}

const sourceDigests = new WeakMap<AnyFunction, { digest: string; native: boolean }>();

function sourceDigest(fn: AnyFunction): { digest: string; native: boolean } {
	let entry = sourceDigests.get(fn);
	if (!entry) {
		const text = Function.prototype.toString.call(fn);
		entry = { digest: createHash("sha256").update(text).digest("hex"), native: text.includes("[native code]") };
		sourceDigests.set(fn, entry);
	}
	return entry;
}

/**
 * Same function, or the same source text that is not `[native code]` (bound functions and proxies
 * print as native code, so they match only by identity). The functions' outer bindings are not
 * compared.
 */
function sameFunction(left: AnyFunction, right: AnyFunction): boolean {
	if (left === right) return true;
	const a = sourceDigest(left);
	const b = sourceDigest(right);
	return !a.native && !b.native && a.digest === b.digest;
}

function sameConfig(host: Record<string, unknown>, child: Record<string, unknown>, modelId: string): boolean {
	const hostLeaves = functionLeaves(host, 3);
	const childLeaves = functionLeaves(child, 3);
	if (hostLeaves.length !== childLeaves.length) return false;
	const childByPath = new Map(childLeaves.map((leaf) => [JSON.stringify(leaf.path), leaf.value]));
	for (const leaf of hostLeaves) {
		const counterpart = childByPath.get(JSON.stringify(leaf.path));
		if (!counterpart || !sameFunction(leaf.value, counterpart)) return false;
	}
	return endpointSettings(host, modelId) === endpointSettings(child, modelId);
}

/**
 * Whether the child would stream the approved provider through the host's registration, comparing
 * the two current registrations: the kind (native object, config, none), native objects by
 * identity, and for configs the function paths, each function pair (see {@link sameFunction}), the
 * settings other than credentials and the provider name, and the approved model's entry restricted
 * to its endpoint fields. A source without both read-back methods is `unobservable`.
 */
export function compareProviderRegistrations(
	host: ProviderRegistrationSource,
	child: ProviderRegistrationSource,
	providerId: string,
	modelId: string,
): ProviderRegistrationComparison {
	const left = viewRegistration(host, providerId);
	const right = viewRegistration(child, providerId);
	if (left.kind === "unobservable" || right.kind === "unobservable") return "unobservable";
	if (left.kind === "none" && right.kind === "none") return "same";
	if (left.kind === "native" && right.kind === "native")
		return left.provider === right.provider ? "same" : "different";
	if (left.kind === "config" && right.kind === "config")
		return sameConfig(left.config, right.config, modelId) ? "same" : "different";
	return "different";
}
