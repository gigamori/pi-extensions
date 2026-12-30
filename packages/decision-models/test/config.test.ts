import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	createDecisionModelsExtension,
	type DecisionModelsConfig,
	parseDecisionModelsConfig,
	readDecisionModelsConfig,
	userDecisionModelsConfigPath,
	workspaceDecisionModelsConfigPath,
	writeRoleBinding,
	writeServerModels,
} from "../src/index.js";

let root: string;
let agentDir: string;
let cwd: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "decision-models-config-"));
	agentDir = join(root, "agent");
	cwd = join(root, "workspace");
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

const writeJson = (file: string, value: unknown) => {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, JSON.stringify(value));
};

const userFile = () => userDecisionModelsConfigPath(agentDir);
const workspaceFile = () => workspaceDecisionModelsConfigPath(cwd, ".pi");

const writeBothLayers = () => {
	writeJson(userFile(), {
		servers: [
			{ name: "a", url: "http://127.0.0.1:8001", models: ["m-a"] },
			{ name: "b", url: "http://127.0.0.1:8002", models: ["m-b"] },
		],
		roles: { x: { provider: "a", model: "m-a" }, y: { provider: "b", model: "m-b" } },
	});
	writeJson(workspaceFile(), {
		servers: [{ name: "a", url: "http://127.0.0.1:9001", models: ["m-a2"] }],
		roles: { y: { provider: "a", model: "m-a2" } },
	});
};

const read = (trusted: boolean, warnings: string[] = []) =>
	readDecisionModelsConfig({ agentDir, cwd, trusted, configDirName: ".pi", warn: (m) => warnings.push(m) });

const fakePi = () => {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const registered: string[] = [];
	const pi = {
		on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
			handlers.set(name, handler);
			return () => {};
		},
		registerProvider: (provider: { id: string }) => registered.push(provider.id),
		unregisterProvider: () => {},
		registerTool: () => {},
		registerCommand: () => {},
		events: createEventBus(),
	};
	return { pi, handlers, registered };
};

const startSession = (options: Parameters<typeof createDecisionModelsExtension>[0]) => {
	const fake = fakePi();
	createDecisionModelsExtension(options)(fake.pi as never);
	fake.handlers.get("session_start")?.(
		{ type: "session_start" },
		{
			cwd,
			isProjectTrusted: () => true,
			modelRegistry: {
				getProvider: () => undefined,
				getRegisteredNativeProvider: () => undefined,
				getRegisteredProviderIds: () => [],
			},
		},
	);
	return fake.registered;
};

describe("config layers", () => {
	it("lays a trusted workspace file over the user file, server by name and use by id", () => {
		writeBothLayers();
		const config = read(true);
		expect(config.servers).toEqual([
			{ name: "a", url: "http://127.0.0.1:9001", models: ["m-a2"] },
			{ name: "b", url: "http://127.0.0.1:8002", models: ["m-b"] },
		]);
		expect(config.roles).toEqual({ x: { provider: "a", model: "m-a" }, y: { provider: "a", model: "m-a2" } });
	});

	it("does not read the workspace file of an untrusted workspace", () => {
		writeBothLayers();
		const config = read(false);
		expect(config.servers.map((server) => server.url)).toEqual(["http://127.0.0.1:8001", "http://127.0.0.1:8002"]);
		expect(config.roles.y).toEqual({ provider: "b", model: "m-b" });
	});

	it("gives an empty configuration when neither file exists", () => {
		expect(read(true)).toEqual({ servers: [], roles: {} });
	});

	it("warns about an unreadable file and ignores it", () => {
		mkdirSync(dirname(userFile()), { recursive: true });
		writeFileSync(userFile(), "{ not json");
		const warnings: string[] = [];
		expect(read(false, warnings)).toEqual({ servers: [], roles: {} });
		expect(warnings.join("\n")).toContain("could not be read");
	});
});

