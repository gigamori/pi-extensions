/**
 * Child services construction, cache, provider sync, and termination
 * (propagation design §3.3/§3.6/§3.7 + decision 15).
 */

import { cleanupSessionResources } from "@earendil-works/pi-ai/compat";
import {
	createAgentSessionServices,
	createEventBus,
	type EventBus,
	getAgentDir,
	type ModelRegistry,
} from "@earendil-works/pi-coding-agent";
import { createShellTimeoutExtension, DEFAULT_SHELL_TIMEOUT_SECONDS } from "@gigamori/pi-shell-timeout";
import { createChildSettingsManager, getChildHostPolicy } from "./host-policy.js";
import { holdsFunction } from "./provider-registration.js";
import { ChildServicesCache } from "./services-cache.js";

export type CachedServices = Awaited<ReturnType<typeof createAgentSessionServices>>;

/**
 * Event bus of each services bundle built by {@link getChildServices}, keyed by
 * the services object (design agent-sdk-web-v1 §7.3). The extensions of that
 * bundle see it as `pi.events`; a consumer reaches it through
 * {@link getChildServicesEventBus}. Add-only: the services value and its cache
 * are unchanged.
 */
const childServicesEventBuses = new WeakMap<object, EventBus>();

/**
 * The event bus the extensions of a services bundle subscribe to through
 * `pi.events`, or undefined when the bundle was not built by getChildServices.
 */
export function getChildServicesEventBus(services: object): EventBus | undefined {
	return childServicesEventBuses.get(services);
}

type ResourceLoaderOptions = NonNullable<Parameters<typeof createAgentSessionServices>[0]["resourceLoaderOptions"]>;
export type InlineExtensionInput = NonNullable<ResourceLoaderOptions["extensionFactories"]>[number];

/**
 * Services cache key (design §3.6): (cwd, systemPrompt, extensions.sort(), projectTrusted).
 * NUL-delimited so a systemPrompt containing spaces cannot alias another key.
 * projectTrusted (decision 21) rides on the key because `/trust` takes effect
 * immediately: a session can legitimately hold both a trusted and an untrusted
 * bundle for the same (cwd, systemPrompt, extensionIds) across its lifetime,
 * and reusing the wrong one would silently reopen the trust gate.
 * loadSkills rides on the key for the same reason: a bundle built with skills
 * must not be handed to a caller that asked for none. The default (false) adds
 * nothing, so a key built without the argument is the same string as before.
 */
export function buildChildServicesKey(
	cwd: string,
	systemPrompt: string,
	extensionIds?: string[],
	projectTrusted = true,
	loadSkills = false,
): string {
	const ext = extensionIds && extensionIds.length > 0 ? [...extensionIds].sort().join(",") : "";
	return `${cwd}\u0000${ext}\u0000${systemPrompt}\u0000${projectTrusted}${loadSkills ? "\u0000skills" : ""}`;
}

/**
 * Local structural view of the host ModelRegistry's v0.81.1 public provider
 * enumeration surface (`getRegisteredProviderIds` / `getRegisteredProviderConfig`,
 * pi-coding-agent core/model-registry.ts). dou2-core pins `^0.81.1`, whose
 * ModelRegistry type already carries these methods; this local interface plus
 * the typeof-guarded cast below is retained as a fail-visible seam (design §3.7)
 * so a future upstream rename/removal degrades visibly via `warn` rather than
 * silently syncing nothing.
 */
interface HostProviderEnumeration {
	getRegisteredProviderIds(): readonly string[];
	getRegisteredProviderConfig(id: string): unknown;
}

/**
 * The host's config for re-registering a provider on the child, minus each field that holds a
 * function (`streamSimple`, `refreshModels`, or an object of functions such as `oauth`, `images`,
 * `classifiers`) the child's own registration of the same id already defines. Such a function
 * belongs to the module instance that registered it: the SDK's `streamSimple` reads that
 * instance's resident sessions, so taking the host's would serve one child session from two
 * instances. `registerProvider` keeps the previous value of a field the new config leaves out,
 * so the child's functions stay and the host's other values still land on top. A pinned launch
 * compares these kept functions with the host's (`compareProviderRegistrations`).
 */
