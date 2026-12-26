/**
 * The child-services cache an extension keeps, and the retire/drain of what leaves it.
 *
 * A bundle from {@link getChildServices} owns a `ModelRuntime`, which may have a credential write in
 * progress (an OAuth refresh may already have spent the single-use refresh token). A plain `Map` drops
 * the bundle without touching that runtime, and an extension instance that is replaced takes its cache
 * with it. {@link ChildServicesCache} retires each bundle that leaves it, and the registry on
 * `globalThis` lets a shutdown handler (or the host) wait for the writes that are still running.
 */

import type { ShutdownHookLike } from "./child-runs.js";
import { type CachedServices, isChildServicesHeld } from "./services.js";

type ChildModelRuntime = CachedServices["modelRuntime"];

/** Longest a single {@link drainRetiredChildServices} waits, in milliseconds. */
export const DEFAULT_CHILD_SERVICES_DRAIN_TIMEOUT_MS = 2000;

/**
 * What the retire/drain keeps. One registry per process, on `globalThis` under a `Symbol.for` key (like
 * the lease marks), so every copy of this package sees the same one. The key carries the version of
 * this shape: change the shape, change the key.
 */
interface RetiredServicesRegistry {
	/** Bundles that left their cache while a child still held them, until the lease is released. */
	held: Set<CachedServices>;
	/** The `dispose()` of each runtime that was disposed, until it settles. */
	writes: Set<Promise<void>>;
	/** The latest `settleCredentialWrites()` of each held bundle's runtime, until it settles. */
	runtimeWaits: WeakMap<object, Promise<void>>;
	/** Promises a wait gave up on while they were still pending; later waits do not wait for them. */
	abandoned: WeakSet<Promise<void>>;
	/** Bundles in an open {@link ChildServicesCache}. */
	live: Set<CachedServices>;
}

const RETIRED_SERVICES_KEY = Symbol.for("@gigamori/pi-child-session-core:retired-services:v1");

function registry(): RetiredServicesRegistry {
	const host = globalThis as { [RETIRED_SERVICES_KEY]?: RetiredServicesRegistry };
	const existing = host[RETIRED_SERVICES_KEY];
	if (existing) return existing;
	const created: RetiredServicesRegistry = {
		held: new Set(),
		writes: new Set(),
		runtimeWaits: new WeakMap(),
		abandoned: new WeakSet(),
		live: new Set(),
	};
	host[RETIRED_SERVICES_KEY] = created;
	return created;
}

function disposeRuntime(services: CachedServices): void {
	const { writes } = registry();
	let disposed: Promise<void>;
	try {
		disposed = Promise.resolve(services.modelRuntime.dispose());
	} catch (error) {
		console.warn("[child-session] a retired child runtime could not be disposed:", error);
		return;
	}
	const tracked: Promise<void> = disposed
		.then(
			() => undefined,
			(error: unknown) => {
				console.warn("[child-session] a retired child runtime did not settle its writes:", error);
			},
		)
		.then(() => {
			writes.delete(tracked);
		});
	writes.add(tracked);
}

/** Disposes the runtime of each held bundle whose lease was released. */
function sweepRetired(): void {
	const { held } = registry();
	for (const services of [...held]) {
		if (isChildServicesHeld(services)) continue;
		held.delete(services);
		disposeRuntime(services);
	}
}

/** Takes a bundle out of the live set: kept while a child holds it, otherwise its runtime is disposed. */
function retire(services: CachedServices): void {
	const state = registry();
	state.live.delete(services);
	if (isChildServicesHeld(services)) state.held.add(services);
	else disposeRuntime(services);
}

/**
 * The cache a child-services consumer passes to {@link getChildServices} (a `Map`, as it expects),
 * which retires each bundle that leaves it. A bundle leaves by `set` over its key (a request found
 * the bundle held and built another), by `delete` (a child that did not confirm its stop) and by
 * `clear` (the start of a session). A bundle that leaves while a child still holds it
 * (`isChildServicesHeld`) is kept in the registry and its runtime is not disposed. Once its lease is
 * released it can never be handed out again, so its runtime is disposed (no new OAuth refresh starts
 * on it); the promise of `dispose()` stays in the registry until it settles. A child that did not
 * confirm its stop never releases its lease, so its bundle stays kept.
 *
 * {@link ChildServicesCache.close} retires every bundle and closes the cache. While it is closed a
 * `set` puts the value in the registry instead of the map, so a bundle that arrives late (the build
 * of a child that was being stopped) is retired too. {@link ChildServicesCache.clear} opens it again.
 *
 * Every bundle taken from this cache must be taken with `lease: true`: a bundle without a lease mark
 * is disposed when it leaves, even if a child is still using it. {@link getChildServices} refuses a
 * call without `lease: true` when it is given a `ChildServicesCache` of its own copy of this module.
 *
 * `set`, `delete`, `clear` and `close` do not throw whatever happens to a bundle: a consumer calls
 * them while it starts or ends a child.
 */
export class ChildServicesCache extends Map<string, CachedServices> {
	private closed = false;

	override set(key: string, value: CachedServices): this {
		if (this.closed) {
			// Not swept here: getChildServices marks the lease right after this returns, and a sweep now
			// would take the bundle for one nobody holds. A later sweep disposes it once it is released.
			registry().held.add(value);
			return this;
		}
		const replaced = this.get(key);
		super.set(key, value);
		registry().live.add(value);
		if (replaced && replaced !== value) retire(replaced);
		sweepRetired();
		return this;
	}