describe("host configuration", () => {
	it("registers the servers of the config getter and reads no file", () => {
		writeJson(userFile(), { servers: [{ name: "from-file", url: "http://127.0.0.1:8001", models: ["m"] }] });
		const config: DecisionModelsConfig = {
			servers: [{ name: "from-host", url: "http://127.0.0.1:8003", models: ["m"] }],
			roles: {},
		};
		expect(startSession({ agentDir, config: () => config, log: () => {} })).toEqual(["from-host"]);
	});

	it("reads the user file when no getter is given", () => {
		writeJson(userFile(), { servers: [{ name: "from-file", url: "http://127.0.0.1:8001", models: ["m"] }] });
		expect(startSession({ agentDir, log: () => {} })).toEqual(["from-file"]);
	});
});

describe("server validation", () => {
	it("does not register a server without models and says so", () => {
		const logs: string[] = [];
		const config: DecisionModelsConfig = {
			servers: [
				{ name: "empty", url: "http://127.0.0.1:8001", models: [] },
				{ name: "full", url: "http://127.0.0.1:8002", models: ["m"] },
			],
			roles: {},
		};
		expect(startSession({ agentDir, config: () => config, log: (m) => logs.push(m) })).toEqual(["full"]);
		expect(logs.join("\n")).toContain('server "empty" has no "models"');
	});

	it("drops invalid entries with a warning and keeps the valid ones", () => {
		const warnings: string[] = [];
		const config = parseDecisionModelsConfig(
			{
				servers: [
					{ name: "ok", url: "http://127.0.0.1:8001/", models: ["m", "m"] },
					{ name: "bad-url", url: "ftp://host", models: ["m"] },
					{ url: "http://127.0.0.1:8002" },
					{ name: "bad-models", url: "http://127.0.0.1:8003", models: "m" },
				],
				roles: { good: { provider: "ok", model: "m" }, bad: { provider: "ok" } },
			},
			"test",
			(m) => warnings.push(m),
		);
		expect(config).toEqual({
			servers: [{ name: "ok", url: "http://127.0.0.1:8001", models: ["m"] }],
			roles: { good: { provider: "ok", model: "m" } },
		});
		expect(warnings).toHaveLength(4);
	});

	it("warns when servers or roles have the wrong type", () => {
		const warnings: string[] = [];
		expect(parseDecisionModelsConfig({ servers: {}, roles: [] }, "test", (m) => warnings.push(m))).toEqual({
			servers: [],
			roles: {},
		});
		expect(warnings).toHaveLength(2);
	});
});

describe("writing a config file", () => {
	it("binds and clears a use and keeps the rest of the file", () => {
		writeJson(userFile(), { servers: [{ name: "a", url: "http://127.0.0.1:8001" }], other: 1 });
		writeRoleBinding(userFile(), "x", { provider: "a", model: "m" });
		expect(JSON.parse(readFileSync(userFile(), "utf-8"))).toEqual({
			servers: [{ name: "a", url: "http://127.0.0.1:8001" }],
			other: 1,
			roles: { x: { provider: "a", model: "m" } },
		});
		writeRoleBinding(userFile(), "x", undefined);
		expect(JSON.parse(readFileSync(userFile(), "utf-8")).roles).toEqual({});
	});

	it("creates the file when it does not exist", () => {
		writeRoleBinding(userFile(), "x", { provider: "a", model: "m" });
		expect(JSON.parse(readFileSync(userFile(), "utf-8"))).toEqual({ roles: { x: { provider: "a", model: "m" } } });
	});

	it("sets the models of a listed server and refuses an unlisted one", () => {
		writeJson(userFile(), { servers: [{ name: "a", url: "http://127.0.0.1:8001" }] });
		expect(writeServerModels(userFile(), "a", ["m1", "m2"])).toBe(true);
		expect(JSON.parse(readFileSync(userFile(), "utf-8")).servers).toEqual([
			{ name: "a", url: "http://127.0.0.1:8001", models: ["m1", "m2"] },
		]);
		expect(writeServerModels(userFile(), "missing", ["m"])).toBe(false);
	});

	it("does not overwrite a file that is not a JSON object", () => {
		mkdirSync(dirname(userFile()), { recursive: true });
		writeFileSync(userFile(), "[1]");
		expect(() => writeRoleBinding(userFile(), "x", { provider: "a", model: "m" })).toThrow();
		expect(readFileSync(userFile(), "utf-8")).toBe("[1]");
	});
});
