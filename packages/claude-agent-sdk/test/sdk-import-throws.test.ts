import { normalizeContext } from "@earendil-works/pi-ai";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FALLBACK_MODEL_INFOS } from "../model-fallback.ts";

vi.mock("@anthropic-ai/claude-agent-sdk", () => {
	throw new Error("sdk import failed");
});

const PROVIDER = "pi-claude-agent-sdk";
const ENV_KEYS = ["PI_CODING_AGENT_DIR", "CLAUDE_CODE_EXECUTABLE", "PI_CLAUDE_AGENT_SDK_RESIDENT"] as const;
const savedEnv: Record<string, string | undefined> = {};

type Registration = { models: Array<{ id: string }>; streamSimple: (model: unknown, context: unknown, options?: unknown) => any };

let agentDir: string;
let registrations: Registration[];
let fakePi: { on: () => void; events: { on: () => void }; registerProvider: (id: string, config: Registration) => void };
let errors: Array<{ phase: string; message: string }>;

beforeEach(() => {
	for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
	agentDir = mkdtempSync(join(tmpdir(), "pi-sdk-import-throws-"));
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.CLAUDE_CODE_EXECUTABLE = join(agentDir, "claude-stub");
	process.env.PI_CLAUDE_AGENT_SDK_RESIDENT = "off";
	const registered: Registration[] = [];
	registrations = registered;
	errors = [];
	fakePi = {
		on: () => {},
		events: { on: () => {} },
		registerProvider: (_id, config) => {
			registered.push(config);
		},
	};
	vi.resetModules();
});

afterEach(() => {
	for (const key of ENV_KEYS) {
		if (savedEnv[key] === undefined) delete process.env[key];
		else process.env[key] = savedEnv[key];
	}
	rmSync(agentDir, { recursive: true, force: true });
});

async function register(entry: "named" | "default") {
	const pi = fakePi;
	const sink = errors;
	const index = await import("../index.ts");
	if (entry === "default") index.default(pi as never);
	else index.createPiClaudeAgentExtension({ onProviderError: (info) => sink.push(info) })(pi as never);
	return index;
}

describe("when the Claude Agent SDK cannot be imported", { timeout: 30000 }, () => {
	it("loads the package and registers the bootstrap models at once", async () => {
		await register("named");
		expect(registrations).toHaveLength(1);
		expect(registrations[0].models.map((m) => m.id)).toEqual(FALLBACK_MODEL_INFOS.map((info) => info.value));
	});

	it("tells the host that the refresh could not load the SDK, and keeps the bootstrap list", async () => {
		await register("named");
		await vi.waitFor(() => expect(errors).toHaveLength(1));
		expect(errors[0].phase).toBe("models-fetch");
		expect(errors[0].message).toContain("Failed to load the Claude Agent SDK");
		expect(registrations).toHaveLength(1);
	});

	it("loads through the default export too", async () => {
		await register("default");
		expect(registrations).toHaveLength(1);
	});

	it("ends a request as an error and tells the host", async () => {
		await register("named");
		await vi.waitFor(() => expect(errors).toHaveLength(1));
		const context = normalizeContext({
			systemPrompt: "You are a helper.",
			messages: [{ role: "user", content: [{ type: "text", text: "Say hello" }], timestamp: 0 }],
		});
		const model = { id: "claude-sonnet-5-5", api: PROVIDER, provider: PROVIDER };
		const message = await registrations[0].streamSimple(model, context, { apiKey: "none" }).result();
		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toBeTruthy();
		expect(errors.map((info) => info.phase)).toEqual(["models-fetch", "stream"]);
	});
});
