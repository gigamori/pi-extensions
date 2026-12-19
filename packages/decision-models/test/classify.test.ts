import type { ClassifierApi, ClassifierContext, ClassifierModel, ClassifierResult } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import {
	classifyWithRole,
	type DecisionClassifyContext,
	type DecisionModelsConfig,
	defineDecisionRole,
} from "../src/index.js";

const model = (api: ClassifierApi = "typesafe-system-one"): ClassifierModel<ClassifierApi> => ({
	type: "classifier",
	id: "m",
	name: "m",
	api,
	provider: "p",
	baseUrl: "http://127.0.0.1:1/v1",
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8192,
});

const result = (overrides: Partial<ClassifierResult> = {}): ClassifierResult => ({
	api: "typesafe-system-one",
	provider: "p",
	model: "m",
	answers: { q: { type: "bool", probability: 0.25 } },
	stopReason: "stop",
	timestamp: 0,
	...overrides,
});

const role = defineDecisionRole({
	id: "r",
	label: "Role",
	description: "",
	measured: { model: "m" },
	apis: ["typesafe-system-one"],
});

const config: DecisionModelsConfig = { servers: [], roles: { r: { provider: "p", model: "m" } } };

const context = { state: { s: "state" }, questions: {} } as ClassifierContext;

interface StubOptions {
	found?: ClassifierModel<ClassifierApi> | undefined;
	available?: ClassifierModel<ClassifierApi>[];
	classify?: (signal: AbortSignal | undefined) => Promise<ClassifierResult>;
}

const stub = (options: StubOptions = {}) => {
	const calls: (AbortSignal | undefined)[] = [];
	const found = "found" in options ? options.found : model();
	const ctx = {
		modelRegistry: {
			findOfType: () => found,
			getAvailableOfType: async () => options.available ?? (found ? [found] : []),
			classify: (_model: unknown, _context: unknown, opts?: { signal?: AbortSignal }) => {
				calls.push(opts?.signal);
				return options.classify ? options.classify(opts?.signal) : Promise.resolve(result());
			},
		},
	} as unknown as DecisionClassifyContext;
	return { ctx, calls };
};

const never = (signal: AbortSignal | undefined) =>
	new Promise<ClassifierResult>((_resolve, reject) => {
		signal?.addEventListener("abort", () => reject(new Error("aborted by signal")));
	});

describe("classifyWithRole", () => {
	it("answers with the bound model and whether it is the measured one", async () => {
		const { ctx } = stub();
		const outcome = await classifyWithRole(ctx, role, context, { config, timeoutMs: 1000 });
		expect(outcome).toMatchObject({ kind: "answered", measuredMatch: true, result: { stopReason: "stop" } });
		const other = { ...config, roles: { r: { provider: "p", model: "m" } } };
		const unmeasured = defineDecisionRole({ ...role, measured: { model: "another" } });
		expect(await classifyWithRole(ctx, unmeasured, context, { config: other, timeoutMs: 1000 })).toMatchObject({
			kind: "answered",
			measuredMatch: false,
		});
	});

	it("fails with unbound when no model is bound to the use", async () => {
		const { ctx, calls } = stub();
		const outcome = await classifyWithRole(ctx, role, context, {
			config: { servers: [], roles: {} },
			timeoutMs: 1000,
		});
		expect(outcome).toMatchObject({ kind: "failed", cause: "unbound" });
		expect(calls).toHaveLength(0);
	});

	it("fails with not_found when the registry does not list the model", async () => {
		const { ctx } = stub({ found: undefined });
		expect(await classifyWithRole(ctx, role, context, { config, timeoutMs: 1000 })).toMatchObject({
			kind: "failed",
			cause: "not_found",
		});
	});

	it("fails with unsupported_api when the model's API is not one the use accepts", async () => {
		const { ctx, calls } = stub({ found: model("llama-cpp-classify") });
		const outcome = await classifyWithRole(ctx, role, context, { config, timeoutMs: 1000 });
		expect(outcome).toMatchObject({ kind: "failed", cause: "unsupported_api" });
		expect(outcome.kind === "failed" && outcome.detail).toContain("typesafe-system-one");
		expect(calls).toHaveLength(0);
	});

	it("accepts any API when the use names none", async () => {
		const { ctx } = stub({ found: model("llama-cpp-classify") });
		const open = defineDecisionRole({ id: "r", label: "Role", description: "" });
		expect(await classifyWithRole(ctx, open, context, { config, timeoutMs: 1000 })).toMatchObject({
			kind: "answered",
		});
	});

	it("fails with no_credentials when the provider has no working credentials", async () => {
		const { ctx } = stub({ available: [] });
		expect(await classifyWithRole(ctx, role, context, { config, timeoutMs: 1000 })).toMatchObject({
			kind: "failed",
			cause: "no_credentials",
		});
	});

	it("fails with error and the classifier's message", async () => {
		const { ctx } = stub({
			classify: async () => result({ stopReason: "error", errorMessage: "HTTP 500: boom", answers: {} }),
		});
		expect(await classifyWithRole(ctx, role, context, { config, timeoutMs: 1000 })).toEqual({
			kind: "failed",
			cause: "error",
			detail: "HTTP 500: boom",
		});
	});

	it("fails with timeout and aborts the request when no answer comes in time", async () => {
		const { ctx, calls } = stub({ classify: never });
		const outcome = await classifyWithRole(ctx, role, context, { config, timeoutMs: 20 });
		expect(outcome).toMatchObject({ kind: "failed", cause: "timeout" });
		expect(calls[0]?.aborted).toBe(true);
	});

	it("fails with aborted when the caller cancels", async () => {
		const { ctx, calls } = stub({ classify: never });
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 10);
		const outcome = await classifyWithRole(ctx, role, context, {
			config,
			timeoutMs: 5000,
			signal: controller.signal,
		});
		expect(outcome).toMatchObject({ kind: "failed", cause: "aborted" });
		expect(calls[0]?.aborted).toBe(true);
	});

	it("does not call the classifier when the caller has already cancelled", async () => {
		const { ctx, calls } = stub();
		const controller = new AbortController();
		controller.abort();
		expect(
			await classifyWithRole(ctx, role, context, { config, timeoutMs: 1000, signal: controller.signal }),
		).toMatchObject({ kind: "failed", cause: "aborted" });
		expect(calls).toHaveLength(0);
	});

	it("returns on cancellation without waiting for the request and leaves no unhandled rejection", async () => {
		let settled = false;
		const { ctx } = stub({
			classify: (signal) =>
				new Promise<ClassifierResult>((_resolve, reject) => {
					signal?.addEventListener("abort", () => {
						setTimeout(() => {
							settled = true;
							reject(new Error("late failure"));
						}, 30);
					});
				}),
		});
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 5);
		const outcome = await classifyWithRole(ctx, role, context, {
			config,
			timeoutMs: 5000,
			signal: controller.signal,
		});
		expect(outcome).toMatchObject({ kind: "failed", cause: "aborted" });
		expect(settled).toBe(false);
		await new Promise((resolve) => setTimeout(resolve, 60));
		expect(settled).toBe(true);
	});

	it("turns a rejecting registry into an error outcome", async () => {
		const { ctx } = stub({ classify: async () => Promise.reject(new Error("registry broke")) });
		expect(await classifyWithRole(ctx, role, context, { config, timeoutMs: 1000 })).toEqual({
			kind: "failed",
			cause: "error",
			detail: "registry broke",
		});
	});
});
