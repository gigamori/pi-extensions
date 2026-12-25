import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	createDecisionModelsExtension,
	decisionServerRootUrl,
	modelsJsonPath,
	parseDecisionModelsConfig,
	readModelsJsonDecisionServers,
	userDecisionModelsConfigPath,
	writeDecisionServerToModelsJson,
} from "../src/index.js";
import { createEventBus } from "@earendil-works/pi-coding-agent";

let dir: string;
let file: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "decision-models-json-"));
	file = modelsJsonPath(dir);
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

const read = () => JSON.parse(readFileSync(file, "utf-8"));
const server = { name: "local-decider", url: "http://127.0.0.1:8080", models: ["m1"] };
const classifier = (id: string, extra: Record<string, unknown> = {}) => ({
	type: "classifier",
	id,
	api: "typesafe-system-one",
	contextWindow: 8192,
	...extra,
});

describe("writeDecisionServerToModelsJson", () => {
	it("creates a provider with the entry shape pi 1.11 needs and the keyless key", () => {
		const result = writeDecisionServerToModelsJson(file, server, { mode: "merge", addKeylessKey: true });
		expect(result).toEqual({ ok: true, created: true, addedKey: true });
		expect(read()).toEqual({
			providers: {
				"local-decider": { baseUrl: "http://127.0.0.1:8080/v1", apiKey: "local", models: [classifier("m1")] },
			},
		});
		expect(readModelsJsonDecisionServers(file)).toEqual([{ ...server, hasApiKey: true }]);
	});

	it("adds the key only when the provider has none", () => {
		writeFileSync(
			file,
			JSON.stringify({ providers: { "local-decider": { baseUrl: "http://127.0.0.1:8080/v1", apiKey: "secret", models: [] } } }),
		);
		const result = writeDecisionServerToModelsJson(file, server, { mode: "merge", addKeylessKey: true });
		expect(result).toMatchObject({ ok: true, addedKey: false });
		expect(read().providers["local-decider"].apiKey).toBe("secret");
	});

	it("merges into a provider with the same base URL and keeps its other entries and fields", () => {
		writeFileSync(
			file,
			JSON.stringify({
				other: 1,
				providers: {
					"local-decider": {
						baseUrl: "http://127.0.0.1:8080/v1/",
						apiKey: "k",
						extra: true,
						models: [{ id: "chat" }, classifier("old", { contextWindow: 99 })],
					},
				},
			}),
		);
		const result = writeDecisionServerToModelsJson(file, server, { mode: "merge", addKeylessKey: true });
		expect(result.ok).toBe(true);
		const written = read();
		expect(written.other).toBe(1);
		expect(written.providers["local-decider"].extra).toBe(true);
		expect(written.providers["local-decider"].models).toEqual([{ id: "chat" }, classifier("m1"), classifier("old", { contextWindow: 99 })]);
	});

	it("replaces only the decision entries in replace mode", () => {
		writeFileSync(
			file,
			JSON.stringify({
				providers: {
					"local-decider": {
						baseUrl: "http://127.0.0.1:8080/v1",
						apiKey: "local",
						models: [{ id: "chat" }, classifier("old")],
					},
				},
			}),
		);
		const result = writeDecisionServerToModelsJson(file, server, { mode: "replace", addKeylessKey: false });
		expect(result.ok).toBe(true);
		expect(read().providers["local-decider"].models).toEqual([{ id: "chat" }, classifier("m1")]);
	});

	it("refuses a provider with a different base URL", () => {
		writeFileSync(file, JSON.stringify({ providers: { "local-decider": { baseUrl: "http://elsewhere/v1", models: [] } } }));
		const before = readFileSync(file, "utf-8");
		expect(writeDecisionServerToModelsJson(file, server, { mode: "merge", addKeylessKey: true })).toMatchObject({
			ok: false,
			reason: "different_base_url",
		});
		expect(readFileSync(file, "utf-8")).toBe(before);
	});

	it("refuses a reserved provider id", () => {
		expect(
			writeDecisionServerToModelsJson(file, server, { mode: "merge", addKeylessKey: true, isReserved: () => true }),
		).toMatchObject({ ok: false, reason: "reserved" });
	});

	it("asks before putting the keyless key on a provider that also serves chat models", () => {
		writeFileSync(
			file,
			JSON.stringify({ providers: { "local-decider": { baseUrl: "http://127.0.0.1:8080/v1", models: [{ id: "chat" }] } } }),
		);
		expect(writeDecisionServerToModelsJson(file, server, { mode: "merge", addKeylessKey: true })).toMatchObject({
			ok: false,
			reason: "needs_key_confirmation",
		});
		expect(
			writeDecisionServerToModelsJson(file, server, { mode: "merge", addKeylessKey: true, allowKeyForOtherModels: true }),
		).toMatchObject({ ok: true, addedKey: true });
	});

	it("refuses a file with comments until the caller accepts losing them", () => {
		const text = `{\n  // mine\n  "providers": {},\n}\n`;
		writeFileSync(file, text);
		expect(writeDecisionServerToModelsJson(file, server, { mode: "merge", addKeylessKey: true })).toMatchObject({
			ok: false,
			reason: "has_comments",
		});
		expect(readFileSync(file, "utf-8")).toBe(text);
		expect(
			writeDecisionServerToModelsJson(file, server, { mode: "merge", addKeylessKey: true, allowRewriteComments: true }).ok,
		).toBe(true);
	});

	it("refuses a file that is not JSON, unchanged", () => {
		writeFileSync(file, "{ nope");
		expect(writeDecisionServerToModelsJson(file, server, { mode: "merge", addKeylessKey: true })).toMatchObject({
			ok: false,
			reason: "invalid_file",
		});
		expect(readFileSync(file, "utf-8")).toBe("{ nope");
	});
});

