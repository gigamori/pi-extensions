import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveTaskflowConfig, taskflowConfigPath } from "../src/config.js";

let root: string;
let agentDir: string;
let cwd: string;
let warnings: string[];

beforeEach(() => {
	root = realpathSync.native(mkdtempSync(join(tmpdir(), "pi-taskflow-config-")));
	agentDir = join(root, "agent");
	cwd = join(root, "project");
	mkdirSync(cwd, { recursive: true });
	warnings = [];
});

afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});

function writeFile(file: string, content: unknown): void {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
}

function globalPath(): string {
	return taskflowConfigPath(agentDir);
}

function workspacePath(): string {
	return join(cwd, ".pi", "extensions", "taskflow", "config.json");
}

function resolve(projectTrusted = true) {
	return resolveTaskflowConfig({ agentDir, configDirName: ".pi", cwd, projectTrusted }, (message) =>
		warnings.push(message),
	);
}

const EVERY_KEY = {
	reminderMode: "manifest",
	sweepMax: 7,
	contextDoneRowsMax: 3,
	notesPush: "lexical",
	qmdTimeout: 2.5,
	qmdBin: "/opt/qmd/bin/qmd",
	lockTimeout: 1.5,
	lockStale: 20,
	projectRoots: "/a/_projects;/b/_projects",
	routerProvider: "prov",
	routerModel: "model-x",
	hookTimeoutMs: 1234,
	agentToolTimeoutMs: 5678,
};

const EVERY_KEY_RESOLVED = {
	reminderMode: "manifest",
	sweepMax: 7,
	contextDoneRowsMax: 3,
	notesPush: "lexical",
	qmdTimeout: 2.5,
	qmdBin: "/opt/qmd/bin/qmd",
	lockTimeout: 1.5,
	lockStale: 20,
	projectRoots: "/a/_projects;/b/_projects",
	router: { provider: "prov", model: "model-x" },
	hookTimeoutMs: 1234,
	agentToolTimeoutMs: 5678,
};

describe("resolveTaskflowConfig layers", () => {
	it("has no value and warns nothing when neither file exists", () => {
		expect(resolve()).toEqual({});
		expect(warnings).toEqual([]);
	});

	it("takes every key from the global file when it is the only one", () => {
		writeFile(globalPath(), EVERY_KEY);
		expect(resolve()).toEqual(EVERY_KEY_RESOLVED);
		expect(warnings).toEqual([]);
	});

	it("reads only the global file when no working directory is given", () => {
		writeFile(globalPath(), { reminderMode: "full" });
		writeFile(workspacePath(), { reminderMode: "manifest" });
		const config = resolveTaskflowConfig({ agentDir, configDirName: ".pi" }, (message) => warnings.push(message));
		expect(config).toEqual({ reminderMode: "full" });
	});

	it("lets a trusted workspace replace each key a workspace may set, keeping the global value of the others", () => {
		writeFile(globalPath(), EVERY_KEY);
		writeFile(workspacePath(), {
			reminderMode: "full",
			contextDoneRowsMax: 1,
			notesPush: "off",
			qmdTimeout: 9,
			routerProvider: "other",
			routerModel: "model-y",
			hookTimeoutMs: 500,
			agentToolTimeoutMs: 700,
		});
		expect(resolve()).toEqual({
			...EVERY_KEY_RESOLVED,
			reminderMode: "full",
			contextDoneRowsMax: 1,
			notesPush: "off",
			qmdTimeout: 9,
			router: { provider: "other", model: "model-y" },
			hookTimeoutMs: 500,
			agentToolTimeoutMs: 700,
		});
		expect(warnings).toEqual([]);
	});

	it("does not read the workspace file of an untrusted project", () => {
		writeFile(globalPath(), { reminderMode: "full" });
		writeFile(workspacePath(), { reminderMode: "manifest", contextDoneRowsMax: 1 });
		expect(resolve(false)).toEqual({ reminderMode: "full" });
		expect(warnings).toEqual([]);
	});

	it("ignores each user-only key in the workspace file with a warning, and applies the same value from the global file", () => {
		const userOnly = {
			sweepMax: 7,
			projectRoots: "/a/_projects",
			qmdBin: "/opt/qmd/bin/qmd",
			lockTimeout: 1.5,
			lockStale: 20,
		};
		writeFile(workspacePath(), userOnly);
		expect(resolve()).toEqual({});
		expect(warnings).toHaveLength(5);
		for (const key of Object.keys(userOnly)) {
			expect(
				warnings.some((warning) => warning.includes(key) && warning.includes(workspacePath())),
				key,
			).toBe(true);
		}
		warnings.length = 0;
		writeFile(globalPath(), userOnly);
		expect(resolve()).toEqual(userOnly);
		expect(warnings).toHaveLength(5);
	});

	it("warns about an invalid workspace value and keeps the global value of that key", () => {
		writeFile(globalPath(), { contextDoneRowsMax: 3, reminderMode: "manifest" });
		writeFile(workspacePath(), { contextDoneRowsMax: -1, reminderMode: "full" });
		expect(resolve()).toEqual({ contextDoneRowsMax: 3, reminderMode: "full" });
		expect(warnings).toEqual([`invalid contextDoneRowsMax in ${workspacePath()} — ignored`]);
	});

	it("warns about malformed JSON and skips that whole layer", () => {
		writeFile(globalPath(), { reminderMode: "manifest", contextDoneRowsMax: 3 });
		writeFile(workspacePath(), '{ "reminderMode": "full", ');
		expect(resolve()).toEqual({ reminderMode: "manifest", contextDoneRowsMax: 3 });
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain(workspacePath());
	});

	it("warns about a global file whose top level is not an object, and still applies the workspace file", () => {
		writeFile(globalPath(), "[1, 2]");
		writeFile(workspacePath(), { reminderMode: "manifest" });
		expect(resolve()).toEqual({ reminderMode: "manifest" });
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain(globalPath());
	});

	it("ignores keys it does not define without a warning", () => {
		writeFile(globalPath(), { unknownKey: 1, explicitModels: "registry" });
		expect(resolve()).toEqual({});
		expect(warnings).toEqual([]);
	});

	it("reads neither timeout from its old environment variable, and reads both from the config file", () => {
		vi.stubEnv("TASKFLOW_CC_HOOK_TIMEOUT_MS", "1234");
		vi.stubEnv("TASKFLOW_AGENT_TOOL_TIMEOUT_MS", "5678");
		expect(resolve()).toEqual({});
		expect(warnings).toEqual([]);
		writeFile(globalPath(), { hookTimeoutMs: 1234, agentToolTimeoutMs: 5678 });
		expect(resolve()).toEqual({ hookTimeoutMs: 1234, agentToolTimeoutMs: 5678 });
	});
});

