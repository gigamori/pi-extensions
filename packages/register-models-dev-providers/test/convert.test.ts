import { describe, expect, it } from "vitest";
import { convertModelsDevProvider, type PinValues, type UpstreamSettings } from "../src/convert.js";
import type { ModelsDevV2Provider } from "../src/models-dev.js";
import { chatOnly, type ModelFixture, v2Provider } from "./fixtures.js";

const convert = (upstream: ModelsDevV2Provider, settings: UpstreamSettings = {}, pin?: PinValues) =>
	convertModelsDevProvider("up", upstream, settings, pin);

const idsOf = (result: ReturnType<typeof convert>) => result.models.map((model) => model.id);

describe("model selection", () => {
	const upstream = v2Provider("up", [
		{ id: "kept", api: chatOnly("https://api.up.example/v1") },
		{ id: "not-chat", type: "image", api: chatOnly("https://api.up.example/v1") },
		{ id: "no-tools", tools: false, api: chatOnly("https://api.up.example/v1") },
		{ id: "old", status: "deprecated", api: chatOnly("https://api.up.example/v1") },
		{ id: "no-api", api: {} },
	]);

	it("keeps tool-capable chat models and drops the rest", () => {
		expect(idsOf(convert(upstream))).toEqual(["kept"]);
	});

	it("keeps deprecated models only when asked", () => {
		expect(idsOf(convert(upstream, { includeDeprecated: true }))).toEqual(["kept", "old"]);
	});

	it("skips an entry without the expected shape and counts it in a warning", () => {
		const broken = v2Provider("up", [{ id: "kept", api: chatOnly("https://api.up.example/v1") }]);
		broken.models!.broken = { id: "broken", type: "chat", name: "broken", api: {} } as never;
		const result = convert(broken);
		expect(idsOf(result)).toEqual(["kept"]);
		expect(result.warnings).toContain("1 model(s) with an unexpected shape were skipped.");
	});

	it("warns when nothing is registered", () => {
		const result = convert(v2Provider("up", []));
		expect(result.models).toEqual([]);
		expect(result.warnings).toContain("no model is registered.");
	});

	it("does not warn about an empty result when there are models", () => {
		expect(convert(upstream).warnings).not.toContain("no model is registered.");
	});
});

