import { createHash } from "node:crypto";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { type Api, getSupportedThinkingLevels, type Model } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import {
	EFFORT_LEVELS,
	type EffortLevel,
	type ExecutionProfiles,
	formatExecutionEffortError,
	THINKING_LEVELS,
	type ThinkingPolicy,
} from "./execution-profiles.js";
import { type ExplicitModelChannel, resolveDelegationModel } from "./models.js";
import { compareProviderRegistrations, type ProviderRegistrationSource } from "./provider-registration.js";

export type DelegationSettingState = "configured" | "absent" | "unset" | "invalid" | "unobservable";
/**
 * Availability of the native subagent route only. Permission is not published: a refusal is
 * decided per call at the host's call boundary (tool_call handlers, tool replacement).
 */
export interface DelegationRoute {
	state: "available" | "unavailable";
	/** Human-readable; callers quote it verbatim when the route is unavailable. */
	reason: string;
}
export interface DelegationPolicy {
	scope: string;
	routes: { native: DelegationRoute };
	settings: Record<EffortLevel, { state: DelegationSettingState; candidates?: ExecutionProfiles[EffortLevel] }>;
	explicitModels?: ExplicitModelChannel;
	constraints: {
		cwd: string;
		nested: boolean;
		depthLimit: number;
		maxParallelTasks: number;
		maxConcurrency: number;
		maxTimeoutSeconds: number;
		defaultTimeoutSeconds: number | null;
		stopGraceSeconds: number;
		/** Whether a child started by the native route loads skills. */
		skills: "enabled" | "disabled";
		tools: "agent-declaration-clamp";
	};
	/**
	 * Host-defined marker for state not represented in the public policy; it feeds `revision`
	 * and does not affect reference validity.
	 */
	generation?: string;
}
export interface DelegationEnvironment {
	sessionId: string;
	cwd: string;
	projectTrusted: boolean;
	thinkingLevel?: ThinkingLevel;
	registry: Pick<ModelRegistry, "getAvailable" | "find">;
	isVirtual: (model: Model<any>) => boolean;
}
export interface DelegationRequest {
	model?: string;
	effort?: EffortLevel;
	/** A concrete level that replaces the derived one; accepted only while the explicit model channel is configured. */
	thinking?: ThinkingLevel;
}

/** The request fields this build accepts, published by observe outside the policy and its revision. */
const DELEGATION_REQUEST_FIELDS = ["model", "effort", "thinking"] as const satisfies ReadonlyArray<
	keyof DelegationRequest
>;

export interface DelegationBinding {
	provider: string;
	model: string;
	granularity: "provider-model" | "harness-ref";
	thinking: { policy: "fixed" | "host-inherited"; level: ThinkingLevel };
}
export interface DelegationResolution {
	state: "resolved" | "ambiguous" | "unavailable" | "invalid" | "blocked";
	request: DelegationRequest;
	requiredEffort: EffortLevel;
	candidates: Array<{ provider: string; model: string }>;
	grounds?: "exact" | "alias" | "prefix" | "series";
	binding?: DelegationBinding;
	resolutionRef?: string;
	revision: string;
	reason?: string;
	discovery: {
		childStarted: false;
		network: false;
		authRefresh: false;
		extensionsLoaded: false;
		catalog: "host-snapshot";
	};
}
export type DelegationCheck =
	| { state: "ready"; binding: DelegationBinding; descriptor: string }
	| { state: "blocked" | "stale"; reason: string };

/** Stable revision over data, never over private configuration paths or credentials. */
export function delegationRevision(value: unknown): string {
	const canonical = (item: any): any => {
		if (Array.isArray(item)) return item.map(canonical);
		if (item && typeof item === "object") {
			return Object.fromEntries(
				Object.keys(item)
					.sort()
					.map((key) => [key, canonical(item[key])]),
			);
		}
		return item;
	};
	return createHash("sha256")
		.update(JSON.stringify(canonical(value)))
		.digest("hex");
}

/** Whether a change to each Model field can change where or how the approved model is reached. */
export type DelegationModelFields = Record<keyof Model<Api>, "endpoint" | "ignored">;

/**
 * A field Model gains makes this table fail to type-check until it is classified. A field the table
 * does not name at run time is compared.
 */