describe("resolveTaskflowConfig values", () => {
	const invalid: [string, string][] = [
		["reminderMode", '"short"'],
		["reminderMode", '"FULL"'],
		["sweepMax", "2.5"],
		["sweepMax", "-1"],
		["sweepMax", '"7"'],
		["contextDoneRowsMax", "1e999"],
		["notesPush", '"vector"'],
		["qmdTimeout", "0"],
		["qmdTimeout", "1e999"],
		["qmdTimeout", '"6"'],
		["qmdBin", '""'],
		["qmdBin", "3"],
		["lockTimeout", "-1"],
		["lockStale", '"10"'],
		["lockStale", "1e999"],
		["projectRoots", '"  "'],
		["projectRoots", '["/a"]'],
		["hookTimeoutMs", "0"],
		["hookTimeoutMs", "1.5"],
		["hookTimeoutMs", "2147483648"],
		["agentToolTimeoutMs", "0"],
		["agentToolTimeoutMs", "1.5"],
		["agentToolTimeoutMs", "null"],
	];

	for (const [key, raw] of invalid) {
		it(`rejects ${key} = ${raw} with a warning`, () => {
			writeFile(globalPath(), `{ "${key}": ${raw} }`);
			expect(resolve()).toEqual({});
			expect(warnings).toEqual([`invalid ${key} in ${globalPath()} — ignored`]);
		});
	}

	it("accepts the edges of each range", () => {
		writeFile(globalPath(), {
			sweepMax: 0,
			contextDoneRowsMax: 0,
			qmdTimeout: 0.1,
			lockTimeout: 0,
			lockStale: 0,
			hookTimeoutMs: 2147483647,
			agentToolTimeoutMs: 9999999,
		});
		expect(resolve()).toEqual({
			sweepMax: 0,
			contextDoneRowsMax: 0,
			qmdTimeout: 0.1,
			lockTimeout: 0,
			lockStale: 0,
			hookTimeoutMs: 2147483647,
			agentToolTimeoutMs: 9999999,
		});
		expect(warnings).toEqual([]);
	});
});

describe("resolveTaskflowConfig router pair", () => {
	it("leaves the router unset, with a warning, when a layer gives only one of the two keys", () => {
		writeFile(globalPath(), { routerProvider: "prov" });
		expect(resolve()).toEqual({});
		expect(warnings).toEqual([`routerProvider and routerModel in ${globalPath()} must be set together — ignored`]);
	});

	it("keeps the global pair when the workspace gives only one of the two keys", () => {
		writeFile(globalPath(), { routerProvider: "prov", routerModel: "model-x" });
		writeFile(workspacePath(), { routerModel: "model-y" });
		expect(resolve()).toEqual({ router: { provider: "prov", model: "model-x" } });
		expect(warnings).toEqual([
			`routerProvider and routerModel in ${workspacePath()} must be set together — ignored`,
		]);
	});

	it("warns about a value that is not a non-empty string and leaves the router unset", () => {
		writeFile(globalPath(), { routerProvider: "", routerModel: "model-x" });
		expect(resolve()).toEqual({});
		expect(warnings).toEqual([
			`invalid routerProvider in ${globalPath()} — ignored`,
			`routerProvider and routerModel in ${globalPath()} must be set together — ignored`,
		]);
	});
});
