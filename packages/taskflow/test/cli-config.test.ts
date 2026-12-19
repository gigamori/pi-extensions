import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const captured = vi.hoisted(() => ({ handlers: [] as any[], agentTools: [] as any[] }));

vi.mock("../src/handlers.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/handlers.js")>();
	return {
		...actual,
		registerHandlers: (pi: any, config: any) => {
			captured.handlers.push(config);
			actual.registerHandlers(pi, config);
		},
	};
});

vi.mock("../src/agent-tool.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/agent-tool.js")>();
	return {
		...actual,
		registerAgentTool: (_pi: unknown, config: unknown) => {
			captured.agentTools.push(config);
		},
	};
});

await import("../src/index.js");
await import("../src/child.js");

const SHARED_VARS = [
	"TASKFLOW_GUIDELINES_REMINDER",
	"TASKFLOW_SWEEP_MAX",
	"TASKFLOW_CONTEXT_DONE_ROWS_MAX",
	"TASKFLOW_NOTES_PUSH",
	"TASKFLOW_QMD_TIMEOUT",
	"TASKFLOW_QMD_BIN",
	"TASKFLOW_LOCK_TIMEOUT",
	"TASKFLOW_LOCK_STALE",
	"TASKFLOW_PROJECT_ROOTS",
];
const ORIGINAL_ENV_KEY = Symbol.for("@gigamori/pi-taskflow:original-env");

let root: string;
let agentDir: string;
let cwd: string;
let savedEnv: Record<string, string | undefined>;

function forgetOriginalEnv(): void {
	delete (globalThis as Record<symbol, unknown>)[ORIGINAL_ENV_KEY];
}

beforeEach(() => {
	root = realpathSync.native(mkdtempSync(join(tmpdir(), "pi-taskflow-cli-config-")));
	agentDir = join(root, "agent");
	cwd = join(root, "project");
	mkdirSync(cwd, { recursive: true });
	savedEnv = Object.fromEntries(SHARED_VARS.map((name) => [name, process.env[name]]));
	for (const name of SHARED_VARS) delete process.env[name];
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	forgetOriginalEnv();
	captured.handlers.length = 0;
	captured.agentTools.length = 0;
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	for (const name of SHARED_VARS) {
		if (savedEnv[name] === undefined) delete process.env[name];
		else process.env[name] = savedEnv[name];
	}
	forgetOriginalEnv();
	rmSync(root, { recursive: true, force: true });
});

function writeFile(file: string, content: unknown): void {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, JSON.stringify(content));
}

function writeGlobal(content: unknown): void {
	writeFile(join(agentDir, "extensions", "taskflow", "config.json"), content);
}

function writeWorkspace(content: unknown): void {
	writeFile(join(cwd, ".pi", "extensions", "taskflow", "config.json"), content);
}

function fakePi() {
	const handlers: [string, (event: unknown, ctx: unknown) => unknown][] = [];
	return {
		pi: {
			on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.push([event, handler]),
			registerTool: () => {},
			sendMessage: () => {},
		} as any,
		sessionStartHandlers: () => handlers.filter(([event]) => event === "session_start").map(([, handler]) => handler),
	};
}

function ctxOf(projectTrusted: boolean) {
	return { cwd, isProjectTrusted: () => projectTrusted };
}

async function sessionStart(handlers: ((event: unknown, ctx: unknown) => unknown)[], projectTrusted: boolean) {
	for (const handler of handlers) {
		await handler({ type: "session_start", reason: "startup" }, ctxOf(projectTrusted));
	}
}

async function loadDefaultEntry() {
	const { default: taskflowExtension } = await import("../src/index.js");
	const fake = fakePi();
	taskflowExtension(fake.pi);
	return fake;
}

