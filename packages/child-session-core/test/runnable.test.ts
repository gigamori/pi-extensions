import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/compat";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { explainUnrunnableModel, isModelRunnable } from "../src/runnable.js";

const registryHasNothing = () => false;

async function createRuntime(): Promise<ModelRuntime> {
	return ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsPath: null,
		refreshOnCreate: false,
	});
}

function chatModel(id: string, api?: string) {
	return {
		id,
		name: id,
		...(api === undefined ? {} : { api }),
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1000,
		maxTokens: 100,
	};
}

function registerConfigProvider(runtime: ModelRuntime, providerId: string, api: string, models: unknown[]): void {
	runtime.registerProvider(providerId, {
		baseUrl: "http://localhost",
		apiKey: "none",
		api,
		streamSimple: (() => {
			throw new Error("streams must not open in unit tests");
		}) as never,
		models: models as never,
	});
}

describe("model runnability in a child runtime", () => {
	it("accepts a model of a config-form provider whose custom api only its own stream handles", async () => {
		const runtime = await createRuntime();
		registerConfigProvider(runtime, "cfg", "cfg-api", [chatModel("cfg-1")]);
		const model = runtime.getModel("cfg", "cfg-1")!;
		expect(model.api).toBe("cfg-api");
		expect(isModelRunnable(model, runtime, registryHasNothing)).toBe(true);
		expect(explainUnrunnableModel(model, runtime, registryHasNothing)).toBeUndefined();
	});

	it("accepts a model of a native provider whose api is absent from the api registry", async () => {
		const runtime = await createRuntime();
		const faux = fauxProvider({ provider: "native-faux" });
		runtime.registerNativeProvider(faux.provider);
		expect(isModelRunnable(faux.getModel(), runtime, registryHasNothing)).toBe(true);
	});

	it("rejects a model whose provider the runtime does not know and names the provider", async () => {
		const runtime = await createRuntime();
		const faux = fauxProvider({ provider: "unregistered-faux" });
		const reason = explainUnrunnableModel(faux.getModel(), runtime, () => true);
		expect(isModelRunnable(faux.getModel(), runtime, () => true)).toBe(false);
		expect(reason).toContain("provider 'unregistered-faux'");
		expect(reason).toContain(`model '${faux.getModel().id}'`);
	});

	it("falls back to the api registry when the provider has no stream of its own for the model's api", async () => {
		const runtime = await createRuntime();
		registerConfigProvider(runtime, "cfg", "cfg-api", [chatModel("odd", "other-api")]);
		const model = runtime.getModel("cfg", "odd")!;
		expect(model.api).toBe("other-api");
		expect(isModelRunnable(model, runtime, registryHasNothing)).toBe(false);
		expect(explainUnrunnableModel(model, runtime, registryHasNothing)).toBe(
			"no API provider registered for api 'other-api' (model 'odd')",
		);
		expect(isModelRunnable(model, runtime, (api) => api === "other-api")).toBe(true);
	});

	it("passes the model's api to the registry lookup", async () => {
		const runtime = await createRuntime();
		registerConfigProvider(runtime, "cfg", "cfg-api", [chatModel("odd", "other-api")]);
		const asked: string[] = [];
		isModelRunnable(runtime.getModel("cfg", "odd")!, runtime, (api) => {
			asked.push(api);
			return false;
		});
		expect(asked).toEqual(["other-api"]);
	});

	it("degrades to the registry check alone when the runtime offers none of the lookups", async () => {
		const model = fauxProvider({ provider: "bare-faux" }).getModel();
		expect(isModelRunnable(model, {}, () => true)).toBe(true);
		expect(explainUnrunnableModel(model, {}, registryHasNothing)).toBe(
			`no API provider registered for api '${model.api}' (model '${model.id}')`,
		);
	});

	it("does not consult the api registry when the provider's own stream handles the api", async () => {
		const runtime = await createRuntime();
		registerConfigProvider(runtime, "cfg", "cfg-api", [chatModel("cfg-1")]);
		const asked: string[] = [];
		isModelRunnable(runtime.getModel("cfg", "cfg-1")!, runtime, (api) => {
			asked.push(api);
			return false;
		});
		expect(asked).toEqual([]);
	});
});