function withoutChildOwnedFunctions(hostConfig: unknown, childConfig: unknown): unknown {
	if (typeof hostConfig !== "object" || hostConfig === null) return hostConfig;
	if (typeof childConfig !== "object" || childConfig === null) return hostConfig;
	const child = childConfig as Record<string, unknown>;
	return Object.fromEntries(
		Object.entries(hostConfig).filter(([key, value]) => child[key] === undefined || !holdsFunction(value, 3)),
	);
}

/**
 * Re-sync the host's dynamically-registered providers (e.g. bridged custom
 * providers) into the child services' model registry. The pi extension
 * loader evaluates each extension's pi-ai as a separate module instance, so
 * the api-provider registry is NOT shared between host and child; without
 * this, invoking such a model throws "No API provider registered".
 *
 * v0.81.1: the former private `registeredProviders` Map was removed from
 * ModelRegistry. This reads the public enumeration API instead. Both methods
 * are typeof-guarded so a future rename degrades visibly via `warn`
 * (fail-visible seam, design §3.7) rather than silently syncing nothing.
 */
export async function syncHostProviders(
	services: CachedServices,
	hostRegistry: ModelRegistry,
	warn: (message: string) => void = console.warn,
): Promise<void> {
	const enumerable = hostRegistry as unknown as Partial<HostProviderEnumeration>;
	if (
		typeof enumerable.getRegisteredProviderIds !== "function" ||
		typeof enumerable.getRegisteredProviderConfig !== "function"
	) {
		warn(
			"[child-session] host providers unavailable (modelRegistry.getRegisteredProviderIds/getRegisteredProviderConfig missing) — bridged models may fail with 'No API provider registered'",
		);
		return;
	}
	// v0.81.1: child services expose `modelRuntime` (the former `modelRegistry`
	// field was removed); ModelRuntime.registerProvider(id, config) is the child
	// re-registration entry point.
	type RegisterProviderConfig = Parameters<typeof services.modelRuntime.registerProvider>[1];
	// pi 1.0.2: a provider registered as a Provider object (`pi.registerProvider(provider)`) is listed
	// by getRegisteredProviderIds but has no config; it is read back with getRegisteredNativeProvider
	// and registered on the child with registerNativeProvider. Hosts without that lookup keep syncing
	// config-form providers only.
	const nativeLookup = (hostRegistry as unknown as { getRegisteredNativeProvider?: (id: string) => unknown })
		.getRegisteredNativeProvider;
	const childRuntime = services.modelRuntime as unknown as {
		registerNativeProvider?: (provider: unknown) => void;
		getRegisteredProviderConfig?: (id: string) => unknown;
	};
	const synced: string[] = [];
	for (const id of enumerable.getRegisteredProviderIds()) {
		try {
			const config = enumerable.getRegisteredProviderConfig(id);
			if (config !== undefined) {
				const childConfig =
					typeof childRuntime.getRegisteredProviderConfig === "function"
						? childRuntime.getRegisteredProviderConfig.call(services.modelRuntime, id)
						: undefined;
				services.modelRuntime.registerProvider(
					id,
					withoutChildOwnedFunctions(config, childConfig) as RegisterProviderConfig,
				);
				synced.push(id);
				continue;
			}
			if (typeof nativeLookup !== "function" || typeof childRuntime.registerNativeProvider !== "function") continue;
			const provider = nativeLookup.call(hostRegistry, id);
			if (provider !== undefined) {
				childRuntime.registerNativeProvider.call(services.modelRuntime, provider);
				synced.push(id);
			}
		} catch {
			/* ignore individual provider re-registration failures */
		}
	}
	await settleAvailability(services.modelRuntime, synced);
}

/**
 * Registering a Provider object does not make the runtime's availability snapshot
 * count it as configured until an asynchronous refresh lands, and a virtual model
 * routes through that snapshot: its first request to such a provider fails with
 * "has no credentials". Wait for one local refresh when a synced provider is not
 * configured yet. A runtime without these methods, or a failing refresh, leaves the
 * snapshot as registration left it.
 */
