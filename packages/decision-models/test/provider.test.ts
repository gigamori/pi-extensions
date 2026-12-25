import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ClassifierContext, Provider } from "@earendil-works/pi-ai";
import { createEventBus, ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { checkDecisionServer, createDecisionModelsExtension, type DecisionModelsConfig } from "../src/index.js";

interface Received {
	method: string;
	path: string;
	authorization: string | undefined;
	body: unknown;
}

let server: Server;
let baseUrl: string;
let received: Received[] = [];

const readBody = (request: IncomingMessage) =>
	new Promise<string>((resolve) => {
		let text = "";
		request.on("data", (chunk) => {
			text += chunk;
		});
		request.on("end", () => resolve(text));
	});

beforeAll(async () => {
	server = createServer(async (request, response) => {
		const text = await readBody(request);
		const path = request.url ?? "";
		received.push({
			method: request.method ?? "",
			path,
			authorization: request.headers.authorization,
			body: text ? JSON.parse(text) : undefined,
		});
		response.setHeader("content-type", "application/json");
		if (request.method === "POST" && path === "/v1/systemone") {
			response.end(
				JSON.stringify({
					model: "server-side-name",
					answers: { q: { type: "noul", noul: 0.25 } },
					usage: { input_tokens: 3, output_tokens: 0 },
				}),
			);
			return;
		}
		if (path === "/health") {
			response.end(JSON.stringify({ status: "ok" }));
			return;
		}
		if (path === "/v1/models") {
			response.end(
				JSON.stringify({
					data: [{ id: "dec-model", architecture: { input_modalities: ["text"], output_modalities: ["decisions"] } }],
				}),
			);
			return;
		}
		response.statusCode = 404;
		response.end("{}");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
	await new Promise<void>((resolve) => server.close(() => resolve()));
});

let dir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "decision-models-provider-"));
	received = [];
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

const createRegistry = async (credentials: Record<string, unknown> = {}) => {
	const authPath = join(dir, "auth.json");
	writeFileSync(authPath, JSON.stringify(credentials));
	const runtime = await ModelRuntime.create({
		authPath,
		modelsPath: join(dir, "models.json"),
		modelsStorePath: join(dir, "models-store.json"),
		allowModelNetwork: false,
	});
	return new ModelRegistry(runtime);
};

const startExtension = async (registry: ModelRegistry, config: DecisionModelsConfig, logs?: string[]) => {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const pi = {
		on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
			handlers.set(name, handler);
			return () => {};
		},
		registerProvider: (provider: Provider) => registry.registerProvider(provider),
		unregisterProvider: (name: string) => registry.unregisterProvider(name),
		registerTool: () => {},
		registerCommand: () => {},
		events: createEventBus(),
	};
	createDecisionModelsExtension({ config: () => config, agentDir: dir, log: logs ? (m) => logs.push(m) : () => {} })(pi as never);
	const ctx = { cwd: dir, isProjectTrusted: () => false, modelRegistry: registry };
	await handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, ctx);
	return { shutdown: () => handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, ctx) };
};

const serverConfig = (name: string): DecisionModelsConfig => ({
	servers: [{ name, url: baseUrl, models: ["dec-model"] }],
	roles: {},
});

const context = {
	state: "CWD: /work\nCommand: git status",
	questions: { q: { type: "noul", instructions: "Is it irreversible?" } },
} as unknown as ClassifierContext;

