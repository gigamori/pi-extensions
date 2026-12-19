import { describe, expect, it, vi } from "vitest";
import type { TaskflowOptions } from "../src/index.js";

const agentTool = vi.hoisted(() => ({ configs: [] as any[] }));

vi.mock("../src/agent-tool.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/agent-tool.js")>();
	return {
		...actual,
		registerAgentTool: (_pi: unknown, config: unknown) => {
			agentTool.configs.push(config);
		},
	};
});

const { createTaskflowExtension } = await import("../src/index.js");

function fakePi() {
	const handlers = new Map<string, (event: any, ctx: any) => any>();
	return {
		pi: { on: (event: string, handler: any) => handlers.set(event, handler), sendMessage: () => {} } as any,
		handlers,
	};
}

const ctx = {
	cwd: "/session/cwd",
	sessionManager: { getSessionId: () => "session-1", getSessionFile: () => undefined, getEntries: () => [] },
};
const grepCall = { type: "tool_call", toolCallId: "g1", toolName: "grep", input: { pattern: "x" } };

async function childLedgerInstance(options: TaskflowOptions) {
	agentTool.configs.length = 0;
	createTaskflowExtension(options)(fakePi().pi);
	const [factory] = agentTool.configs[0].childExtensionFactories as ((pi: any) => void)[];
	const child = fakePi();
	await factory(child.pi);
	return child;
}

describe("prepareHookView through createTaskflowExtension", () => {
	const env = { TASKFLOW_READONLY: "1" };

	it("reaches the full instance's own hooks", async () => {
		const prepareHookView = vi.fn(() => {
			throw new Error("stop here");
		});
		const { pi, handlers } = fakePi();
		createTaskflowExtension({ env, prepareHookView, log: () => {} })(pi);
		await handlers.get("tool_call")?.(grepCall, ctx);
		expect(prepareHookView).toHaveBeenCalledWith("/session/cwd", false);
	});

	it("reaches the child-ledger self-instance the Agent tool is given", async () => {
		const prepareHookView = vi.fn(() => {
			throw new Error("stop here");
		});
		const child = await childLedgerInstance({ env, prepareHookView, log: () => {} });
		await child.handlers.get("tool_call")?.(grepCall, ctx);
		expect(prepareHookView).toHaveBeenCalledWith("/session/cwd", false);
	});
});
