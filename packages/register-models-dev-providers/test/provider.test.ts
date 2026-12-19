import type { Api, Model, ProviderStreams, RefreshModelsContext } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { convertModelsDevProvider } from "../src/convert.js";
import { createModelsDevProvider, type ModelsDevProviderInit, type ProviderView } from "../src/provider.js";
import { chatOnly, v2Provider } from "./fixtures.js";

const ORIGINS = ["https://a.example", "https://b.example", "https://c.example", "https://d.example", "https://e.example"];

function viewOf(origins: string[], keyEnv: string | null = "UP_API_KEY", ids = ["m1"]): ProviderView {
	const upstream = v2Provider(
		"up",
		ids.map((id) => ({ id, api: chatOnly(`${origins[0] ?? "https://a.example"}/v1`) })),
	);
	return { models: convertModelsDevProvider("up", upstream, {}, undefined).models, allowedOrigins: origins, keyEnv };
}

interface Harness {
	provider: ReturnType<typeof createModelsDevProvider>;
	warnings: string[];
	confirmed: Array<readonly string[]>;
	fetches: Array<{ signal: AbortSignal; force: boolean }>;
	setReload(view: ProviderView | undefined): void;
	failFetch(error: Error): void;
	failConfirm(reason: string): void;
}

const tagged = (tag: string): ProviderStreams => {
	const make = () => ({ tag }) as never;
	return { stream: make, streamSimple: make };
};

function harness(view: ProviderView, overrides: Partial<ModelsDevProviderInit> = {}): Harness {
	const warnings: string[] = [];
	const confirmed: Array<readonly string[]> = [];
	const fetches: Array<{ signal: AbortSignal; force: boolean }> = [];
	let reloaded: ProviderView | undefined;
	let fetchError: Error | undefined;
	let confirmFailure: string | undefined;
	const provider = createModelsDevProvider({
		upstreamId: "up",
		upstreamName: "Up",
		view,
		reload: () => reloaded,
		fetchCatalog: async (request) => {
			fetches.push(request);
			if (fetchError) throw fetchError;
		},
		confirmOrigins: (origins) => {
			confirmed.push(origins);
			return confirmFailure;
		},
		warn: (message) => warnings.push(message),
		apis: {
			"openai-completions": tagged("completions"),
			"anthropic-messages": tagged("messages"),
			"openai-responses": tagged("responses"),
		},
		...overrides,
	});
	return {
		provider,
		warnings,
		confirmed,
		fetches,
		setReload: (next) => {
			reloaded = next;
		},
		failFetch: (error) => {
			fetchError = error;
		},
		failConfirm: (reason) => {
			confirmFailure = reason;
		},
	};
}

const authContext = (env: Record<string, string>) => ({
	env: async (name: string) => env[name],
	fileExists: async () => false,
});

const signal = () => new AbortController().signal;

describe("key lookup", () => {
	const apiKey = (view: ProviderView) => harness(view).provider.auth.apiKey!;

	it("prefers the stored key, then the variable, and reports the source", async () => {
		const auth = apiKey(viewOf(["https://a.example"]));
		const ctx = authContext({ UP_API_KEY: "from-env" });
		expect(await auth.resolve({ ctx, credential: { type: "api_key", key: "stored" }, signal: signal() })).toEqual({
			auth: { apiKey: "stored" },
			source: "stored credential",
		});
		expect(await auth.resolve({ ctx, signal: signal() })).toEqual({ auth: { apiKey: "from-env" }, source: "UP_API_KEY" });
		expect(await auth.check!({ ctx, credential: { type: "api_key", key: "stored" }, signal: signal() })).toEqual({
			type: "api_key",
			source: "stored credential",
		});
		expect(await auth.check!({ ctx, signal: signal() })).toEqual({ type: "api_key", source: "UP_API_KEY" });
	});

	it("is not configured, without an error, when there is neither", async () => {
		const auth = apiKey(viewOf(["https://a.example"]));
		const ctx = authContext({});
		expect(await auth.resolve({ ctx, signal: signal() })).toBeUndefined();
		expect(await auth.check!({ ctx, signal: signal() })).toBeUndefined();
		expect(await auth.resolve({ ctx, credential: { type: "api_key" }, signal: signal() })).toBeUndefined();
	});

	it("is not configured when the provider has no key variable and no stored key", async () => {
		const auth = apiKey(viewOf(["https://a.example"], null));
		expect(await auth.resolve({ ctx: authContext({ UP_API_KEY: "x" }), signal: signal() })).toBeUndefined();
	});
});

