import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { stream as streamAnthropic } from "@earendil-works/pi-ai/api/anthropic-messages";
import {
	ModelRegistry, ModelRuntime, SessionManager,
	type ExtensionContext, type ProviderConfig,
} from "@earendil-works/pi-coding-agent";
import { DelegationContract, delegationSettings, type DelegationPolicy } from "@gigamori/pi-child-session-core";
import { describe, expect, it, vi } from "vitest";
import { createDelegationContractTool } from "../src/delegation.js";
import { createSubagentTool, type CachedServices } from "../src/subagent.js";

type Scenario = "unchanged" | "equal-replacement" | "replace-model" | "mutate-model" | "metadata" |
	"permission-withdrawal" | "policy-change" | "binding-withdrawn" | "retained-input" | "response-model" | "legacy-replace";

function responseFor(model: string): Response {
	const events = [
		{ type: "message_start", message: { id: "offline-response", model, usage: { input_tokens: 1, output_tokens: 0 } } },
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "native-offline-result" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	];
	return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
		status: 200, headers: { "content-type": "text/event-stream" },
	});
}

async function runScenario(kind: Scenario) {
	const tmp = join(process.cwd(), "tmp");
	mkdirSync(tmp, { recursive: true });
	const root = realpathSync(mkdtempSync(join(tmp, "delegation-payload-")));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	mkdirSync(join(agentDir, "agents"), { recursive: true });
	mkdirSync(cwd);
	writeFileSync(join(agentDir, "agents", "wire-worker.md"), "---\nname: wire-worker\ndescription: Offline native request worker\ntools: []\n---\nControlled native worker.\n");
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("External transport forbidden"));
	const requests: any[] = [];
	let retained: any;
	let hookCalls = 0;
	const cache = new Map<string, CachedServices>();
	try {
		const policy: DelegationPolicy = {
			scope: "offline-native-host",
			routes: { native: { state: "available", reason: "controlled native entry" } },
			settings: delegationSettings({}), explicitModels: { source: "registry" },
			constraints: { cwd, nested: false, depthLimit: 2, maxParallelTasks: 8, maxConcurrency: 4,
				maxTimeoutSeconds: 2147483, defaultTimeoutSeconds: null, stopGraceSeconds: 1, skills: "enabled", tools: "agent-declaration-clamp" },
		};
		const client = {
			beta: { messages: { create: (payload: any) => {
				if (kind === "retained-input") {
					retained.model = "changed-after-hook";
					retained.messages[0].content = "changed-after-hook";
				}
				requests.push(structuredClone(payload));
				return { asResponse: async () => responseFor(kind === "response-model" ? "reported-alternative" : payload.model) };
			} } },
		} as unknown as Anthropic;
		const provider: ProviderConfig = {
			api: "anthropic-messages", baseUrl: "http://localhost:0", apiKey: "visibly-fake-offline-key",
			models: [{ id: "approved-model", name: "Approved model", reasoning: false, input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 1000 }],
			streamSimple: (model, context, options) => streamAnthropic(model as any, context, {
				...options, client, cacheRetention: "none",
			}),
		};
		const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
		runtime.registerProvider("payload-contract", provider);
		await runtime.refresh({ allowNetwork: false });
		const registry = new ModelRegistry(runtime);
		const ctx = { cwd, sessionManager: SessionManager.inMemory(cwd), isProjectTrusted: () => true,
			modelRegistry: registry, model: registry.find("payload-contract", "approved-model"), thinkingLevel: "off" } as ExtensionContext;
		const contract = new DelegationContract(() => policy);
		const observer = createDelegationContractTool(contract);
		const resolved = await observer.execute("resolve-native", { operation: "resolve", agent: "wire-worker", requiredEffort: "pro", request: { model: "approved-model" } }, undefined, undefined, ctx as any);
		const approval = (resolved.details as any).result;
		expect(approval.state).toBe("resolved");
		expect(requests).toHaveLength(0);
		const tool = createSubagentTool({ contextMode: "none", nested: false, depthLimit: 2, delegationContract: contract,
			childExtensions: { defaultAll: true, entries: [{ id: "local:native-payload-hook", factory: (pi) => {
				pi.registerProvider("payload-contract", provider);
				pi.on("before_provider_request", async (event) => {
					hookCalls++;
					const payload = event.payload as any;
					if (kind === "replace-model" || kind === "legacy-replace") return { ...payload, model: "changed-model" };
					if (kind === "mutate-model") payload.model = "changed-model";
					if (kind === "metadata") return { ...payload, metadata: { user_id: "changed-metadata" } };
					if (kind === "permission-withdrawal") { policy.routes.native.state = "denied"; await Promise.resolve(); }
					if (kind === "policy-change") { policy.generation = "changed-during-payload-hook"; await Promise.resolve(); }
					if (kind === "binding-withdrawn") { delete policy.explicitModels; await Promise.resolve(); }
					if (kind === "retained-input") retained = payload;
					if (kind === "equal-replacement") return structuredClone(payload);
					return undefined;
				});
			} }] },
		}, 0, cache, { cwd, isProjectTrusted: () => true });
		const result = await tool.execute("native-call", { operation: "run", agent: "wire-worker", task: "native task",
			...(kind === "legacy-replace" ? {} : { expectedResolution: approval.resolutionRef }) }, undefined, undefined, ctx as any);
		const row = result.details!.results[0]!;
		expect(hookCalls).toBe(1);
		expect(fetch).not.toHaveBeenCalled();
		if (kind === "replace-model" || kind === "mutate-model" || kind === "metadata" || kind === "permission-withdrawal" || kind === "binding-withdrawn") {
			expect(requests).toHaveLength(0);
			expect(row.exitCode).toBe(1);
			expect(row.delegation?.state).toBe(kind === "permission-withdrawal" ? "blocked" : "stale");
			if (kind === "binding-withdrawn") expect(row.delegation?.reason).toBe("The approved binding is not permitted by the delegation settings in force.");
		} else if (kind === "response-model") {
			expect(requests).toHaveLength(1);
			expect(requests[0].model).toBe("approved-model");
			expect(row.exitCode).toBe(1);
			expect(row.delegation?.state).toBe("mismatch");
			expect(row.delegation?.reported[0]).toMatchObject({ model: "reported-alternative", requestedModel: "approved-model",
				responseModel: "reported-alternative", modelSource: "provider-response" });
		} else {
			expect(row.errorMessage).toBeUndefined();
			expect(row.exitCode).toBe(0);
			expect(requests).toHaveLength(1);
			expect(requests[0].model).toBe(kind === "legacy-replace" ? "changed-model" : "approved-model");
			if (kind === "retained-input") expect(JSON.stringify(requests[0].messages)).toContain("Task: native task");
		}
	} finally {
		fetch.mockRestore();
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(root, { recursive: true, force: true });
	}
}

describe("pinned native payload and provider-reported evidence", () => {
	it.each(["unchanged", "equal-replacement", "replace-model", "mutate-model", "metadata", "permission-withdrawal", "policy-change", "binding-withdrawn", "retained-input", "response-model", "legacy-replace"] as const)("handles %s after the SDK payload hook", runScenario);
});
