import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
	type ChildSessionConfigScope,
	observeChildSessionSettings,
	parseExplicitModelChannel,
	resolveChildSessionConfig,
} from "../src/child-session-config.js";

const roots: string[] = [];

afterAll(() => {
	for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

const DEFAULTS = { executionProfiles: {}, stopGraceSeconds: 30, timeoutSeconds: 3300 };
const PRO = { pro: { candidates: [{ model: "worker", thinking: "medium" }] } };
const ULTRA = { ultra: { candidates: [{ model: "deep", provider: "p1", thinking: "high" }] } };

function makeScope(projectTrusted = true): ChildSessionConfigScope & { cwd: string } {
	const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pi-csc-layers-")));
	roots.push(root);
	const agentDir = path.join(root, "agent");
	const cwd = path.join(root, "project");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.mkdirSync(cwd, { recursive: true });
	return { agentDir, configDirName: ".pi", cwd, projectTrusted };
}

function globalFile(scope: ChildSessionConfigScope): string {
	return path.join(scope.agentDir, "extensions", "child-session", "config.json");
}

function workspaceFile(scope: ChildSessionConfigScope & { cwd: string }): string {
	return path.join(scope.cwd, scope.configDirName, "extensions", "child-session", "config.json");
}

function writeJson(file: string, json: unknown): void {
	writeRaw(file, JSON.stringify(json));
}

function writeRaw(file: string, text: string): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, text);
}

function resolveWithWarnings(scope: ChildSessionConfigScope) {
	const warnings: string[] = [];
	const config = resolveChildSessionConfig(scope, (message) => warnings.push(message));
	return { config, warnings };
}

describe("parseExplicitModelChannel", () => {
	it("accepts the registry shorthand", () => {
		expect(parseExplicitModelChannel("registry")).toEqual({ channel: { source: "registry" }, errors: [] });
	});

	it("accepts a list of { model, provider? } objects and drops nothing", () => {
		const result = parseExplicitModelChannel([{ model: "m1", provider: "p1" }, { model: "m2" }]);
		expect(result.errors).toEqual([]);
		expect(result.channel).toEqual({
			source: "list",
			models: [{ model: "m1", provider: "p1" }, { model: "m2" }],
		});
	});

	it("treats unset shapes as a valid off", () => {
		expect(parseExplicitModelChannel(undefined)).toEqual({ channel: undefined, errors: [] });
		expect(parseExplicitModelChannel(null)).toEqual({ channel: undefined, errors: [] });
		expect(parseExplicitModelChannel("")).toEqual({ channel: undefined, errors: [] });
	});

	it("rejects an unknown string, an empty array, and entries missing model — all-or-nothing", () => {
		expect(parseExplicitModelChannel("custom").errors.length).toBe(1);
		expect(parseExplicitModelChannel([]).channel).toBeUndefined();
		expect(parseExplicitModelChannel([{ provider: "p" }]).errors.join(" ")).toContain(".model");
		expect(parseExplicitModelChannel([{ model: "m", provider: 42 }]).channel).toBeUndefined();
		expect(parseExplicitModelChannel(7).errors.length).toBe(1);
	});
});