describe("login", () => {
	function interaction(answer: string) {
		const events: unknown[] = [];
		const prompts: unknown[] = [];
		return {
			events,
			prompts,
			value: {
				signal: signal(),
				notify: (event: unknown) => events.push(event),
				prompt: async (prompt: unknown) => {
					prompts.push(prompt);
					return answer;
				},
			},
		};
	}
	const login = (h: Harness, answer: string) => {
		const fake = interaction(answer);
		return { fake, result: h.provider.auth.apiKey!.login!(fake.value as never) };
	};

	it("names every destination and the key variable before asking for the key", async () => {
		const h = harness(viewOf(ORIGINS));
		const { fake, result } = login(h, "  secret  ");
		expect(await result).toEqual({ type: "api_key", key: "secret" });
		const message = (fake.events[0] as { message: string }).message;
		for (const origin of ORIGINS) expect(message).toContain(origin);
		expect(message).toContain("UP_API_KEY");
	});

	it("keeps the info short for one destination, destination first, with the way to change it", async () => {
		const h = harness(viewOf(["https://api.up.example"]));
		const { fake, result } = login(h, "k");
		await result;
		const message = (fake.events[0] as { message: string }).message;
		expect(message).toBe('Up: key sent only to https://api.up.example. Env: UP_API_KEY. Change: "origins" in the config.');
		expect(message.length).toBeLessThan(100);
	});

	it("puts the destinations in the key prompt, three at most", async () => {
		const h = harness(viewOf(ORIGINS));
		const { fake, result } = login(h, "k");
		await result;
		expect(fake.prompts).toEqual([
			{
				type: "secret",
				message: "API key for Up (models.dev). Sent only to: https://a.example, https://b.example, https://c.example, +2 more",
			},
		]);
	});

	it("lists a few destinations in full", async () => {
		const h = harness(viewOf(ORIGINS.slice(0, 2)));
		const { fake, result } = login(h, "k");
		await result;
		expect(fake.prompts).toEqual([
			{ type: "secret", message: "API key for Up (models.dev). Sent only to: https://a.example, https://b.example" },
		]);
	});

	it("says there is no destination when nothing is registered", async () => {
		const h = harness(viewOf([]));
		const { fake, result } = login(h, "k");
		await result;
		expect((fake.prompts[0] as { message: string }).message).toContain("no destination");
	});

	it("records the destinations once a key is entered", async () => {
		const h = harness(viewOf(ORIGINS.slice(0, 2)));
		await login(h, "k").result;
		expect(h.confirmed).toEqual([ORIGINS.slice(0, 2)]);
	});

	it("rejects an empty key and records nothing", async () => {
		const h = harness(viewOf(ORIGINS));
		await expect(login(h, "   ").result).rejects.toThrow("Login cancelled");
		expect(h.confirmed).toEqual([]);
	});

	it("still returns the key when recording the destinations fails, and says so", async () => {
		const h = harness(viewOf(ORIGINS));
		h.failConfirm("disk full");
		expect(await login(h, "k").result).toEqual({ type: "api_key", key: "k" });
		expect(h.warnings.join("\n")).toContain("disk full");
	});
});

describe("display name", () => {
	const nameOf = (origins: string[]) => harness(viewOf(origins)).provider.name;

	it("shows the host the requests go to", () => {
		expect(nameOf(["https://api.up.example"])).toBe("Up (models.dev · api.up.example)");
		expect(nameOf(["http://127.0.0.1:8000"])).toBe("Up (models.dev · 127.0.0.1:8000)");
	});

	it("counts the other hosts and shows none when there is no destination", () => {
		expect(nameOf(["https://a.example", "https://b.example", "https://c.example"])).toBe("Up (models.dev · a.example +2)");
		expect(nameOf([])).toBe("Up (models.dev)");
	});

	it("is namespaced by the upstream id", () => {
		expect(harness(viewOf(["https://a.example"])).provider.id).toBe("models-dev/up");
	});
});

