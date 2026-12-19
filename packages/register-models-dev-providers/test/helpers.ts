import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CatalogSourceContext } from "../src/catalog-source.js";

export interface TempDir {
	path: string;
	remove(): void;
}

export function tempDir(): TempDir {
	const path = mkdtempSync(join(tmpdir(), "rmdp-test-"));
	return { path, remove: () => rmSync(path, { recursive: true, force: true }) };
}

export interface FetchCall {
	url: string;
	ifNoneMatch: string | undefined;
	signal: AbortSignal | undefined;
}

export interface FakeFetch {
	fetch: typeof fetch;
	calls: FetchCall[];
}

export function fakeFetch(handler: (call: FetchCall) => Response | Promise<Response>): FakeFetch {
	const calls: FetchCall[] = [];
	const fn = async (input: string | URL | Request, init?: RequestInit) => {
		const headers = new Headers(init?.headers);
		const call: FetchCall = {
			url: String(input),
			ifNoneMatch: headers.get("if-none-match") ?? undefined,
			signal: init?.signal ?? undefined,
		};
		calls.push(call);
		return handler(call);
	};
	return { fetch: fn as typeof fetch, calls };
}

export const CATALOG_URL = "https://catalog.test/api.json";

export const catalogBody = (): Record<string, unknown> => ({
	up: { id: "up", name: "Up", env: ["UP_API_KEY"], models: {} },
	other: { id: "other", name: "Other", env: ["OTHER_API_KEY"], models: {} },
	ignored: { id: "ignored", name: "Ignored", models: {} },
});

export const okResponse = (etag = '"v1"', body: unknown = catalogBody()) =>
	new Response(JSON.stringify(body), { status: 200, headers: { etag } });

export interface SourceFixture {
	context: CatalogSourceContext;
	clock: { now: number };
	warnings: string[];
}

export function sourceFixture(
	agentDir: string,
	fetchImpl: typeof fetch,
	allowlist: string[] = ["up"],
	offline = false,
): SourceFixture {
	const clock = { now: 1_000_000_000 };
	const warnings: string[] = [];
	return {
		clock,
		warnings,
		context: {
			agentDir,
			url: CATALOG_URL,
			allowlist,
			fetch: fetchImpl,
			now: () => clock.now,
			offline: () => offline,
			warn: (message) => warnings.push(message),
		},
	};
}