describe("resolveChildSessionConfig — layers", () => {
	it("gives the defaults without a warning when no file exists", () => {
		const { config, warnings } = resolveWithWarnings(makeScope());
		expect(config).toEqual(DEFAULTS);
		expect(warnings).toEqual([]);
	});

	it("takes every key from the global file when it is the only layer", () => {
		const scope = makeScope();
		writeJson(globalFile(scope), { profiles: PRO, timeoutSeconds: 1200, stopGraceSeconds: 5 });
		const { config, warnings } = resolveWithWarnings(scope);
		expect(config).toEqual({ executionProfiles: PRO, timeoutSeconds: 1200, stopGraceSeconds: 5 });
		expect(warnings).toEqual([]);
	});

	it("lets a trusted workspace replace each key it sets and keeps the global value of the others", () => {
		const scope = makeScope();
		writeJson(globalFile(scope), { profiles: PRO, timeoutSeconds: 1200, stopGraceSeconds: 5 });
		writeJson(workspaceFile(scope), { timeoutSeconds: 60 });
		expect(resolveWithWarnings(scope).config).toEqual({
			executionProfiles: PRO,
			timeoutSeconds: 60,
			stopGraceSeconds: 5,
		});
	});

	it("accepts every key from a trusted workspace without a warning", () => {
		const scope = makeScope();
		writeJson(globalFile(scope), { profiles: PRO, timeoutSeconds: 1200, stopGraceSeconds: 5 });
		writeJson(workspaceFile(scope), { profiles: ULTRA, timeoutSeconds: 60, stopGraceSeconds: 2 });
		const { config, warnings } = resolveWithWarnings(scope);
		expect(config).toEqual({ executionProfiles: ULTRA, timeoutSeconds: 60, stopGraceSeconds: 2 });
		expect(warnings).toEqual([]);
	});

	it("replaces the whole profiles value, not single effort levels", () => {
		const scope = makeScope();
		writeJson(globalFile(scope), { profiles: PRO });
		writeJson(workspaceFile(scope), { profiles: ULTRA });
		expect(resolveWithWarnings(scope).config.executionProfiles).toEqual(ULTRA);
	});

	it("reads a workspace file without a global one", () => {
		const scope = makeScope();
		writeJson(workspaceFile(scope), { timeoutSeconds: 90 });
		expect(resolveWithWarnings(scope).config).toEqual({ ...DEFAULTS, timeoutSeconds: 90 });
	});

	it.each([
		["untrusted", { projectTrusted: false }],
		["trust unknown", { projectTrusted: undefined }],
		["without a cwd", { cwd: undefined }],
	])("does not read the workspace file when %s", (_label, override) => {
		const scope = makeScope();
		writeJson(globalFile(scope), { timeoutSeconds: 1200 });
		writeJson(workspaceFile(scope), { profiles: ULTRA, timeoutSeconds: 60, stopGraceSeconds: 2 });
		const { config, warnings } = resolveWithWarnings({ ...scope, ...override });
		expect(config).toEqual({ ...DEFAULTS, timeoutSeconds: 1200 });
		expect(warnings).toEqual([]);
	});

	it("does not read a malformed workspace file when untrusted, so nothing is warned", () => {
		const scope = makeScope(false);
		writeRaw(workspaceFile(scope), "{ not json");
		expect(resolveWithWarnings(scope)).toEqual({ config: DEFAULTS, warnings: [] });
	});

	it("reads the workspace under the given config directory name", () => {
		const scope = { ...makeScope(), configDirName: ".alt" };
		writeJson(workspaceFile(scope), { timeoutSeconds: 45 });
		writeJson(path.join(scope.cwd, ".pi", "extensions", "child-session", "config.json"), { timeoutSeconds: 46 });
		expect(resolveWithWarnings(scope).config.timeoutSeconds).toBe(45);
	});
});

