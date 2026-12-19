import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SHARED_ENV_VARS } from "../src/config.js";
import taskflowExtension, { createTaskflowExtension } from "../src/index.js";
import { resolvePaths } from "../src/paths.js";

const ORIGINAL_ENV_KEY = Symbol.for("@gigamori/pi-taskflow:original-env");

function fakePi() {
	const registered = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const tools = new Map<string, { name: string }>();
	return {
		pi: {
			on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => registered.set(event, handler),
			registerTool: (tool: { name: string }) => tools.set(tool.name, tool),
			sendMessage: () => {},
		} as unknown as Parameters<ReturnType<typeof createTaskflowExtension>>[0],
		registered,
		tools,
	};
}

let root: string;
let savedEnv: Record<string, string | undefined>;
let savedOriginalEnv: unknown;

beforeEach(() => {
	root = realpathSync.native(mkdtempSync(join(tmpdir(), "pi-taskflow-index-")));
	vi.stubEnv("PI_CODING_AGENT_DIR", join(root, "agent"));
	savedEnv = Object.fromEntries(SHARED_ENV_VARS.map(({ name }) => [name, process.env[name]]));
	savedOriginalEnv = (globalThis as Record<symbol, unknown>)[ORIGINAL_ENV_KEY];
});

afterEach(() => {
	vi.unstubAllEnvs();
	for (const [name, value] of Object.entries(savedEnv)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	(globalThis as Record<symbol, unknown>)[ORIGINAL_ENV_KEY] = savedOriginalEnv;
	rmSync(root, { recursive: true, force: true });
});

describe("createTaskflowExtension", () => {
	it("registers from the default export, called once with the api, what the factory's default instance registers", () => {
		const fromFactory = fakePi();
		createTaskflowExtension()(fromFactory.pi);
		const fromDefault = fakePi();
		taskflowExtension(fromDefault.pi);
		expect([...fromDefault.registered.keys()].sort()).toEqual([...fromFactory.registered.keys()].sort());
		expect([...fromDefault.tools.keys()].sort()).toEqual(["Agent"]);
	});

	it("registers session lifecycle, PreCompact, tool, and resources_discover handlers", () => {
		const { pi, registered } = fakePi();
		createTaskflowExtension()(pi);
		expect([...registered.keys()].sort()).toEqual(
			[
				"agent_end",
				"before_agent_start",
				"input",
				"resources_discover",
				"session_before_compact",
				"session_compact",
				"session_shutdown",
				"session_start",
				"tool_call",
				"tool_result",
			].sort(),
		);
	});

	it("registers the Agent tool and no question tool", () => {
		const { pi, tools } = fakePi();
		createTaskflowExtension()(pi);
		expect([...tools.keys()].sort()).toEqual(["Agent"]);
	});

	it("registers only before_agent_start, tool_call, tool_result, session_compact, and session_start in child-ledger mode", () => {
		const { pi, registered } = fakePi();
		createTaskflowExtension({ mode: "child-ledger" })(pi);
		expect([...registered.keys()].sort()).toEqual(
			["before_agent_start", "session_compact", "session_start", "tool_call", "tool_result"].sort(),
		);
	});

	it("registers no tool and no resources_discover handler in child-ledger mode", () => {
		const { pi, registered, tools } = fakePi();
		createTaskflowExtension({ mode: "child-ledger" })(pi);
		expect(registered.has("resources_discover")).toBe(false);
		expect(tools.size).toBe(0);
	});

	it("wires resources_discover to generateSkills using the resolved generatedDir option", async () => {
		const generatedDir = join(root, "generated");
		const { pi, registered } = fakePi();
		createTaskflowExtension({ generatedDir })(pi);
		const handler = registered.get("resources_discover");
		expect(handler).toBeDefined();
		const result = (await handler?.({ type: "resources_discover", cwd: root, reason: "startup" }, {})) as {
			skillPaths?: string[];
		};
		expect(result.skillPaths).toEqual([join(generatedDir, "progress"), join(generatedDir, "pj-rules")]);
		const paths = resolvePaths();
		expect(readFileSync(join(generatedDir, "progress", "SKILL.md"), "utf-8")).toContain(paths.vendorRoot);
	});
});