describe("default entry: shared variables in process.env", () => {
	it("writes the global layer's values when loaded", async () => {
		writeGlobal({ reminderMode: "manifest", sweepMax: 7, projectRoots: "/a/_projects;/b/_projects" });
		await loadDefaultEntry();
		expect(process.env.TASKFLOW_GUIDELINES_REMINDER).toBe("manifest");
		expect(process.env.TASKFLOW_SWEEP_MAX).toBe("7");
		expect(process.env.TASKFLOW_PROJECT_ROOTS).toBe("/a/_projects;/b/_projects");
		expect(process.env.TASKFLOW_NOTES_PUSH).toBeUndefined();
	});

	it("uses the config value over the value the process started with, and keeps that value when the config has none", async () => {
		process.env.TASKFLOW_GUIDELINES_REMINDER = "full";
		process.env.TASKFLOW_NOTES_PUSH = "off";
		writeGlobal({ reminderMode: "manifest" });
		const { sessionStartHandlers } = await loadDefaultEntry();
		expect(process.env.TASKFLOW_GUIDELINES_REMINDER).toBe("manifest");
		expect(process.env.TASKFLOW_NOTES_PUSH).toBe("off");
		await sessionStart(sessionStartHandlers(), true);
		expect(process.env.TASKFLOW_GUIDELINES_REMINDER).toBe("manifest");
		expect(process.env.TASKFLOW_NOTES_PUSH).toBe("off");
	});

	it("reads the workspace layer at session_start only for a trusted project", async () => {
		process.env.TASKFLOW_GUIDELINES_REMINDER = "full";
		process.env.TASKFLOW_CONTEXT_DONE_ROWS_MAX = "3";
		writeWorkspace({ reminderMode: "manifest", contextDoneRowsMax: 1 });
		const { sessionStartHandlers } = await loadDefaultEntry();
		expect(process.env.TASKFLOW_CONTEXT_DONE_ROWS_MAX).toBe("3");
		await sessionStart(sessionStartHandlers(), false);
		expect(process.env.TASKFLOW_GUIDELINES_REMINDER).toBe("full");
		expect(process.env.TASKFLOW_CONTEXT_DONE_ROWS_MAX).toBe("3");
		await sessionStart(sessionStartHandlers(), true);
		expect(process.env.TASKFLOW_GUIDELINES_REMINDER).toBe("manifest");
		expect(process.env.TASKFLOW_CONTEXT_DONE_ROWS_MAX).toBe("1");
	});

	it("writes the variables in the first session_start handler, before the extension's own handlers run", async () => {
		writeWorkspace({ contextDoneRowsMax: 1 });
		const { sessionStartHandlers } = await loadDefaultEntry();
		const handlers = sessionStartHandlers();
		expect(handlers.length).toBeGreaterThan(1);
		await handlers[0]({ type: "session_start", reason: "startup" }, ctxOf(true));
		expect(process.env.TASKFLOW_CONTEXT_DONE_ROWS_MAX).toBe("1");
	});

	it("restores the started value when a key leaves the config, and deletes a variable the process did not start with", async () => {
		process.env.TASKFLOW_QMD_TIMEOUT = "6";
		writeGlobal({ qmdTimeout: 3, qmdBin: "/opt/qmd/bin/qmd" });
		const { sessionStartHandlers } = await loadDefaultEntry();
		expect(process.env.TASKFLOW_QMD_TIMEOUT).toBe("3");
		expect(process.env.TASKFLOW_QMD_BIN).toBe("/opt/qmd/bin/qmd");
		writeGlobal({});
		await sessionStart(sessionStartHandlers(), true);
		expect(process.env.TASKFLOW_QMD_TIMEOUT).toBe("6");
		expect("TASKFLOW_QMD_BIN" in process.env).toBe(false);
	});

	it("does not take a value it wrote for a started value after the module is evaluated again", async () => {
		process.env.TASKFLOW_LOCK_STALE = "10";
		writeGlobal({ sweepMax: 7, lockStale: 20 });
		await loadDefaultEntry();
		expect(process.env.TASKFLOW_SWEEP_MAX).toBe("7");
		expect(process.env.TASKFLOW_LOCK_STALE).toBe("20");
		writeGlobal({});
		vi.resetModules();
		await loadDefaultEntry();
		expect("TASKFLOW_SWEEP_MAX" in process.env).toBe(false);
		expect(process.env.TASKFLOW_LOCK_STALE).toBe("10");
	});

	it("warns about config problems at session_start and not when loaded", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		writeGlobal({ contextDoneRowsMax: "many" });
		const { sessionStartHandlers } = await loadDefaultEntry();
		expect(warn).not.toHaveBeenCalled();
		await sessionStart(sessionStartHandlers().slice(0, 1), true);
		expect(warn).toHaveBeenCalledTimes(1);
		expect(String(warn.mock.calls[0]?.[0])).toMatch(/^\[taskflow\] invalid contextDoneRowsMax in /);
	});
});

