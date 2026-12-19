import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerApiProvider } from "@earendil-works/pi-ai/compat";
import { createSubagentTool, resetBridgedWarn } from "../src/subagent.js";

const { fakeRuntime, hostModels, sessionModels } = vi.hoisted(() => {
	const hostModels = [
		{ id: "router", provider: "vm", api: "pi-virtual" },
		{ id: "phys-1", provider: "p1", api: "faux" },
	];
	const childModels = [{ id: "phys-1", provider: "p1", api: "faux" }];
	return {
		hostModels,
		sessionModels: [] as Array<{ id: string; provider: string } | undefined>,
		fakeRuntime: {
			getAvailableSnapshot: () => childModels,
			getModel: (provider: string, id: string) => childModels.find((m) => m.provider === provider && m.id === id),
			getPhysicalModel: (provider: string, id: string) =>
				childModels.find((m) => m.provider === provider && m.id === id),
			getProvider: (id: string) => (id === "p1" ? { id } : undefined),
			getRegisteredProviderConfig: () => undefined,
			getRegisteredNativeProvider: () => undefined,
		},
	};
});

vi.mock("@gigamori/pi-child-session-core", async (importOriginal) => ({
	...(await importOriginal<object>()),
	getChildServices: async () => ({ modelRuntime: fakeRuntime }),
}));

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => ({
	...(await importOriginal<object>()),
	createAgentSessionFromServices: async (args: any) => {
		sessionModels.push(args.model);
		return {
			session: {
				sessionId: args.sessionManager.getSessionId(),
				sessionFile: args.sessionManager.getSessionFile(),
				sessionManager: args.sessionManager,
				clearQueue: () => {},
				model: args.model,
				thinkingLevel: args.thinkingLevel,
				state: { messages: [] },
				subscribe: () => () => {},
				prompt: async () => {},
				abort: async () => {},
				getAllTools: () => [],
				setActiveToolsByName: () => {},
				abortCompaction: () => {},
				abortBranchSummary: () => {},
				abortBash: () => {},
			},
		};
	},
}));

registerApiProvider({
	api: "faux",
	stream: (() => {
		throw new Error("streams must not open in unit tests");
	}) as any,
	streamSimple: (() => {
		throw new Error("streams must not open in unit tests");
	}) as any,
} as any);

const VIRTUAL = hostModels[0]!;
const PHYSICAL = hostModels[1]!;

function assistantEntry(model: { id: string; provider: string; api: string }) {
	return {
		type: "message",
		id: "e1",
		parentId: null,
		timestamp: "1970-01-01T00:00:00.000Z",
		message: { role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id, stopReason: "stop" },
	};
}

function context(branch: unknown[] | undefined, model: unknown = VIRTUAL) {
	return {
		cwd: process.cwd(),
		isProjectTrusted: () => true,
		sessionManager: { getSessionId: () => "test-parent", ...(branch === undefined ? {} : { getBranch: () => branch }) },
		thinkingLevel: "low",
		model,
		modelRegistry: {
			find: (provider: string, id: string) => hostModels.find((m) => m.provider === provider && m.id === id),
		},
	};
}

function run(ctx: unknown) {
	return createSubagentTool({ contextMode: "none", nested: false, depthLimit: 2 }).execute(
		"test",
		{ operation: "run", agent: "general-purpose", task: "work" },
		undefined,
		undefined,
		ctx as any,
	);
}

describe("a child that inherits a virtual host model", () => {
	const warnLog: string[] = [];

	beforeEach(() => {
		warnLog.length = 0;
		sessionModels.length = 0;
		resetBridgedWarn();
		vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
			warnLog.push(String(args[0]));
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("runs on the physical model that last answered in the host session", async () => {
		const result = await run(context([assistantEntry(PHYSICAL)]));
		const record = result.details?.results[0] as any;
		expect(record.exitCode).toBe(0);
		expect(record.model).toBe("phys-1");
		expect(record.modelProvider).toBe("p1");
		expect(record.modelSource).toBe("parent");
		expect(sessionModels).toEqual([PHYSICAL]);
	});

	it("reports the replacement once in the result and on the console, without the unregistered-provider warning", async () => {
		const result = await run(context([assistantEntry(PHYSICAL)]));
		const record = result.details?.results[0] as any;
		const expected = "virtual model 'vm/router' cannot be routed in a child session — running on 'p1/phys-1', the last physical model that answered";
		expect(record.warnings).toEqual([expected]);
		expect(warnLog).toEqual([`[subagent] ${expected}`]);
	});

	it("keeps the virtual model and the unregistered-provider warning when the host has no response yet", async () => {
		const result = await run(context([]));
		const record = result.details?.results[0] as any;
		expect(record.model).toBe("router");
		expect(record.modelProvider).toBe("vm");
		expect(sessionModels).toEqual([VIRTUAL]);
		expect(warnLog).toEqual([
			"[subagent] provider 'vm' is not registered in the child model runtime (model 'router') — the subagent may yield no output",
		]);
	});

	it("keeps the virtual model when the host session cannot list its branch", async () => {
		const result = await run(context(undefined));
		expect((result.details?.results[0] as any).model).toBe("router");
		expect(sessionModels).toEqual([VIRTUAL]);
	});

	it("does not touch a physical host model or read the branch for it", async () => {
		let reads = 0;
		const ctx = context(undefined, PHYSICAL);
		(ctx.sessionManager as any).getBranch = () => {
			reads++;
			return [];
		};
		const result = await run(ctx);
		expect((result.details?.results[0] as any).model).toBe("phys-1");
		expect(reads).toBe(0);
		expect(warnLog).toEqual([]);
	});
});
