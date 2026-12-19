import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/compat";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { type CachedServices, syncHostProviders } from "../src/services.js";

function fakeChild() {
	const registerProvider = vi.fn();
	const registerNativeProvider = vi.fn();
	const services = { modelRuntime: { registerProvider, registerNativeProvider } } as unknown as CachedServices;
	return { services, registerProvider, registerNativeProvider };
}

describe("syncHostProviders", () => {
	const configProvider = { baseUrl: "cfg", apiKey: "k", api: "cfg-api", models: [] };
	const nativeProvider = { id: "native", auth: {}, models: [], api: {} };

	function fakeHost() {
		return {
			getRegisteredProviderIds: () => ["cfg", "native", "missing"],
			getRegisteredProviderConfig: (id: string) => (id === "cfg" ? configProvider : undefined),
			getRegisteredNativeProvider: (id: string) => (id === "native" ? nativeProvider : undefined),
		} as unknown as ModelRegistry;
	}

	it("re-registers config-form providers by id", () => {
		const child = fakeChild();
		syncHostProviders(child.services, fakeHost(), () => {});
		expect(child.registerProvider).toHaveBeenCalledWith("cfg", configProvider);
		expect(child.registerProvider).toHaveBeenCalledTimes(1);
	});

	it("re-registers Provider-object providers on the child runtime", () => {
		const child = fakeChild();
		syncHostProviders(child.services, fakeHost(), () => {});
		expect(child.registerNativeProvider).toHaveBeenCalledWith(nativeProvider);
		expect(child.registerNativeProvider).toHaveBeenCalledTimes(1);
	});

	it("skips an id the host can resolve in neither form", () => {
		const child = fakeChild();
		syncHostProviders(child.services, fakeHost(), () => {});
		const ids = [
			...child.registerProvider.mock.calls.map((call) => call[0]),
			...child.registerNativeProvider.mock.calls.map((call) => (call[0] as { id: string }).id),
		];
		expect(ids).not.toContain("missing");
	});

	it("keeps syncing config-form providers when the host has no Provider-object lookup", () => {
		const child = fakeChild();
		const host = {
			getRegisteredProviderIds: () => ["cfg", "native"],
			getRegisteredProviderConfig: (id: string) => (id === "cfg" ? configProvider : undefined),
		} as unknown as ModelRegistry;
		syncHostProviders(child.services, host, () => {});
		expect(child.registerProvider).toHaveBeenCalledWith("cfg", configProvider);
		expect(child.registerNativeProvider).not.toHaveBeenCalled();
	});
});

describe("syncHostProviders availability", () => {
	const ask = { messages: [{ role: "user" as const, content: [{ type: "text" as const, text: "hi" }], timestamp: 1 }] };

	async function createRuntime(): Promise<ModelRuntime> {
		return ModelRuntime.create({
			credentials: new InMemoryCredentialStore(),
			modelsPath: null,
			refreshOnCreate: false,
		});
	}

	function fakeChildWithAuth(configured: boolean, refresh: () => Promise<unknown>) {
		const services = {
			modelRuntime: {
				registerProvider: vi.fn(),
				registerNativeProvider: vi.fn(),
				hasConfiguredAuth: () => configured,
				refresh,
			},
		} as unknown as CachedServices;
		const host = {
			getRegisteredProviderIds: () => ["native"],
			getRegisteredProviderConfig: () => undefined,
			getRegisteredNativeProvider: () => ({ id: "native" }),
		} as unknown as ModelRegistry;
		return { services, host };
	}

	it("returns once a synced Provider-object provider counts as configured in the child", async () => {
		const hostRuntime = await createRuntime();
		const faux = fauxProvider({ provider: "nat" });
		hostRuntime.registerNativeProvider(faux.provider);
		const childRuntime = await createRuntime();
		await syncHostProviders({ modelRuntime: childRuntime } as unknown as CachedServices, new ModelRegistry(hostRuntime), () => {});
		expect(childRuntime.hasConfiguredAuth("nat")).toBe(true);
	});

	it("lets a virtual model in the child route to a synced Provider-object provider on its first request", async () => {
		const hostRuntime = await createRuntime();
		const faux = fauxProvider({ provider: "nat" });
		hostRuntime.registerNativeProvider(faux.provider);
		const childRuntime = await createRuntime();
		childRuntime.registerVirtualModel({
			provider: "router",
			id: "auto",
			name: "auto",
			route: () => ({ model: faux.getModel(), thinkingLevel: "off" }),
		});
		faux.setResponses([() => fauxAssistantMessage("routed")]);
		await syncHostProviders({ modelRuntime: childRuntime } as unknown as CachedServices, new ModelRegistry(hostRuntime), () => {});
		const result = await childRuntime.completeSimple(childRuntime.getModel("router", "auto")!, ask);
		expect(result.errorMessage).toBeUndefined();
		expect(result.stopReason).toBe("stop");
	});

	it("keeps the child's own stream function for a provider id the child already registered, host values on top", async () => {
		const childStream = vi.fn();
		const hostStream = vi.fn();
		const childRuntime = await createRuntime();
		childRuntime.registerProvider("sdk", { baseUrl: "child", apiKey: "none", api: "sdk-api", models: [], streamSimple: childStream });
		const hostRuntime = await createRuntime();
		hostRuntime.registerProvider("sdk", { baseUrl: "host", apiKey: "none", api: "sdk-api", models: [], streamSimple: hostStream });
		await syncHostProviders({ modelRuntime: childRuntime } as unknown as CachedServices, new ModelRegistry(hostRuntime), () => {});
		const config = childRuntime.getRegisteredProviderConfig("sdk");
		expect(config?.baseUrl).toBe("host");
		expect(config?.streamSimple).toBe(childStream);
	});

	it("refreshes the child's availability without the network when a synced provider is not configured yet", async () => {
		const refresh = vi.fn(async () => undefined);
		const child = fakeChildWithAuth(false, refresh);
		await syncHostProviders(child.services, child.host, () => {});
		expect(refresh).toHaveBeenCalledTimes(1);
		expect(refresh).toHaveBeenCalledWith({ allowNetwork: false });
	});

	it("does not refresh when every synced provider is already configured", async () => {
		const refresh = vi.fn(async () => undefined);
		const child = fakeChildWithAuth(true, refresh);
		await syncHostProviders(child.services, child.host, () => {});
		expect(refresh).not.toHaveBeenCalled();
	});

	it("still returns when the refresh fails", async () => {
		const child = fakeChildWithAuth(false, async () => {
			throw new Error("refresh failed");
		});
		await expect(syncHostProviders(child.services, child.host, () => {})).resolves.toBeUndefined();
	});
});