async function settleAvailability(runtime: unknown, syncedIds: string[]): Promise<void> {
	const child = runtime as {
		hasConfiguredAuth?: (providerId: string) => boolean;
		refresh?: (options: { allowNetwork: boolean }) => Promise<unknown>;
	};
	if (typeof child.hasConfiguredAuth !== "function" || typeof child.refresh !== "function") return;
	if (syncedIds.every((id) => child.hasConfiguredAuth?.(id))) return;
	try {
		await child.refresh({ allowNetwork: false });
	} catch {
		/* the snapshot stays as registration left it */
	}
}

export interface ChildServicesOptions {
	cwd: string;
	/** Child role/system prompt, baked into the loader via appendSystemPrompt (part of the cache key). */
	systemPrompt: string;
	/** Declared extension ids (cache-key component; the actual load rides on paths/factories below). */
	extensionIds?: string[];
	/** Resolved extension entry paths to load (CLI catalog route). */
	additionalExtensionPaths?: string[];
	/**
	 * Inline factories to load (pi-studio registration-table route). The shell-timeout extension is
	 * added to these whatever the caller passes: a child's bash and PowerShell calls always get a timeout
	 * of at most 600 seconds, whatever `seconds` the shell-timeout config file says.
	 */
	extensionFactories?: InlineExtensionInput[];
	/** Host registry to sync bridged providers from (once, at bundle build time). */
	hostModelRegistry?: ModelRegistry;
	warn?: (message: string) => void;
	/**
	 * Decision 21: the parent's project-trust decision, threaded into the
	 * child's settingsManager so `ctx.isProjectTrusted()` inside the child
	 * reflects the real value instead of the `projectTrusted ?? true` default
	 * (SettingsManager.fromStorage). Undefined preserves prior behavior
	 * (child always trusted) for callers that don't pass it.
	 */
	projectTrusted?: boolean;
	/**
	 * true: hold the returned bundle exclusively until {@link releaseChildServices}
	 * is called with it. A request on the same key while the cached bundle is
	 * held builds another bundle instead of sharing the held one, whose
	 * extension runtime is bound to the holder's session. Omitted: the cached
	 * bundle is returned whether held or not.
	 */
	lease?: boolean;
	/**
	 * true: the child's resource loader discovers skills the way a top-level session in
	 * `cwd` does (agent dir, project, settings). Omitted or false: no skills. The choice is
	 * the caller's: only the `subagent` tool sets it. Part of the cache key.
	 */
	loadSkills?: boolean;
}

/**
 * Bundles currently held under a lease. On `globalThis` under a `Symbol.for`
 * key so that every copy of this module in the process sees the same marks: a
 * copy that could not see another's mark would hand a held bundle out again.
 */
const CHILD_SERVICES_LEASES_KEY = Symbol.for("@gigamori/pi-child-session-core:services-leases");

function childServicesLeases(): WeakSet<object> {
	const host = globalThis as { [CHILD_SERVICES_LEASES_KEY]?: WeakSet<object> };
	const existing = host[CHILD_SERVICES_LEASES_KEY];
	if (existing) return existing;
	const created = new WeakSet<object>();
	host[CHILD_SERVICES_LEASES_KEY] = created;
	return created;
}

/**
 * Release a bundle taken with `lease: true`, once per acquisition, after the
 * child that used it has been terminated. Only the mark is removed; the cache
 * is not touched, so a bundle that is still the cached value is reused by the
 * next request, and one the cache dropped or replaced meanwhile is not put
 * back. Releasing twice would drop the mark of a later holder of the same
 * bundle, so callers guard against it.
 */
export function releaseChildServices(services: CachedServices): void {
	childServicesLeases().delete(services);
}

/**
 * Whether a bundle is held under a lease right now, that is, taken with `lease: true` and not yet
 * released. A host that keeps its own reference to a bundle the cache dropped reads this to tell a
 * child still running on it from one that is finished. The marks live on `globalThis`, so a copy of
 * this module other than the one that took the lease answers the same.
 */
export function isChildServicesHeld(services: object): boolean {
	return childServicesLeases().has(services);
}

