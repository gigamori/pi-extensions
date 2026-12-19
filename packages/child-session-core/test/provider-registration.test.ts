import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { fauxProvider } from "@earendil-works/pi-ai/compat";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import {
	compareProviderRegistrations,
	functionLeaves,
	holdsFunction,
	type ProviderRegistrationSource,
} from "../src/provider-registration.js";
import { type CachedServices, syncHostProviders } from "../src/services.js";

function makeStream(tag: string) {
	return (model: unknown) => [tag, model];
}
function otherStream(model: unknown) {
	return ["other", model];
}
const streamA = makeStream("a");
const streamB = makeStream("b");
const viaFirst = (() => {
	const target = streamA;
	return (model: unknown) => target(model);
})();
const viaSecond = (() => {
	const target = otherStream;
	return (model: unknown) => target(model);
})();
const nativeFactory = () => ({ id: "p", models: [] });
const sharedNative = nativeFactory();

function modelEntry(id: string, extra: Record<string, unknown> = {}) {
	return {
		id,
		name: id,
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1000,
		maxTokens: 100,
		...extra,
	};
}
function config(stream: unknown, extra: Record<string, unknown> = {}) {
	return {
		api: "p-api",
		baseUrl: "http://p.invalid",
		apiKey: "visibly-fake-key",
		streamSimple: stream,
		models: [modelEntry("m"), modelEntry("n")],
		...extra,
	};
}
function source(registered: { config?: unknown; native?: unknown }): ProviderRegistrationSource {
	return {
		getRegisteredProviderConfig: (id: string) => (id === "p" ? registered.config : undefined),
		getRegisteredNativeProvider: (id: string) => (id === "p" ? registered.native : undefined),
	};
}

describe("compareProviderRegistrations", () => {
	it.each([
		["none on both sides", {}, {}, "same"],
		["built-in id registered only by the child", {}, { config: { api: "p-api", streamSimple: otherStream } }, "different"],
		["the same native provider object", { native: sharedNative }, { native: sharedNative }, "same"],
		["another native provider object from the same factory", { native: nativeFactory() }, { native: nativeFactory() }, "different"],
		["config with the identical function", { config: config(streamA) }, { config: config(streamA) }, "same"],
		["another closure of the same factory", { config: config(streamA) }, { config: config(streamB) }, "same"],
		["a function with another source", { config: config(streamA) }, { config: config(otherStream) }, "different"],
		["two bound functions of one target", { config: config(streamA.bind(null)) }, { config: config(streamA.bind(null)) }, "different"],
		["one body over different outer bindings", { config: config(viaFirst) }, { config: config(viaSecond) }, "same"],
		["a function key only the child holds", { config: config(streamA) }, { config: config(streamA, { refreshModels: async () => [] }) }, "different"],
		["headers only the child holds", { config: config(streamA) }, { config: config(streamA, { headers: { "x-route": "b" } }) }, "different"],
		["models other than the approved one added or removed", { config: config(streamA) }, { config: config(streamA, { models: [modelEntry("m"), modelEntry("o")] }) }, "same"],
		["only the context window of the approved model", { config: config(streamA) }, { config: config(streamA, { models: [modelEntry("m", { contextWindow: 9 }), modelEntry("n")] }) }, "same"],
		["headers of the approved model", { config: config(streamA) }, { config: config(streamA, { models: [modelEntry("m", { headers: { "x-route": "b" } }), modelEntry("n")] }) }, "different"],
	] as const)("compares %s", (_label, host, child, expected) => {
		expect(compareProviderRegistrations(source(host), source(child), "p", "m")).toBe(expected);
	});
	it("reports a source without the registration readers as unobservable", () => {
		const child = source({ config: config(streamA) });
		expect(compareProviderRegistrations({}, child, "p", "m")).toBe("unobservable");
		expect(
			compareProviderRegistrations({ getRegisteredProviderConfig: () => config(streamA) }, child, "p", "m"),
		).toBe("unobservable");
		expect(compareProviderRegistrations(child, {}, "p", "m")).toBe("unobservable");
	});
});

describe("compareProviderRegistrations over real runtimes after syncHostProviders", () => {
	async function runtime(): Promise<ModelRuntime> {
		return ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
	}
	async function synced(childSetup: (child: ModelRuntime) => void, hostSetup?: (host: ModelRuntime) => void) {
		const host = await runtime();
		if (hostSetup) hostSetup(host);
		else host.registerProvider("p", config(makeStream("host")) as any);
		const child = await runtime();
		childSetup(child);
		await syncHostProviders({ modelRuntime: child } as unknown as CachedServices, new ModelRegistry(host), () => {});
		return { host: new ModelRegistry(host), child };
	}

	it("accepts a child closure from the same factory", async () => {
		const { host, child } = await synced((runtime) => runtime.registerProvider("p", config(makeStream("child")) as any));
		expect(compareProviderRegistrations(host, child, "p", "m")).toBe("same");
	});
	it("rejects a child stream function with another source", async () => {
		const { host, child } = await synced((runtime) => runtime.registerProvider("p", config(otherStream) as any));
		expect(compareProviderRegistrations(host, child, "p", "m")).toBe("different");
	});
	it("rejects a child stream function on a built-in id the host never registered", async () => {
		const { host, child } = await synced((runtime) =>
			runtime.registerProvider("anthropic", { api: "anthropic-messages", streamSimple: otherStream } as any),
		);
		expect(compareProviderRegistrations(host, child, "anthropic", "claude-sonnet-4-5")).toBe("different");
	});
	it("rejects another native provider object registered after the sync", async () => {
		const { host, child } = await synced(
			() => {},
			(runtime) => runtime.registerNativeProvider(fauxProvider({ provider: "nat" }).provider),
		);
		expect(compareProviderRegistrations(host, child, "nat", "faux-1")).toBe("same");
		child.registerNativeProvider(fauxProvider({ provider: "nat" }).provider);
		expect(compareProviderRegistrations(host, child, "nat", "faux-1")).toBe("different");
	});
});

describe("functionLeaves and holdsFunction", () => {
	const f = () => 1;
	const g = () => 2;
	const h = () => 3;
	it("lists function paths through plain objects without entering arrays", () => {
		const leaves = functionLeaves({ a: f, b: { c: g }, d: [h], e: 1 }, 3);
		expect(leaves.map((leaf) => leaf.path)).toEqual([["a"], ["b", "c"]]);
		expect(leaves.map((leaf) => leaf.value)).toEqual([f, g]);
	});
	it("stops at the given depth", () => {
		expect(functionLeaves({ a: { b: { c: f } } }, 3).map((leaf) => leaf.path)).toEqual([["a", "b", "c"]]);
		expect(functionLeaves({ a: { b: { c: { d: f } } } }, 3)).toEqual([]);
		expect(functionLeaves(f, 0)).toEqual([{ path: [], value: f }]);
	});
	it("defines holdsFunction as a non-empty functionLeaves", () => {
		const samples: unknown[] = [f, { a: f }, { a: { b: { c: f } } }, { a: { b: { c: { d: f } } } }, [f], { a: [f] }, null, 1, "x", {}];
		for (const sample of samples) {
			for (const depth of [0, 1, 2, 3]) {
				expect(holdsFunction(sample, depth)).toBe(functionLeaves(sample, depth).length > 0);
			}
		}
	});
});
