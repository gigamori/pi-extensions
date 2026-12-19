import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import subagentExtension from "../src/index.js";

vi.mock("../src/description.js", async (importOriginal) => ({
	...(await importOriginal<any>()),
	buildSubagentDescription: () => "fixed description",
}));

let agentDir: string;
let savedEnv: string | undefined;

beforeAll(() => {
	agentDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pi-sub-params-agentdir-")));
	savedEnv = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
});

afterAll(() => {
	if (savedEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = savedEnv;
	fs.rmSync(agentDir, { recursive: true, force: true });
});

function writeJson(pkg: string, value: unknown): void {
	const file = path.join(agentDir, "extensions", pkg, "config.json");
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, JSON.stringify(value));
}

describe("re-registration when only the parameters change", () => {
	it("re-registers for changed parameters under an unchanged description, and not for equal ones", () => {
		const registered: Array<{ description: string; parameters: any }> = [];
		const handlers: Array<(event: unknown, ctx: unknown) => unknown> = [];
		const pi = {
			on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
				if (event === "session_start") handlers.push(handler);
			},
			registerTool: (tool: { name: string; description: string; parameters: unknown }) => {
				if (tool.name === "subagent") registered.push({ description: tool.description, parameters: tool.parameters });
			},
			getActiveTools: () => ["subagent"],
			registerCommand: () => {},
		};
		subagentExtension(pi as any);
		const ctx = { cwd: agentDir, isProjectTrusted: () => false };
		const sessionStart = () => handlers[0]!({ type: "session_start", reason: "reload" }, ctx);

		writeJson("child-session", { profiles: { basic: { candidates: [{ model: "fast", thinking: "low" }] } } });
		sessionStart();
		expect(registered).toHaveLength(2);
		expect(registered[1]!.parameters.properties.effort.enum).toEqual(["basic"]);

		writeJson("subagent", { explicitModels: [{ model: "m1" }] });
		sessionStart();
		expect(registered).toHaveLength(3);
		expect(registered[2]!.parameters.properties.model.description).toContain("Configured models: m1.");

		writeJson("subagent", { explicitModels: [{ model: "m2" }] });
		sessionStart();
		expect(registered).toHaveLength(4);
		expect(registered[3]!.parameters.properties.model.description).toContain("Configured models: m2.");

		sessionStart();
		expect(registered).toHaveLength(4);
		expect(new Set(registered.map((entry) => entry.description))).toEqual(new Set(["fixed description"]));
	});
});