export const DELEGATION_MODEL_FIELDS = {
	id: "endpoint",
	provider: "endpoint",
	api: "endpoint",
	baseUrl: "endpoint",
	headers: "endpoint",
	compat: "endpoint",
	type: "endpoint",
	reasoning: "endpoint",
	thinkingLevelMap: "endpoint",
	name: "ignored",
	cost: "ignored",
	contextWindow: "ignored",
	maxTokens: "ignored",
	input: "ignored",
	inputLimits: "ignored",
	promptCache: "ignored",
	samplingParams: "ignored",
	samplingParamsByThinkingLevel: "ignored",
	rank: "ignored",
	label: "ignored",
} as const satisfies DelegationModelFields;

/** The fields of a model description, or of a provider's model entry, that the endpoint descriptor covers. */
export function delegationModelEndpoint(model: object): Record<string, unknown> {
	const fields: Record<string, "endpoint" | "ignored"> = DELEGATION_MODEL_FIELDS;
	return Object.fromEntries(Object.entries(model).filter(([key]) => fields[key] !== "ignored"));
}

/** Revision of the model fields that decide where and how it is reached; price, limits and labels are left out. */
export function delegationEndpoint(model: Model<any>): string {
	return delegationRevision(delegationModelEndpoint(model));
}

export type DelegationChildVerification =
	| { ok: true }
	| { ok: false; cause: "binding" | "endpoint" | "provider-registration" | "unobservable" };

export function delegationSettings(
	profiles: ExecutionProfiles,
	otherwise: DelegationSettingState = "absent",
): DelegationPolicy["settings"] {
	return Object.fromEntries(
		EFFORT_LEVELS.map((effort) => [
			effort,
			profiles[effort] ? { state: "configured", candidates: profiles[effort] } : { state: otherwise },
		]),
	) as DelegationPolicy["settings"];
}

interface ResolvablePolicy {
	routes: { native: DelegationRoute };
	settings: DelegationPolicy["settings"];
	explicitModels?: ExplicitModelChannel;
	revision: string;
}

