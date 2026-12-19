import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseRegisterModelsDevConfig, readRegisterModelsDevConfig, workspaceConfigPath } from "../src/config.js";
import { configPath } from "../src/paths.js";
import { type TempDir, tempDir } from "./helpers.js";

let dir: TempDir;
let warnings: string[];
const warn = (message: string) => warnings.push(message);

beforeEach(() => {
	dir = tempDir();
	warnings = [];
});

afterEach(() => dir.remove());

describe("readRegisterModelsDevConfig", () => {
	it("is empty and silent when there is no file", () => {
		expect(readRegisterModelsDevConfig(dir.path, warn)).toEqual({ providers: {} });
		expect(warnings).toEqual([]);
	});

	it("registers nothing and warns when the file is not JSON", () => {
		mkdirSync(dirname(configPath(dir.path)), { recursive: true });
		writeFileSync(configPath(dir.path), "{oops");
		expect(readRegisterModelsDevConfig(dir.path, warn)).toEqual({ providers: {} });
		expect(warnings).toHaveLength(1);
	});

	it("reads a valid file", () => {
		mkdirSync(dirname(configPath(dir.path)), { recursive: true });
		writeFileSync(configPath(dir.path), JSON.stringify({ providers: { up: {} } }));
		expect(readRegisterModelsDevConfig(dir.path, warn)).toEqual({ providers: { up: {} } });
	});
});

describe("parseRegisterModelsDevConfig", () => {
	it("accepts every setting", () => {
		const settings = {
			protocols: ["messages", "chat-completions"],
			apiKeyEnv: "UP_API_KEY",
			origins: ["https://api.up.example", "http://127.0.0.1:8000"],
			includeDeprecated: true,
		};
		expect(parseRegisterModelsDevConfig({ providers: { up: settings } }, warn)).toEqual({ providers: { up: settings } });
		expect(warnings).toEqual([]);
	});

	it.each([
		["a value that is not an object", "x"],
		["an unknown key", { nope: 1 }],
		["empty protocols", { protocols: [] }],
		["a repeated protocol", { protocols: ["messages", "messages"] }],
		["an unknown protocol", { protocols: ["soap"] }],
		["a variable name with a dash", { apiKeyEnv: "UP-KEY" }],
		["a non-string variable name", { apiKeyEnv: 1 }],
		["an origin with a path", { origins: ["https://api.up.example/v1"] }],
		["an origin that is not a URL", { origins: ["api.up.example"] }],
		["empty origins", { origins: [] }],
		["a non-boolean includeDeprecated", { includeDeprecated: "yes" }],
	])("leaves out an upstream with %s and keeps the others", (_name, bad) => {
		const parsed = parseRegisterModelsDevConfig({ providers: { bad, good: {} } }, warn);
		expect(parsed.providers).toEqual({ good: {} });
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("bad");
	});

	it("registers nothing when the file is not an object or providers is not an object", () => {
		expect(parseRegisterModelsDevConfig([], warn)).toEqual({ providers: {} });
		expect(parseRegisterModelsDevConfig({ providers: [] }, warn)).toEqual({ providers: {} });
		expect(warnings).toHaveLength(2);
	});

	it("ignores an unknown top-level key with a warning", () => {
		expect(parseRegisterModelsDevConfig({ providers: { up: {} }, extra: 1 }, warn)).toEqual({ providers: { up: {} } });
		expect(warnings).toHaveLength(1);
	});
});

describe("workspaceConfigPath", () => {
	it("is under the workspace's pi directory", () => {
		expect(workspaceConfigPath("/w", ".pi").replaceAll("\\", "/")).toBe("/w/.pi/extensions/register-models-dev-providers/config.json");
	});
});
