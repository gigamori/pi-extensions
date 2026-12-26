import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ChildRunManager, type ShutdownHookLike, stopChildRunsOnShutdown } from "../src/child-runs.js";
import { type CachedServices, releaseChildServices } from "../src/services.js";
import {
	ChildServicesCache,
	childServicesCredentialWaits,
	drainRetiredChildServices,
	retireChildServicesOnShutdown,
} from "../src/services-cache.js";

const LEASES_KEY = Symbol.for("@gigamori/pi-child-session-core:services-leases");
const REGISTRY_KEY = Symbol.for("@gigamori/pi-child-session-core:retired-services:v1");

function deferred() {
	let resolve!: () => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<void>((yes, no) => {
		resolve = yes;
		reject = no;
	});
	return { promise, resolve, reject };
}

function lease(services: CachedServices): void {
	const host = globalThis as unknown as Record<symbol, WeakSet<object> | undefined>;
	const marks = host[LEASES_KEY] ?? new WeakSet<object>();
	host[LEASES_KEY] = marks;
	marks.add(services);
}

function makeBundle() {
	const dispose = vi.fn<() => Promise<void>>(async () => {});
	const settle = vi.fn<() => Promise<void>>(async () => {});
	const services = { modelRuntime: { dispose, settleCredentialWrites: settle } } as unknown as CachedServices;
	return { services, dispose, settle };
}

function leasedBundle() {
	const bundle = makeBundle();
	lease(bundle.services);
	return bundle;
}

function fakePi() {
	const handlers: Array<(event: unknown, ctx: unknown) => unknown> = [];
	const pi: ShutdownHookLike = {
		on: (_event, handler) => {
			handlers.push(handler);
		},
	};
	return { pi, shutdown: (reason: string) => handlers[0]?.({ type: "session_shutdown", reason }, {}), handlers };
}

function fakeManager(stopAll: () => Promise<unknown>): ChildRunManager {
	return { stopAll: vi.fn(stopAll) } as unknown as ChildRunManager;
}

function resetRegistry(): void {
	delete (globalThis as unknown as Record<symbol, unknown>)[REGISTRY_KEY];
}

async function settled(promise: Promise<unknown>): Promise<boolean> {
	let done = false;
	void promise.then(
		() => {
			done = true;
		},
		() => {
			done = true;
		},
	);
	await vi.advanceTimersByTimeAsync(0);
	return done;
}

beforeEach(() => {
	resetRegistry();
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	resetRegistry();
});