function resolveCore(
	policy: ResolvablePolicy,
	env: DelegationEnvironment,
	request: DelegationRequest,
	requiredEffort: EffortLevel,
): DelegationResolution {
	const base: DelegationResolution = {
		state: "unavailable",
		request: structuredClone(request),
		requiredEffort,
		candidates: [],
		revision: policy.revision,
		discovery: {
			childStarted: false,
			network: false,
			authRefresh: false,
			extensionsLoaded: false,
			catalog: "host-snapshot",
		},
	};
	const fail = (state: DelegationResolution["state"], reason: string) => ({ ...base, state, reason });
	if (policy.routes.native.state !== "available") return fail("blocked", policy.routes.native.reason);
	if (
		!EFFORT_LEVELS.includes(requiredEffort) ||
		(request.model === undefined) === (request.effort === undefined) ||
		(request.model !== undefined && (typeof request.model !== "string" || !request.model.trim()))
	) {
		return fail("invalid", "Supply exactly one request.model or request.effort and a requiredEffort.");
	}
	const requested = request.thinking;
	if (requested !== undefined && !THINKING_LEVELS.includes(requested))
		return fail("invalid", `Supply request.thinking as one of ${THINKING_LEVELS.join(", ")}, or omit it.`);
	if (requested !== undefined && !policy.explicitModels)
		return fail(
			"blocked",
			"Explicit model channel is not configured; a thinking request is relayed only through it.",
		);
	const all = env.registry.getAvailable();
	let palette: Model<any>[];
	let thinkingPolicy: ThinkingPolicy = requested ?? "inherit";
	let match: ReturnType<typeof resolveDelegationModel> | undefined;
	if (request.model !== undefined) {
		const channel = policy.explicitModels;
		if (!channel) return fail("blocked", "Explicit model channel is not configured.");
		palette =
			channel.source === "registry"
				? all
				: all.filter((model) =>
						channel.models.some(
							(entry) =>
								entry.model === model.id && (entry.provider === undefined || entry.provider === model.provider),
						),
					);
		match = resolveDelegationModel(request.model, palette);
		base.candidates = match.candidates;
	} else {
		const effort = request.effort!;
		const setting = policy.settings[effort];
		if (setting?.state !== "configured") return fail("invalid", `Effort setting is ${setting?.state ?? "invalid"}.`);
		const candidates = setting.candidates?.candidates ?? [];
		let canUseSavedThinking = false;
		for (const candidate of candidates) {
			palette = all.filter((model) => candidate.provider === undefined || candidate.provider === model.provider);
			const attempt = resolveDelegationModel(candidate.model, palette);
			base.candidates.push(...attempt.candidates);
			if (attempt.state === "ambiguous") return fail("ambiguous", "Configured candidate is ambiguous.");
			if (!attempt.model) continue;
			const supported = getSupportedThinkingLevels(attempt.model);
			const savedLevel = candidate.thinking === "inherit" ? env.thinkingLevel : candidate.thinking;
			const level = requested ?? savedLevel;
			if (level && supported.includes(level as never)) {
				match = attempt;
				thinkingPolicy = requested ?? candidate.thinking;
				break;
			}
			if (requested !== undefined && savedLevel && supported.includes(savedLevel as never)) {
				canUseSavedThinking = true;
			}
		}
		if (!match) {
			if (requested !== undefined && canUseSavedThinking) {
				return fail(
					"unavailable",
					`No configured model for execution effort '${effort}' supports the requested thinking level '${requested}'. ` +
						"Set request.thinking to a supported level or omit it to use the saved setting.",
				);
			}
			return fail("unavailable", formatExecutionEffortError(effort, candidates, requested));
		}
	}
	if (!match?.model)
		return fail(
			match?.state === "ambiguous" ? "ambiguous" : "unavailable",
			"No unique compatible binding in the host catalog snapshot.",
		);
	const level = thinkingPolicy === "inherit" ? env.thinkingLevel : thinkingPolicy;
	if (!level || !getSupportedThinkingLevels(match.model).includes(level as never))
		return fail("unavailable", "The model does not support the required thinking level.");
	return {
		...base,
		state: "resolved",
		grounds: match.grounds,
		binding: {
			provider: match.model.provider,
			model: match.model.id,
			granularity: env.isVirtual(match.model) ? "harness-ref" : "provider-model",
			thinking: { policy: thinkingPolicy === "inherit" ? "host-inherited" : "fixed", level },
		},
	};
}

const STALE = {
	format: "Resolution reference is not in a format this host accepts; resolve again.",
	availability: "The approved model is no longer available in the host catalog.",
	granularity: "The approved model changed between a harness reference and a physical model.",
	thinking: "The approved model no longer supports the approved thinking level.",
	hostThinking: "The host thinking level changed; a host-inherited binding must be resolved again.",
	settings: "The approved binding is not permitted by the delegation settings in force.",
	selection: "Selection arguments differ from the approved request.",
} as const;

const REFERENCE_PATTERN =
	/^dref1:([^/@;]+)\/([^/@;]+)@(off|minimal|low|medium|high|xhigh|max);(fixed|host-inherited);(provider-model|harness-ref)$/;

function granularityOf(virtual: boolean): DelegationBinding["granularity"] {
	return virtual ? "harness-ref" : "provider-model";
}

/** Undefined when an id cannot be percent-encoded (a lone surrogate). */
function formatDelegationReference(binding: DelegationBinding): string | undefined {
	try {
		return `dref1:${encodeURIComponent(binding.provider)}/${encodeURIComponent(binding.model)}@${binding.thinking.level};${binding.thinking.policy};${binding.granularity}`;
	} catch {
		return undefined;
	}
}

/** Accepts only the canonical encoding, so each binding has exactly one valid reference. */
function parseDelegationReference(reference: unknown): DelegationBinding | undefined {
	if (typeof reference !== "string") return undefined;
	const parts = REFERENCE_PATTERN.exec(reference);
	if (!parts) return undefined;
	let provider: string;
	let model: string;
	try {
		provider = decodeURIComponent(parts[1]!);
		model = decodeURIComponent(parts[2]!);
	} catch {
		return undefined;
	}
	const binding: DelegationBinding = {
		provider,
		model,
		granularity: parts[5] as DelegationBinding["granularity"],
		thinking: { policy: parts[4] as DelegationBinding["thinking"]["policy"], level: parts[3] as ThinkingLevel },
	};
	return formatDelegationReference(binding) === reference ? binding : undefined;
}

