import { InMemoryCredentialStore, type Model } from "@earendil-works/pi-ai";
import { fauxProvider } from "@earendil-works/pi-ai/compat";
import { ModelRegistry, ModelRuntime, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { resolveInheritedModel } from "../src/models.js";

async function createHost() {
	const runtime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsPath: null,
		refreshOnCreate: false,
	});
	const faux = fauxProvider({ provider: "faux-phys", models: [{ id: "model-a" }, { id: "model-b" }] });
	runtime.registerNativeProvider(faux.provider);
	runtime.registerVirtualModel({
		provider: "vm",
		id: "router",
		name: "Router",
		route: () => ({ model: faux.getModel("model-a")!, thinkingLevel: "off" }),
	});
	const registry = new ModelRegistry(runtime);
	const virtual = registry.find("vm", "router")!;
	const modelA = registry.find("faux-phys", "model-a")!;
	const modelB = registry.find("faux-phys", "model-b")!;
	return { runtime, registry, virtual, modelA, modelB };
}

function assistantEntry(model: Pick<Model<any>, "provider" | "id" | "api">, stopReason = "stop"): SessionEntry {
	return {
		type: "message",
		id: `entry-${Math.random().toString(36).slice(2)}`,
		parentId: null,
		timestamp: new Date(0).toISOString(),
		message: {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason,
			timestamp: 0,
		},
	} as unknown as SessionEntry;
}

function userEntry(text: string): SessionEntry {
	return {
		type: "message",
		id: `entry-${Math.random().toString(36).slice(2)}`,
		parentId: null,
		timestamp: new Date(0).toISOString(),
		message: { role: "user", content: [{ type: "text", text }], timestamp: 0 },
	} as unknown as SessionEntry;
}

describe("resolveInheritedModel", () => {
	it("recognizes a virtual model registered in a real model runtime", async () => {
		const { runtime, registry, virtual, modelA } = await createHost();
		expect(runtime.getPhysicalModel("vm", "router")).toBeUndefined();
		const result = resolveInheritedModel(virtual, registry, () => [assistantEntry(modelA)]);
		expect(result.model).toBe(modelA);
		expect(result.replaced).toEqual({ from: virtual, to: modelA });
	});

	it("names both models in the warning", async () => {
		const { registry, virtual, modelA } = await createHost();
		const { warning } = resolveInheritedModel(virtual, registry, () => [assistantEntry(modelA)]);
		expect(warning).toContain("'vm/router'");
		expect(warning).toContain("'faux-phys/model-a'");
	});

	it("returns a physical model unchanged without reading the branch", async () => {
		const { registry, modelB } = await createHost();
		let reads = 0;
		const result = resolveInheritedModel(modelB, registry, () => {
			reads++;
			return [];
		});
		expect(result).toEqual({ model: modelB });
		expect(reads).toBe(0);
	});

	it("returns undefined for an undefined model", async () => {
		const { registry } = await createHost();
		expect(resolveInheritedModel(undefined, registry, () => [])).toEqual({ model: undefined });
	});

	it("takes the model of the latest successful response", async () => {
		const { registry, virtual, modelA, modelB } = await createHost();
		const result = resolveInheritedModel(virtual, registry, () => [assistantEntry(modelA), assistantEntry(modelB)]);
		expect(result.model).toBe(modelB);
	});

	it("skips failed and aborted responses", async () => {
		const { registry, virtual, modelA, modelB } = await createHost();
		const branch = [assistantEntry(modelA), assistantEntry(modelB, "error"), assistantEntry(modelB, "aborted")];
		expect(resolveInheritedModel(virtual, registry, () => branch).model).toBe(modelA);
	});

	it("skips a response that still names the virtual model", async () => {
		const { registry, virtual, modelA } = await createHost();
		const branch = [assistantEntry(modelA), assistantEntry(virtual)];
		expect(resolveInheritedModel(virtual, registry, () => branch).model).toBe(modelA);
	});

	it("ignores entries that are not assistant messages", async () => {
		const { registry, virtual, modelB } = await createHost();
		const branch = [assistantEntry(modelB), userEntry("next"), { type: "label" } as unknown as SessionEntry];
		expect(resolveInheritedModel(virtual, registry, () => branch).model).toBe(modelB);
	});

	it("leaves the virtual model in place when the branch has no response", async () => {
		const { registry, virtual } = await createHost();
		const result = resolveInheritedModel(virtual, registry, () => [userEntry("hello")]);
		expect(result).toEqual({ model: virtual });
		expect(result.replaced).toBeUndefined();
		expect(result.warning).toBeUndefined();
	});

	it("leaves the virtual model in place when the registry no longer lists the answering model", async () => {
		const { registry, virtual } = await createHost();
		const gone = { provider: "faux-phys", id: "model-gone", api: "faux:gone" };
		expect(resolveInheritedModel(virtual, registry, () => [assistantEntry(gone)])).toEqual({ model: virtual });
	});

	it("does not fall back to an older response when the latest one cannot be listed", async () => {
		const { registry, virtual, modelA } = await createHost();
		const gone = { provider: "faux-phys", id: "model-gone", api: "faux:gone" };
		const branch = [assistantEntry(modelA), assistantEntry(gone)];
		expect(resolveInheritedModel(virtual, registry, () => branch)).toEqual({ model: virtual });
	});
});
