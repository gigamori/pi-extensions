import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveSubagentConfig, subagentConfigPath } from "../src/config.js";

let root: string;
let agentDir: string;
let cwd: string;
let warnings: string[];

beforeEach(() => {
	root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pi-sub-config-")));
	agentDir = path.join(root, "agent");
	cwd = path.join(root, "project");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.mkdirSync(cwd, { recursive: true });
	warnings = [];
});

afterEach(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

function writeFile(file: string, content: string): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, content);
}

const globalFile = () => subagentConfigPath(agentDir);
const workspaceFile = () => path.join(cwd, ".pi", "extensions", "subagent", "config.json");
const sharedFile = () => path.join(agentDir, "extensions", "child-session", "config.json");

function resolve(projectTrusted: boolean) {
	return resolveSubagentConfig({ agentDir, configDirName: ".pi", cwd, projectTrusted }, (message) =>
		warnings.push(message),
	);
}

const DEFAULTS = { contextMode: "none", nested: false, depthLimit: 2 };

describe("resolveSubagentConfig", () => {
	it("gives the defaults without a warning when no file exists", () => {
		expect(resolve(true)).toEqual(DEFAULTS);
		expect(warnings).toEqual([]);
	});

	it("takes every key from the global file", () => {
		writeFile(
			globalFile(),
			JSON.stringify({
				agentScope: "both",
				contextMode: "inherit",
				explicitModels: [{ model: "m1", provider: "p1" }],
				nested: true,
				depthLimit: 0,
			}),
		);
		expect(resolve(false)).toEqual({
			agentScope: "both",
			contextMode: "inherit",
			explicitModels: { source: "list", models: [{ model: "m1", provider: "p1" }] },
			nested: true,
			depthLimit: 0,
		});
		expect(warnings).toEqual([]);
	});

	it("lets a trusted workspace replace agentScope and contextMode key by key", () => {
		writeFile(globalFile(), JSON.stringify({ agentScope: "user", contextMode: "inherit", nested: true }));
		writeFile(workspaceFile(), JSON.stringify({ agentScope: "project" }));
		expect(resolve(true)).toEqual({ ...DEFAULTS, agentScope: "project", contextMode: "inherit", nested: true });
		writeFile(workspaceFile(), JSON.stringify({ agentScope: "both", contextMode: "handoff" }));
		expect(resolve(true)).toMatchObject({ agentScope: "both", contextMode: "handoff", nested: true });
		expect(warnings).toEqual([]);
	});

	it("does not read the workspace file of an untrusted project, whatever it holds", () => {
		writeFile(globalFile(), JSON.stringify({ agentScope: "user" }));
		writeFile(workspaceFile(), JSON.stringify({ agentScope: "both", explicitModels: "registry", nested: true }));
		expect(resolve(false)).toEqual({ ...DEFAULTS, agentScope: "user" });
		writeFile(workspaceFile(), "{not json");
		expect(resolve(false)).toEqual({ ...DEFAULTS, agentScope: "user" });
		expect(warnings).toEqual([]);
	});

	it("reads only the global file when no cwd is given", () => {
		writeFile(workspaceFile(), JSON.stringify({ agentScope: "both" }));
		expect(resolveSubagentConfig({ agentDir, configDirName: ".pi" }, (message) => warnings.push(message))).toEqual(
			DEFAULTS,
		);
	});

	it("ignores, with a warning, the keys only the user may set in the workspace file, and takes them from the global file", () => {
		writeFile(workspaceFile(), JSON.stringify({ explicitModels: "registry", nested: true, depthLimit: 5 }));
		expect(resolve(true)).toEqual(DEFAULTS);
		expect(warnings).toEqual(
			["explicitModels", "nested", "depthLimit"].map(
				(key) => `${key} in ${workspaceFile()} can be set only in ${globalFile()} — ignored`,
			),
		);
		warnings = [];
		writeFile(globalFile(), JSON.stringify({ explicitModels: "registry", nested: true, depthLimit: 5 }));
		writeFile(workspaceFile(), JSON.stringify({ explicitModels: [{ model: "other" }], nested: false, depthLimit: 1 }));
		expect(resolve(true)).toEqual({
			...DEFAULTS,
			explicitModels: { source: "registry" },
			nested: true,
			depthLimit: 5,
		});
		expect(warnings).toHaveLength(3);
	});

	it("warns about an invalid value and keeps the value of the layer below", () => {
		writeFile(globalFile(), JSON.stringify({ agentScope: "both", contextMode: "inherit", depthLimit: 3 }));
		writeFile(workspaceFile(), JSON.stringify({ agentScope: "everything", contextMode: 1 }));
		expect(resolve(true)).toEqual({ ...DEFAULTS, agentScope: "both", contextMode: "inherit", depthLimit: 3 });
		expect(warnings).toEqual([
			`invalid agentScope in ${workspaceFile()} — ignored`,
			`invalid contextMode in ${workspaceFile()} — ignored`,
		]);
		warnings = [];
		writeFile(globalFile(), JSON.stringify({ explicitModels: [], nested: "yes", depthLimit: 1.5 }));
		expect(resolve(false)).toEqual(DEFAULTS);
		expect(warnings).toHaveLength(3);
		expect(warnings[0]).toMatch(/^invalid explicitModels in .*must not be an empty array.* — ignored$/);
		expect(warnings.slice(1)).toEqual([
			`invalid nested in ${globalFile()} — ignored`,
			`invalid depthLimit in ${globalFile()} — ignored`,
		]);
	});

	it("warns about a file that is not a JSON object and skips that layer whole", () => {
		writeFile(globalFile(), JSON.stringify({ agentScope: "both", nested: true }));
		writeFile(workspaceFile(), "{not json");
		expect(resolve(true)).toEqual({ ...DEFAULTS, agentScope: "both", nested: true });
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toMatch(/^failed to read .* — the file is ignored$/);
		expect(warnings[0]).toContain(workspaceFile());
		warnings = [];
		writeFile(globalFile(), "[1]");
		expect(resolve(false)).toEqual(DEFAULTS);
		expect(warnings).toEqual([`failed to read ${globalFile()}: the top level is not a JSON object — the file is ignored`]);
	});

	it("does not read agentScope or explicitModels from the shared child-session file, and does not warn about them", () => {
		writeFile(sharedFile(), JSON.stringify({ agentScope: "both", explicitModels: "registry" }));
		expect(resolve(true)).toEqual(DEFAULTS);
		expect(warnings).toEqual([]);
		writeFile(globalFile(), JSON.stringify({ agentScope: "both", explicitModels: "registry" }));
		expect(resolve(true)).toEqual({ ...DEFAULTS, agentScope: "both", explicitModels: { source: "registry" } });
	});
});