	override delete(key: string): boolean {
		const removed = this.get(key);
		const deleted = super.delete(key);
		if (removed) retire(removed);
		sweepRetired();
		return deleted;
	}

	/** Retires every bundle and opens the cache (it may have been closed). */
	override clear(): void {
		const removed = [...this.values()];
		super.clear();
		this.closed = false;
		for (const services of removed) retire(services);
		sweepRetired();
	}

	/** Retires every bundle and closes the cache until {@link ChildServicesCache.clear}. */
	close(): void {
		const removed = [...this.values()];
		super.clear();
		this.closed = true;
		for (const services of removed) retire(services);
		sweepRetired();
	}
}

/**
 * Waits for the credential writes of retired bundles: the `dispose()` of each runtime disposed, and
 * `settleCredentialWrites()` of the runtime of each bundle still held. Gives up after `timeoutMs`
 * (default 2000); a promise still pending then is not waited for again by a later call. Never
 * rejects. Waits already in progress for the same promise cost no extra time.
 *
 * `settleCredentialWrites()` waits for the writes that began before it is called, so a held runtime
 * is asked again once its last promise has settled.
 */
export async function drainRetiredChildServices(options: { timeoutMs?: number } = {}): Promise<void> {
	const timeoutMs = options.timeoutMs ?? DEFAULT_CHILD_SERVICES_DRAIN_TIMEOUT_MS;
	const waits: Promise<void>[] = [];
	try {
		sweepRetired();
		const state = registry();
		for (const write of state.writes) {
			if (!state.abandoned.has(write)) waits.push(write);
		}
		for (const services of state.held) {
			const runtime = services.modelRuntime;
			const existing = state.runtimeWaits.get(runtime);
			if (existing) {
				if (!state.abandoned.has(existing)) waits.push(existing);
				continue;
			}
			let settling: Promise<void>;
			try {
				settling = Promise.resolve(runtime.settleCredentialWrites());
			} catch (error) {
				console.warn("[child-session] a held child runtime could not report its writes:", error);
				continue;
			}
			const tracked: Promise<void> = settling
				.then(
					() => undefined,
					(error: unknown) => {
						console.warn("[child-session] a held child runtime did not settle its writes:", error);
					},
				)
				.then(() => {
					if (state.runtimeWaits.get(runtime) === tracked) state.runtimeWaits.delete(runtime);
				});
			state.runtimeWaits.set(runtime, tracked);
			waits.push(tracked);
		}
		if (waits.length === 0) return;
		const pending = new Set(waits);
		for (const wait of waits) void wait.then(() => pending.delete(wait));
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timedOut = new Promise<void>((resolve) => {
			timer = setTimeout(resolve, timeoutMs);
		});
		try {
			await Promise.race([Promise.all(waits).then(() => undefined), timedOut]);
		} finally {
			clearTimeout(timer);
		}
		// `pending` is read after the race: a wait that settled in time has left it by then.
		for (const wait of pending) state.abandoned.add(wait);
	} catch (error) {
		console.warn("[child-session] waiting for retired child runtimes failed:", error);
	}
}

/**
 * What a host can wait for itself: the runtimes of the bundles in open caches and of the retired
 * bundles still held (each at most once), and the `dispose()` promises of the retired ones. A runtime
 * or promise a wait already gave up on is left out.
 */
export function childServicesCredentialWaits(): { runtimes: ChildModelRuntime[]; writes: Promise<void>[] } {
	sweepRetired();
	const state = registry();
	const runtimes = new Set<ChildModelRuntime>();
	for (const services of [...state.live, ...state.held]) {
		const wait = state.runtimeWaits.get(services.modelRuntime);
		if (wait && state.abandoned.has(wait)) continue;
		runtimes.add(services.modelRuntime);
	}
	return {
		runtimes: [...runtimes],
		writes: [...state.writes].filter((write) => !state.abandoned.has(write)),
	};
}

/**
 * The shutdown of a cache's owner, shared by {@link retireChildServicesOnShutdown} and
 * `stopChildRunsOnShutdown`. `stop` stops the child runs, when there are any.
 *
 * The cache is closed on entry, so every bundle no child holds is retired at once. On `quit` the
 * wait for the credential writes starts at once too, in parallel with `stop`, and a second wait
 * after `stop` (and a sweep, which disposes the bundles whose lease the stop released) picks up the
 * rest. Other reasons retire the bundles without waiting: their writes stay in the registry for the
 * `quit` that comes later in the process. A failing `stop` does not skip the sweep or the wait; it
 * is thrown afterwards.
 */
export async function shutdownChildServices(
	cache: ChildServicesCache,
	event: unknown,
	stop?: () => Promise<unknown>,
): Promise<void> {
	cache.close();
	const quit = (event as { reason?: unknown } | undefined)?.reason === "quit";
	const before = quit ? drainRetiredChildServices() : undefined;
	let failure: { error: unknown } | undefined;
	if (stop) {
		try {
			await stop();
		} catch (error) {
			failure = { error };
		}
	}
	sweepRetired();
	if (quit) await Promise.all([before, drainRetiredChildServices()]);
	if (failure) throw failure.error;
}

/**
 * Retires the bundles of `cache` when the session shuts down, and waits for their credential writes
 * on `quit`. For an extension without child runs of its own to stop; one that stops child runs on
 * shutdown passes the cache to `stopChildRunsOnShutdown` instead.
 */
export function retireChildServicesOnShutdown(pi: ShutdownHookLike, cache: ChildServicesCache): void {
	pi.on("session_shutdown", async (event) => {
		await shutdownChildServices(cache, event);
	});
}
