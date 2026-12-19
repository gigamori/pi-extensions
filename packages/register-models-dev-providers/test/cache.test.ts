import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type CatalogCache, coversAllowlist, emptyCache, readCache, writeCache } from "../src/cache.js";
import { CATALOG_URL, type TempDir, tempDir } from "./helpers.js";

let dir: TempDir;
let path: string;
let warnings: string[];
const warn = (message: string) => warnings.push(message);

beforeEach(() => {
	dir = tempDir();
	path = join(dir.path, "nested", "cache.json");
	warnings = [];
});

afterEach(() => dir.remove());

const sample = (): CatalogCache => ({
	...emptyCache(CATALOG_URL),
	etag: '"v1"',
	checkedAt: 5,
	providers: { up: { id: "up", name: "Up", models: {} } },
	absent: ["gone"],
});

describe("cache file", () => {
	it("returns what was written, creating the directory", () => {
		expect(writeCache(path, sample())).toBeUndefined();
		expect(readCache(path, CATALOG_URL, warn)).toEqual(sample());
		expect(warnings).toEqual([]);
	});

	it("treats a missing file as no cache without a warning", () => {
		expect(readCache(path, CATALOG_URL, warn)).toBeUndefined();
		expect(warnings).toEqual([]);
	});

	it("ignores and reports a file that is not JSON", () => {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, "{not json");
		expect(readCache(path, CATALOG_URL, warn)).toBeUndefined();
		expect(warnings).toHaveLength(1);
	});

	it("ignores and reports another version or another source", () => {
		writeCache(path, { ...sample(), version: 2 } as never);
		expect(readCache(path, CATALOG_URL, warn)).toBeUndefined();
		writeCache(path, { ...sample(), source: "https://elsewhere.test/api.json" });
		expect(readCache(path, CATALOG_URL, warn)).toBeUndefined();
		expect(warnings).toHaveLength(2);
	});

	it("reports a write that fails", () => {
		writeFileSync(join(dir.path, "blocker"), "");
		expect(writeCache(join(dir.path, "blocker", "cache.json"), sample())).toBeTypeOf("string");
	});
});

describe("coversAllowlist", () => {
	it("holds when every id is cached or known to be absent", () => {
		expect(coversAllowlist(sample(), ["up"])).toBe(true);
		expect(coversAllowlist(sample(), ["up", "gone"])).toBe(true);
		expect(coversAllowlist(sample(), [])).toBe(true);
	});

	it("fails when an id is neither", () => {
		expect(coversAllowlist(sample(), ["up", "new"])).toBe(false);
	});
});