/**
 * Get (or lazily build) the isolated services bundle for a child session
 * (unified construction, propagation §3.3): noExtensions kills settings /
 * project discovery; only the declared paths/factories load. Cached per
 * (cwd, systemPrompt, extensionIds, projectTrusted — decision 21, loadSkills); clear the
 * cache on session_start (a {@link ChildServicesCache} retires the bundles that leave it, and
 * requires `lease: true`). With `lease: true` the bundle is held until
 * {@link releaseChildServices}: concurrent children on one key then get
 * separate bundles, and serial children still reuse one. A new caller that
 * runs children concurrently should pass `lease: true`.
 */
export async function getChildServices(
	cache: Map<string, CachedServices>,
	opts: ChildServicesOptions,
): Promise<CachedServices> {
	if (cache instanceof ChildServicesCache && opts.lease !== true) {
		throw new TypeError(
			"getChildServices: a ChildServicesCache requires lease: true (a bundle without a lease mark is disposed when it leaves the cache, even while in use)",
		);
	}
	const key = buildChildServicesKey(
		opts.cwd,
		opts.systemPrompt,
		opts.extensionIds,
		opts.projectTrusted ?? true,
		opts.loadSkills ?? false,
	);
	const leases = opts.lease ? childServicesLeases() : undefined;
	let services = cache.get(key);
	if (services && leases?.has(services)) services = undefined;
	if (!services) {
		// One bus per new bundle, passed to its resource loader so the loaded
		// extensions' `pi.events` is a bus this package can reach (§7.3). The
		// loader creates its own bus when none is given, so an explicit one does
		// not change anything for a consumer that never emits on it.
		const eventBus = createEventBus();
		services = await createAgentSessionServices({
			cwd: opts.cwd,
			// Decision 21: only override when the caller actually knows the trust
			// value — omitting settingsManager preserves the untouched prior
			// behavior (createAgentSessionServices builds its own, always-trusted
			// SettingsManager) for callers that don't pass projectTrusted.
			...(opts.projectTrusted !== undefined || getChildHostPolicy()?.createSettingsManager
				? {
						settingsManager: createChildSettingsManager(opts.cwd, getAgentDir(), {
							...(opts.projectTrusted === undefined ? {} : { projectTrusted: opts.projectTrusted }),
						}),
					}
				: {}),
			resourceLoaderOptions: {
				noExtensions: true,
				noSkills: !opts.loadSkills,
				noPromptTemplates: true,
				noThemes: true,
				eventBus,
				appendSystemPrompt: opts.systemPrompt ? [opts.systemPrompt] : undefined,
				...(opts.additionalExtensionPaths && opts.additionalExtensionPaths.length > 0
					? { additionalExtensionPaths: opts.additionalExtensionPaths }
					: {}),
				extensionFactories: [
					...(opts.extensionFactories ?? []),
					createShellTimeoutExtension({ enabled: true, maxSeconds: DEFAULT_SHELL_TIMEOUT_SECONDS }),
				],
			},
		});
		childServicesEventBuses.set(services, eventBus);
		if (opts.hostModelRegistry) {
			await syncHostProviders(services, opts.hostModelRegistry, opts.warn);
		}
		cache.set(key, services);
	}
	leases?.add(services);
	return services;
}

/** Minimal session surface for termination (structural, matches AgentSession). */
export interface TerminatableSession {
	abort(): void | Promise<void>;
	abortCompaction?(): void;
	abortBranchSummary?(): void;
	abortBash?(): void;
}

/** Cap on how many aggregated cleanup errors get spelled out in one log line. */
const MAX_REPORTED_CLEANUP_ERRORS = 5;

/**
 * One-line rendering of an unknown thrown value. AggregateError.errors is
 * `unknown[]`, so nothing here may assume an Error — and, running inside a
 * catch that must not throw, String() is guarded against values whose own
 * toString / Symbol.toPrimitive throws.
 */
function describeThrown(value: unknown): string {
	const text = value instanceof Error ? `${value.name}: ${value.message}` : safeString(value);
	// Collapse newlines: multi-line stack-ish messages break up the log line.
	return text.replace(/\s*\n\s*/g, " ");
}