describe("provider registration", () => {
	it("sends the first call right after session_start to /v1/systemone with the keyless key", async () => {
		const registry = await createRegistry();
		await startExtension(registry, serverConfig("local-decider"));
		const model = registry.findOfType("classifier", "local-decider", "dec-model");
		expect(model?.api).toBe("typesafe-system-one");
		if (!model) return;
		const result = await registry.classify(model, context);
		expect(result.stopReason).toBe("stop");
		expect(result.answers).toEqual({ q: { type: "bool", probability: 0.25 } });
		expect(received).toHaveLength(1);
		expect(received[0]).toEqual({
			method: "POST",
			path: "/v1/systemone",
			authorization: "Bearer local",
			body: {
				model: "dec-model",
				state: "CWD: /work\nCommand: git status",
				questions: { q: { type: "noul", instructions: "Is it irreversible?" } },
			},
		});
	});

	it("lists the classifier as available without a credential and sends nothing before the first call", async () => {
		const registry = await createRegistry();
		await startExtension(registry, serverConfig("local-decider"));
		const available = await registry.getAvailableOfType("classifier", "local-decider");
		expect(available.map((model) => model.id)).toEqual(["dec-model"]);
		expect(received).toHaveLength(0);
	});

	it("uses a stored credential instead of the keyless key", async () => {
		const registry = await createRegistry({ "stored-decider": { type: "api_key", key: "secret-key" } });
		await startExtension(registry, serverConfig("stored-decider"));
		const model = registry.findOfType("classifier", "stored-decider", "dec-model");
		if (!model) throw new Error("model not registered");
		await registry.classify(model, context);
		expect(received[0]?.authorization).toBe("Bearer secret-key");
	});

	it("removes the provider at session_shutdown", async () => {
		const registry = await createRegistry();
		const extension = await startExtension(registry, serverConfig("local-decider"));
		expect(registry.findOfType("classifier", "local-decider", "dec-model")).toBeDefined();
		extension.shutdown();
		expect(registry.findOfType("classifier", "local-decider", "dec-model")).toBeUndefined();
	});
});

describe("server check", () => {
	it("lists the native decision models of a server", async () => {
		expect(await checkDecisionServer(`${baseUrl}/`)).toEqual({ kind: "decision", models: ["dec-model"] });
		expect(received.map((entry) => entry.path)).toEqual(["/health", "/v1/models"]);
	});

	it("reports a server that does not answer", async () => {
		const closed = createServer();
		await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
		const port = (closed.address() as AddressInfo).port;
		await new Promise<void>((resolve) => closed.close(() => resolve()));
		expect(await checkDecisionServer(`http://127.0.0.1:${port}`)).toMatchObject({ kind: "unreachable" });
	});
});

describe("models.json decision servers", () => {
	const declare = (name: string, extra: Record<string, unknown> = {}) =>
		writeFileSync(
			join(dir, "models.json"),
			JSON.stringify({
				providers: {
					[name]: {
						baseUrl: `${baseUrl}/v1`,
						...extra,
						models: [{ type: "classifier", id: "dec-model", api: "typesafe-system-one", contextWindow: 8192 }],
					},
				},
			}),
		);

	it("answers through a models.json classifier entry with the keyless key", async () => {
		declare("file-decider", { apiKey: "local" });
		const registry = await createRegistry();
		await startExtension(registry, { servers: [], roles: {} });
		const model = registry.findOfType("classifier", "file-decider", "dec-model");
		if (!model) throw new Error("model not loaded from models.json");
		const result = await registry.classify(model, context);
		expect(result.stopReason).toBe("stop");
		expect(received[0]?.authorization).toBe("Bearer local");
	});

	it("skips an older server of the same name and warns", async () => {
		declare("shared-name", { apiKey: "local" });
		const registry = await createRegistry();
		const logs: string[] = [];
		await startExtension(registry, serverConfig("shared-name"), logs);
		expect(registry.getRegisteredNativeProvider("shared-name")).toBeUndefined();
		expect(logs.join("\n")).toContain("the models.json entry is used");
		expect(logs.join("\n")).toContain('"servers" is deprecated');
	});

	it("reports no_credentials for an entry without an apiKey, and the warning names the fix", async () => {
		declare("no-key");
		const registry = await createRegistry();
		const logs: string[] = [];
		await startExtension(registry, { servers: [], roles: {} }, logs);
		expect(await registry.getAvailableOfType("classifier", "no-key")).toEqual([]);
		expect(logs.join("\n")).toContain('"apiKey": "local"');
	});
});
