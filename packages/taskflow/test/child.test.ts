import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import taskflowChildExtension from "../src/child.js";

function fakePi() {
	const registered = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const tools = new Map<string, { name: string }>();
	return {
		pi: {
			on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => registered.set(event, handler),
			registerTool: (tool: { name: string }) => tools.set(tool.name, tool),
			sendMessage: () => {},
		} as unknown as ExtensionAPI,
		registered,
		tools,
	};
}

let root: string;

beforeEach(() => {
	root = realpathSync.native(mkdtempSync(join(tmpdir(), "pi-taskflow-child-")));
	vi.stubEnv("PI_CODING_AGENT_DIR", join(root, "agent"));
});

afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});

describe("child entry", () => {
	it("registers only the child-ledger handlers and no tool when called once with the api", () => {
		const { pi, registered, tools } = fakePi();
		taskflowChildExtension(pi);
		expect([...registered.keys()].sort()).toEqual(
			["before_agent_start", "session_compact", "session_start", "tool_call", "tool_result"].sort(),
		);
		expect(tools.size).toBe(0);
	});
});