describe("ChildServicesCache retirement", () => {
	it("disposes a bundle without a lease once when it is replaced, deleted, cleared or the cache is closed", () => {
		const replaced = makeBundle();
		const deleted = makeBundle();
		const cleared = makeBundle();
		const closed = makeBundle();
		const cache = new ChildServicesCache();
		cache.set("a", replaced.services);
		cache.set("a", makeBundle().services);
		cache.set("b", deleted.services);
		cache.delete("b");
		cache.set("c", cleared.services);
		cache.clear();
		cache.set("d", closed.services);
		cache.close();
		expect(replaced.dispose).toHaveBeenCalledTimes(1);
		expect(deleted.dispose).toHaveBeenCalledTimes(1);
		expect(cleared.dispose).toHaveBeenCalledTimes(1);
		expect(closed.dispose).toHaveBeenCalledTimes(1);
	});

	it("keeps the dispose promise of a retired bundle until it settles", async () => {
		const gate = deferred();
		const bundle = makeBundle();
		bundle.dispose.mockImplementation(() => gate.promise);
		const cache = new ChildServicesCache();
		cache.set("a", bundle.services);
		cache.delete("a");
		expect(childServicesCredentialWaits().writes).toHaveLength(1);
		gate.resolve();
		await gate.promise;
		await Promise.resolve();
		await Promise.resolve();
		expect(childServicesCredentialWaits().writes).toHaveLength(0);
	});

	it("does not dispose a leased bundle that leaves, and disposes it after the lease is released", async () => {
		const bundle = leasedBundle();
		const cache = new ChildServicesCache();
		cache.set("a", bundle.services);
		cache.set("a", makeBundle().services);
		expect(bundle.dispose).not.toHaveBeenCalled();
		expect(childServicesCredentialWaits().runtimes).toContain(bundle.services.modelRuntime);
		releaseChildServices(bundle.services);
		cache.set("b", makeBundle().services);
		expect(bundle.dispose).toHaveBeenCalledTimes(1);
	});

	it("keeps a bundle whose lease is never released", async () => {
		const stuck = leasedBundle();
		const cache = new ChildServicesCache();
		cache.set("a", stuck.services);
		cache.delete("a");
		cache.set("b", makeBundle().services);
		cache.clear();
		await drainRetiredChildServices({ timeoutMs: 5 });
		expect(stuck.dispose).not.toHaveBeenCalled();
		expect(stuck.settle).toHaveBeenCalled();
	});

	it("takes a late value into the registry while closed and disposes it after its lease is released", async () => {
		const cache = new ChildServicesCache();
		cache.close();
		const late = makeBundle();
		cache.set("a", late.services);
		lease(late.services);
		expect(cache.size).toBe(0);
		expect(cache.get("a")).toBeUndefined();
		expect(cache.delete("a")).toBe(false);
		expect(late.dispose).not.toHaveBeenCalled();
		releaseChildServices(late.services);
		await drainRetiredChildServices();
		expect(late.dispose).toHaveBeenCalledTimes(1);
	});

	it("does not retire a bundle set again under its own key", () => {
		const only = makeBundle();
		const cache = new ChildServicesCache();
		cache.set("a", only.services);
		cache.set("a", only.services);
		expect(only.dispose).not.toHaveBeenCalled();
		expect(cache.get("a")).toBe(only.services);
		expect(childServicesCredentialWaits().runtimes).toEqual([only.services.modelRuntime]);
	});

	it("returns from delete whether a bundle left the open cache, held or not", () => {
		const idle = makeBundle();
		const busy = leasedBundle();
		const cache = new ChildServicesCache();
		cache.set("idle", idle.services);
		cache.set("busy", busy.services);
		expect(cache.delete("idle")).toBe(true);
		expect(cache.delete("busy")).toBe(true);
		expect(cache.delete("missing")).toBe(false);
		expect(idle.dispose).toHaveBeenCalledTimes(1);
		expect(busy.dispose).not.toHaveBeenCalled();
		releaseChildServices(busy.services);
	});

	it("opens the cache again on clear", () => {
		const cache = new ChildServicesCache();
		cache.close();
		cache.clear();
		const bundle = makeBundle();
		cache.set("a", bundle.services);
		expect(cache.get("a")).toBe(bundle.services);
		expect(bundle.dispose).not.toHaveBeenCalled();
	});

	it("reads the registry from the shared global key", () => {
		const cache = new ChildServicesCache();
		cache.set("a", makeBundle().services);
		const registry = (globalThis as unknown as Record<symbol, { live: Set<unknown> }>)[REGISTRY_KEY];
		expect(registry?.live.size).toBe(1);
	});

	it("does not throw when a runtime cannot be disposed", () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const throwing = makeBundle();
		throwing.dispose.mockImplementation(() => {
			throw new Error("boom");
		});
		const rejecting = makeBundle();
		rejecting.dispose.mockImplementation(() => Promise.reject(new Error("boom")));
		const cache = new ChildServicesCache();
		expect(() => {
			cache.set("a", throwing.services);
			cache.set("a", rejecting.services);
			cache.delete("a");
			cache.set("b", throwing.services);
			cache.clear();
			cache.set("c", rejecting.services);
			cache.close();
		}).not.toThrow();
	});

	it("warns once for each runtime that cannot be disposed and drops a rejected write", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const throwing = makeBundle();
		throwing.dispose.mockImplementation(() => {
			throw new Error("cannot dispose");
		});
		const rejecting = makeBundle();
		rejecting.dispose.mockImplementation(() => Promise.reject(new Error("write failed")));
		const cache = new ChildServicesCache();
		cache.set("throwing", throwing.services);
		cache.set("rejecting", rejecting.services);
		cache.clear();
		const writes = childServicesCredentialWaits().writes;
		expect(writes).toHaveLength(1);
		await Promise.all(writes);
		expect(warn).toHaveBeenCalledTimes(2);
		expect(childServicesCredentialWaits().writes).toEqual([]);
	});

	it("tracks the bundles of open caches and drops them when they leave", () => {
		const first = makeBundle();
		const second = makeBundle();
		const cache = new ChildServicesCache();
		cache.set("a", first.services);
		cache.set("b", second.services);
		expect(childServicesCredentialWaits().runtimes).toEqual([first.services.modelRuntime, second.services.modelRuntime]);
		cache.delete("a");
		cache.set("b", makeBundle().services);
		const runtimes = childServicesCredentialWaits().runtimes;
		expect(runtimes).not.toContain(first.services.modelRuntime);
		expect(runtimes).not.toContain(second.services.modelRuntime);
		expect(runtimes).toHaveLength(1);
	});
});