describe("resolveChildSessionConfig — invalid values and files", () => {
	it("warns for an invalid workspace value and keeps the global value of that key only", () => {
		const scope = makeScope();
		writeJson(globalFile(scope), { profiles: PRO, timeoutSeconds: 1200, stopGraceSeconds: 5 });
		writeJson(workspaceFile(scope), { profiles: { nope: {} }, timeoutSeconds: -1, stopGraceSeconds: 2 });
		const { config, warnings } = resolveWithWarnings(scope);
		expect(config).toEqual({ executionProfiles: PRO, timeoutSeconds: 1200, stopGraceSeconds: 2 });
		expect(warnings).toHaveLength(2);
		expect(warnings.join("\n")).toContain("profiles");
		expect(warnings.join("\n")).toContain("timeoutSeconds");
		expect(warnings.every((warning) => warning.includes(workspaceFile(scope)))).toBe(true);
	});

	it("falls back to the default when the global value is invalid and no workspace sets the key", () => {
		const scope = makeScope();
		writeJson(globalFile(scope), { timeoutSeconds: "600" });
		const { config, warnings } = resolveWithWarnings(scope);
		expect(config.timeoutSeconds).toBe(3300);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain(globalFile(scope));
	});

	it("warns for a malformed workspace file and keeps every global value", () => {
		const scope = makeScope();
		writeJson(globalFile(scope), { profiles: PRO, timeoutSeconds: 1200, stopGraceSeconds: 5 });
		writeRaw(workspaceFile(scope), "{ not json");
		const { config, warnings } = resolveWithWarnings(scope);
		expect(config).toEqual({ executionProfiles: PRO, timeoutSeconds: 1200, stopGraceSeconds: 5 });
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain(workspaceFile(scope));
	});

	it("warns for a malformed global file and still applies the workspace", () => {
		const scope = makeScope();
		writeRaw(globalFile(scope), "{ not json");
		writeJson(workspaceFile(scope), { timeoutSeconds: 60 });
		const { config, warnings } = resolveWithWarnings(scope);
		expect(config).toEqual({ ...DEFAULTS, timeoutSeconds: 60 });
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain(globalFile(scope));
	});

	it.each([
		["an array", "[1, 2]"],
		["null", "null"],
		["a number", "7"],
	])("treats %s at the top level as a malformed file", (_label, text) => {
		const scope = makeScope();
		writeJson(globalFile(scope), { timeoutSeconds: 1200 });
		writeRaw(workspaceFile(scope), text);
		const { config, warnings } = resolveWithWarnings(scope);
		expect(config.timeoutSeconds).toBe(1200);
		expect(warnings).toHaveLength(1);
	});

	it("warns for a file that cannot be read and skips that layer", () => {
		const scope = makeScope();
		writeJson(globalFile(scope), { timeoutSeconds: 1200 });
		fs.mkdirSync(workspaceFile(scope), { recursive: true });
		const { config, warnings } = resolveWithWarnings(scope);
		expect(config.timeoutSeconds).toBe(1200);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain(workspaceFile(scope));
	});
});

describe("resolveChildSessionConfig — keys of other packages", () => {
	it("ignores agentScope and explicitModels in either layer without a warning", () => {
		const scope = makeScope();
		writeJson(globalFile(scope), { agentScope: "both", explicitModels: "registry", timeoutSeconds: 1200 });
		writeJson(workspaceFile(scope), { agentScope: "project", explicitModels: [{ model: "m1" }] });
		const { config, warnings } = resolveWithWarnings(scope);
		expect(config).toEqual({ ...DEFAULTS, timeoutSeconds: 1200 });
		expect(Object.keys(config).sort()).toEqual(["executionProfiles", "stopGraceSeconds", "timeoutSeconds"]);
		expect(warnings).toEqual([]);
	});

	it("ignores invalid agentScope and explicitModels values without a warning", () => {
		const scope = makeScope();
		writeJson(globalFile(scope), { agentScope: "everywhere", explicitModels: "everything" });
		expect(resolveWithWarnings(scope)).toEqual({ config: DEFAULTS, warnings: [] });
	});
});

describe("resolveChildSessionConfig — timeoutSeconds", () => {
	it("reads a positive finite value, whole or fractional", () => {
		const scope = makeScope();
		writeJson(globalFile(scope), { timeoutSeconds: 1200 });
		expect(resolveWithWarnings(scope).config.timeoutSeconds).toBe(1200);
		writeJson(globalFile(scope), { timeoutSeconds: 0.5 });
		expect(resolveWithWarnings(scope).config.timeoutSeconds).toBe(0.5);
	});

	it("changes with the setting rather than staying at the default", () => {
		const scope = makeScope();
		writeJson(globalFile(scope), { timeoutSeconds: 60 });
		const shorter = resolveWithWarnings(scope).config.timeoutSeconds;
		writeJson(globalFile(scope), { timeoutSeconds: 7200 });
		const longer = resolveWithWarnings(scope).config.timeoutSeconds;
		expect([shorter, longer]).toEqual([60, 7200]);
	});

	it.each([0, -1, null, "600", 2147484, true])("warns for invalid timeout %s and keeps the other keys", (value) => {
		const scope = makeScope();
		writeJson(globalFile(scope), { timeoutSeconds: value, stopGraceSeconds: 5 });
		const { config, warnings } = resolveWithWarnings(scope);
		expect(config).toMatchObject({ timeoutSeconds: 3300, stopGraceSeconds: 5 });
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("timeoutSeconds");
	});
});