describe("virtual models in a child runtime", () => {
	const ask = { messages: [{ role: "user" as const, content: [{ type: "text" as const, text: "hi" }], timestamp: 1 }] };

	async function runtimeWithTarget() {
		const faux = fauxProvider({ provider: "nat" });
		const runtime = await createRuntime();
		runtime.registerNativeProvider(faux.provider);
		return { faux, runtime };
	}

	async function registerVirtual(runtime: ModelRuntime, provider: string, id: string, target: unknown) {
		runtime.registerVirtualModel({
			provider,
			id,
			name: id,
			route: () => ({ model: target as never, thinkingLevel: "off" }),
		});
		await runtime.refresh({ allowNetwork: false });
		return runtime.getModel(provider, id)!;
	}

	it("accepts a virtual-only provider's model the runtime registered, and a request through it succeeds", async () => {
		const { faux, runtime } = await runtimeWithTarget();
		const model = await registerVirtual(runtime, "router", "auto", faux.getModel());
		faux.setResponses([() => fauxAssistantMessage("routed")]);
		expect(isModelRunnable(model, runtime, registryHasNothing)).toBe(true);
		const result = await runtime.completeSimple(model, ask);
		expect(result.stopReason).toBe("stop");
	});

	it("rejects the same model in a runtime without that provider, and a request through it fails", async () => {
		const { faux, runtime } = await runtimeWithTarget();
		const model = await registerVirtual(runtime, "router", "auto", faux.getModel());
		const child = await createRuntime();
		expect(explainUnrunnableModel(model, child, registryHasNothing)).toContain("provider 'router'");
		const result = await child.completeSimple(model, ask);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("is not registered");
	});

	it("accepts a virtual model listed under a physical provider when the runtime registered it", async () => {
		const { faux, runtime } = await runtimeWithTarget();
		const model = await registerVirtual(runtime, "nat", "vauto", faux.getModel());
		faux.setResponses([() => fauxAssistantMessage("routed")]);
		expect(isModelRunnable(model, runtime, registryHasNothing)).toBe(true);
		const result = await runtime.completeSimple(model, ask);
		expect(result.stopReason).toBe("stop");
	});

	it("rejects a virtual model listed under a physical provider that the runtime did not register, and a request through it fails", async () => {
		const { faux, runtime } = await runtimeWithTarget();
		const model = await registerVirtual(runtime, "nat", "vauto", faux.getModel());
		const child = await createRuntime();
		child.registerNativeProvider(faux.provider);
		await child.refresh({ allowNetwork: false });
		expect(isModelRunnable(model, child, registryHasNothing)).toBe(false);
		expect(explainUnrunnableModel(model, child, registryHasNothing)).toBe(
			`no API provider registered for api '${model.api}' (model 'vauto')`,
		);
		const result = await child.completeSimple(model, ask);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe("Virtual model nat/vauto is not registered.");
	});

	it("still accepts a physical model of a registered provider that is missing from the catalog", async () => {
		const { faux, runtime } = await runtimeWithTarget();
		await runtime.refresh({ allowNetwork: false });
		const model = { ...faux.getModel(), id: "not-in-catalog" };
		faux.setResponses([() => fauxAssistantMessage("ok")]);
		expect(runtime.getModel("nat", "not-in-catalog")).toBeUndefined();
		expect(isModelRunnable(model, runtime, registryHasNothing)).toBe(true);
		const result = await runtime.completeSimple(model, ask);
		expect(result.stopReason).toBe("stop");
	});

	it("accepts a registered virtual model whose route target the runtime lacks, since the route cannot be run ahead of time", async () => {
		const { faux } = await runtimeWithTarget();
		const child = await createRuntime();
		const model = await registerVirtual(child, "router", "auto", faux.getModel());
		expect(isModelRunnable(model, child, registryHasNothing)).toBe(true);
		const result = await child.completeSimple(model, ask);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("which is not a physical model");
	});
});
