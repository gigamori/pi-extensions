import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	buildChildServicesKey,
	type CachedServices,
	type ChildServicesOptions,
	getChildServices,
	isChildServicesHeld,
	releaseChildServices,
} from "../src/services.js";
import { ChildServicesCache, drainRetiredChildServices } from "../src/services-cache.js";

const LEASES_KEY = Symbol.for("@gigamori/pi-child-session-core:services-leases");

let root: string;
let cwd: string;
let savedAgentDir: string | undefined;
let savedOffline: string | undefined;

function restoreEnv(name: string, value: string | undefined): void {
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}

async function removeTree(dir: string): Promise<void> {
	for (let attempt = 0; attempt < 10; attempt++) {
		rmSync(dir, { recursive: true, force: true });
		await new Promise((resolve) => setTimeout(resolve, 100));
		if (!existsSync(dir)) return;
	}
}

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "pi-services-lease-")));
	cwd = join(root, "work");
	const agentDir = join(root, "agent");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	savedOffline = process.env.PI_OFFLINE;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_OFFLINE = "1";
});

afterEach(async () => {
	restoreEnv("PI_CODING_AGENT_DIR", savedAgentDir);
	restoreEnv("PI_OFFLINE", savedOffline);
	await removeTree(root);
});

function leased(): ChildServicesOptions {
	return { cwd, systemPrompt: "lease", lease: true };
}

function keyOf(opts: ChildServicesOptions): string {
	return buildChildServicesKey(opts.cwd, opts.systemPrompt, opts.extensionIds, opts.projectTrusted ?? true);
}

describe("getChildServices lease", () => {
	it("hands a held bundle to nobody else: two overlapping leases get different bundles", async () => {
		const cache = new Map<string, CachedServices>();
		const first = await getChildServices(cache, leased());
		const second = await getChildServices(cache, leased());
		expect(second).not.toBe(first);
		expect(cache.get(keyOf(leased()))).toBe(second);
		releaseChildServices(first);
		releaseChildServices(second);
	});

	it("reuses a released bundle that is still the cached value", async () => {
		const cache = new Map<string, CachedServices>();
		const first = await getChildServices(cache, leased());
		releaseChildServices(first);
		const again = await getChildServices(cache, leased());
		expect(again).toBe(first);
		releaseChildServices(again);
	});

	it("does not put a released bundle back after the cache dropped it", async () => {
		const cache = new Map<string, CachedServices>();
		const first = await getChildServices(cache, leased());
		cache.clear();
		releaseChildServices(first);
		expect(cache.size).toBe(0);
		const next = await getChildServices(cache, leased());
		expect(next).not.toBe(first);
		releaseChildServices(next);
	});

	it("leaves a replaced held bundle with its holder and reuses the replacement after release", async () => {
		const cache = new Map<string, CachedServices>();
		const held = await getChildServices(cache, leased());
		const replacement = await getChildServices(cache, leased());
		releaseChildServices(replacement);
		releaseChildServices(held);
		expect(await getChildServices(cache, leased())).toBe(replacement);
		releaseChildServices(replacement);
	});

	it("without lease returns the cached bundle even while it is held", async () => {
		const cache = new Map<string, CachedServices>();
		const held = await getChildServices(cache, leased());
		const shared = await getChildServices(cache, { cwd, systemPrompt: "lease" });
		expect(shared).toBe(held);
		releaseChildServices(held);
	});

	it("a second release of the same bundle drops a later holder's mark", async () => {
		const cache = new Map<string, CachedServices>();
		const first = await getChildServices(cache, leased());
		releaseChildServices(first);
		const laterHolder = await getChildServices(cache, leased());
		expect(laterHolder).toBe(first);
		releaseChildServices(first);
		expect(await getChildServices(cache, leased())).toBe(laterHolder);
		releaseChildServices(laterHolder);
	});

	it("isChildServicesHeld is true from the lease until the release, and false for a bundle taken without one", async () => {
		const cache = new Map<string, CachedServices>();
		const held = await getChildServices(cache, leased());
		expect(isChildServicesHeld(held)).toBe(true);
		releaseChildServices(held);
		expect(isChildServicesHeld(held)).toBe(false);
		const unleased = await getChildServices(new Map<string, CachedServices>(), { cwd, systemPrompt: "no-lease" });
		expect(isChildServicesHeld(unleased)).toBe(false);
	});

	it("isChildServicesHeld still answers for a bundle the cache dropped", async () => {
		const cache = new Map<string, CachedServices>();
		const held = await getChildServices(cache, leased());
		cache.clear();
		expect(isChildServicesHeld(held)).toBe(true);
		releaseChildServices(held);
		expect(isChildServicesHeld(held)).toBe(false);
	});

	it("keeps the marks on globalThis under a registered symbol", async () => {
		const cache = new Map<string, CachedServices>();
		const held = await getChildServices(cache, leased());
		const marks = (globalThis as Record<symbol, unknown>)[LEASES_KEY];
		expect(marks).toBeInstanceOf(WeakSet);
		expect((marks as WeakSet<object>).has(held)).toBe(true);
		releaseChildServices(held);
		expect((marks as WeakSet<object>).has(held)).toBe(false);
	});
});

describe("getChildServices with a ChildServicesCache", () => {
	it("refuses a call without lease", async () => {
		const cache = new ChildServicesCache();
		await expect(getChildServices(cache, { cwd, systemPrompt: "lease" })).rejects.toThrow(/lease: true/);
		expect(cache.size).toBe(0);
	});

	it("builds and caches a bundle with lease, and retires it when the lease is released and the cache closes", async () => {
		const cache = new ChildServicesCache();
		const held = await getChildServices(cache, leased());
		expect(cache.get(keyOf(leased()))).toBe(held);
		expect(isChildServicesHeld(held)).toBe(true);
		cache.close();
		releaseChildServices(held);
		await drainRetiredChildServices();
		expect(cache.size).toBe(0);
	});

	it("puts a bundle that arrives after the cache closed in the registry, not in the map", async () => {
		const cache = new ChildServicesCache();
		cache.close();
		const late = await getChildServices(cache, leased());
		expect(cache.size).toBe(0);
		expect(isChildServicesHeld(late)).toBe(true);
		releaseChildServices(late);
		await drainRetiredChildServices();
	});
});