function safeString(value: unknown): string {
	try {
		return String(value);
	} catch {
		return "<unstringifiable>";
	}
}

/**
 * The interesting part of an AggregateError is `.errors`; its `.message` is the
 * fixed "Failed to cleanup session resources" string that cleanupSessionResources
 * attaches, which on its own says nothing about what actually failed.
 */
function describeAggregated(err: AggregateError): string {
	const errors = Array.isArray(err.errors) ? err.errors : [];
	if (errors.length === 0) return "";
	const shown = errors.slice(0, MAX_REPORTED_CLEANUP_ERRORS).map(describeThrown).join("; ");
	const hidden = errors.length - MAX_REPORTED_CLEANUP_ERRORS;
	return hidden > 0 ? ` [${shown}; +${hidden} more]` : ` [${shown}]`;
}

/**
 * Process-wide set of cleanups keyed by a registered symbol, so it is one set
 * whatever pi-ai or module instance a provider was loaded with. A provider adds
 * its `(sessionId) => void` there (claude-agent-sdk closes the resident session
 * of that id); terminateChildSession calls each one with the finished child's id.
 */
const CHILD_SESSION_CLEANUPS_KEY = Symbol.for("@gigamori/pi-child-session-core:session-cleanups");

function childSessionCleanups(): Iterable<(sessionId: string) => void> {
	const hub = (globalThis as Record<symbol, unknown>)[CHILD_SESSION_CLEANUPS_KEY];
	return hub instanceof Set ? (hub as Set<(sessionId: string) => void>) : [];
}

/**
 * End-of-run child session teardown (decision 15): abort + public abort*
 * companions + cleanupSessionResources — deliberately WITHOUT dispose().
 * AgentSession.dispose() calls ExtensionRunner.invalidate(), which poisons
 * the extension runtime shared across the cached services generation; the
 * second child on the same key would then see every captured-pi call throw.
 * The caller unsubscribes its own event subscriptions.
 * Note: cleanupSessionResources is imported from THIS package's pi-ai
 * instance, which is not the host's when pi is bundled (extensions get the
 * bundle's pi-ai, this package resolves its own). A provider whose cleanup sits
 * in another pi-ai's set also registers it on the process-wide hub below, so a
 * child served by the host's module instance is still released here.
 */
export async function terminateChildSession(session: TerminatableSession, sessionId?: string): Promise<void> {
	try {
		await session.abort();
	} catch {
		/* termination must not throw */
	}
	for (const method of ["abortCompaction", "abortBranchSummary", "abortBash"] as const) {
		try {
			session[method]?.();
		} catch {
			/* ignore */
		}
	}
	// Only with a concrete id: cleanupSessionResources(undefined) would run the
	// registered cleanups un-scoped (e.g. closing the HOST's codex WebSockets).
	if (sessionId !== undefined) {
		try {
			cleanupSessionResources(sessionId);
		} catch (err) {
			// Branch on the error's type, not its message: cleanupSessionResources
			// collects every cleanup-callback failure and rethrows them wrapped in an
			// AggregateError, and iterating an initialized Set never throws by itself.
			// So a plain TypeError can only mean the module-level cleanup Set was never
			// initialized — which happens when a bundler defers session-resources init
			// behind a lazily-imported module this process never reaches. Expected
			// here (nothing to clean up either way), so it drops to debug rather than
			// disappearing: staying visible is what tells us when it stops happening.
			if (err instanceof AggregateError) {
				console.warn(`[child-session] cleanupSessionResources failed: ${err.message}${describeAggregated(err)}`);
			} else if (err instanceof TypeError) {
				console.debug(
					`[child-session] cleanupSessionResources skipped, cleanup registry uninitialized: ${err.message}`,
				);
			} else {
				console.warn(`[child-session] cleanupSessionResources failed: ${describeThrown(err)}`);
			}
		}
		for (const cleanup of childSessionCleanups()) {
			try {
				cleanup(sessionId);
			} catch (err) {
				console.warn(`[child-session] session cleanup failed: ${describeThrown(err)}`);
			}
		}
	}
}
