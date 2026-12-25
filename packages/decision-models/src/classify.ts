/**
 * Looking up the model bound to a use and calling it. Neither function keeps module
 * state: the caller passes the configuration it read.
 */

import type { ClassifierApi, ClassifierContext, ClassifierModel, ClassifierResult } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { DecisionModelsConfig } from "./config.js";
import type { DecisionRole } from "./roles.js";

/** Why a use has no usable model. */
export type DecisionResolveCause = "unbound" | "not_found" | "unsupported_api" | "no_credentials";

export type DecisionResolution =
	| { ok: true; model: ClassifierModel<ClassifierApi>; measuredMatch: boolean }
	| { ok: false; cause: DecisionResolveCause; detail: string };

export type DecisionModelRegistry = Pick<ModelRegistry, "findOfType" | "getAvailableOfType">;

/**
 * The model bound to `role` in `config`, checked against the registry: it is listed, its
 * API is one the use accepts, and its provider has working credentials.
 */
export async function resolveDecisionModel(
	role: DecisionRole,
	config: DecisionModelsConfig,
	registry: DecisionModelRegistry,
	options: { signal?: AbortSignal } = {},
): Promise<DecisionResolution> {
	const binding = config.roles[role.id];
	if (!binding) return { ok: false, cause: "unbound", detail: `no model is bound to the "${role.id}" use` };
	const name = `${binding.provider}/${binding.model}`;
	const model = registry.findOfType("classifier", binding.provider, binding.model);
	if (!model) {
		return { ok: false, cause: "not_found", detail: `the model registry has no decision model ${name}` };
	}
	if (role.apis && !role.apis.includes(model.api)) {
		return {
			ok: false,
			cause: "unsupported_api",
			detail: `${name} uses the ${model.api} API; the "${role.id}" use accepts only ${role.apis.join(", ")}`,
		};
	}
	const available = await registry.getAvailableOfType("classifier", binding.provider, { signal: options.signal });
	if (!available.some((entry) => entry.id === model.id)) {
		return {
			ok: false,
			cause: "no_credentials",
			detail: `the provider "${binding.provider}" has no credentials (a keyless server declared in models.json needs "apiKey": "local")`,
		};
	}
	return { ok: true, model, measuredMatch: role.measured === undefined || role.measured.model === model.id };
}

/** Why a call gave no answer. */
export type DecisionFailureCause = DecisionResolveCause | "timeout" | "aborted" | "error";

export type DecisionClassifyOutcome =
	| { kind: "answered"; result: ClassifierResult; model: ClassifierModel<ClassifierApi>; measuredMatch: boolean }
	| { kind: "failed"; cause: DecisionFailureCause; detail: string };

export interface DecisionClassifyContext {
	modelRegistry: Pick<ModelRegistry, "findOfType" | "getAvailableOfType" | "classify">;
}

export interface ClassifyWithRoleOptions {
	config: DecisionModelsConfig;
	timeoutMs: number;
	/** The caller's cancellation. */
	signal?: AbortSignal;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Resolves the use's model and classifies `context` with it. The timeout and the caller's
 * signal abort the same request; once either fires the call returns without waiting for
 * the request. Never rejects.
 */
export async function classifyWithRole(
	ctx: DecisionClassifyContext,
	role: DecisionRole,
	context: ClassifierContext,
	options: ClassifyWithRoleOptions,
): Promise<DecisionClassifyOutcome> {
	if (options.signal?.aborted) return { kind: "failed", cause: "aborted", detail: "the request was cancelled" };
	const controller = new AbortController();
	let timedOut = false;
	const stopped = new Promise<"stopped">((resolve) => {
		controller.signal.addEventListener("abort", () => resolve("stopped"), { once: true });
	});
	const onCallerAbort = () => controller.abort();
	options.signal?.addEventListener("abort", onCallerAbort, { once: true });
	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, options.timeoutMs);
	const stoppedOutcome = (): DecisionClassifyOutcome =>
		timedOut
			? { kind: "failed", cause: "timeout", detail: `no answer within ${options.timeoutMs / 1000} seconds` }
			: { kind: "failed", cause: "aborted", detail: "the request was cancelled" };

	try {
		const resolving = resolveDecisionModel(role, options.config, ctx.modelRegistry, { signal: controller.signal });
		// A promise left behind when the call returns early must not surface as an unhandled rejection.
		resolving.catch(() => {});
		const resolution = await Promise.race([resolving, stopped]);
		if (resolution === "stopped") return stoppedOutcome();
		if (!resolution.ok) return { kind: "failed", cause: resolution.cause, detail: resolution.detail };

		const request = ctx.modelRegistry.classify(resolution.model, context, { signal: controller.signal });
		request.catch(() => {});
		const result = await Promise.race([request, stopped]);
		if (result === "stopped" || controller.signal.aborted) return stoppedOutcome();
		if (result.stopReason === "stop") {
			return { kind: "answered", result, model: resolution.model, measuredMatch: resolution.measuredMatch };
		}
		return { kind: "failed", cause: "error", detail: result.errorMessage ?? "the classifier returned an error" };
	} catch (error) {
		if (controller.signal.aborted) return stoppedOutcome();
		return { kind: "failed", cause: "error", detail: errorText(error) };
	} finally {
		clearTimeout(timer);
		options.signal?.removeEventListener("abort", onCallerAbort);
	}
}