function sameBinding(left: DelegationBinding, right: DelegationBinding): boolean {
	return (
		left.provider === right.provider &&
		left.model === right.model &&
		left.granularity === right.granularity &&
		left.thinking.policy === right.thinking.policy &&
		left.thinking.level === right.thinking.level
	);
}

/**
 * Whether the settings in force can produce this binding: resolveCore runs against a catalog holding only the
 * approved model, once per explicit request or single effort candidate and, for a fixed binding without a selection
 * while the explicit channel is configured, once more for each of them with the binding's level as request.thinking,
 * so admission never depends on other catalog entries or candidate order and shares every selection rule with resolve.
 */
function admits(
	binding: DelegationBinding,
	model: Model<any>,
	policy: ResolvablePolicy,
	env: DelegationEnvironment,
	options: { selection?: DelegationRequest; dispatched?: boolean },
): boolean {
	const scoped: DelegationEnvironment = {
		...env,
		thinkingLevel:
			options.dispatched && binding.thinking.policy === "host-inherited"
				? binding.thinking.level
				: env.thinkingLevel,
		registry: { getAvailable: () => [model], find: (provider, id) => env.registry.find(provider, id) },
	};
	const attempts: Array<[ResolvablePolicy, DelegationRequest]> = [];
	const addTier = (effort: EffortLevel, thinking?: ThinkingLevel) => {
		const setting = policy.settings[effort];
		if (setting?.state !== "configured" || !setting.candidates) return;
		for (const candidate of setting.candidates.candidates) {
			const single = { ...setting, candidates: { ...setting.candidates, candidates: [candidate] } };
			const request: DelegationRequest = thinking === undefined ? { effort } : { effort, thinking };
			attempts.push([{ ...policy, settings: { ...policy.settings, [effort]: single } }, request]);
		}
	};
	const selection = options.selection;
	if (selection) {
		if (selection.model !== undefined && selection.effort !== undefined) return false;
		if (selection.model !== undefined) attempts.push([policy, { model: selection.model }]);
		else if (selection.effort !== undefined) addTier(selection.effort);
	} else {
		if (policy.explicitModels) attempts.push([policy, { model: `${model.provider}/${model.id}` }]);
		for (const effort of EFFORT_LEVELS) addTier(effort);
		if (policy.explicitModels && binding.thinking.policy === "fixed") {
			const thinking = binding.thinking.level;
			attempts.push([policy, { model: `${model.provider}/${model.id}`, thinking }]);
			for (const effort of EFFORT_LEVELS) addTier(effort, thinking);
		}
	}
	return attempts.some(([candidatePolicy, request]) => {
		const result = resolveCore(candidatePolicy, scoped, request, EFFORT_LEVELS[0]);
		return result.state === "resolved" && result.binding !== undefined && sameBinding(result.binding, binding);
	});
}

/**
 * Stateless contract. A reference deterministically encodes the approved binding and stays valid across reloads
 * and restarts; check re-derives availability and admission from the host catalog and the policy in force.
 * verifyChild holds a child's model and the approved provider's registration to the host's.
 */
export class DelegationContract {
	constructor(private readonly readPolicy: (env: DelegationEnvironment) => DelegationPolicy) {}

	observe(env: DelegationEnvironment) {
		let policy: DelegationPolicy;
		try {
			policy = this.readPolicy(env);
		} catch {
			const native = {
				state: "unavailable" as const,
				reason: "Delegation policy could not be observed.",
			};
			return {
				version: 2 as const,
				scope: "host-managed-delegation",
				routes: { native },
				settings: delegationSettings({}, "unobservable"),
				explicitModels: undefined,
				generation: undefined,
				constraints: null,
				requestFields: [...DELEGATION_REQUEST_FIELDS],
				revision: delegationRevision({ native }),
			};
		}
		return {
			version: 2 as const,
			...structuredClone(policy),
			requestFields: [...DELEGATION_REQUEST_FIELDS],
			revision: delegationRevision(policy),
		};
	}

