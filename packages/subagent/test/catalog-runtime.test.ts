import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type Context, fauxAssistantMessage, fauxProvider, getCurrentTools } from "@earendil-works/pi-ai/compat";
import {
	createAgentSessionFromServices,
	createAgentSessionServices,
	ModelRuntime,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import subagentExtension from "../src/index.js";


let agentDir: string;
let projectDir: string;
let savedEnv: string | undefined;
let fixtureSettled = true;

beforeAll(() => {
	agentDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pi-sub-agentdir-")));
	projectDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pi-sub-proj-")));

	fs.mkdirSync(path.join(agentDir, "extensions", "subagent"), { recursive: true });
	fs.writeFileSync(
		path.join(agentDir, "extensions", "subagent", "config.json"),
		JSON.stringify({ agentScope: "both" }),
	);

	fs.mkdirSync(path.join(projectDir, ".pi", "agents"), { recursive: true });
	fs.writeFileSync(
		path.join(projectDir, ".pi", "agents", "reviewer.md"),
		"---\nname: reviewer\ndescription: Reviews project code changes.\n---\nYou review code.\n",
	);

	savedEnv = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
});

afterAll(() => {
	if (!fixtureSettled) return;
	if (savedEnv === undefined) {
		delete process.env.PI_CODING_AGENT_DIR;
	} else {
		process.env.PI_CODING_AGENT_DIR = savedEnv;
	}
	for (const dir of [agentDir, projectDir]) {
		try {
			fs.rmSync(dir, { recursive: true, force: true });
		} catch {
		}
	}
});

describe("catalog rebuild on the real extension runtime (U1/U4)", () => {
	it("session_start re-register puts the both-scope catalog (incl. the project agent) into the provider request", async () => {
		const faux = fauxProvider({ provider: "catalog-faux" });
		let captured: Context | undefined;
		faux.setResponses([
			(context) => {
				captured = context;
				return fauxAssistantMessage("ok");
			},
		]);
		const model = faux.getModel();

		const refreshes: Promise<unknown>[] = [];
		const refresh = ModelRuntime.prototype.refresh;
		const refreshSpy = vi.spyOn(ModelRuntime.prototype, "refresh").mockImplementation(function (this: ModelRuntime, options) {
			const operation = refresh.call(this, options);
			refreshes.push(operation);
			return operation;
		});
		let services: Awaited<ReturnType<typeof createAgentSessionServices>> | undefined;
		let session: Awaited<ReturnType<typeof createAgentSessionFromServices>>["session"] | undefined;
		fixtureSettled = false;
		try {
		services = await createAgentSessionServices({
			cwd: projectDir,
			resourceLoaderOptions: {
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				extensionFactories: [subagentExtension],
			},
		});
		services.modelRuntime.registerNativeProvider(faux.provider);
		services.settingsManager.setProjectTrusted(true);

		session = (await createAgentSessionFromServices({
			services,
			model,
			sessionManager: SessionManager.inMemory(),
		})).session;

		await session.bindExtensions({ mode: "print" });

		await session.prompt("hi");

		expect(captured).toBeDefined();
		const subagentTool = getCurrentTools(captured!.messages).find((t) => t.name === "subagent");
		expect(subagentTool).toBeDefined();
		expect(subagentTool?.description, "the re-registered description, not the activate-time one, is what the provider request carries").toContain("- reviewer: Reviews project code changes.");
		expect(subagentTool?.description).toContain(
			"Scope includes both ~/.pi/agent/agents and the project's .pi/agents.",
		);
		expect(subagentTool?.description).not.toContain("Default scope is ~/.pi/agent/agents.");
		} finally {
			if (session) {
				await session.abort();
				session.dispose();
			}
			if (services) await services.settingsManager.flush();
			let settled = 0;
			while (settled < refreshes.length) {
				const batch = refreshes.slice(settled);
				settled = refreshes.length;
				await Promise.allSettled(batch);
			}
			refreshSpy.mockRestore();
			fixtureSettled = true;
		}
	}, 30000);
});
