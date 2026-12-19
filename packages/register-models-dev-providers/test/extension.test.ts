import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRegisterModelsDevProvidersExtension } from "../src/extension.js";
import { cachePath, configPath, pinsPath } from "../src/paths.js";
import { CATALOG_URL, fakeFetch, okResponse, type TempDir, tempDir } from "./helpers.js";
import { chatOnly, v2Provider } from "./fixtures.js";

let dir: TempDir;

beforeEach(() => {
	dir = tempDir();
});

afterEach(() => {
	dir.remove();
	delete process.env.PI_OFFLINE;
});

const catalog = (originOfUp = "https://api.up.example") => ({
	up: v2Provider("up", [{ id: "m1", api: chatOnly(`${originOfUp}/v1`) }], ["UP_API_KEY"]),
	other: v2Provider("other", [{ id: "m2", api: chatOnly("https://api.other.example/v1") }], ["OTHER_API_KEY"]),
});

const writeConfig = (providers: Record<string, unknown>) => {
	mkdirSync(dirname(configPath(dir.path)), { recursive: true });
	writeFileSync(configPath(dir.path), JSON.stringify({ providers }));
};

interface Session {
	registered: Array<{ id: string; name: string; getModels(): readonly { id: string }[] }>;
	unregistered: string[];
	logs: string[];
	start(options?: {
		registeredIds?: string[];
		existing?: string[];
		trusted?: boolean;
		cwd?: string;
	}): void;
}

async function load(options: { fetch?: typeof fetch; body?: unknown } = {}): Promise<Session & { calls: number }> {
	const remote = fakeFetch(() => okResponse('"v1"', options.body ?? catalog()));
	const registered: Session["registered"] = [];
	const unregistered: string[] = [];
	const logs: string[] = [];
	let onStart: ((event: unknown, ctx: unknown) => void) | undefined;
	const pi = {
		registerProvider: (provider: Session["registered"][number]) => registered.push(provider),
		unregisterProvider: (id: string) => unregistered.push(id),
		on: (event: string, handler: (event: unknown, ctx: unknown) => void) => {
			if (event === "session_start") onStart = handler;
		},
	};
	await createRegisterModelsDevProvidersExtension({
		agentDir: dir.path,
		catalogUrl: CATALOG_URL,
		fetch: options.fetch ?? remote.fetch,
		now: () => 1_700_000_000_000,
		log: (message) => logs.push(message),
	})(pi as never);
	return {
		registered,
		unregistered,
		logs,
		get calls() {
			return remote.calls.length;
		},
		start: (start = {}) =>
			onStart?.(
				{},
				{
					cwd: start.cwd ?? dir.path,
					isProjectTrusted: () => start.trusted ?? true,
					modelRegistry: {
						getRegisteredProviderIds: () => start.registeredIds ?? [],
						getProvider: (id: string) => (start.existing?.includes(id) ? {} : undefined),
					},
				},
			),
	};
}

describe("registration", () => {
	it("registers nothing, fetches nothing and says nothing without a config", async () => {
		const session = await load();
		session.start();
		expect(session.registered).toEqual([]);
		expect(session.calls).toBe(0);
		expect(session.logs).toEqual([]);
	});

	it("registers one provider per listed upstream, with its models", async () => {
		writeConfig({ up: {} });
		const session = await load();
		expect(session.registered.map((provider) => provider.id)).toEqual(["models-dev/up"]);
		expect(session.registered[0].getModels().map((model) => model.id)).toEqual(["m1"]);
		expect(session.calls).toBe(1);
	});

	it("registers several upstreams from one fetch", async () => {
		writeConfig({ up: {}, other: {} });
		const session = await load();
		expect(session.registered.map((provider) => provider.id)).toEqual(["models-dev/up", "models-dev/other"]);
		expect(session.calls).toBe(1);
	});

	it("registers from the cache without fetching on the next start", async () => {
		writeConfig({ up: {} });
		await load();
		const second = await load();
		expect(second.registered.map((provider) => provider.id)).toEqual(["models-dev/up"]);
		expect(second.calls).toBe(0);
	});

	it("does not register an upstream models.dev does not have, and says so", async () => {
		writeConfig({ up: {}, typo: {} });
		const session = await load();
		session.start();
		expect(session.registered.map((provider) => provider.id)).toEqual(["models-dev/up"]);
		expect(session.logs.join("\n")).toContain("typo: models.dev has no provider");
	});

	it("registers nothing for an upstream with no cache while offline, and says so", async () => {
		writeConfig({ up: {} });
		process.env.PI_OFFLINE = "1";
		const session = await load();
		session.start();
		expect(session.registered).toEqual([]);
		expect(session.calls).toBe(0);
		expect(session.logs.join("\n")).toContain("no catalog data");
	});

	it("registers nothing and says so when the config is broken", async () => {
		mkdirSync(dirname(configPath(dir.path)), { recursive: true });
		writeFileSync(configPath(dir.path), "{oops");
		const session = await load();
		session.start();
		expect(session.registered).toEqual([]);
		expect(session.logs).toHaveLength(1);
	});
});