	resolve(env: DelegationEnvironment, request: DelegationRequest, requiredEffort: EffortLevel): DelegationResolution {
		const resolution = resolveCore(this.observe(env), env, request, requiredEffort);
		if (resolution.state !== "resolved" || !resolution.binding) return resolution;
		const resolutionRef = formatDelegationReference(resolution.binding);
		if (resolutionRef === undefined) {
			const { binding: _binding, grounds: _grounds, ...unresolved } = resolution;
			return {
				...unresolved,
				state: "unavailable",
				reason: "The model id cannot be expressed as a resolution reference.",
			};
		}
		return { ...resolution, resolutionRef };
	}

	/** `dispatched`: the child already issued its first model request, so the host thinking level is no longer compared. */
	check(
		env: DelegationEnvironment,
		reference: string,
		options: { selection?: DelegationRequest; dispatched?: boolean } = {},
	): DelegationCheck {
		const policy = this.observe(env);
		if (policy.routes.native.state !== "available") return { state: "blocked", reason: policy.routes.native.reason };
		const binding = parseDelegationReference(reference);
		if (!binding) return { state: "stale", reason: STALE.format };
		const model = env.registry.find(binding.provider, binding.model);
		if (
			!model ||
			!env.registry.getAvailable().some((entry) => entry.provider === binding.provider && entry.id === binding.model)
		) {
			return { state: "stale", reason: STALE.availability };
		}
		if (granularityOf(env.isVirtual(model)) !== binding.granularity)
			return { state: "stale", reason: STALE.granularity };
		if (!getSupportedThinkingLevels(model).includes(binding.thinking.level as never))
			return { state: "stale", reason: STALE.thinking };
		if (
			!options.dispatched &&
			binding.thinking.policy === "host-inherited" &&
			binding.thinking.level !== env.thinkingLevel
		) {
			return { state: "stale", reason: STALE.hostThinking };
		}
		if (!admits(binding, model, policy, env, { dispatched: options.dispatched }))
			return { state: "stale", reason: STALE.settings };
		const selection = options.selection;
		if (
			selection &&
			(selection.model !== undefined || selection.effort !== undefined) &&
			!admits(binding, model, policy, env, { selection, dispatched: options.dispatched })
		) {
			return { state: "stale", reason: STALE.selection };
		}
		return { state: "ready", binding, descriptor: delegationEndpoint(model) };
	}

	/**
	 * Verifies a child's model against the approval, in order: the binding (provider, id,
	 * granularity, thinking support), the endpoint descriptor against `descriptor` (the parent
	 * registry's, returned by the preceding ready check), then the approved provider's registration
	 * in `providers.child` against `providers.host`. A missing side is `unobservable`.
	 */
	verifyChild(
		reference: string,
		model: Model<any>,
		virtual: boolean,
		descriptor: string,
		providers: { host?: ProviderRegistrationSource; child?: ProviderRegistrationSource },
	): DelegationChildVerification {
		const binding = parseDelegationReference(reference);
		if (
			!binding ||
			binding.provider !== model.provider ||
			binding.model !== model.id ||
			granularityOf(virtual) !== binding.granularity ||
			!getSupportedThinkingLevels(model).includes(binding.thinking.level as never)
		)
			return { ok: false, cause: "binding" };
		if (delegationEndpoint(model) !== descriptor) return { ok: false, cause: "endpoint" };
		if (!providers.host || !providers.child) return { ok: false, cause: "unobservable" };
		const registration = compareProviderRegistrations(
			providers.host,
			providers.child,
			binding.provider,
			binding.model,
		);
		if (registration === "unobservable") return { ok: false, cause: "unobservable" };
		if (registration === "different") return { ok: false, cause: "provider-registration" };
		return { ok: true };
	}

	/** {@link verifyChild} as a boolean; a call without `providers` is false. */
	checkChild(
		reference: string,
		model: Model<any>,
		virtual: boolean,
		descriptor: string,
		providers?: { host?: ProviderRegistrationSource; child?: ProviderRegistrationSource },
	): boolean {
		return this.verifyChild(reference, model, virtual, descriptor, providers ?? {}).ok;
	}
}
