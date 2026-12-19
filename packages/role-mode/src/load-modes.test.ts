import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoleModeExtension, loadAndMergeModes } from "./index.js";

let root: string;
let agentDir: string;
let cwd: string;
let savedAgentDir: string | undefined;

const CUSTOM_MODE_YAML = "modes:\n  mycustom:\n    body: CUSTOM_BODY_FROM_PROJECT\n";
const GLOBAL_MODE_YAML =
	"modes:\n  mycustom:\n    body: CUSTOM_BODY_FROM_GLOBAL\n  globalonly:\n    body: GLOBAL_ONLY_BODY\n";

function writeFile(filePath: string, body: string): void {
	mkdirSync(join(filePath, ".."), { recursive: true });
	writeFileSync(filePath, body, "utf-8");
}

function globalPath(): string {
	return join(agentDir, "extensions", "role-mode", "modes.yaml");
}

function projectPath(configDirName = ".pi"): string {
	return join(cwd, configDirName, "extensions", "role-mode", "modes.yaml");
}

function load(projectTrusted: boolean, configDirName = ".pi") {
	return loadAndMergeModes({ cwd, agentDir, configDirName, projectTrusted });
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "role-mode-load-"));
	agentDir = join(root, "agent");
	cwd = join(root, "work");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
});

afterEach(() => {
	if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
	rmSync(root, { recursive: true, force: true });
});

describe("loadAndMergeModes layers", () => {
	it("returns the bundled defaults without a warning when no override file exists", () => {
		const { config, warnings } = load(true);
		expect(config.modes?.execute?.body).toBeTruthy();
		expect(config.modes?.mycustom).toBeUndefined();
		expect(warnings).toEqual([]);
	});

	it("reads the global file whatever the trust state", () => {
		writeFile(globalPath(), GLOBAL_MODE_YAML);
		expect(load(false).config.modes?.globalonly?.body).toBe("GLOBAL_ONLY_BODY");
		expect(load(true).config.modes?.globalonly?.body).toBe("GLOBAL_ONLY_BODY");
	});

	it("lets the project-local file of a trusted project override the global entry", () => {
		writeFile(globalPath(), GLOBAL_MODE_YAML);
		writeFile(projectPath(), CUSTOM_MODE_YAML);
		const { config, warnings } = load(true);
		expect(config.modes?.mycustom?.body).toBe("CUSTOM_BODY_FROM_PROJECT");
		expect(config.modes?.globalonly?.body).toBe("GLOBAL_ONLY_BODY");
		expect(warnings).toEqual([]);
	});

	it("does not read the project-local file of an untrusted project and says so", () => {
		writeFile(globalPath(), GLOBAL_MODE_YAML);
		writeFile(projectPath(), CUSTOM_MODE_YAML);
		const { config, warnings } = load(false);
		expect(config.modes?.mycustom?.body).toBe("CUSTOM_BODY_FROM_GLOBAL");
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("not trusted");
		expect(warnings[0]).toContain(projectPath());
	});

	it("does not parse the project-local file of an untrusted project", () => {
		writeFile(projectPath(), "modes: [unclosed");
		const { warnings } = load(false);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("not trusted");
		expect(warnings[0]).not.toContain("failed to parse");
	});

	it("gives no warning for an untrusted project that has no project-local file", () => {
		writeFile(globalPath(), GLOBAL_MODE_YAML);
		expect(load(false).warnings).toEqual([]);
	});

	it("looks for the project-local file under the given config directory name", () => {
		writeFile(projectPath(".custom-pi"), CUSTOM_MODE_YAML);
		expect(load(true, ".custom-pi").config.modes?.mycustom?.body).toBe("CUSTOM_BODY_FROM_PROJECT");
		expect(load(true).config.modes?.mycustom).toBeUndefined();
	});

	it("warns and skips a trusted project-local file that is not valid YAML", () => {
		writeFile(globalPath(), GLOBAL_MODE_YAML);
		writeFile(projectPath(), "modes: [unclosed");
		const { config, warnings } = load(true);
		expect(config.modes?.mycustom?.body).toBe("CUSTOM_BODY_FROM_GLOBAL");
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("failed to parse project-local YAML");
	});
});

describe("createRoleModeExtension trust handling", () => {
	type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;

	function start(trusted: boolean) {
		const handlers = new Map<string, Handler>();
		const pi = {
			on: vi.fn((event: string, handler: Handler) => {
				handlers.set(event, handler);
			}),
			sendMessage: vi.fn(),
		} as unknown as ExtensionAPI;
		createRoleModeExtension()(pi);
		const notify = vi.fn();
		const ctx = {
			cwd,
			hasUI: true,
			ui: { notify },
			isProjectTrusted: () => trusted,
			sessionManager: { getSessionId: () => `sid-${trusted}` },
		};
		return { handlers, ctx, notify };
	}

	async function injectedFor(trusted: boolean, text: string) {
		const { handlers, ctx, notify } = start(trusted);
		await handlers.get("session_start")?.({ type: "session_start" }, ctx);
		await handlers.get("input")?.({ type: "input", text }, ctx);
		const result = (await handlers.get("before_agent_start")?.({ systemPrompt: "BASE" }, ctx)) as
			| { systemPrompt: string }
			| undefined;
		return { systemPrompt: result?.systemPrompt, notify };
	}

	it("injects a mode defined in the project-local file of a trusted project", async () => {
		writeFile(projectPath(), CUSTOM_MODE_YAML);
		const { systemPrompt, notify } = await injectedFor(true, "mode:mycustom go");
		expect(systemPrompt).toContain("mode: mycustom");
		expect(systemPrompt).toContain("CUSTOM_BODY_FROM_PROJECT");
		expect(notify).not.toHaveBeenCalled();
	});

	it("injects nothing for that mode in an untrusted project and warns", async () => {
		writeFile(projectPath(), CUSTOM_MODE_YAML);
		const { systemPrompt, notify } = await injectedFor(false, "mode:mycustom go");
		expect(systemPrompt).toBeUndefined();
		expect(notify).toHaveBeenCalledTimes(1);
		expect(notify.mock.calls[0]![0]).toContain("not trusted");
		expect(notify.mock.calls[0]![1]).toBe("warning");
	});
});
