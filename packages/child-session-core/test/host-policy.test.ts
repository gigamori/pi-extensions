import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SettingsManager, type SettingsScope, type SettingsStorage } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildCliChildExtensionCatalog } from "../src/catalog-cli.js";
import { applyToolClamp, isToolDeclaredChild } from "../src/clamp.js";
import {
	type ChildSettingsContext,
	createChildSettingsManager,
	getChildHostPolicy,
	setChildHostPolicy,
} from "../src/host-policy.js";
import { getChildServices } from "../src/services.js";

const POLICY_KEY = Symbol.for("@gigamori/pi-child-session-core:host-policy");
const TOOLS = [{ name: "read" }, { name: "bash" }, { name: "powershell" }, { name: "subagent" }];

function fakeSession(tools = TOOLS, active: string[] = ["read", "bash", "powershell"]) {
	const calls: string[][] = [];
	const sessionManager = {};
	const session = {
		getAllTools: () => tools,
		getActiveToolNames: () => [...active],
		setActiveToolsByName: (names: string[]) => {
			calls.push(names);
		},
		sessionManager,
	};
	return { session, calls, sessionManager };
}

class CopyOnWriteStorage implements SettingsStorage {
	private readonly written = new Map<SettingsScope, string>();
	constructor(private readonly paths: Record<SettingsScope, string>) {}
	withLock(scope: SettingsScope, fn: (current: string | undefined) => string | undefined): void {
		const path = this.paths[scope];
		const current = this.written.get(scope) ?? (existsSync(path) ? readFileSync(path, "utf-8") : undefined);
		const next = fn(current);
		if (next !== undefined) this.written.set(scope, next);
	}
}

let root: string;
let agentDir: string;
let cwd: string;
let savedAgentDir: string | undefined;
let savedOffline: string | undefined;

function restoreEnv(name: string, value: string | undefined): void {
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "pi-host-policy-")));
	agentDir = join(root, "agent");
	cwd = join(root, "work");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	savedOffline = process.env.PI_OFFLINE;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_OFFLINE = "1";
	setChildHostPolicy(undefined);
});

afterEach(() => {
	setChildHostPolicy(undefined);
	restoreEnv("PI_CODING_AGENT_DIR", savedAgentDir);
	restoreEnv("PI_OFFLINE", savedOffline);
	rmSync(root, { recursive: true, force: true });
});

describe("setChildHostPolicy", () => {
	it("is unset until a host sets it, and clears again with undefined", () => {
		expect(getChildHostPolicy()).toBeUndefined();
		setChildHostPolicy({ excludedTools: ["powershell"] });
		expect(getChildHostPolicy()?.excludedTools).toEqual(["powershell"]);
		setChildHostPolicy(undefined);
		expect(getChildHostPolicy()).toBeUndefined();
	});

	it("keeps its own copy of the list, so a later change to the caller's array does not reach it", () => {
		const list = ["powershell"];
		setChildHostPolicy({ excludedTools: list });
		list.push("bash");
		expect(getChildHostPolicy()?.excludedTools).toEqual(["powershell"]);
	});

	it("lives under a Symbol.for key, so another copy of the module in the process reads the same policy", () => {
		setChildHostPolicy({ excludedTools: ["powershell"] });
		const stored = (globalThis as Record<symbol, { excludedTools?: string[] }>)[POLICY_KEY];
		expect(stored?.excludedTools).toEqual(["powershell"]);
		(globalThis as Record<symbol, unknown>)[POLICY_KEY] = { excludedTools: ["bash"] };
		const { session, calls } = fakeSession();
		applyToolClamp(session, { inheritAll: true });
		expect(calls[0], "a policy written by another copy is the one applied").not.toContain("bash");
		expect(calls[0]).toContain("powershell");
	});
});