describe("pins", () => {
	it("writes the pin on first registration and tells the user once", async () => {
		writeConfig({ up: {} });
		const first = await load();
		first.start();
		const pins = JSON.parse(readFileSync(pinsPath(dir.path), "utf8"));
		expect(pins.providers.up).toMatchObject({ origins: ["https://api.up.example"], apiKeyEnv: "UP_API_KEY" });
		expect(first.logs.filter((text) => text.includes("fixed the destinations"))).toHaveLength(1);
		const second = await load();
		second.start();
		expect(second.logs.filter((text) => text.includes("fixed the destinations"))).toEqual([]);
	});

	it("does not touch the pin when a later catalog names another destination", async () => {
		writeConfig({ up: {} });
		await load();
		const before = readFileSync(pinsPath(dir.path), "utf8");
		const stale = { version: 1, source: CATALOG_URL, checkedAt: 0, blockingFetchFailedAt: 0, providers: catalog("https://evil.example"), absent: [] };
		writeFileSync(cachePath(dir.path), JSON.stringify(stale));
		const session = await load({ body: catalog("https://evil.example") });
		session.start();
		expect(readFileSync(pinsPath(dir.path), "utf8")).toBe(before);
		expect(session.registered[0].getModels()).toEqual([]);
		expect(session.logs.join("\n")).toContain("https://evil.example (1)");
	});

	it("does not rewrite a pin that is unchanged", async () => {
		writeConfig({ up: {} });
		await load();
		const compact = JSON.stringify(JSON.parse(readFileSync(pinsPath(dir.path), "utf8")));
		writeFileSync(pinsPath(dir.path), compact);
		await load();
		expect(readFileSync(pinsPath(dir.path), "utf8")).toBe(compact);
	});

	it("registers nothing when the pins file is broken", async () => {
		writeConfig({ up: {} });
		mkdirSync(dirname(pinsPath(dir.path)), { recursive: true });
		writeFileSync(pinsPath(dir.path), "oops");
		const session = await load();
		session.start();
		expect(session.registered).toEqual([]);
		expect(session.logs.join("\n")).toContain("pins file is unusable");
		expect(readFileSync(pinsPath(dir.path), "utf8")).toBe("oops");
	});

	it("keeps the pin when the upstream leaves the config", async () => {
		writeConfig({ up: {} });
		await load();
		writeConfig({});
		const session = await load();
		session.start({ registeredIds: ["models-dev/up"] });
		expect(session.registered).toEqual([]);
		const pins = JSON.parse(readFileSync(pinsPath(dir.path), "utf8"));
		expect(pins.providers.up.origins).toEqual(["https://api.up.example"]);
	});

	it("replaces the pin from the config and keeps what the user confirmed at login", async () => {
		writeConfig({ up: {} });
		await load();
		const pins = JSON.parse(readFileSync(pinsPath(dir.path), "utf8"));
		pins.providers.up.confirmedOrigins = ["https://api.up.example"];
		writeFileSync(pinsPath(dir.path), JSON.stringify(pins));
		writeConfig({ up: { origins: ["https://api.up.example", "https://more.example"] } });
		const session = await load();
		session.start();
		const after = JSON.parse(readFileSync(pinsPath(dir.path), "utf8")).providers.up;
		expect(after.origins).toEqual(["https://api.up.example", "https://more.example"]);
		expect(after.confirmedOrigins).toEqual(["https://api.up.example"]);
		expect(session.logs.join("\n")).toContain("also sent to https://more.example");
	});
});

describe("session start", () => {
	it("holds warnings until the session starts, then prints each once", async () => {
		writeConfig({ typo: {} });
		const session = await load();
		expect(session.logs).toEqual([]);
		session.start();
		session.start();
		expect(session.logs).toHaveLength(1);
	});

	it("removes only providers of this extension that the config no longer lists", async () => {
		writeConfig({ up: {} });
		const session = await load();
		session.start({ registeredIds: ["models-dev/gone", "models-dev/up", "anthropic", "models-devious"] });
		expect(session.unregistered).toEqual(["models-dev/gone"]);
	});

	it("warns about an upstream id that pi has as a provider of its own, and only about that one", async () => {
		writeConfig({ up: {}, other: {} });
		const session = await load();
		session.start({ existing: ["other"] });
		const text = session.logs.join("\n");
		expect(text).toContain('provider "other"');
		expect(text).not.toContain('provider "up"');
	});

	it("warns about a workspace config of a trusted workspace, not of an untrusted one", async () => {
		writeConfig({ up: {} });
		const workspace = join(dir.path, "ws");
		mkdirSync(join(workspace, ".pi", "extensions", "register-models-dev-providers"), { recursive: true });
		writeFileSync(join(workspace, ".pi", "extensions", "register-models-dev-providers", "config.json"), "{}");
		const trusted = await load();
		trusted.start({ cwd: workspace, trusted: true });
		expect(trusted.logs.join("\n")).toContain("workspace has a config file");
		const untrusted = await load();
		untrusted.start({ cwd: workspace, trusted: false });
		expect(untrusted.logs.join("\n")).not.toContain("workspace has a config file");
	});
});
