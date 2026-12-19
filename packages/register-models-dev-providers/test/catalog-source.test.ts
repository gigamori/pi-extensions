import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	BLOCKING_RETRY_MS,
	blockingFetch,
	FRESH_MS,
	loadCache,
	needsBlockingFetch,
	refreshCatalog,
} from "../src/catalog-source.js";
import { writeCache } from "../src/cache.js";
import { cachePath } from "../src/paths.js";
import { fakeFetch, okResponse, type SourceFixture, sourceFixture, type TempDir, tempDir } from "./helpers.js";

let dir: TempDir;

beforeEach(() => {
	dir = tempDir();
});

afterEach(() => dir.remove());

const notModified = () => new Response(null, { status: 304 });

describe("refreshCatalog", () => {
	it("fetches once, keeps only the allowlisted providers and records the absent ones", async () => {
		const remote = fakeFetch(() => okResponse());
		const { context } = sourceFixture(dir.path, remote.fetch, ["up", "missing"]);
		const cache = await refreshCatalog(context);
		expect(remote.calls).toHaveLength(1);
		expect(Object.keys(cache?.providers ?? {})).toEqual(["up"]);
		expect(cache?.absent).toEqual(["missing"]);
		expect(cache?.etag).toBe('"v1"');
		expect(loadCache(context)).toEqual(cache);
	});

	it("does not fetch again while the cache is fresh and covers the allowlist", async () => {
		const remote = fakeFetch(() => okResponse());
		const { context, clock } = sourceFixture(dir.path, remote.fetch, ["up", "missing"]);
		await refreshCatalog(context);
		clock.now += FRESH_MS - 1;
		await refreshCatalog(context);
		expect(remote.calls).toHaveLength(1);
	});

	it("fetches again once the cache is four hours old, revalidating with the ETag", async () => {
		const remote = fakeFetch((call) => (call.ifNoneMatch ? notModified() : okResponse()));
		const { context, clock } = sourceFixture(dir.path, remote.fetch);
		const first = await refreshCatalog(context);
		clock.now += FRESH_MS;
		const second = await refreshCatalog(context);
		expect(remote.calls.map((call) => call.ifNoneMatch)).toEqual([undefined, '"v1"']);
		expect(second?.providers).toEqual(first?.providers);
		expect(second?.checkedAt).toBe(clock.now);
	});

	it("fetches when forced, even while fresh", async () => {
		const remote = fakeFetch(() => okResponse());
		const { context } = sourceFixture(dir.path, remote.fetch);
		await refreshCatalog(context);
		await refreshCatalog(context, { force: true });
		expect(remote.calls).toHaveLength(2);
	});

	it("fetches without the ETag when the cache does not cover a new allowlist entry", async () => {
		const remote = fakeFetch(() => okResponse());
		const { context } = sourceFixture(dir.path, remote.fetch, ["up"]);
		await refreshCatalog(context);
		const widened = { ...context, allowlist: ["up", "other"] };
		const cache = await refreshCatalog(widened);
		expect(remote.calls.map((call) => call.ifNoneMatch)).toEqual([undefined, undefined]);
		expect(Object.keys(cache?.providers ?? {})).toEqual(["up", "other"]);
	});

	it("keeps the data and moves the check time on a failed response, and throws", async () => {
		let failing = false;
		const remote = fakeFetch(() => (failing ? new Response("no", { status: 503 }) : okResponse()));
		const { context, clock } = sourceFixture(dir.path, remote.fetch);
		const first = await refreshCatalog(context);
		failing = true;
		clock.now += FRESH_MS;
		await expect(refreshCatalog(context)).rejects.toThrow("503");
		const kept = loadCache(context);
		expect(kept?.providers).toEqual(first?.providers);
		expect(kept?.checkedAt).toBe(clock.now);
	});

	it("leaves the cache as it was on a network error, and throws", async () => {
		let failing = false;
		const remote = fakeFetch(() => {
			if (failing) throw new Error("offline");
			return okResponse();
		});
		const { context, clock } = sourceFixture(dir.path, remote.fetch);
		const first = await refreshCatalog(context);
		failing = true;
		clock.now += FRESH_MS;
		await expect(refreshCatalog(context)).rejects.toThrow("offline");
		expect(loadCache(context)).toEqual(first);
	});

	it("does not fetch while offline and returns the cache it has", async () => {
		const remote = fakeFetch(() => okResponse());
		const online = sourceFixture(dir.path, remote.fetch);
		await refreshCatalog(online.context);
		const offline = sourceFixture(dir.path, remote.fetch, ["up"], true);
		offline.clock.now += FRESH_MS * 2;
		const cache = await refreshCatalog(offline.context, { force: true });
		expect(remote.calls).toHaveLength(1);
		expect(cache?.providers.up).toBeDefined();
	});

	it("reads a corrupt cache file as no cache, reports it and fetches", async () => {
		const remote = fakeFetch(() => okResponse());
		const fixture = sourceFixture(dir.path, remote.fetch);
		writeCache(cachePath(dir.path), { ...(await refreshCatalog(fixture.context))!, version: 9 } as never);
		remote.calls.length = 0;
		await refreshCatalog(fixture.context);
		expect(remote.calls).toHaveLength(1);
		expect(fixture.warnings.length).toBeGreaterThan(0);
	});

	it("warns once about a cache it cannot write and still returns the data", async () => {
		writeFileSync(join(dir.path, "extensions"), "");
		const remote = fakeFetch(() => okResponse());
		const fixture = sourceFixture(dir.path, remote.fetch);
		const cache = await refreshCatalog(fixture.context);
		expect(cache?.providers.up).toBeDefined();
		expect(fixture.warnings).toHaveLength(1);
	});
});