describe("drainRetiredChildServices", () => {
	it("waits for a dispose promise and for the settle of a held runtime", async () => {
		vi.useFakeTimers();
		const disposeGate = deferred();
		const settleGate = deferred();
		const disposed = makeBundle();
		disposed.dispose.mockImplementation(() => disposeGate.promise);
		const held = leasedBundle();
		held.settle.mockImplementation(() => settleGate.promise);
		const cache = new ChildServicesCache();
		cache.set("a", disposed.services);
		cache.set("b", held.services);
		cache.clear();
		const drain = drainRetiredChildServices();
		expect(await settled(drain)).toBe(false);
		disposeGate.resolve();
		expect(await settled(drain)).toBe(false);
		settleGate.resolve();
		expect(await settled(drain)).toBe(true);
	});

	it("gives up after the limit and does not wait for the same promise again", async () => {
		vi.useFakeTimers();
		const never = deferred();
		const bundle = makeBundle();
		bundle.dispose.mockImplementation(() => never.promise);
		const cache = new ChildServicesCache();
		cache.set("a", bundle.services);
		cache.clear();
		const first = drainRetiredChildServices({ timeoutMs: 2000 });
		await vi.advanceTimersByTimeAsync(1999);
		expect(await settled(first)).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(await settled(first)).toBe(true);
		expect(await settled(drainRetiredChildServices({ timeoutMs: 2000 }))).toBe(true);
		expect(childServicesCredentialWaits().writes).toHaveLength(0);
	});

	it("asks a held runtime again once its previous settle has finished", async () => {
		vi.useFakeTimers();
		const held = leasedBundle();
		const cache = new ChildServicesCache();
		cache.set("a", held.services);
		cache.clear();
		await drainRetiredChildServices();
		await drainRetiredChildServices();
		expect(held.settle).toHaveBeenCalledTimes(2);
	});

	it("shares a pending settle of a held runtime between concurrent waits", async () => {
		vi.useFakeTimers();
		const gate = deferred();
		const held = leasedBundle();
		held.settle.mockImplementation(() => gate.promise);
		const cache = new ChildServicesCache();
		cache.set("a", held.services);
		cache.clear();
		const first = drainRetiredChildServices();
		const second = drainRetiredChildServices();
		expect(held.settle).toHaveBeenCalledTimes(1);
		gate.resolve();
		expect(await settled(Promise.all([first, second]))).toBe(true);
	});

	it("does not ask a held runtime again while a promise it gave up on is pending", async () => {
		vi.useFakeTimers();
		const gate = deferred();
		const held = leasedBundle();
		held.settle.mockImplementation(() => gate.promise);
		const cache = new ChildServicesCache();
		cache.set("a", held.services);
		cache.clear();
		const first = drainRetiredChildServices({ timeoutMs: 100 });
		await vi.advanceTimersByTimeAsync(100);
		await first;
		expect(childServicesCredentialWaits().runtimes).not.toContain(held.services.modelRuntime);
		expect(await settled(drainRetiredChildServices({ timeoutMs: 100 }))).toBe(true);
		expect(held.settle).toHaveBeenCalledTimes(1);
	});

	it("does not reject when a held runtime fails to settle its writes", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const held = leasedBundle();
		held.settle.mockImplementation(() => Promise.reject(new Error("boom")));
		const cache = new ChildServicesCache();
		cache.set("a", held.services);
		cache.clear();
		await expect(drainRetiredChildServices()).resolves.toBeUndefined();
	});
});

