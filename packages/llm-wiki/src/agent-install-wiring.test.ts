import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveBaseDir } from "./exec-bridge.js";
import { createLlmWiki } from "./index.js";

const agentSrcDir = join(resolveBaseDir(), "dist", "agents");
const hasBuiltAgents = existsSync(agentSrcDir) && readdirSync(agentSrcDir).some((f) => f.endsWith(".md"));

describe.skipIf(!hasBuiltAgents)("session_start agent-install handler agentDir wiring", () => {
	let isolatedAgentDir: string;
	let prevEnv: string | undefined;

	function captureSessionStart(): {
		pi: ExtensionAPI;
		getHandler: () => (() => Promise<void>) | undefined;
	} {
		let sessionStartHandler: (() => Promise<void>) | undefined;
		const pi = {
			registerTool: vi.fn(),
			sendMessage: vi.fn(),
			on: vi.fn((event: string, handler: () => Promise<void>) => {
				if (event === "session_start" && !sessionStartHandler) sessionStartHandler = handler;
			}),
		} as unknown as ExtensionAPI;
		return { pi, getHandler: () => sessionStartHandler };
	}

	function expectAgentsInstalledUnder(root: string): void {
		const installedDir = join(root, "agents");
		expect(existsSync(installedDir)).toBe(true);
		const installed = readdirSync(installedDir).filter((f) => f.endsWith(".md"));
		expect(installed.length).toBeGreaterThan(0);
	}

	beforeEach(() => {
		const root = join(tmpdir(), `llm-wiki-envwire-${process.pid}-${Math.random().toString(36).slice(2)}`);
		isolatedAgentDir = join(root, "isolated-agent-dir");
		mkdirSync(isolatedAgentDir, { recursive: true });
		prevEnv = process.env.PI_CODING_AGENT_DIR;
	});

	afterEach(() => {
		if (prevEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevEnv;
		const root = join(isolatedAgentDir, "..");
		if (existsSync(root)) rmSync(root, { recursive: true, force: true });
	});

	if (!hasBuiltAgents) {
		it.skip(`skipped: ${agentSrcDir} has no built agent .md files — run "pnpm run build" first`, () => {});
		return;
	}

	it("installs agents under the host-injected agentDir, overriding PI_CODING_AGENT_DIR", async () => {
		const injectedDir = join(isolatedAgentDir, "..", "injected-agent-dir");
		mkdirSync(injectedDir, { recursive: true });
		process.env.PI_CODING_AGENT_DIR = isolatedAgentDir;

		const { pi, getHandler } = captureSessionStart();
		createLlmWiki({ agentDir: injectedDir })(pi);
		expect(getHandler()).toBeDefined();
		await getHandler()?.();

		expectAgentsInstalledUnder(injectedDir);
		expect(
			existsSync(join(isolatedAgentDir, "agents")),
			"PI_CODING_AGENT_DIR points elsewhere on purpose: a regression that ignores the injected dir must fail here, not pass by coincidence",
		).toBe(false);
	});

	it("falls back to getAgentDir() (PI_CODING_AGENT_DIR) when no agentDir is injected", async () => {
		process.env.PI_CODING_AGENT_DIR = isolatedAgentDir;

		const { pi, getHandler } = captureSessionStart();
		createLlmWiki()(pi);
		expect(getHandler()).toBeDefined();
		await getHandler()?.();

		expectAgentsInstalledUnder(isolatedAgentDir);
	}, 60_000);
});
