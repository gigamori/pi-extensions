/**
 * Type definitions and constants for the subagent tool.
 */

import type { AgentToolResult, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import type { UsageRecord } from "@earendil-works/pi-coding-agent";
import type {
	AgentScope,
	ChildExtensionsConfig,
	ChildRunManager,
	ChildRunTermination,
	DelegationBinding,
	DelegationContract,
	EffortLevel,
	ExecutionProfiles,
	ExplicitModelChannel,
	PiSendLike,
	ProviderRegistrationSource,
	ThinkingPolicy,
} from "@gigamori/pi-child-session-core";
import { type TSchema, Type } from "typebox";
import { StringEnum } from "./string-enum.js";

// ============================================================================
// Subagent options (injected by host)
// ============================================================================

export type ContextMode = "none" | "inherit" | "handoff";
export type ModelSelectionSource = "call" | "agent" | "parent" | "child-default" | "explicit";

// The execution-profile vocabulary and shapes live in the shared child-session
// core so skill-fork can consume them too; re-exported here for compatibility.
export type {
	EffortLevel,
	ExecutionCandidate,
	ExecutionProfile,
	ExecutionProfiles,
	ExplicitModelChannel,
	ExplicitModelRef,
	ThinkingPolicy,
} from "@gigamori/pi-child-session-core";

export interface SubagentOptions {
	contextMode: ContextMode;
	nested: boolean;
	depthLimit: number;
	/**
	 * Environment default extension set for child sessions (decision 3:
	 * breaking replacement of the old `extensionFactories`; ids ride with the
	 * factories). pi-studio injects its include-set, plus the extensions its main
	 * session loads from settings `packages` and top-level local extensions
	 * (`buildInheritedExtensionEntries`), with defaultAll:true.
	 */
	childExtensions?: ChildExtensionsConfig;
	/**
	 * Called at each invocation with the parent's trust instead of fixing the
	 * set at construction. The CLI resolves the parent's packages once per
	 * session and trust value (`createCliChildExtensionsProvider`); pi-studio
	 * rebuilds its set so a plain `/reload` reaches the next child. Ignored
	 * when `childExtensions` is set.
	 */
	childExtensionsProvider?: (cwd: string, env: { projectTrusted: boolean }) => Promise<ChildExtensionsConfig>;
	/**
	 * Host-injected default for `params.agentScope` when the model omits it.
	 * Resolution order is `params.agentScope ?? opts.agentScope ?? "user"`.
	 * The `SubagentParams` schema default stays `"user"` regardless (no host
	 * injection there), so environments without this option keep prior
	 * behavior unchanged.
	 */
	agentScope?: AgentScope;
	/** Host-validated effort profiles. Omitted means call-level effort selection is disabled. */
	executionProfiles?: ExecutionProfiles;
	/**
	 * Host-authorized explicit per-call model channel. Omitted = off: the `model`
	 * argument is absent from the tool schema, and a `model` that still arrives
	 * (schema validation ignores unknown properties) is rejected fail-closed.
	 */
	explicitModels?: ExplicitModelChannel;
	/** Optional published v2 contract shared with the independent observation tool. */
	delegationContract?: DelegationContract;
	/**
	 * Provider registrations a pinned child's are compared with. Omitted at the top level, where the
	 * launching host's `ctx.modelRegistry` is used; a nested tool receives the top-level host's here,
	 * so a grandchild is compared with the root host rather than with its parent child.
	 */
	rootProviderRegistrations?: ProviderRegistrationSource;
	/** Maximum wait after a child stop request; uses the core default when omitted. */
	stopGraceSeconds?: number;
	/**
	 * Default and upper bound of one delegation in seconds (`pi.childSession.timeoutSeconds`). Used to
	 * build the run manager when `childRuns` is not given; the core default (3300) when omitted.
	 */
	timeoutSeconds?: number;
	/**
	 * Run manager that owns every run this tool starts. Share one per host session so `start`, `wait`,
	 * `status`, `steer` and `stop` see the same runs and the parent's shutdown stops them. Built from
	 * `timeoutSeconds` and `stopGraceSeconds` when omitted.
	 */
	childRuns?: ChildRunManager;
	/**
	 * Where the result of a run started with `operation: "start"` is delivered when nobody is waiting for it
	 * (a follow-up message to the parent). Omitted: the result is only kept in the run record.
	 */
	resultDelivery?: { pi: PiSendLike; customType?: string };
	/**
	 * Records what a child consumed in the parent session `parentKey`: one call per provider/model of each
	 * child (each parallel task and chain step) once the child ends, whatever its outcome, with
	 * `kind: "subagent"` and the agent name as `note`. A foreground run calls it inside the tool call. A run
	 * started with `operation: "start"` calls it only while its result could still be delivered (the live
	 * check of `resultDelivery`), so a host without `resultDelivery` records no usage of started runs. A
	 * throwing sink does not change the run's result. A nested tool is given a sink that writes to its own
	 * child's session, so the outer child's records include it.
	 */
	usageSink?: (record: UsageRecord, target: { parentKey: string }) => void;
	/**
	 * Thresholds behind the `health` flags of `wait` and `status`. `stalledSeconds` defaults to the longest
	 * wait (600), `runawayTokens` to 50000.
	 */
	health?: { stalledSeconds?: number; runawayTokens?: number };
}

/** Operations of the `subagent` tool; `start` (the default at the top level) runs in the background, `run` blocks until the child ends. */
export const SUBAGENT_OPERATIONS = ["run", "start", "wait", "status", "steer", "stop"] as const;
export type SubagentOperation = (typeof SUBAGENT_OPERATIONS)[number];

export const DEFAULT_OPTIONS: SubagentOptions = {
	contextMode: "none",
	nested: false,
	depthLimit: 2,
};

/**
 * Runtime environment for building the tool description's agent catalog
 * (factory time has no live cwd/trust; the host supplies this once it does).
 * Omitted at the `createSubagentTool` call site = `process.cwd()` treated as
 * untrusted, so a "project"/"both" scope is downgraded to "user".
 */
export interface CatalogEnv {
	cwd: string;
	isProjectTrusted: () => boolean;
}

// ============================================================================
// Constants
// ============================================================================

export const MAX_PARALLEL_TASKS = 8;
export const MAX_CONCURRENCY = 4;

// ============================================================================
// Agent types
// ============================================================================

/** `built-in` marks the host-synthesized `general-purpose`, which has no definition file. */
export type AgentSource = "user" | "project" | "built-in";
export type { AgentScope } from "@gigamori/pi-child-session-core";

export interface AgentConfig {
	name: string;
	description: string;
	tools?: string[];
	disallowedTools?: string[];
	extensions?: string[];
	/** Ordered model fallback list (MF1/MF2): single value normalizes to length 1. */
	model?: string[];
	systemPrompt: string;
	source: AgentSource;
	filePath: string;
}

export interface AgentDiscoveryResult {
	agents: AgentConfig[];
	projectAgentsDir: string | null;
}

// ============================================================================
// Result types
// ============================================================================

export interface UsageStats {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	contextTokens: number;
	turns: number;
}

// Unified lineage block embedded in the parent's persisted details, pointing at
// the spawned child session file. Single shape, now owned by the core (L3).
export type { SessionLineage } from "@gigamori/pi-child-session-core";

import type { SessionLineage } from "@gigamori/pi-child-session-core";

// Persisted shape (goes into SubagentDetails, written to the session log). The
// full child transcript is intentionally NOT persisted here (decision #2:
// 縮退) — it now lives in the child session file referenced by sessionLineage.
export interface DelegationEvidence {
	callId: string;
	resolutionRef?: string;
	state: "legacy" | "ready" | "blocked" | "stale" | "mismatch";
	startState: "never_started" | "session_created" | "prompt_entered" | "model_requested";
	childSessionId?: string;
	approved?: DelegationBinding;
	selectionArguments: { model?: string; effort?: EffortLevel; expectedResolution?: string };
	dispatched: Array<{ provider: string; model: string; thinking: string }>;
	reported: Array<{
		provider: string;
		model: string;
		modelSource: "provider-response" | "message-model" | "unknown";
		requestedModel: string;
		responseModel?: string;
		thinking: string;
		thinkingSource: "harness-request" | "unknown";
		providerThinkingLevel?: string;
	}>;
	reason?: string;
}

export interface SingleResult {
	agent: string;
	agentSource: AgentSource | "unknown";
	task: string;
	exitCode: number;
	usage: UsageStats;
	model?: string;
	modelProvider?: string;
	modelSource?: ModelSelectionSource;
	/** Verbatim `model` argument when one was supplied, parallel to requestedEffort. */
	requestedModel?: string;
	requestedEffort?: EffortLevel;
	thinkingPolicy?: ThinkingPolicy;
	thinkingLevel?: ThinkingLevel;
	stopReason?: string;
	errorMessage?: string;
	step?: number;
	sessionLineage?: SessionLineage;
	/** Fail-visible child-setup warnings (unknown declared extensions, unresolved tool names, …). */
	warnings?: string[];
	termination?: ChildRunTermination;
	delegation?: DelegationEvidence;
}

// Runtime-only superset: carries the collected child transcript so the tool can
// build its output text / aggregate usage. Stripped to SingleResult by
// makeDetails before persistence.
export interface RunningResult extends SingleResult {
	messages: Message[];
}

export interface SubagentDetails {
	mode: "single" | "parallel" | "chain";
	agentScope: AgentScope;
	projectAgentsDir: string | null;
	results: SingleResult[];
	/** C2 trust-gate downgrade warning(s), recorded once per call (not per-result). */
	scopeWarnings?: string[];
	callId?: string;
	rejection?: { state: "stale" | "blocked"; startState: "never_started"; reason: string };
	/** Invocation-level termination, aggregated for parallel and chain. */
	termination?: ChildRunTermination;
	/** Present on `start`, `wait`, `status`, `steer` and `stop`: the run the call is about. */
	run?: SubagentRunDetails;
}

/** Machine-readable summary of a run operation (the same facts as the result text). */
export interface SubagentRunDetails {
	operation: Exclude<SubagentOperation, "run">;
	runId?: string;
	state?: string;
	timedOut?: boolean;
	found?: boolean;
	ok?: boolean;
	confirmed?: boolean;
	reason?: string;
	health?: { stalled: boolean; runaway: boolean; reasons: string[] };
	status?: Record<string, unknown>;
}

export type OnUpdateCallback = (partial: AgentToolResult<SubagentDetails>) => void;

// ============================================================================
// Parameter schemas (TypeBox)
// ============================================================================

function buildEffortSchema(efforts: EffortLevel[]): TSchema | undefined {
	if (efforts.length === 0) return undefined;
	return Type.Optional(
		StringEnum(efforts as [EffortLevel, ...EffortLevel[]], {
			description:
				"Execution effort selected by task difficulty. basic: mechanical extraction or transformation. pro: normal analysis, implementation, or writing. ultra: design, diagnosis, or critical review. The host selects the concrete model and thinking depth. Omit to use the agent model policy, then the parent model.",
		}),
	);
}

function buildModelSchema(channel: ExplicitModelChannel | undefined): TSchema | undefined {
	if (channel === undefined) return undefined;
	let description =
		"Explicit model for this child, relayed verbatim from the user. Pass the exact model id (ids may contain slashes) or provider/id. Matching is case-sensitive and generation aliases like sonnet are not applied. Do not invent a model ID; an unknown or ambiguous id returns an error listing the available models.";
	if (channel.source === "list") {
		const entries = channel.models
			.map((ref) => (ref.provider === undefined ? ref.model : `${ref.provider}/${ref.model}`))
			.join(", ");
		description += ` Configured models: ${entries}.`;
	}
	return Type.Optional(Type.String({ description }));
}

function buildTaskItem(efforts: EffortLevel[], model: TSchema | undefined): TSchema {
	const effort = buildEffortSchema(efforts);
	return Type.Object({
		agent: Type.String({ description: "Name of the agent to invoke" }),
		task: Type.String({ description: "Task to delegate to the agent" }),
		expectedResolution: Type.Optional(
			Type.String({ description: "Approved delegation_contract resolutionRef for this task." }),
		),
		cwd: Type.Optional(
			Type.String({
				description:
					"Working directory is fixed to the parent session root; do not set. Supplying any other path rejects this task.",
			}),
		),
		...(effort ? { effort } : {}),
		...(model ? { model } : {}),
	});
}

function buildChainItem(efforts: EffortLevel[], model: TSchema | undefined): TSchema {
	const effort = buildEffortSchema(efforts);
	return Type.Object({
		agent: Type.String({ description: "Name of the agent to invoke" }),
		task: Type.String({ description: "Task with optional {previous} placeholder for prior output" }),
		expectedResolution: Type.Optional(
			Type.String({ description: "Approved delegation_contract resolutionRef for this step." }),
		),
		cwd: Type.Optional(
			Type.String({
				description:
					"Working directory is fixed to the parent session root; do not set. Supplying any other path rejects this task.",
			}),
		),
		...(effort ? { effort } : {}),
		...(model ? { model } : {}),
	});
}

const AgentScopeSchema = StringEnum(["user", "project", "both"] as const, {
	description:
		'Which agent directories to use. Default: "user" unless the host configures a different default via SubagentOptions.agentScope. Use "both" to include project-local agents (downgraded to "user" if the workspace is not trusted).',
	default: "user",
});

const ContextModeSchema = StringEnum(["none", "inherit", "handoff"] as const, {
	description:
		'Context injection mode. "none": fresh context (default). "inherit": inherit parent conversation history. "handoff": inject handoff text between system prompt and task.',
});

export function buildSubagentParams(efforts: EffortLevel[], explicitModels?: ExplicitModelChannel): TSchema {
	const effort = buildEffortSchema(efforts);
	const model = buildModelSchema(explicitModels);
	return Type.Object({
		operation: Type.Optional(
			StringEnum(SUBAGENT_OPERATIONS, {
				description:
					"start (default at the top level): launch in the background and return a runId at once. run (the default in a nested subagent): launch and block until the child ends; use it for a short child only. wait / status / steer / stop: act on a run started with start; they take runId and no agent, task, tasks or chain.",
			}),
		),
		runId: Type.Optional(
			Type.String({ description: "Run id returned by operation=start (wait, status, steer, stop)." }),
		),
		waitSeconds: Type.Optional(
			Type.Number({
				description:
					"operation=wait: seconds to wait for the run to end before returning its status (positive; capped at the host's longest wait, 600 by default).",
				exclusiveMinimum: 0,
			}),
		),
		message: Type.Optional(
			Type.String({
				description:
					"operation=steer: text delivered to the child. Omit to send the standard wrap-up message (record progress at the next stopping point, then answer with a summary).",
			}),
		),
		agent: Type.Optional(Type.String({ description: "Name of the agent to invoke (for single mode)" })),
		task: Type.Optional(Type.String({ description: "Task to delegate (for single mode)" })),
		expectedResolution: Type.Optional(
			Type.String({
				description:
					"Approved delegation_contract resolutionRef. Single mode only; use item-level fields in parallel/chain. Omit model/effort to use exactly that binding.",
			}),
		),
		tasks: Type.Optional(
			Type.Array(buildTaskItem(efforts, model), { description: "Array of {agent, task} for parallel execution" }),
		),
		chain: Type.Optional(
			Type.Array(buildChainItem(efforts, model), { description: "Array of {agent, task} for sequential execution" }),
		),
		agentScope: Type.Optional(AgentScopeSchema),
		cwd: Type.Optional(
			Type.String({
				description:
					"Working directory is fixed to the parent session root; do not set. Supplying any other path rejects this task (single mode).",
			}),
		),
		contextMode: Type.Optional(ContextModeSchema),
		handoff: Type.Optional(
			Type.String({
				description:
					"Handoff text to inject (for handoff mode). Parent LLM should expand any template slots before passing.",
			}),
		),
		nested: Type.Optional(Type.Boolean({ description: "Allow this subagent to spawn nested subagents" })),
		depthLimit: Type.Optional(
			Type.Number({
				description: "Maximum recursion depth for nested subagents (default: 2)",
				minimum: 0,
				maximum: 8,
			}),
		),
		timeout: Type.Optional(
			Type.Number({
				description:
					"Deadline for the entire invocation in seconds (positive, finite, at most the host's delegation limit, `pi.childSession.timeoutSeconds`, 3300 by default). Parallel and chain share one deadline; omit for the host default, which is that limit.",
				exclusiveMinimum: 0,
				maximum: 2147483,
			}),
		),
		...(effort ? { effort } : {}),
		...(model ? { model } : {}),
	});
}

export const SubagentParams: TSchema = buildSubagentParams([]);