describe("shutdown of a cache owner", () => {
	it("retires the bundles and waits for the writes on quit", async () => {
		vi.useFakeTimers();
		const gate = deferred();
		const bundle = makeBundle();
		bundle.dispose.mockImplementation(() => gate.promise);
		const cache = new ChildServicesCache();
		cache.set("a", bundle.services);
		const { pi, shutdown } = fakePi();
		retireChildServicesOnShutdown(pi, cache);
		const handler = shutdown("quit") as Promise<void>;
		expect(bundle.dispose).toHaveBeenCalledTimes(1);
		expect(await settled(handler)).toBe(false);
		gate.resolve();
		expect(await settled(handler)).toBe(true);
	});

	it("gives up waiting for a write that does not finish", async () => {
		vi.useFakeTimers();
		const bundle = makeBundle();
		bundle.dispose.mockImplementation(() => deferred().promise);
		const cache = new ChildServicesCache();
		cache.set("a", bundle.services);
		const { pi, shutdown } = fakePi();
		retireChildServicesOnShutdown(pi, cache);
		const handler = shutdown("quit") as Promise<void>;
		await vi.advanceTimersByTimeAsync(1999);
		expect(await settled(handler)).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(await settled(handler)).toBe(true);
	});

	it("retires the bundles without waiting for any other reason", async () => {
		vi.useFakeTimers();
		const bundle = makeBundle();
		bundle.dispose.mockImplementation(() => deferred().promise);
		const cache = new ChildServicesCache();
		cache.set("a", bundle.services);
		const { pi, shutdown } = fakePi();
		retireChildServicesOnShutdown(pi, cache);
		for (const reason of ["new", "resume", "fork", "reload"]) {
			expect(await settled(shutdown(reason) as Promise<void>)).toBe(true);
		}
		expect(bundle.dispose).toHaveBeenCalledTimes(1);
		expect(cache.size).toBe(0);
	});

	it("starts the wait at entry, in parallel with the stop of the child runs", async () => {
		vi.useFakeTimers();
		const stopGate = deferred();
		const idle = makeBundle();
		const held = leasedBundle();
		const cache = new ChildServicesCache();
		cache.set("a", idle.services);
		cache.set("b", held.services);
		const { pi, shutdown } = fakePi();
		const manager = fakeManager(() => stopGate.promise);
		stopChildRunsOnShutdown(pi, manager, "parent", { servicesCache: cache });
		const handler = shutdown("quit") as Promise<void>;
		await vi.advanceTimersByTimeAsync(0);
		expect(manager.stopAll).toHaveBeenCalledWith("parent", { parentShutdown: true });
		expect(idle.dispose).toHaveBeenCalledTimes(1);
		expect(held.settle).toHaveBeenCalledTimes(1);
		expect(await settled(handler)).toBe(false);
	});

	it("disposes a bundle whose lease the stop released and waits for that write too", async () => {
		vi.useFakeTimers();
		const stopGate = deferred();
		const lateGate = deferred();
		const late = leasedBundle();
		late.dispose.mockImplementation(() => lateGate.promise);
		const cache = new ChildServicesCache();
		cache.set("a", late.services);
		const { pi, shutdown } = fakePi();
		stopChildRunsOnShutdown(pi, fakeManager(() => stopGate.promise), undefined, { servicesCache: cache });
		const handler = shutdown("quit") as Promise<void>;
		await vi.advanceTimersByTimeAsync(0);
		expect(late.dispose).not.toHaveBeenCalled();
		releaseChildServices(late.services);
		stopGate.resolve();
		await vi.advanceTimersByTimeAsync(0);
		expect(late.dispose).toHaveBeenCalledTimes(1);
		expect(await settled(handler)).toBe(false);
		lateGate.resolve();
		expect(await settled(handler)).toBe(true);
	});

	it("disposes a bundle whose lease the stop released on a reason other than quit, without waiting for it", async () => {
		vi.useFakeTimers();
		const late = leasedBundle();
		late.dispose.mockImplementation(() => deferred().promise);
		const cache = new ChildServicesCache();
		cache.set("a", late.services);
		const { pi, shutdown } = fakePi();
		stopChildRunsOnShutdown(
			pi,
			fakeManager(async () => {
				releaseChildServices(late.services);
				return [];
			}),
			undefined,
			{ servicesCache: cache },
		);
		expect(await settled(shutdown("new") as Promise<void>)).toBe(true);
		expect(late.dispose).toHaveBeenCalledTimes(1);
	});

	it("still sweeps and waits when the stop rejects, then rethrows", async () => {
		vi.useFakeTimers();
		const late = leasedBundle();
		const cache = new ChildServicesCache();
		cache.set("a", late.services);
		const { pi, shutdown } = fakePi();
		const failure = new Error("stop failed");
		stopChildRunsOnShutdown(
			pi,
			fakeManager(async () => {
				releaseChildServices(late.services);
				throw failure;
			}),
			undefined,
			{ servicesCache: cache },
		);
		const handler = shutdown("quit") as Promise<void>;
		const outcome = handler.then(
			() => "resolved",
			(error: unknown) => error,
		);
		await vi.advanceTimersByTimeAsync(0);
		expect(await outcome).toBe(failure);
		expect(late.dispose).toHaveBeenCalledTimes(1);
	});

	it("registers one handler and keeps the previous behavior without a cache", async () => {
		const stopAll = vi.fn(async () => []);
		const { pi, shutdown, handlers } = fakePi();
		stopChildRunsOnShutdown(pi, { stopAll } as unknown as ChildRunManager, "parent");
		await shutdown("quit");
		expect(handlers).toHaveLength(1);
		expect(stopAll).toHaveBeenCalledWith("parent", { parentShutdown: true });
	});

	it("picks up the writes of earlier retirements on a later quit", async () => {
		vi.useFakeTimers();
		const gate = deferred();
		const bundle = makeBundle();
		bundle.dispose.mockImplementation(() => gate.promise);
		const cache = new ChildServicesCache();
		cache.set("a", bundle.services);
		const { pi, shutdown } = fakePi();
		retireChildServicesOnShutdown(pi, cache);
		expect(await settled(shutdown("reload") as Promise<void>)).toBe(true);
		const other = new ChildServicesCache();
		const second = fakePi();
		retireChildServicesOnShutdown(second.pi, other);
		const handler = second.shutdown("quit") as Promise<void>;
		expect(await settled(handler)).toBe(false);
		gate.resolve();
		expect(await settled(handler)).toBe(true);
	});
});

describe("childServicesCredentialWaits", () => {
	it("lists each runtime once and leaves out what a wait gave up on", async () => {
		vi.useFakeTimers();
		const open = makeBundle();
		const held = leasedBundle();
		const stuck = makeBundle();
		stuck.dispose.mockImplementation(() => deferred().promise);
		const cache = new ChildServicesCache();
		cache.set("open", open.services);
		cache.set("held", held.services);
		cache.set("stuck", stuck.services);
		cache.delete("held");
		cache.delete("stuck");
		const before = childServicesCredentialWaits();
		expect(before.runtimes).toEqual([open.services.modelRuntime, held.services.modelRuntime]);
		expect(before.writes).toHaveLength(1);
		const drain = drainRetiredChildServices({ timeoutMs: 10 });
		await vi.advanceTimersByTimeAsync(10);
		await drain;
		expect(childServicesCredentialWaits().writes).toHaveLength(0);
	});
});