describe("streaming", () => {
	it("hands each model to the implementation of its API", () => {
		const h = harness(viewOf(["https://a.example"]));
		const model = (api: Api) => ({ id: "m", api, provider: "models-dev/up" }) as Model<Api>;
		const tagOf = (api: Api) => (h.provider.stream(model(api), { messages: [] } as never) as unknown as { tag: string }).tag;
		expect(tagOf("openai-completions")).toBe("completions");
		expect(tagOf("anthropic-messages")).toBe("messages");
		expect(tagOf("openai-responses")).toBe("responses");
	});
});

describe("refreshModels", () => {
	function context(overrides: Partial<RefreshModelsContext> & { accept?: boolean } = {}) {
		const { accept = true, ...rest } = overrides;
		return {
			published: 0,
			allowNetwork: true,
			signal: signal(),
			publish: async function (this: { published: number }, publication: { update?: () => void }) {
				this.published++;
				if (accept) publication.update?.();
				return accept;
			},
			...rest,
		};
	}
	const run = (h: Harness, ctx: ReturnType<typeof context>) => {
		const bound = { ...ctx, publish: (publication: { update?: () => void }) => ctx.publish.call(ctx, publication) };
		return h.provider.refreshModels!(bound as never);
	};
	const idsOf = (h: Harness) => h.provider.getModels().map((model) => model.id);

	it("takes the models of the reloaded view while offline, without fetching", async () => {
		const h = harness(viewOf(["https://a.example"], "UP_API_KEY", ["old"]));
		h.setReload(viewOf(["https://a.example"], "UP_API_KEY", ["new"]));
		await run(h, context({ allowNetwork: false }));
		expect(idsOf(h)).toEqual(["new"]);
		expect(h.fetches).toEqual([]);
	});

	it("keeps its models while offline when the cache has nothing for it", async () => {
		const h = harness(viewOf(["https://a.example"], "UP_API_KEY", ["old"]));
		h.setReload(undefined);
		await run(h, context({ allowNetwork: false }));
		expect(idsOf(h)).toEqual(["old"]);
	});

	it("waits for the shared fetch, passing force and the signal, then takes the reloaded models", async () => {
		const h = harness(viewOf(["https://a.example"], "UP_API_KEY", ["old"]));
		h.setReload(viewOf(["https://a.example"], "UP_API_KEY", ["new"]));
		const ctx = context({ force: true });
		await run(h, ctx);
		expect(h.fetches).toHaveLength(1);
		expect(h.fetches[0].force).toBe(true);
		expect(h.fetches[0].signal).toBe(ctx.signal);
		expect(idsOf(h)).toEqual(["new"]);
	});

	it("keeps the previous models and throws when the fetch fails", async () => {
		const h = harness(viewOf(["https://a.example"], "UP_API_KEY", ["old"]));
		h.setReload(viewOf(["https://a.example"], "UP_API_KEY", ["new"]));
		h.failFetch(new Error("models.dev responded 503"));
		const ctx = context();
		await expect(run(h, ctx)).rejects.toThrow("503");
		expect(idsOf(h)).toEqual(["old"]);
		expect(ctx.published).toBe(0);
	});

	it("does not fetch once aborted", async () => {
		const h = harness(viewOf(["https://a.example"]));
		const controller = new AbortController();
		controller.abort();
		await run(h, context({ signal: controller.signal }));
		expect(h.fetches).toEqual([]);
	});

	it("changes nothing when a later refresh superseded this one", async () => {
		const h = harness(viewOf(["https://a.example"], "UP_API_KEY", ["old"]));
		h.setReload(viewOf(["https://a.example"], "UP_API_KEY", ["new"]));
		await run(h, context({ accept: false }));
		expect(idsOf(h)).toEqual(["old"]);
	});

	it("empties the list and warns when the catalog no longer has models for it", async () => {
		const h = harness(viewOf(["https://a.example"], "UP_API_KEY", ["old"]));
		h.setReload({ models: [], allowedOrigins: ["https://a.example"], keyEnv: "UP_API_KEY" });
		await run(h, context());
		expect(idsOf(h)).toEqual([]);
		expect(h.warnings).toHaveLength(1);
	});
});