describe("readModelsJsonDecisionServers", () => {
	it("reads a commented file, strips /v1 and prefers the entry's base URL", () => {
		writeFileSync(
			file,
			`{ // note
  "providers": {
    "a": { "baseUrl": "http://x/v1", "models": [ { "type": "classifier", "id": "m", "api": "typesafe-system-one", "baseUrl": "http://y:1/v1/", "contextWindow": 1, }, ] },
    "chat-only": { "baseUrl": "http://z/v1", "models": [ { "id": "c" } ] },
    "other-api": { "baseUrl": "http://z/v1", "models": [ { "type": "classifier", "id": "c", "api": "other", "contextWindow": 1 } ] }
  }
}`,
		);
		expect(readModelsJsonDecisionServers(file)).toEqual([{ name: "a", url: "http://y:1", models: ["m"], hasApiKey: false }]);
	});

	it("lists nothing for a missing file", () => {
		expect(readModelsJsonDecisionServers(file)).toEqual([]);
		expect(decisionServerRootUrl("http://h:1/v1/")).toBe("http://h:1");
	});
});

describe("/decision-models command", () => {
	const setup = (opts: { select: string[]; confirm?: boolean }) => {
		const handlers = new Map<string, (args: string, ctx: unknown) => unknown>();
		const pi = {
			on: () => () => {},
			registerProvider: () => {},
			unregisterProvider: () => {},
			registerTool: () => {},
			registerCommand: (name: string, def: { handler: (args: string, ctx: unknown) => unknown }) => handlers.set(name, def.handler),
			events: createEventBus(),
		};
		createDecisionModelsExtension({ agentDir: dir, log: () => {} })(pi as never);
		const notes: string[] = [];
		const picks = [...opts.select];
		const ctx = {
			cwd: join(dir, "ws"),
			hasUI: true,
			isProjectTrusted: () => true,
			modelRegistry: { getProvider: () => undefined, getRegisteredNativeProvider: () => undefined },
			ui: {
				select: async (_title: string, options: string[]) => {
					const want = picks.shift();
					return options.find((o) => o === want || o.startsWith(`${want} `));
				},
				confirm: async () => opts.confirm ?? true,
				notify: (m: string) => notes.push(m),
			},
		};
		return { run: () => handlers.get("decision-models")?.("", ctx), notes };
	};
	const writeUserConfig = (servers: unknown[]) => {
		const f = userDecisionModelsConfigPath(dir);
		mkdirSync(join(f, ".."), { recursive: true });
		writeFileSync(f, JSON.stringify({ servers, roles: { r: { provider: "local-decider", model: "m1" } } }));
		return f;
	};

	it("Move writes models.json first, then removes the entry from config.json and keeps the roles", async () => {
		const f = writeUserConfig([server]);
		const { run, notes } = setup({ select: ["Move servers to models.json"] });
		await run();
		expect(read().providers["local-decider"].models).toEqual([classifier("m1")]);
		const config = JSON.parse(readFileSync(f, "utf-8"));
		expect(config.servers).toEqual([]);
		expect(parseDecisionModelsConfig(config, "t", () => {}).roles.r).toEqual({ provider: "local-decider", model: "m1" });
		expect(notes.join("\n")).toContain("Run /reload");
	});

	it("Move leaves config.json untouched when the write is refused", async () => {
		const f = writeUserConfig([server]);
		writeFileSync(file, JSON.stringify({ providers: { "local-decider": { baseUrl: "http://elsewhere/v1", models: [] } } }));
		const { run, notes } = setup({ select: ["Move servers to models.json"] });
		await run();
		expect(JSON.parse(readFileSync(f, "utf-8")).servers).toEqual([server]);
		expect(notes.join("\n")).toContain("was not moved");
	});

	it("Move does not offer a workspace server", async () => {
		const wsFile = join(dir, "ws", ".pi", "extensions", "decision-models", "config.json");
		mkdirSync(join(wsFile, ".."), { recursive: true });
		writeFileSync(wsFile, JSON.stringify({ servers: [server] }));
		const { run, notes } = setup({ select: ["Move servers to models.json"] });
		await run();
		expect(notes.join("\n")).toContain("Workspace servers stay where they are");
		expect(() => readFileSync(file, "utf-8")).toThrow();
	});
});