describe("applyToolClamp with excluded tools", () => {
	beforeEach(() => setChildHostPolicy({ excludedTools: ["powershell"] }));

	it("removes the tool from an inherit-all child", () => {
		const f = fakeSession();
		const resolved = applyToolClamp(f.session, { inheritAll: true });
		expect(resolved).toEqual(["read", "bash", "subagent"]);
		expect(f.calls).toEqual([["read", "bash", "subagent"]]);
	});

	it("removes it even when the child's own allowlist names it", () => {
		const f = fakeSession();
		expect(applyToolClamp(f.session, { allowedTools: ["read", "powershell"], inheritAll: true })).toEqual(["read"]);
	});

	it("removes it even when the consumer puts it in alwaysAllow", () => {
		const f = fakeSession();
		expect(applyToolClamp(f.session, { allowedTools: [], alwaysAllow: ["powershell", "subagent"] })).toEqual([
			"subagent",
		]);
	});

	it("does not warn when the host has no such tool, and does not call the exclusion a declaration", () => {
		const f = fakeSession([{ name: "read" }], ["read"]);
		const warn = vi.fn();
		const resolved = applyToolClamp(f.session, { inheritAll: true, warn });
		expect(resolved).toEqual(["read"]);
		expect(warn).not.toHaveBeenCalled();
		expect(isToolDeclaredChild(f.sessionManager), "only a child's own allowlist or denylist is a declaration").toBe(
			false,
		);
	});

	it("takes the tool off a child that was built with it active when nothing else is clamped", () => {
		const f = fakeSession();
		expect(applyToolClamp(f.session, {})).toEqual(["read", "bash"]);
		expect(f.calls).toEqual([["read", "bash"]]);
	});

	it("leaves a child alone when the excluded tool is not active and nothing else is clamped", () => {
		const f = fakeSession(TOOLS, ["read", "bash"]);
		expect(applyToolClamp(f.session, {})).toBeUndefined();
		expect(f.calls).toEqual([]);
	});

	it("is a no-op without a policy: the same call keeps the tool (control)", () => {
		setChildHostPolicy(undefined);
		const f = fakeSession();
		expect(applyToolClamp(f.session, { inheritAll: true })).toEqual(["read", "bash", "powershell", "subagent"]);
	});
});

describe("child services with a host settings factory", () => {
	function copyOnWriteFactory(seen: ChildSettingsContext[]) {
		return (context: ChildSettingsContext): SettingsManager => {
			seen.push(context);
			const storage = new CopyOnWriteStorage({
				global: join(context.agentDir, "settings.json"),
				project: join(context.cwd, ".pi", "settings.json"),
			});
			return SettingsManager.fromStorage(
				storage,
				context.projectTrusted === undefined ? {} : { projectTrusted: context.projectTrusted },
			);
		};
	}

	it("uses the manager the factory builds, with the cwd, agent dir and trust of the launch", async () => {
		const seen: ChildSettingsContext[] = [];
		setChildHostPolicy({ createSettingsManager: copyOnWriteFactory(seen) });
		const services = await getChildServices(new Map(), { cwd, systemPrompt: "child", projectTrusted: false });
		expect(seen).toEqual([{ cwd, agentDir, projectTrusted: false }]);
		expect(services.settingsManager).toBeDefined();
	});

	it("builds one when the launch does not know the trust (the file-backed default is not used)", async () => {
		const seen: ChildSettingsContext[] = [];
		setChildHostPolicy({ createSettingsManager: copyOnWriteFactory(seen) });
		await getChildServices(new Map(), { cwd, systemPrompt: "child" });
		expect(seen).toEqual([{ cwd, agentDir }]);
	});

	it("keeps a settings write of the child out of the owner's settings.json, and reads the owner's file", async () => {
		const settingsFile = join(agentDir, "settings.json");
		writeFileSync(settingsFile, JSON.stringify({ defaultProvider: "owner-provider" }), "utf-8");
		const before = readFileSync(settingsFile, "utf-8");
		setChildHostPolicy({ createSettingsManager: copyOnWriteFactory([]) });
		const services = await getChildServices(new Map(), { cwd, systemPrompt: "child", projectTrusted: true });
		expect(services.settingsManager.getDefaultProvider(), "the owner's value is read through").toBe("owner-provider");
		services.settingsManager.setDefaultModelAndProvider("child-provider", "child-model");
		await services.settingsManager.flush();
		expect(services.settingsManager.getDefaultProvider()).toBe("child-provider");
		expect(readFileSync(settingsFile, "utf-8")).toBe(before);
	});

	it("writes the owner's settings.json for the same child write without a policy (control)", async () => {
		const settingsFile = join(agentDir, "settings.json");
		writeFileSync(settingsFile, JSON.stringify({ defaultProvider: "owner-provider" }), "utf-8");
		const services = await getChildServices(new Map(), { cwd, systemPrompt: "child", projectTrusted: true });
		services.settingsManager.setDefaultModelAndProvider("child-provider", "child-model");
		await services.settingsManager.flush();
		expect(JSON.parse(readFileSync(settingsFile, "utf-8")).defaultProvider).toBe("child-provider");
	});

	it("is used for the CLI extension catalog read too", async () => {
		const seen: ChildSettingsContext[] = [];
		setChildHostPolicy({ createSettingsManager: copyOnWriteFactory(seen) });
		await buildCliChildExtensionCatalog({ cwd, projectTrusted: true });
		expect(seen).toEqual([{ cwd, agentDir, projectTrusted: true }]);
	});

	it("createChildSettingsManager falls back to the file-backed default without a policy", () => {
		const manager = createChildSettingsManager(cwd, agentDir, { projectTrusted: true });
		expect(manager.getDefaultProvider()).toBeUndefined();
		expect(existsSync(join(agentDir, "settings.json")), "reading creates no file").toBe(false);
	});
});