describe("model values", () => {
	it("names the provider and keeps slashes in the model id", () => {
		const [model] = convert(v2Provider("up", [{ id: "vendor/model-1", api: chatOnly("https://api.up.example/v1") }])).models;
		expect(model.provider).toBe("models-dev/up");
		expect(model.id).toBe("vendor/model-1");
		expect(model.api).toBe("openai-completions");
		expect(model.baseUrl).toBe("https://api.up.example/v1");
	});

	it("takes image input, the name and the limits from models.dev, with defaults", () => {
		const [full, bare] = convert(
			v2Provider("up", [
				{
					id: "full",
					name: "Full",
					image: true,
					reasoning: true,
					limit: { context: 200000, output: 8000 },
					api: chatOnly("https://api.up.example/v1"),
				},
				{ id: "bare", api: chatOnly("https://api.up.example/v1") },
			]),
		).models;
		expect(full).toMatchObject({ name: "Full", input: ["text", "image"], reasoning: true, contextWindow: 200000, maxTokens: 8000 });
		expect(bare).toMatchObject({ input: ["text"], reasoning: false, contextWindow: 4096, maxTokens: 4096 });
	});

	it("converts per-token prices with context tiers, and prices nothing it cannot read", () => {
		const priced = {
			text: {
				input: {
					price: 2,
					cache: { read: 0.5, write: 3 },
					overrides: [{ when: { context: { gt: 200000 } }, price: 4, cache: { read: 1 } }],
				},
				output: { price: 8, overrides: [{ when: { context: { gt: 200000 } }, price: 12 }] },
			},
		};
		const perImage = { text: { input: { unit: "image", price: 2 }, output: { price: 8 } } };
		const [a, b, c] = convert(
			v2Provider("up", [
				{ id: "priced", cost: priced, api: chatOnly("https://api.up.example/v1") },
				{ id: "other-unit", cost: perImage, api: chatOnly("https://api.up.example/v1") },
				{ id: "free", api: chatOnly("https://api.up.example/v1") },
			]),
		).models;
		expect(a.cost).toEqual({
			input: 2,
			output: 8,
			cacheRead: 0.5,
			cacheWrite: 3,
			tiers: [{ inputTokensAbove: 200000, input: 4, output: 12, cacheRead: 1, cacheWrite: 3 }],
		});
		expect(b.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		expect(c.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
	});

	it("maps only a known max-tokens field of chat completions", () => {
		const models = convert(
			v2Provider("up", [
				{
					id: "max-tokens",
					api: { "chat-completions": { base_url: "https://api.up.example/v1", compatibility: { max_tokens_field: "max_tokens", reasoning_field: "reasoning_content" } } },
				},
				{
					id: "unknown-field",
					api: { "chat-completions": { base_url: "https://api.up.example/v1", compatibility: { max_tokens_field: "other" } } },
				},
				{ id: "none", api: chatOnly("https://api.up.example/v1") },
				{
					id: "responses",
					api: { responses: { base_url: "https://api.up.example/v1", compatibility: { max_tokens_field: "max_tokens" } } },
				},
			]),
		).models;
		expect(models.map((model) => (model as { compat?: unknown }).compat)).toEqual([{ maxTokensField: "max_tokens" }, undefined, undefined, undefined]);
	});
});

describe("protocol choice", () => {
	const both: ModelFixture = {
		id: "m",
		api: {
			messages: { base_url: "https://api.up.example/anthropic/v1" },
			"chat-completions": { base_url: "https://api.up.example/v1" },
			responses: { base_url: "https://api.up.example/r" },
			"generate-content": { base_url: "https://api.up.example/g" },
		},
	};

	it("prefers chat completions, then messages, responses and generate content", () => {
		const choose = (api: ModelFixture["api"]) => convert(v2Provider("up", [{ id: "m", api }])).models[0]?.api;
		expect(choose(both.api)).toBe("openai-completions");
		const { "chat-completions": _chat, ...withoutChat } = both.api;
		expect(choose(withoutChat)).toBe("anthropic-messages");
		const { messages: _messages, ...withoutMessages } = withoutChat;
		expect(choose(withoutMessages)).toBe("openai-responses");
		const { responses: _responses, ...onlyGenerate } = withoutMessages;
		expect(choose(onlyGenerate)).toBe("google-generative-ai");
	});

	it("follows the configured order and ignores protocols it does not list", () => {
		const first = convert(v2Provider("up", [both]), { protocols: ["messages", "chat-completions"] }).models[0];
		expect(first.api).toBe("anthropic-messages");
		const only = convert(v2Provider("up", [both]), { protocols: ["responses"] }).models[0];
		expect(only.api).toBe("openai-responses");
		const none = convert(v2Provider("up", [{ id: "m", api: chatOnly("https://api.up.example/v1") }]), { protocols: ["responses"] });
		expect(none.models).toEqual([]);
	});

	it("uses the base URL of the chosen protocol", () => {
		const chat = convert(v2Provider("up", [both])).models[0];
		expect(chat.baseUrl).toBe("https://api.up.example/v1");
		const responses = convert(v2Provider("up", [both]), { protocols: ["responses"] }).models[0];
		expect(responses.baseUrl).toBe("https://api.up.example/r");
	});

	it("drops a protocol whose base URL has a variable and falls back to another", () => {
		const templated: ModelFixture = {
			id: "m",
			api: { "chat-completions": { base_url: "https://${ACCOUNT}.up.example/v1" }, responses: { base_url: "https://api.up.example/r" } },
		};
		expect(convert(v2Provider("up", [templated])).models[0]?.api).toBe("openai-responses");
		const only = convert(v2Provider("up", [{ id: "m", api: chatOnly("https://${ACCOUNT}.up.example/v1") }]));
		expect(only.models).toEqual([]);
	});

	it("strips a trailing /v1 for messages and drops messages that do not end in /v1", () => {
		const messages = (base: string) =>
			convert(v2Provider("up", [{ id: "m", api: { messages: { base_url: base } } }])).models[0];
		expect(messages("https://api.up.example/anthropic/v1")?.baseUrl).toBe("https://api.up.example/anthropic");
		expect(messages("https://api.up.example/anthropic/v1/")?.baseUrl).toBe("https://api.up.example/anthropic");
		expect(messages("https://api.up.example/anthropic/models")).toBeUndefined();
	});
});

describe("destinations", () => {
	const upstream = v2Provider("up", [
		{ id: "a", api: chatOnly("https://api.up.example/v1") },
		{ id: "b", api: chatOnly("https://other.example/v1") },
	]);

	it("accepts https destinations and pins them the first time", () => {
		const result = convert(upstream);
		expect(result.allowedOrigins).toEqual(["https://api.up.example", "https://other.example"]);
		expect(result.pinAction).toBe("create");
		expect(result.pin).toEqual({ origins: ["https://api.up.example", "https://other.example"], apiKeyEnv: null });
	});

	it("accepts http only on this machine the first time", () => {
		const result = convert(
			v2Provider("up", [
				{ id: "lan", api: chatOnly("http://192.168.0.5:8000/v1") },
				{ id: "dns", api: chatOnly("http://api.up.example/v1") },
				{ id: "local", api: chatOnly("http://127.0.0.1:8000/v1") },
				{ id: "name", api: chatOnly("http://localhost:8000/v1") },
				{ id: "v6", api: chatOnly("http://[::1]:8000/v1") },
			]),
		);
		expect(result.models.map((model) => model.id)).toEqual(["local", "name", "v6"]);
	});

	it("registers nothing from a new destination once pinned, and says so", () => {
		const result = convert(upstream, {}, { origins: ["https://api.up.example"], apiKeyEnv: null });
		expect(idsOf(result)).toEqual(["a"]);
		expect(result.allowedOrigins).toEqual(["https://api.up.example"]);
		expect(result.pinAction).toBe("none");
		expect(result.warnings.some((warning) => warning.includes("https://other.example (1)"))).toBe(true);
	});

	it("does not warn when every destination is pinned", () => {
		const result = convert(upstream, {}, { origins: ["https://api.up.example", "https://other.example"], apiKeyEnv: null });
		expect(idsOf(result)).toEqual(["a", "b"]);
		expect(result.warnings).toEqual([]);
	});

	it("falls back to another protocol on a pinned destination", () => {
		const mixed = v2Provider("up", [
			{
				id: "m",
				api: { "chat-completions": { base_url: "https://new.example/v1" }, messages: { base_url: "https://api.up.example/v1" } },
			},
		]);
		const result = convert(mixed, {}, { origins: ["https://api.up.example"], apiKeyEnv: null });
		expect(result.models[0]).toMatchObject({ api: "anthropic-messages", baseUrl: "https://api.up.example" });
	});

	it("accepts a destination the config lists and replaces the pin", () => {
		const result = convert(upstream, { origins: ["https://api.up.example", "https://other.example"] }, { origins: ["https://api.up.example"], apiKeyEnv: "UP_KEY" });
		expect(idsOf(result)).toEqual(["a", "b"]);
		expect(result.pinAction).toBe("replace");
		expect(result.pin).toEqual({ origins: ["https://api.up.example", "https://other.example"], apiKeyEnv: "UP_KEY" });
	});

	it("accepts plain http to another machine only when the config lists it", () => {
		const lan = v2Provider("up", [{ id: "lan", api: chatOnly("http://192.168.0.5:8000/v1") }]);
		expect(convert(lan).models).toEqual([]);
		expect(convert(lan, { origins: ["http://192.168.0.5:8000"] }).models).toHaveLength(1);
	});

	it("does not pin when nothing was registered", () => {
		const result = convert(v2Provider("up", []));
		expect(result.pinAction).toBe("none");
		expect(result.pin).toBeUndefined();
	});

	it("keeps the pin when the config repeats it in another order", () => {
		const result = convert(upstream, { origins: ["https://other.example", "https://api.up.example"] }, { origins: ["https://api.up.example", "https://other.example"], apiKeyEnv: null });
		expect(result.pinAction).toBe("none");
	});
});

describe("key variable", () => {
	const keyOf = (env: string[] | undefined) => convert(v2Provider("up", [], env)).keyEnv;

	it.each([
		["azure", ["AZURE_RESOURCE_NAME", "AZURE_API_KEY"], "AZURE_API_KEY"],
		["cloudflare-workers-ai", ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_KEY"], "CLOUDFLARE_API_KEY"],
		["cloudflare-ai-gateway", ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_GATEWAY_ID"], "CLOUDFLARE_API_TOKEN"],
		["databricks", ["DATABRICKS_HOST", "DATABRICKS_TOKEN"], "DATABRICKS_TOKEN"],
		["neon", ["NEON_AI_GATEWAY_BASE_URL", "NEON_AI_GATEWAY_TOKEN"], "NEON_AI_GATEWAY_TOKEN"],
		["snowflake-cortex", ["SNOWFLAKE_ACCOUNT", "SNOWFLAKE_CORTEX_PAT"], "SNOWFLAKE_CORTEX_PAT"],
		["watsonx", ["WATSONX_AI_APIKEY", "WATSONX_AI_PROJECT_ID"], "WATSONX_AI_APIKEY"],
		["google", ["GOOGLE_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "GEMINI_API_KEY"], "GOOGLE_API_KEY"],
		["typesafe", ["TYPESAFE_API_KEY", "TYPESAFE_AI_API_KEY"], "TYPESAFE_API_KEY"],
		["infomaniak", ["INFOMANIAK_API_KEY", "INFOMANIAK_PRODUCT_ID"], "INFOMANIAK_API_KEY"],
		["zenifra", ["ZENIFRA_AI_API_KEY", "ZENIFRA_AI_KEY"], "ZENIFRA_AI_API_KEY"],
		["amazon-bedrock", ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_REGION", "AWS_BEARER_TOKEN_BEDROCK"], "AWS_SECRET_ACCESS_KEY"],
		["google-vertex", ["GOOGLE_VERTEX_PROJECT", "GOOGLE_VERTEX_LOCATION", "GOOGLE_APPLICATION_CREDENTIALS"], null],
	])("picks the key variable of %s", (_name, env, expected) => {
		expect(keyOf(env)).toBe(expected);
	});

	it("takes a lone variable and drops names that are not variable names", () => {
		expect(keyOf(["ONLY_ONE"])).toBe("ONLY_ONE");
		expect(keyOf(["not a name", "UP_API_KEY"])).toBe("UP_API_KEY");
		expect(keyOf(["has-dash"])).toBeNull();
		expect(keyOf(undefined)).toBeNull();
		expect(keyOf([])).toBeNull();
	});

	it("pins the variable chosen the first time", () => {
		const result = convert(v2Provider("up", [{ id: "m", api: chatOnly("https://api.up.example/v1") }], ["UP_API_KEY"]));
		expect(result.pin?.apiKeyEnv).toBe("UP_API_KEY");
	});

	it("keeps the pinned variable and warns when models.dev lists another", () => {
		const upstream = v2Provider("up", [{ id: "m", api: chatOnly("https://api.up.example/v1") }], ["NEW_API_KEY"]);
		const pin = { origins: ["https://api.up.example"], apiKeyEnv: "OLD_API_KEY" };
		const result = convert(upstream, {}, pin);
		expect(result.keyEnv).toBe("OLD_API_KEY");
		expect(result.pinAction).toBe("none");
		expect(result.warnings.join("\n")).toContain("NEW_API_KEY");
		expect(result.warnings.join("\n")).toContain("OLD_API_KEY");
	});

	it("keeps a pinned lack of a variable", () => {
		const upstream = v2Provider("up", [{ id: "m", api: chatOnly("https://api.up.example/v1") }], ["NEW_API_KEY"]);
		expect(convert(upstream, {}, { origins: ["https://api.up.example"], apiKeyEnv: null }).keyEnv).toBeNull();
	});

	it("takes the variable of the config over the pin and replaces the pin", () => {
		const upstream = v2Provider("up", [{ id: "m", api: chatOnly("https://api.up.example/v1") }], ["NEW_API_KEY"]);
		const result = convert(upstream, { apiKeyEnv: "MY_KEY" }, { origins: ["https://api.up.example"], apiKeyEnv: "OLD_API_KEY" });
		expect(result.keyEnv).toBe("MY_KEY");
		expect(result.pinAction).toBe("replace");
		expect(result.pin).toEqual({ origins: ["https://api.up.example"], apiKeyEnv: "MY_KEY" });
		expect(result.warnings).toEqual([]);
	});
});

describe("thinking levels", () => {
	const EFFORT = ["low", "high"];
	const levelsOn = (api: ModelFixture["api"], protocols?: UpstreamSettings["protocols"]) =>
		convert(v2Provider("up", [{ id: "m", reasoning: true, effort: EFFORT, api }]), { protocols, origins: undefined }).models[0] as {
			thinkingLevelMap?: Record<string, string | null>;
		};

	it("maps the effort values for the Responses API and for an ordinary completions host", () => {
		const expected = { off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: null };
		expect(levelsOn({ responses: { base_url: "https://api.up.example/v1" } }).thinkingLevelMap).toEqual(expected);
		expect(levelsOn(chatOnly("https://api.up.example/v1")).thinkingLevelMap).toEqual(expected);
	});

	it.each([
		"https://api.deepseek.com",
		"https://API.DeepSeek.COM/v1",
		"https://api.ant-ling.com/v1",
		"https://api.z.ai/api/paas/v4",
		"https://open.bigmodel.cn/api/paas/v4",
		"https://api.together.ai/v1",
		"https://api.together.xyz/v1",
		"https://openrouter.ai/api/v1",
		"https://api.x.ai/v1",
		"https://api.moonshot.ai/v1",
		"https://gateway.ai.cloudflare.com/v1/a/b/compat",
		"https://integrate.api.nvidia.com/v1",
	])("leaves the levels to pi on %s", (baseUrl) => {
		expect(levelsOn(chatOnly(baseUrl)).thinkingLevelMap).toBeUndefined();
	});

	it("leaves the levels to pi for messages and generate content, and without effort values", () => {
		expect(levelsOn({ messages: { base_url: "https://api.up.example/v1" } }).thinkingLevelMap).toBeUndefined();
		expect(levelsOn({ "generate-content": { base_url: "https://api.up.example/v1" } }).thinkingLevelMap).toBeUndefined();
		const noEffort = convert(v2Provider("up", [{ id: "m", reasoning: true, api: chatOnly("https://api.up.example/v1") }])).models[0];
		expect(noEffort.thinkingLevelMap).toBeUndefined();
	});
});

describe("Google compat flags", () => {
	const GENERATE = { "generate-content": { base_url: "https://api.up.example/v1beta" } };
	const ALL_LEVELS = ["minimal", "low", "medium", "high", "xhigh"];
	const flags = (thinkingConfig: "level" | "budget", toolIds: boolean) => ({
		thinkingConfig,
		requiresToolCallId: toolIds,
		supportsStrictMode: toolIds,
	});
	const modelOn = (id: string, effort: string[] | undefined, api: ModelFixture["api"] = GENERATE) =>
		convert(v2Provider("up", [{ id, reasoning: true, effort, api }])).models[0] as { api: string; compat?: unknown };

	it.each([
		[1, "gemini-2.5-flash", undefined, flags("budget", false)],
		[2, "gemini-3.1-pro-preview", ["low", "medium", "high"], flags("level", true)],
		[3, "gemini-helium", ALL_LEVELS, flags("level", true)],
		[4, "gemini-helium", undefined, flags("budget", false)],
		[5, "gemma-4-31b-it", undefined, flags("level", false)],
		[7, "google/gemini-3.8-flash", undefined, flags("level", true)],
		[8, "gemini-flash-latest", undefined, flags("level", false)],
		[9, "gemini-2.5-pro", ["low", "medium", "high"], flags("budget", false)],
		[10, "gemini-helium", ["low", "medium", "high"], flags("budget", true)],
	])("row %i: writes the flags of %s", (_row, id, effort, expected) => {
		const model = modelOn(id, effort);
		expect(model.api).toBe("google-generative-ai");
		expect(model.compat).toEqual(expected);
	});

	it("row 6: writes no Google flags for an ID that is neither Gemini nor Gemma", () => {
		for (const id of ["claude-fable-5", "gpt-oss-120b"]) {
			const model = modelOn(id, ["low", "medium", "high"]);
			expect(model.api).toBe("google-generative-ai");
			expect(model.compat).toBeUndefined();
		}
	});

	it("row 11: writes no Google flags on another API", () => {
		const model = modelOn("gemini-3.1-pro-preview", ["low", "medium", "high"], chatOnly("https://api.up.example/v1"));
		expect(model.api).toBe("openai-completions");
		expect(model.compat).toBeUndefined();
	});
});