describe("resolveChildSessionConfig — stopGraceSeconds", () => {
	it("accepts a positive finite value independently of the other keys", () => {
		const scope = makeScope();
		writeJson(globalFile(scope), { stopGraceSeconds: 0.5, timeoutSeconds: 1200 });
		expect(resolveWithWarnings(scope).config).toMatchObject({ stopGraceSeconds: 0.5, timeoutSeconds: 1200 });
	});

	it.each([0, -1, null, "4", 2147484])("warns for invalid grace %s without discarding other keys", (value) => {
		const scope = makeScope();
		writeJson(globalFile(scope), { stopGraceSeconds: value, timeoutSeconds: 1200 });
		const { config, warnings } = resolveWithWarnings(scope);
		expect(config).toMatchObject({ stopGraceSeconds: 30, timeoutSeconds: 1200 });
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("stopGraceSeconds");
	});
});

describe("observeChildSessionSettings", () => {
	it("reports absent when no file exists", () => {
		const observed = observeChildSessionSettings(makeScope());
		expect(observed.configurationState).toBe("absent");
		expect(observed.settings.pro).toEqual({ state: "absent" });
	});

	it("reports the effective profiles of the layers and leaves the other levels unset", () => {
		const scope = makeScope();
		writeJson(globalFile(scope), { profiles: PRO });
		writeJson(workspaceFile(scope), { profiles: ULTRA });
		const observed = observeChildSessionSettings(scope);
		expect(observed.configurationState).toBe("configured");
		expect(observed.settings).toEqual({
			basic: { state: "unset" },
			pro: { state: "unset" },
			ultra: { state: "configured", candidates: ULTRA.ultra },
		});
	});

	it("does not read the workspace file of an untrusted project", () => {
		const scope = makeScope(false);
		writeJson(globalFile(scope), { profiles: PRO });
		writeRaw(workspaceFile(scope), "{ not json");
		const observed = observeChildSessionSettings(scope);
		expect(observed.configurationState).toBe("configured");
		expect(observed.settings.pro).toEqual({ state: "configured", candidates: PRO.pro });
	});

	it("reports invalid for invalid workspace profiles while the global profiles stay in effect", () => {
		const scope = makeScope();
		writeJson(globalFile(scope), { profiles: PRO });
		writeJson(workspaceFile(scope), { profiles: { nope: {} } });
		const observed = observeChildSessionSettings(scope);
		expect(observed.configurationState).toBe("invalid");
		expect(observed.settings.pro).toEqual({ state: "configured", candidates: PRO.pro });
	});

	it("reports invalid for a malformed file, and that state for the levels without profiles", () => {
		const scope = makeScope();
		writeRaw(globalFile(scope), "{ not json");
		const observed = observeChildSessionSettings(scope);
		expect(observed.configurationState).toBe("invalid");
		expect(observed.settings.basic).toEqual({ state: "invalid" });
	});

	it("reports unobservable for a file that cannot be read", () => {
		const scope = makeScope();
		fs.mkdirSync(globalFile(scope), { recursive: true });
		const observed = observeChildSessionSettings(scope);
		expect(observed.configurationState).toBe("unobservable");
		expect(observed.settings.ultra).toEqual({ state: "unobservable" });
	});

	it("puts invalid above unobservable when the layers differ", () => {
		const scope = makeScope();
		fs.mkdirSync(globalFile(scope), { recursive: true });
		writeRaw(workspaceFile(scope), "{ not json");
		expect(observeChildSessionSettings(scope).configurationState).toBe("invalid");
	});

	it("reports configured without profiles as absent levels", () => {
		const scope = makeScope();
		writeJson(globalFile(scope), { timeoutSeconds: 60 });
		const observed = observeChildSessionSettings(scope);
		expect(observed.configurationState).toBe("configured");
		expect(observed.settings.pro).toEqual({ state: "absent" });
	});

	it("returns no explicit model channel even when the file holds one", () => {
		const scope = makeScope();
		writeJson(globalFile(scope), { explicitModels: "registry", agentScope: "both" });
		const observed = observeChildSessionSettings(scope);
		expect(Object.keys(observed).sort()).toEqual(["configurationState", "settings"]);
		expect(observed.configurationState).toBe("configured");
	});
});
