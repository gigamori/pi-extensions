/**
 * S1: can a child's ModelRuntime stream a model? One predicate behind both the
 * once-per-session warning and the explicit-model palette filter.
 *
 * pi 1.0.2 streams a child's requests through its ModelRuntime, which finds the
 * provider by `model.provider`. The pi-ai api registry (`getApiProvider(api)`) is
 * only the last resort of a composed provider that has neither its own stream for
 * the api nor a base provider supporting it. Asking the registry alone therefore
 * rejects extension providers that stream fine (a custom `api` they serve with
 * their own `streamSimple`, or a Provider object).
 */

import type { Model } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

/**
 * The part of ModelRuntime the predicate reads. Every lookup is optional: a
 * runtime without one skips that step, so an upstream change degrades toward
 * the registry-only check. A lookup that throws is not caught here.
 */
export type RunnableModelRuntime = Partial<
	Pick<
		ModelRuntime,
		"getProvider" | "getModel" | "getPhysicalModel" | "getRegisteredProviderConfig" | "getRegisteredNativeProvider"
	>
>;

/**
 * Why the child runtime cannot stream `model`, or undefined when it can.
 *
 * `hasApiProvider` is injected so this module stays independent of
 * pi-ai/compat, and so each caller asks its own pi-ai instance — the one whose
 * registry is the S1 question. A builtin base provider needs no check of its
 * own: its builtin apis are registered when compat loads, so the registry
 * answers for it.
 *
 * A virtual model registered in the runtime is accepted without looking at its
 * api: every request through it is routed to a physical model first, so its own
 * api is never streamed. "Registered" means the catalog lists it and it is not a
 * physical model (`getPhysicalModel`), which avoids naming pi's internal api id.
 * The route target cannot be checked ahead of time; `route()` is the model
 * author's code.
 */
export function explainUnrunnableModel(
	model: Model<any>,
	runtime: RunnableModelRuntime,
	hasApiProvider: (api: string) => boolean,
): string | undefined {
	if (runtime.getProvider && !runtime.getProvider(model.provider)) {
		return `provider '${model.provider}' is not registered in the child model runtime (model '${model.id}')`;
	}
	if (
		runtime.getPhysicalModel &&
		runtime.getModel?.(model.provider, model.id) &&
		!runtime.getPhysicalModel(model.provider, model.id)
	) {
		return undefined;
	}
	const extension = runtime.getRegisteredProviderConfig?.(model.provider);
	if (extension?.streamSimple && extension.api === model.api) return undefined;
	const native = runtime.getRegisteredNativeProvider?.(model.provider);
	if (native?.getModels().some((entry) => entry.api === model.api)) return undefined;
	if (hasApiProvider(model.api)) return undefined;
	return `no API provider registered for api '${model.api}' (model '${model.id}')`;
}

export function isModelRunnable(
	model: Model<any>,
	runtime: RunnableModelRuntime,
	hasApiProvider: (api: string) => boolean,
): boolean {
	return explainUnrunnableModel(model, runtime, hasApiProvider) === undefined;
}