describe("default entry: options from the config", () => {
	it("hands the extension the timeouts and the router pair held at the last read", async () => {
		writeGlobal({ hookTimeoutMs: 1000, agentToolTimeoutMs: 2000, routerProvider: "prov", routerModel: "model-x" });
		const { sessionStartHandlers } = await loadDefaultEntry();
		const [handlersConfig] = captured.handlers;
		const [agentToolConfig] = captured.agentTools;
		expect(handlersConfig.hookTimeoutMs()).toBe(1000);
		expect(agentToolConfig.agentToolTimeoutMs()).toBe(2000);
		expect(agentToolConfig.agentModel("taskflow:project-router")).toEqual({ provider: "prov", model: "model-x" });
		expect(agentToolConfig.agentModel("taskflow:progress-router")).toEqual({ provider: "prov", model: "model-x" });
		expect(agentToolConfig.agentModel("taskflow:progress-capture")).toBeUndefined();

		writeWorkspace({ hookTimeoutMs: 500, routerProvider: "other", routerModel: "model-y" });
		await sessionStart(sessionStartHandlers(), true);
		expect(handlersConfig.hookTimeoutMs()).toBe(500);
		expect(agentToolConfig.agentToolTimeoutMs()).toBe(2000);
		expect(agentToolConfig.agentModel("taskflow:project-router")).toEqual({ provider: "other", model: "model-y" });

		writeGlobal({});
		writeWorkspace({});
		await sessionStart(sessionStartHandlers(), true);
		expect(handlersConfig.hookTimeoutMs()).toBeUndefined();
		expect(agentToolConfig.agentToolTimeoutMs()).toBeUndefined();
		expect(agentToolConfig.agentModel("taskflow:project-router")).toBeUndefined();
	});

	it("gives the child-ledger self-instance the same timeout getters", async () => {
		writeGlobal({ hookTimeoutMs: 1000 });
		const { sessionStartHandlers } = await loadDefaultEntry();
		const [factory] = captured.agentTools[0].childExtensionFactories as ((pi: unknown) => void)[];
		await factory(fakePi().pi);
		const childConfig = captured.handlers[1];
		expect(childConfig.mode).toBe("child-ledger");
		expect(childConfig.hookTimeoutMs()).toBe(1000);
		writeGlobal({ hookTimeoutMs: 1500 });
		await sessionStart(sessionStartHandlers(), true);
		expect(childConfig.hookTimeoutMs()).toBe(1500);
	});

	it("ignores the old timeout variables in the process environment and warns nothing about them", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		vi.stubEnv("TASKFLOW_CC_HOOK_TIMEOUT_MS", "1234");
		vi.stubEnv("TASKFLOW_AGENT_TOOL_TIMEOUT_MS", "5678");
		const { sessionStartHandlers } = await loadDefaultEntry();
		await sessionStart(sessionStartHandlers(), true);
		expect(captured.handlers[0].hookTimeoutMs()).toBeUndefined();
		expect(captured.agentTools[0].agentToolTimeoutMs()).toBeUndefined();
		expect(warn).not.toHaveBeenCalled();
	});
});

describe("child entry", () => {
	it("reads hookTimeoutMs from the same layers and writes no shared variable", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		writeGlobal({ hookTimeoutMs: 1000, reminderMode: "manifest", sweepMax: 7 });
		writeWorkspace({ hookTimeoutMs: 500, contextDoneRowsMax: 1 });
		const { default: taskflowChildExtension } = await import("../src/child.js");
		const fake = fakePi();
		taskflowChildExtension(fake.pi);
		const [childConfig] = captured.handlers;
		expect(childConfig.mode).toBe("child-ledger");
		expect(childConfig.hookTimeoutMs()).toBe(1000);
		await sessionStart(fake.sessionStartHandlers(), true);
		expect(childConfig.hookTimeoutMs()).toBe(500);
		await sessionStart(fake.sessionStartHandlers(), false);
		expect(childConfig.hookTimeoutMs()).toBe(1000);
		for (const name of SHARED_VARS) expect(process.env[name], name).toBeUndefined();
		expect(warn).not.toHaveBeenCalled();
	});
});