describe("one fetch for every caller", () => {
	function slowFetch() {
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const remote = fakeFetch(async () => {
			await gate;
			return okResponse();
		});
		return { remote, release };
	}

	it("shares one request among concurrent callers", async () => {
		const { remote, release } = slowFetch();
		const { context } = sourceFixture(dir.path, remote.fetch);
		const waiting = [refreshCatalog(context), refreshCatalog(context), refreshCatalog(context)];
		release();
		const results = await Promise.all(waiting);
		expect(remote.calls).toHaveLength(1);
		expect(results.every((cache) => cache?.providers.up)).toBe(true);
	});

	it("does not start a second request when a caller comes after the first finished", async () => {
		const { remote, release } = slowFetch();
		const { context } = sourceFixture(dir.path, remote.fetch);
		release();
		await refreshCatalog(context);
		await refreshCatalog(context);
		expect(remote.calls).toHaveLength(1);
	});

	it("lets the others finish when one caller gives up", async () => {
		const { remote, release } = slowFetch();
		const { context } = sourceFixture(dir.path, remote.fetch);
		const quitter = new AbortController();
		const leaving = refreshCatalog(context, { signal: quitter.signal });
		const staying = refreshCatalog(context);
		quitter.abort();
		expect(await leaving).toBeUndefined();
		expect(remote.calls[0].signal?.aborted).toBe(false);
		release();
		expect((await staying)?.providers.up).toBeDefined();
	});

	it("stops the request when the last caller gives up", async () => {
		const { remote } = slowFetch();
		const { context } = sourceFixture(dir.path, remote.fetch);
		const quitter = new AbortController();
		const leaving = refreshCatalog(context, { signal: quitter.signal });
		await new Promise((resolve) => setTimeout(resolve, 0));
		quitter.abort();
		expect(await leaving).toBeUndefined();
		expect(remote.calls[0].signal?.aborted).toBe(true);
	});
});

describe("blocking fetch at startup", () => {
	const fixtureWith = (fetchImpl: typeof fetch, allowlist = ["up"]): SourceFixture => sourceFixture(dir.path, fetchImpl, allowlist);

	it("is needed when there is no cache and not when the cache covers the allowlist", async () => {
		const remote = fakeFetch(() => okResponse());
		const { context } = fixtureWith(remote.fetch);
		expect(needsBlockingFetch(context, loadCache(context))).toBe(true);
		await refreshCatalog(context);
		expect(needsBlockingFetch(context, loadCache(context))).toBe(false);
	});

	it("is not needed offline or with an empty allowlist", () => {
		const remote = fakeFetch(() => okResponse());
		const offline = sourceFixture(dir.path, remote.fetch, ["up"], true);
		expect(needsBlockingFetch(offline.context, undefined)).toBe(false);
		const empty = fixtureWith(remote.fetch, []);
		expect(needsBlockingFetch(empty.context, undefined)).toBe(false);
	});

	it("returns the fetched cache", async () => {
		const remote = fakeFetch(() => okResponse());
		const { context } = fixtureWith(remote.fetch);
		expect((await blockingFetch(context))?.providers.up).toBeDefined();
	});

	it("records a failure, warns, and waits fifteen minutes before blocking again", async () => {
		const remote = fakeFetch(() => {
			throw new Error("unreachable");
		});
		const fixture = fixtureWith(remote.fetch);
		expect(await blockingFetch(fixture.context)).toBeUndefined();
		expect(fixture.warnings.join("\n")).toContain("unreachable");
		expect(needsBlockingFetch(fixture.context, loadCache(fixture.context))).toBe(false);
		fixture.clock.now += BLOCKING_RETRY_MS;
		expect(needsBlockingFetch(fixture.context, loadCache(fixture.context))).toBe(true);
	});

	it("keeps the older cache usable when the fetch for a widened allowlist fails", async () => {
		let failing = false;
		const remote = fakeFetch(() => {
			if (failing) throw new Error("unreachable");
			return okResponse();
		});
		const fixture = fixtureWith(remote.fetch, ["up"]);
		await refreshCatalog(fixture.context);
		failing = true;
		const widened = { ...fixture.context, allowlist: ["up", "other"] };
		const cache = await blockingFetch(widened);
		expect(cache?.providers.up).toBeDefined();
		expect(cache?.providers.other).toBeUndefined();
	});
});
