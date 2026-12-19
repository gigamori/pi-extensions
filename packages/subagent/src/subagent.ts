/**
 * SDK-based subagent tool.
 *
 * Spawns isolated AgentSession instances in-process via createAgentSession(),
 * with context mode support (none/inherit/handoff), CC vocabulary compatibility,
 * and nested subagent recursion.
 */

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Message, Model } from "@earendil-works/pi-ai";
import { getApiProvider } from "@earendil-works/pi-ai/compat";
import {
	type AgentToolResult,
	type AgentToolUpdateCallback,
	createAgentSessionFromServices,
	type ExtensionContext,
	ModelRegistry,
	type SessionManager,
	type ToolDefinition,
	type UsageRecord,
} from "@earendil-works/pi-coding-agent";
import {
	aggregateChildUsage,
	applyToolClamp,
	applyWebToolsExtensionDeclaration,
	buildCatalog,
	buildChildServicesKey,
	buildExplicitModelPalette,
	buildToolClampAllowlist,
	type ChildExtensionsConfig,
	type ChildRunContext,
	type ChildRunManager,
	type ChildRunObservedSession,
	type ChildRunScope,
	type ChildRunTermination,
	type ChildUsageRecord,
	type ChildWebTools,
	CLAUDE_AGENT_SDK_PACKAGE_ID,
	type CachedServices as CoreCachedServices,
	childSessionConstructionOptions,
	createChildRunManager,
	createChildSessionManager,
	createChildSessionWithWebTools,
	type DelegationCheck,
	type DelegationChildVerification,
	DelegationContract,
	type DelegationRequest,
	type ExplicitModelChannel,
	explainUnrunnableModel,
	formatChildRunOutcomeLine,
	formatExecutionEffortError,
	formatExplicitModelError,
	formatUnhonoredDenyWarnings,
	formatWidenedToolWarnings,
	getChildServices,
	getChildServicesEventBus,
	getFinalOutput,
	type InheritedModel,
	isModelRunnable,
	type ParentSessionRef,
	type ProviderRegistrationSource,
	parseExecutionProfiles,
	parseExplicitModelChannel,
	readChildWebToolsMode,
	releaseChildServices,
	resolveDeclaredDenylist,
	resolveExecutionCandidate,
	resolveExplicitModel,
	resolveInheritedModel,
	resolveModelCascade,
	selectExtensions,
	terminateChildSession,
} from "@gigamori/pi-child-session-core";
import { Type } from "typebox";
import { discoverAgents } from "./agents.js";
import { mapWithConcurrencyLimit } from "./concurrency.js";
import { createDelegationContractTool, delegationEnvironment, delegationTarget } from "./delegation.js";
import { buildSubagentDescription } from "./description.js";
import { createPinnedPayloadGuard } from "./payload-guard.js";
import { buildPrepareArguments } from "./prepare.js";
import { DEFAULT_RUNAWAY_TOKENS, executeRunOperation, pinnedEvidenceLine } from "./run-operations.js";
import {
	type AgentConfig,
	type AgentScope,
	buildSubagentParams,
	type CatalogEnv,
	type ContextMode,
	DEFAULT_OPTIONS,
	type DelegationEvidence,
	type EffortLevel,
	type ExecutionProfiles,
	MAX_CONCURRENCY,
	MAX_PARALLEL_TASKS,
	type OnUpdateCallback,
	type RunningResult,
	type SingleResult,
	SUBAGENT_OPERATIONS,
	type SubagentDetails,
	type SubagentOptions,
	type SubagentParams,
} from "./types.js";

// makeDetails accepts either a runtime RunningResult (has messages) or an
// already-stripped SingleResult (from an onUpdate round-trip); it strips
// messages either way before persisting.
type PersistableResult = SingleResult & { messages?: Message[] };
type InheritedMessage = Exclude<Parameters<SessionManager["appendMessage"]>[0], { role: "system" }>;

// ============================================================================
// cwd enforcement
// ============================================================================

/** Thrown when a subagent invocation requests a working directory other than the session root. */
export class CwdRejected extends Error {
	constructor(
		public readonly supplied: string,
		public readonly sessionRoot: string,
	) {
		super(`cwd '${supplied}' rejected: subagent runs in session root '${sessionRoot}' only.`);
		this.name = "CwdRejected";
	}
}

/**
 * Normalize a path for comparison. Both operands MUST go through this identical
 * rule (F3): resolve against the session root first (so relative inputs are
 * anchored to the root, not process.cwd()), then realpath when the path exists,
 * then case-fold on win32. A one-sided realpath would misjudge symlinked roots
 * and Windows case differences.
 */
function normalizeCwd(p: string, sessionRoot: string): string {
	const abs = path.resolve(sessionRoot, p);
	let resolved: string;
	try {
		resolved = fs.realpathSync.native(abs);
	} catch {
		resolved = abs;
	}
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Enforce that a subagent's working directory is the parent session root.
 *
 * Returns `sessionRoot` when `supplied` is undefined or resolves to the root;
 * throws {@link CwdRejected} for any other path. This is the single chokepoint
 * for the three invocation paths (single / parallel / chain), all of which flow
 * through runSingleAgent.
 */
export function resolveEnforcedCwd(supplied: string | undefined, sessionRoot: string): string {
	if (supplied === undefined) return sessionRoot;
	if (normalizeCwd(supplied, sessionRoot) === normalizeCwd(sessionRoot, sessionRoot)) return sessionRoot;
	throw new CwdRejected(supplied, sessionRoot);
}

/**
 * C1/C2: resolve the effective agentScope and apply the project-trust gate.
 *
 * Resolution order (C1): `paramsScope ?? optsScope ?? "user"` — the LLM-supplied
 * param wins, then the host-injected {@link SubagentOptions.agentScope} default,
 * then "user" (the SubagentParams schema default is unaffected).
 *
 * Trust gate (C2): agent def bodies become the child session's system prompt,
 * so an effective scope that would reach project-local `.pi/agents/` ("project"
 * or "both") is downgraded to "user" when the workspace is untrusted, with a
 * fail-visible warning. `isProjectTrusted` is only invoked when the resolved
 * scope would need it, so hosts/tests that omit it for a "user"-only path are
 * unaffected.
 */
export function resolveEffectiveAgentScope(
	paramsScope: AgentScope | undefined,
	optsScope: AgentScope | undefined,
	isProjectTrusted: () => boolean,
): { scope: AgentScope; warnings: string[] } {
	const requested: AgentScope = paramsScope ?? optsScope ?? "user";
	if ((requested === "project" || requested === "both") && !isProjectTrusted()) {
		return {
			scope: "user",
			warnings: [
				`agentScope '${requested}' requested but the project is not trusted — downgraded to 'user' (project-local .pi/agents/ excluded)`,
			],
		};
	}
	return { scope: requested, warnings: [] };
}

// ============================================================================
// Isolated services (道2) — construction/cache/termination live in
// @gigamori/pi-child-session-core; this file keeps only the S1 warn seam and the
// exported cache-key wrapper.
// ============================================================================

export type CachedServices = CoreCachedServices;

/** This package's own id: never loaded into its own child sessions (decision 7). */
const SELF_PACKAGE_ID = "@gigamori/pi-subagent";

// S1 warn seam: surface bridged-provider gaps once per session instead of
// silently degrading. Reset via resetBridgedWarn() on session_start (index.ts).
let s1Warned = false;
function warnBridgedOnce(message: string): void {
	if (s1Warned) return;
	s1Warned = true;
	console.warn(`[subagent] ${message}`);
}

/** Reset the S1 warn-once flag; call on session_start. */
export function resetBridgedWarn(): void {
	s1Warned = false;
}

/** The api-registry question of the S1 predicate, asked of this bundle's pi-ai instance. */
const hasApiProvider = (api: string): boolean => Boolean(getApiProvider(api));

/**
 * Cache key for a subagent's services bundle (core §3.6 key: cwd + declared extensions + system prompt + trust, decision 21).
 * A subagent child loads skills, so the key is the skills-enabled one.
 */
export function buildSubagentServicesKey(
	cwd: string,
	systemPrompt: string,
	extensionIds?: string[],
	projectTrusted = true,
): string {
	return buildChildServicesKey(cwd, systemPrompt, extensionIds, projectTrusted, true);
}

/** Fail-visible child-setup warnings, formatted for inclusion in the tool result text (§3.2). */
function warningLines(result: SingleResult): string {
	return result.warnings?.length ? `${result.warnings.map((w) => `[subagent] warning: ${w}`).join("\n")}\n\n` : "";
}

function errorTermination(scope: ChildRunScope, message: string): ChildRunTermination {
	return {
		outcome: "error",
		startedAt: scope.startedAt,
		...(scope.deadlineAt ? { deadlineAt: scope.deadlineAt } : {}),
		...(scope.stopCause ? { cause: scope.stopCause } : {}),
		...(scope.stopRequestedAt ? { stopRequestedAt: scope.stopRequestedAt } : {}),
		returnedAt: new Date().toISOString(),
		errorMessage: message,
	};
}

function aggregateTermination(scope: ChildRunScope, results: RunningResult[]): ChildRunTermination {
	const terminations = results.map(
		(r) => r.termination ?? errorTermination(scope, r.errorMessage ?? "Child result has no termination"),
	);
	const outcomes = terminations.map((t) =>
		t.outcome === "not_started" && scope.stopRequestedAt ? "stopped" : t.outcome,
	);
	const outcome = outcomes.includes("stop_unconfirmed")
		? "stop_unconfirmed"
		: outcomes.includes("stopped")
			? "stopped"
			: outcomes.includes("error") || outcomes.includes("not_started")
				? "error"
				: "completed";
	const descendants = [...new Set(terminations.flatMap((t) => t.unconfirmedDescendants ?? []))].sort();
	return {
		outcome,
		...(scope.stopCause ? { cause: scope.stopCause } : {}),
		startedAt: scope.startedAt,
		...(scope.deadlineAt ? { deadlineAt: scope.deadlineAt } : {}),
		...(scope.stopRequestedAt ? { stopRequestedAt: scope.stopRequestedAt } : {}),
		returnedAt: new Date().toISOString(),
		...(descendants.length ? { unconfirmedDescendants: descendants } : {}),
		...(outcome === "error" ? { errorMessage: terminations.find((t) => t.outcome === "error")?.errorMessage } : {}),
		...(outcome === "stop_unconfirmed"
			? { unconfirmedReason: terminations.find((t) => t.outcome === "stop_unconfirmed")?.unconfirmedReason }
			: {}),
	};
}

/**
 * Hands each provider/model's consumption of an ended child (its entries after `seedLength`) to `record`.
 * A failure is warned and never reaches the run's result.
 */
function recordChildUsage(
	record: (usage: UsageRecord) => void,
	sessionManager: SessionManager,
	seedLength: number,
	agentName: string,
): void {
	let records: ChildUsageRecord[];
	try {
		records = aggregateChildUsage(sessionManager.getEntries(), seedLength);
	} catch (error) {
		console.warn(`[subagent] child usage not recorded: ${error instanceof Error ? error.message : String(error)}`);
		return;
	}
	for (const { provider, model, usage } of records) {
		try {
			record({ kind: "subagent", provider, model, usage, note: agentName });
		} catch (error) {
			console.warn(
				`[subagent] child usage not recorded for ${provider}/${model}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
}

function resultOutput(result: RunningResult): string {
	const output = getFinalOutput(result.messages);
	const stopped =
		result.termination?.outcome === "stopped" ||
		result.termination?.outcome === "stop_unconfirmed" ||
		result.termination?.outcome === "not_started";
	return (
		warningLines(result) +
		(stopped && output ? `(partial output before stop)\n${output}` : output || result.errorMessage || "(no output)")
	);
}

// ============================================================================
// Single agent execution (in-process via SDK)
// ============================================================================

interface RunSingleAgentOptions {
	defaultCwd: string;
	agents: AgentConfig[];
	agentName: string;
	task: string;
	cwd: string | undefined;
	step: number | undefined;
	scope: ChildRunScope;
	onUpdate: OnUpdateCallback | undefined;
	makeDetails: (results: PersistableResult[]) => SubagentDetails;
	// Parent anchors captured eagerly at execute() (L2; undefined getters when
	// the host session is in-memory, e.g. tests). When the parent has a file,
	// the child is persisted to <parentDir>/subagents/.
	parent: ParentSessionRef | undefined;
	hostModelRegistry: ModelRegistry;
	ctxModel: Model<any> | undefined;
	/** Set when ctxModel replaced a virtual host model; surfaced only if the child actually inherits it. */
	inheritedModelWarning: string | undefined;
	ctxThinkingLevel: import("@earendil-works/pi-agent-core").ThinkingLevel | undefined;
	contextMode: ContextMode;
	handoffText: string | undefined;
	parentMessages: InheritedMessage[] | undefined;
	nested: boolean;
	depthLimit: number;
	depth: number;
	childExtensions: ChildExtensionsConfig;
	servicesCache: Map<string, CachedServices>;
	/** Decision 21: threaded through to getChildServices for the child settingsManager's trust. */
	projectTrusted: boolean;
	/** Host-injected agentScope default (SubagentOptions.agentScope), propagated to nested subagent tools so a deeper level inherits the same host default rather than falling back to schema "user". */
	hostAgentScope: AgentScope | undefined;
	executionProfiles: ExecutionProfiles;
	explicitModels: ExplicitModelChannel | undefined;
	effort: EffortLevel | undefined;
	/** Raw `model` argument (single param, tasks[] item, or chain[] step); blank/undefined means unspecified. */
	modelParam: string | undefined;
	stopGraceSeconds: number | undefined;
	callId: string;
	expectedResolution: string | undefined;
	delegationContract: DelegationContract | undefined;
	/** SubagentOptions.rootProviderRegistrations; `launchContext.modelRegistry` when undefined. */
	rootProviderRegistrations: ProviderRegistrationSource | undefined;
	launchContext: ExtensionContext;
	agentScope: AgentScope;
	/** Called once the child session exists; the returned function is called when this child is over. */
	observe?: (session: ChildRunObservedSession) => () => void;
	/** Shared with nested subagent tools so every level uses the same limits. */
	childRuns: ChildRunManager;
	/** Records this child's usage once it ends (the invocation's `usageSink`, already gated); undefined records nothing. */
	recordUsage: ((record: UsageRecord) => void) | undefined;
}

const REGISTRATION_DIFFERS =
	"The child runtime's provider registration differs from the host's for the approved provider.";
const REGISTRATION_UNOBSERVABLE = "This runtime cannot compare provider registrations for the approved model.";

/** The approval failure for a child verification that failed for a provider registration reason. */
function registrationFailure(
	verification: Exclude<DelegationChildVerification, { ok: true }>,
): Exclude<DelegationCheck, { state: "ready" }> | undefined {
	if (verification.cause === "provider-registration") return { state: "stale", reason: REGISTRATION_DIFFERS };
	if (verification.cause === "unobservable") return { state: "blocked", reason: REGISTRATION_UNOBSERVABLE };
	return undefined;
}

async function runSingleAgent(opts: RunSingleAgentOptions): Promise<RunningResult> {
	const {
		defaultCwd,
		agents,
		agentName,
		task,
		cwd,
		step,
		scope,
		onUpdate,
		makeDetails,
		parent,
		hostModelRegistry,
		ctxModel,
		inheritedModelWarning,
		ctxThinkingLevel,
		contextMode,
		handoffText,
		parentMessages,
		nested,
		depthLimit,
		depth,
		childExtensions,
		servicesCache,
		projectTrusted,
		hostAgentScope,
		executionProfiles,
		explicitModels,
		effort,
		modelParam,
		stopGraceSeconds,
	} = opts;

	const currentResult: RunningResult = {
		agent: agentName,
		agentSource: "unknown",
		task,
		exitCode: 0,
		messages: [],
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			cost: 0,
			contextTokens: 0,
			turns: 0,
		},
		...(effort === undefined ? {} : { requestedEffort: effort }),
		...(modelParam === undefined || modelParam.trim() === "" ? {} : { requestedModel: modelParam }),
		step,
		delegation: {
			callId: opts.callId,
			resolutionRef: opts.expectedResolution,
			state: opts.expectedResolution === undefined ? "legacy" : "ready",
			startState: "never_started",
			selectionArguments: { model: modelParam, effort, expectedResolution: opts.expectedResolution },
			dispatched: [],
			reported: [],
		},
	};
	const evidence = currentResult.delegation!;
	let session: Awaited<ReturnType<typeof createAgentSessionFromServices>>["session"] | undefined;
	let launchSealed = false;

	const reject = (message: string): RunningResult => {
		currentResult.exitCode = 1;
		currentResult.errorMessage = message;
		currentResult.termination = errorTermination(scope, message);
		return currentResult;
	};

	const failApproval = (check: Exclude<DelegationCheck, { state: "ready" }>) => {
		launchSealed = true;
		if (session) {
			scope.requestStop("delegation");
			session.clearQueue();
			void session.abort().catch((error) => console.warn("[subagent] approval abort failed:", error));
		}
		evidence.state = check.state;
		evidence.reason = check.reason;
		return reject(`${check.state}: ${check.reason}`);
	};

	const agent = agents.find((a) => a.name === agentName);
	if (!agent) {
		if (opts.expectedResolution !== undefined) {
			const checked = opts.delegationContract?.check(
				delegationEnvironment(opts.launchContext),
				opts.expectedResolution,
			);
			return failApproval(
				checked?.state === "blocked"
					? checked
					: opts.delegationContract
						? { state: "stale", reason: "Approved agent is no longer available." }
						: { state: "blocked", reason: "No published contract can verify this expectedResolution." },
			);
		}
		const available = agents.map((a) => a.name).join(", ") || "none";
		return reject(`Unknown agent: ${agentName}. Available agents: ${available}.`);
	}
	currentResult.agentSource = agent.source;
	const checkApproval = (options?: { selection?: DelegationRequest; dispatched?: boolean }): DelegationCheck => {
		if (!opts.delegationContract || !opts.expectedResolution)
			return { state: "blocked", reason: "No published contract can verify this expectedResolution." };
		const env = delegationEnvironment(opts.launchContext);
		const liveAgent = discoverAgents(env.cwd, env.projectTrusted ? opts.agentScope : "user").agents.find(
			(entry) => entry.name === agentName,
		);
		if (!liveAgent) return { state: "stale", reason: "Approved agent is no longer available." };
		const checked = opts.delegationContract.check(env, opts.expectedResolution, options);
		if (
			checked.state === "ready" &&
			delegationTarget(liveAgent, opts.agentScope) !== delegationTarget(agent, opts.agentScope)
		)
			return {
				state: "stale",
				reason: "The execution agent snapshot no longer matches the current approved definition.",
			};
		return checked;
	};
	let approval: Extract<DelegationCheck, { state: "ready" }> | undefined;
	if (opts.expectedResolution !== undefined) {
		const checked = checkApproval(
			modelParam === undefined && effort === undefined ? undefined : { selection: { model: modelParam, effort } },
		);
		if (checked.state !== "ready") return failApproval(checked);
		approval = checked;
		evidence.approved = structuredClone(checked.binding);
	}

	let effectiveCwd: string;
	try {
		effectiveCwd = resolveEnforcedCwd(cwd, defaultCwd);
	} catch (e) {
		if (e instanceof CwdRejected) {
			return reject(e.message);
		}
		throw e;
	}

	const emitUpdate = () => {
		onUpdate?.({
			content: [{ type: "text", text: getFinalOutput(currentResult.messages) || "(running...)" }],
			details: makeDetails([currentResult]),
		});
	};

	let childSessionId: string | undefined;
	let childSessionManager: SessionManager | undefined;
	// Entry count of the child after the inherit seed and before its first prompt; set once the run is entered.
	let seedLength: number | undefined;
	let unsub: (() => void) | undefined;
	let managedByCore = false;
	let web: ChildWebTools | undefined;
	let unobserve: (() => void) | undefined;
	// Leased bundle, released in finally once this child is terminated. Kept
	// (never released) while the child may still run; a kept lease only makes
	// the next child on the key build its own bundle.
	let servicesLease: CachedServices | undefined;
	try {
		const { allowedTools, widened } = buildToolClampAllowlist(agent.tools);
		const { disallowedTools, unhonoredSpecifiers } = resolveDeclaredDenylist(agent.disallowedTools);

		// Build the user prompt (案2): the agent's static role is moved to the
		// session system prompt via appendSystemPrompt; only handoff + task remain.
		const promptParts: string[] = [];
		if (contextMode === "handoff" && handoffText) {
			promptParts.push(handoffText);
		}
		promptParts.push(`Task: ${task}`);
		const fullPrompt = promptParts.join("\n\n");

		const nativeChildAvailable = nested && depth < depthLimit;
		const hostRegistrations: ProviderRegistrationSource =
			opts.rootProviderRegistrations ?? opts.launchContext.modelRegistry;
		const childContract = opts.delegationContract
			? new DelegationContract((env) => {
					const parentPolicy = opts.delegationContract!.observe(delegationEnvironment(opts.launchContext));
					if (!parentPolicy.constraints) throw new Error("Parent policy is unobservable.");
					const nativeAvailable =
						nativeChildAvailable && Boolean(session?.getCallableToolNames().includes("subagent"));
					// Named policy fields only: presentation fields on the parent observation
					// must not enter the child policy or its revision.
					return {
						version: parentPolicy.version,
						revision: parentPolicy.revision,
						scope: "child-session-host-managed-delegation",
						routes: {
							native:
								parentPolicy.routes.native.state !== "available"
									? parentPolicy.routes.native
									: nativeAvailable
										? { state: "available", reason: "Nested native tool is callable." }
										: {
												state: "unavailable",
												reason: "Nested native tool is absent, clamped out, or depth capped.",
											},
						},
						settings: parentPolicy.settings,
						explicitModels: parentPolicy.explicitModels,
						generation: parentPolicy.generation,
						constraints: { ...parentPolicy.constraints, cwd: env.cwd, depthLimit },
					};
				})
			: undefined;

		// Nested subagent: include subagent tool in child session when allowed.
		// The same services cache is threaded down so nested forks reuse bundles.
		// 0.68.0: built-in tools go by NAME (tools: string[]); the nested subagent
		// tool is a ToolDefinition and rides on customTools instead.
		const customTools = nativeChildAvailable
			? [
					createSubagentTool(
						{
							contextMode: "none",
							nested,
							depthLimit,
							childExtensions,
							stopGraceSeconds,
							childRuns: opts.childRuns,
							agentScope: hostAgentScope,
							executionProfiles,
							explicitModels,
							delegationContract: childContract,
							rootProviderRegistrations: hostRegistrations,
							// D4: a grandchild's usage goes into this child's session, where this child's own record counts it.
							usageSink: (record) => {
								childSessionManager!.appendUsage(
									record.kind,
									record.provider,
									record.model,
									record.usage,
									record.note,
								);
							},
						},
						depth + 1,
						servicesCache,
						{ cwd: defaultCwd, isProjectTrusted: () => projectTrusted },
						() => childSessionId!,
					),
				]
			: [];
		if (childContract) customTools.push(createDelegationContractTool(childContract, hostAgentScope) as any);

		// Fail-visible warnings (propagation §3.2): collected AND surfaced in the
		// tool result text / persisted details, not only on the host console.
		const childWarnings: string[] = [];
		const warn = (m: string) => {
			childWarnings.push(m);
			console.warn(`[subagent] ${m}`);
		};

		// extensions: declaration (agent def) resolved against the environment
		// default set — omitted = default set, [] = load nothing (decision 17),
		// explicit = subset (decision 11).
		// D9 (agent-sdk-web-v1 §8.2, DR2): an allowlisted CC WebSearch/WebFetch
		// brings the Claude Agent SDK extension unless webTools is off (read with
		// the child cwd and trust); an omitted declaration under defaultAll:false
		// becomes [SDK id], and under the CLI's declared-only SDK the default ids
		// plus the SDK. Applied before selection so the cache key includes it.
		const catalog = buildCatalog(childExtensions.entries);
		const declaredExtensions = applyWebToolsExtensionDeclaration(agent.extensions, {
			tools: agent.tools,
			defaultAll: childExtensions.defaultAll,
			catalog,
			excludedIds: [SELF_PACKAGE_ID],
			readMode: () => (childExtensions.readWebToolsMode ?? readChildWebToolsMode)(effectiveCwd, projectTrusted),
		}).extensions;
		const selection = selectExtensions(catalog, declaredExtensions, {
			defaultAll: childExtensions.defaultAll,
			excludedIds: [SELF_PACKAGE_ID],
			warn,
		});

		// 道2 (§3.3): fresh isolated services (noExtensions + declared-only load),
		// cached per (cwd, systemPrompt, extensions). The agent role rides on
		// appendSystemPrompt (案2); host bridged providers sync once at build.
		const agentSystemPrompt =
			agent.systemPrompt.trim() +
			(childContract
				? `\n\nHost delegation availability: ${JSON.stringify({ version: 2, nativeTool: nativeChildAvailable && !disallowedTools?.includes("subagent") ? "present" : "absent", observationTool: "delegation_contract (subject to the agent tool allowlist)" })}`
				: "");
		const servicesKey = buildSubagentServicesKey(effectiveCwd, agentSystemPrompt, selection.ids, projectTrusted);
		let pendingServices: Promise<CachedServices> | undefined;
		const preparedServices = await scope.beforeStart(() => {
			pendingServices = getChildServices(servicesCache, {
				cwd: effectiveCwd,
				systemPrompt: agentSystemPrompt,
				extensionIds: selection.ids,
				additionalExtensionPaths: selection.paths,
				extensionFactories: selection.factories,
				hostModelRegistry,
				warn: warnBridgedOnce,
				projectTrusted,
				lease: true,
				// The child loads skills like a top-level session in this cwd; recursion is
				// stopped by nativeChildAvailable (no nested subagent tool), not by skill disablement.
				loadSkills: true,
			});
			return pendingServices;
		});
		if (preparedServices.termination) {
			// A stop that won the race leaves the acquisition running; release it when it lands.
			pendingServices?.then(releaseChildServices, () => {});
			currentResult.exitCode = 1;
			currentResult.termination = preparedServices.termination;
			return currentResult;
		}
		const services = preparedServices.value;
		servicesLease = services;

		const childModelRegistry = new ModelRegistry(services.modelRuntime);
		let model: Model<any> | undefined;
		let thinkingLevel: import("@earendil-works/pi-agent-core").ThinkingLevel | undefined;
		const modelInput = modelParam !== undefined && modelParam.trim() !== "" ? modelParam.trim() : undefined;
		if (approval) {
			const binding = approval.binding;
			model = childModelRegistry.find(binding.provider, binding.model);
			const verification =
				model && isModelRunnable(model, services.modelRuntime, hasApiProvider)
					? opts.delegationContract!.verifyChild(
							opts.expectedResolution!,
							model,
							!services.modelRuntime.getPhysicalModel(model.provider, model.id),
							approval.descriptor,
							{ host: hostRegistrations, child: services.modelRuntime },
						)
					: undefined;
			if (!model || !verification?.ok) {
				return failApproval(
					(verification && !verification.ok && registrationFailure(verification)) || {
						state: "stale",
						reason: "Child runtime does not have the approved model binding.",
					},
				);
			}
			thinkingLevel = binding.thinking.level;
			currentResult.model = model.id;
			currentResult.modelProvider = model.provider;
			currentResult.modelSource = "call";
			currentResult.thinkingPolicy = binding.thinking.policy === "fixed" ? binding.thinking.level : "inherit";
		} else if (modelInput !== undefined) {
			// pi's argument validation ignores properties the schema omits, so a
			// `model` can arrive even with the channel off. Mirror the effort guard:
			// fail closed instead of silently cascading to the declared/parent model.
			if (explicitModels === undefined) {
				return reject("Explicit model channel is not configured.");
			}
			const palette = buildExplicitModelPalette({
				channel: explicitModels,
				registry: childModelRegistry,
				isRunnable: (candidate) => isModelRunnable(candidate, services.modelRuntime, hasApiProvider),
				warn,
			});
			const resolved = resolveExplicitModel(modelInput, palette);
			if (resolved.status !== "resolved") {
				return reject(formatExplicitModelError(modelInput, resolved, palette));
			}
			model = resolved.model;
			// Same rule as a declared model: an explicitly named model carries no
			// thinking policy of its own, so it inherits the host session's
			// level.
			thinkingLevel = ctxThinkingLevel;
			currentResult.model = model.id;
			currentResult.modelProvider = model.provider;
			currentResult.modelSource = "explicit";
			currentResult.thinkingPolicy = "inherit";
		} else if (effort !== undefined) {
			const profile = executionProfiles[effort];
			if (!profile) {
				return reject(`Execution effort '${effort}' is not configured by this host.`);
			}
			const resolved = resolveExecutionCandidate(profile, childModelRegistry, ctxThinkingLevel);
			if (!resolved) {
				return reject(formatExecutionEffortError(effort, profile.candidates));
			}
			model = resolved.model;
			thinkingLevel = resolved.thinkingLevel;
			currentResult.model = model.id;
			currentResult.modelProvider = model.provider;
			currentResult.modelSource = "call";
			currentResult.thinkingPolicy = resolved.candidate.thinking;
		} else {
			const declaredModels = agent.model ?? [];
			const resolved = resolveModelCascade(declaredModels, childModelRegistry, ctxModel);
			model = resolved.model;
			if (resolved.usedFallback && declaredModels.length > 0) {
				warn(
					`declared model(s) '${declaredModels.join(", ")}' did not resolve — falling back to '${ctxModel?.id ?? "(none)"}'`,
				);
			}
			if (resolved.usedFallback && inheritedModelWarning !== undefined) warn(inheritedModelWarning);
			if (model) {
				currentResult.model = model.id;
				currentResult.modelProvider = model.provider;
				currentResult.modelSource = resolved.usedFallback ? "parent" : "agent";
				// A declared model carries no thinking policy of its own, so it
				// inherits the host session's level rather than silently taking a
				// child-session default (design D4; same rule as skill-fork).
				thinkingLevel = ctxThinkingLevel;
				currentResult.thinkingPolicy = "inherit";
			}
		}

		// S1: if the child runtime cannot stream the resolved model (unknown provider, or an
		// api only this pi-ai instance's registry could serve and it has none), the run
		// throws / degrades — warn once.
		const unrunnable = model && explainUnrunnableModel(model, services.modelRuntime, hasApiProvider);
		if (unrunnable) {
			warnBridgedOnce(`${unrunnable} — the subagent may yield no output`);
		}

		if (approval) {
			const checked = checkApproval();
			if (checked.state !== "ready") return failApproval(checked);
			approval = checked;
		}

		// L1/L2: child persisted under <parentDir>/subagents/ with the durable
		// child-side session-lineage entry written BEFORE the run (invisible to
		// /resume). In-memory parent → in-memory child, no lineage.
		const child = createChildSessionManager({
			kind: "subagent",
			cwd: effectiveCwd,
			goal: task,
			parent,
		});
		childSessionId = child.sessionManager.getSessionId();
		childSessionManager = child.sessionManager;
		evidence.childSessionId = childSessionId;
		evidence.startState = "session_created";
		if (child.lineage) {
			currentResult.sessionLineage = child.lineage;
		}

		// Web tools (agent-sdk-web-v1 §7.3): only when the SDK extension is
		// selected, its definitions are prepared before creation and ride on
		// customTools next to the consumer's own; the created session is then
		// attached (a name that appeared meanwhile discards it and retries once).
		const created = await createChildSessionWithWebTools({
			scope,
			web: selection.ids.includes(CLAUDE_AGENT_SDK_PACKAGE_ID)
				? {
						eventBus: getChildServicesEventBus(services),
						services,
						sessionManager: child.sessionManager,
						cwd: effectiveCwd,
						projectTrusted,
						warn,
					}
				: undefined,
			customTools: customTools as ToolDefinition[],
			create: async (tools) =>
				(
					await createAgentSessionFromServices({
						services,
						model,
						...(thinkingLevel === undefined ? {} : { thinkingLevel }),
						customTools: tools,
						sessionManager: child.sessionManager,
						...childSessionConstructionOptions(),
					})
				).session,
			sessionId: childSessionId,
		});
		web = created.web;
		if (created.termination) {
			// A stop that won the race leaves session creation running; that session
			// would bind the bundle's runtime after a release, so the lease is kept.
			servicesLease = undefined;
			currentResult.exitCode = 1;
			currentResult.termination = created.termination;
			return currentResult;
		}
		session = created.session;
		unobserve = opts.observe?.(session);
		if (model === undefined) {
			currentResult.modelSource = "child-default";
			currentResult.model = session.model?.id;
			currentResult.modelProvider = session.model?.provider;
		}
		currentResult.thinkingLevel = session.thinkingLevel;
		if (!session.model) {
			return reject("No child model is available from the child session defaults.");
		}

		// #20 案B, single core implementation: an EXPLICIT frontmatter `tools:`
		// list is a permission ALLOWLIST over the whole child registry
		// (extension tools included; custom names like `wiki_write` resolve
		// against the registry). `tools:` omitted = inherit EVERY tool
		// (decision 10; inheritAll activates the full getAllTools set, since
		// construction alone would only activate read/bash/edit/write);
		// `tools: []` = allow nothing (decision 17).
		// alwaysAllow comes from the consumer's own customTools only (the nested
		// subagent tool), never from the delivered Web tools (§7.3 step 4).
		let activeTools = applyToolClamp(session, {
			allowedTools,
			disallowedTools,
			alwaysAllow: customTools.filter((t) => t.name === "subagent").map((t) => t.name),
			inheritAll: true,
			warn,
		});
		// Child Web gate after the clamp: removal only (§7.5).
		if (web.definitions.length > 0) {
			web.gate(session);
			activeTools = session.getActiveToolNames();
		}

		// Decision 19: a CC argument specifier cannot be honoured by pi's tool
		// layer, so the grant is wider than declared. Report it on the same
		// fail-visible channel as the clamp's own warnings.
		for (const line of formatWidenedToolWarnings(widened, activeTools ?? [])) warn(line);
		// Decision 20: the mirror case for disallowedTools — a specifier cannot
		// narrow a denial either, so it is dropped from the denylist and reported
		// separately rather than silently doing nothing.
		for (const line of formatUnhonoredDenyWarnings(unhonoredSpecifiers, activeTools ?? [])) warn(line);

		if (childWarnings.length > 0) {
			currentResult.warnings = childWarnings;
		}

		// Seed conversation once; child prompt and executable tools remain authoritative.
		if (contextMode === "inherit" && parentMessages && parentMessages.length > 0) {
			for (const message of parentMessages) child.sessionManager.appendMessage(message);
			session.refreshContext();
		}

		if (approval && (!session.agent || typeof session.agent.streamFunction !== "function")) {
			return failApproval({ state: "blocked", reason: "This runtime cannot enforce the guarded stream entry." });
		}
		const approvedToolNames = new Set(session.getActiveToolNames?.() ?? []);
		if (session.agent && typeof session.agent.streamFunction === "function") {
			const stream = session.agent.streamFunction;
			session.agent.streamFunction = (requested, context, options) => {
				const verify = () => {
					if (launchSealed) throw new Error(evidence.reason ?? "Delegation launch is sealed.");
					if (approval) {
						// A stop is the run's own end, not an approval failure: refuse the call but leave the evidence as it is.
						if (scope.stopRequestedAt) {
							throw new Error("Delegation stopped; this model call was not dispatched.");
						}
						const checked = checkApproval({ dispatched: evidence.startState === "model_requested" });
						if (checked.state !== "ready") {
							failApproval(checked);
							throw new Error(evidence.reason);
						}
						approval = checked;
						if (session!.getActiveToolNames().some((name) => !approvedToolNames.has(name))) {
							failApproval({
								state: "stale",
								reason: "Child tools widened after the approved agent declaration was clamped.",
							});
							throw new Error(evidence.reason);
						}
						const binding = approval.binding;
						const physical = binding.granularity === "provider-model";
						const providers = { host: hostRegistrations, child: services.modelRuntime };
						const selected = session!.model
							? opts.delegationContract!.verifyChild(
									opts.expectedResolution!,
									session!.model,
									session!.model.api === "pi-virtual",
									approval.descriptor,
									providers,
								)
							: undefined;
						const dispatched =
							selected?.ok && physical
								? opts.delegationContract!.verifyChild(
										opts.expectedResolution!,
										requested,
										false,
										approval.descriptor,
										providers,
									)
								: selected;
						if (!dispatched?.ok) {
							failApproval(
								(dispatched && !dispatched.ok && registrationFailure(dispatched)) || {
									state: "stale",
									reason: "The selected or dispatched model descriptor changed after approval.",
								},
							);
							throw new Error(evidence.reason);
						}
						if (
							session!.model?.provider !== binding.provider ||
							session!.model?.id !== binding.model ||
							session!.thinkingLevel !== binding.thinking.level ||
							(physical &&
								(requested.provider !== binding.provider ||
									requested.id !== binding.model ||
									(options?.reasoning ?? "off") !== binding.thinking.level))
						) {
							failApproval({
								state: "stale",
								reason: "Model or thinking changed after approval and before stream entry.",
							});
							throw new Error(evidence.reason);
						}
					}
				};
				verify();
				evidence.startState = "model_requested";
				evidence.dispatched.push({
					provider: requested.provider,
					model: requested.id,
					thinking: options?.reasoning ?? "off",
				});
				return stream(
					requested,
					context,
					approval
						? {
								...options,
								onPayload: createPinnedPayloadGuard(
									options?.onPayload,
									(payloadModel) => {
										verify();
										if (
											!payloadModel ||
											payloadModel.provider !== requested.provider ||
											payloadModel.id !== requested.id
										) {
											failApproval({
												state: payloadModel ? "stale" : "blocked",
												reason: "The native payload model differs from the guarded stream entry.",
											});
											throw new Error(evidence.reason);
										}
									},
									failApproval,
								),
							}
						: options,
				);
			};
		}

		// Collect events
		unsub = session.subscribe((event: any) => {
			if (event.type === "message_end" && event.message) {
				const msg = event.message as Message;
				currentResult.messages.push(msg);

				if (msg.role === "assistant") {
					const responseModel =
						typeof msg.responseModel === "string" && msg.responseModel.trim() ? msg.responseModel : undefined;
					const reported: DelegationEvidence["reported"][number] = {
						provider: msg.provider || "unknown",
						model: responseModel ?? (msg.model || "unknown"),
						modelSource: responseModel ? "provider-response" : msg.model ? "message-model" : "unknown",
						requestedModel: msg.model || "unknown",
						...(responseModel === undefined ? {} : { responseModel }),
						thinking: msg.thinkingLevel ?? "unknown",
						thinkingSource: msg.thinkingLevel === undefined ? "unknown" : "harness-request",
						...(msg.providerThinkingLevel === undefined
							? {}
							: { providerThinkingLevel: msg.providerThinkingLevel }),
					};
					evidence.reported.push(reported);
					const dispatched = evidence.dispatched.at(-1);
					if (
						approval &&
						dispatched &&
						((reported.provider !== "unknown" && reported.provider !== dispatched.provider) ||
							(reported.model !== "unknown" && reported.model !== dispatched.model) ||
							(reported.thinking !== "unknown" && reported.thinking !== dispatched.thinking))
					) {
						evidence.state = "mismatch";
						evidence.reason = "Reported model/thinking differs from the approved dispatch.";
						launchSealed = true;
						scope.requestStop("delegation");
						session!.clearQueue();
						void session!.abort().catch((error) => console.warn("[subagent] mismatch abort failed:", error));
					}
					currentResult.usage.turns++;
					const usage = (msg as any).usage;
					if (usage) {
						currentResult.usage.input += usage.input || 0;
						currentResult.usage.output += usage.output || 0;
						currentResult.usage.cacheRead += usage.cacheRead || 0;
						currentResult.usage.cacheWrite += usage.cacheWrite || 0;
						currentResult.usage.cost += usage.cost?.total || 0;
						currentResult.usage.contextTokens = usage.totalTokens || 0;
					}
					if ((msg as any).stopReason) currentResult.stopReason = (msg as any).stopReason;
					if ((msg as any).errorMessage) currentResult.errorMessage = (msg as any).errorMessage;
				}
				emitUpdate();
			}

			if (event.type === "tool_result_end" && event.message) {
				currentResult.messages.push(event.message as Message);
				emitUpdate();
			}
		});

		// Core owns the abort seal and post-settlement teardown, including late settlement.
		if (approval) {
			const checked = checkApproval();
			if (checked.state !== "ready") return failApproval(checked);
		}
		managedByCore = true;
		// Held back until run settles: if run throws, the child's teardown is unknown.
		const runLease = servicesLease;
		servicesLease = undefined;
		seedLength = child.sessionManager.getEntries().length;
		const termination = await scope.run(session, fullPrompt, undefined, () => {
			evidence.startState = "prompt_entered";
		});
		currentResult.termination = termination;
		if (termination.outcome !== "completed") currentResult.exitCode = 1;
		if (termination.errorMessage) currentResult.errorMessage = termination.errorMessage;
		if (evidence.state === "blocked" || evidence.state === "stale" || evidence.state === "mismatch") {
			currentResult.exitCode = 1;
			currentResult.errorMessage = `${evidence.state}: ${evidence.reason}`;
			currentResult.termination = {
				...termination,
				outcome: termination.outcome === "completed" ? "error" : termination.outcome,
				errorMessage: currentResult.errorMessage,
			};
		}
		if (termination.outcome === "stop_unconfirmed") servicesCache.delete(servicesKey);
		else servicesLease = runLease;
		return currentResult;
	} catch (e) {
		return reject(e instanceof Error ? e.message : String(e));
	} finally {
		if (approval) launchSealed = true;
		if (unsub) unsub();
		unobserve?.();
		// Whatever the outcome (completed, error, stopped, timed out): the child consumed what its entries show.
		if (opts.recordUsage && childSessionManager && seedLength !== undefined) {
			recordChildUsage(opts.recordUsage, childSessionManager, seedLength, agentName);
		}
		if (session && !managedByCore) {
			// A child that never entered core.run still needs the old teardown path.
			await terminateChildSession(session, childSessionId);
		}
		// Abort running Web queries of this child and drop its record (§7.3 step 6).
		if (web) await web.release();
		if (servicesLease) releaseChildServices(servicesLease);
	}
}

// ============================================================================
// Agent catalog (description + prepareArguments snapshot)
// ============================================================================

export interface AgentCatalog {
	agents: AgentConfig[];
	names: Set<string>;
	effectiveScope: AgentScope;
	/** True when a host-requested "project"/"both" scope was downgraded to "user" by the trust gate. */
	downgraded: boolean;
}

/**
 * Build the agent snapshot backing both the tool description and
 * `prepareArguments`' CC alias resolution.
 *
 * The scope goes through the trust gate: `opts.agentScope` "project"/"both"
 * is downgraded to "user" unless `catalogEnv.isProjectTrusted()` is true.
 */
export function buildAgentCatalog(opts: SubagentOptions, catalogEnv: CatalogEnv): AgentCatalog {
	const { scope: effectiveScope, warnings } = resolveEffectiveAgentScope(
		undefined,
		opts.agentScope,
		catalogEnv.isProjectTrusted,
	);
	let agents: AgentConfig[] = [];
	try {
		agents = discoverAgents(catalogEnv.cwd, effectiveScope).agents;
	} catch {
		agents = [];
	}
	return { agents, names: new Set(agents.map((a) => a.name)), effectiveScope, downgraded: warnings.length > 0 };
}

// ============================================================================
// Factory: creates the ToolDefinition bound to model state
// ============================================================================

/**
 * `catalogEnv` omitted: the catalog is built from `process.cwd()` treated as
 * untrusted, so a "project"/"both" `agentScope` is downgraded to "user".
 */
export function createSubagentTool(
	options?: SubagentOptions,
	depth?: number,
	servicesCache: Map<string, CachedServices> = new Map(),
	catalogEnv?: CatalogEnv,
	parentRunId?: () => string,
) {
	const opts = { ...DEFAULT_OPTIONS, ...options };
	const childRuns =
		opts.childRuns ??
		createChildRunManager({
			...(opts.timeoutSeconds === undefined ? {} : { timeoutSeconds: opts.timeoutSeconds }),
			...(opts.stopGraceSeconds === undefined ? {} : { stopGraceSeconds: opts.stopGraceSeconds }),
		});
	// A nested tool runs inside a child's turn and only blocks (it takes no `start`); the top level starts a background run.
	const defaultOperation = (depth ?? 0) > 0 ? "run" : "start";
	const healthThresholds = {
		stalledSeconds: opts.health?.stalledSeconds ?? childRuns.maxWaitSeconds,
		runawayTokens: opts.health?.runawayTokens ?? DEFAULT_RUNAWAY_TOKENS,
	};
	const parsedProfiles = parseExecutionProfiles(opts.executionProfiles);
	if (parsedProfiles.errors.length > 0) {
		console.warn(`[subagent] invalid execution profiles: ${parsedProfiles.errors.join("; ")}`);
	}
	const executionProfiles = parsedProfiles.profiles;
	const parsedChannel = parseExplicitModelChannel(opts.explicitModels);
	if (parsedChannel.errors.length > 0) {
		console.warn(`[subagent] invalid explicit models channel: ${parsedChannel.errors.join("; ")}`);
	}
	const explicitModels = parsedChannel.channel;
	const effortLevels = Object.keys(executionProfiles) as EffortLevel[];
	const currentDepth = depth ?? 0;
	const catalog = buildAgentCatalog(opts, catalogEnv ?? { cwd: process.cwd(), isProjectTrusted: () => false });
	const description = buildSubagentDescription(
		catalog.agents,
		catalog.effectiveScope,
		catalog.downgraded,
		effortLevels,
		explicitModels,
		{
			timeoutSeconds: childRuns.timeoutSeconds,
			maxWaitSeconds: childRuns.maxWaitSeconds,
			steerAfterSeconds: childRuns.steerAfterSeconds,
			steerRemainingSeconds: childRuns.steerRemainingSeconds,
			runawayTokens: healthThresholds.runawayTokens,
			resultDelivery: opts.resultDelivery !== undefined,
		},
	);
	const prepareArguments = buildPrepareArguments(catalog.names);
	const parameters = buildSubagentParams(effortLevels, explicitModels);

	const tool = {
		name: "subagent",
		label: "Subagent",
		description,
		promptSnippet:
			"Launch a new agent in a separate session. Modes: single / parallel / chain. Context modes: none / inherit / handoff. Set nested: true only when the child needs further delegation. A call starts a background run and returns a runId at once; poll it with operation wait, and stop it if health.stalled or health.runaway is true. Pass operation run only for a short child that should block until it ends.",
		promptGuidelines: [
			"For subagent, a call without operation starts a background run and does not block you: poll it with operation wait (waitSeconds up to the host limit) until it ends. Send operation steer once status shows steer.due, and operation stop when health.stalled or health.runaway is true. Use operation run only for a short child that should block until it ends.",
			"For subagent, choose contextMode before writing the task: inherit for parent-conversation dependencies, none for self-contained work, handoff for selected context.",
			"For subagent, set nested only when the child must delegate independent work; keep leaf tasks non-nested.",
			...(effortLevels.length === 0
				? []
				: [
						`For subagent, choose effort from ${effortLevels.join(", ")} by task difficulty; do not invent a model ID or thinking level.`,
					]),
			...(explicitModels === undefined
				? []
				: [
						"For subagent, relay `model` verbatim only when the user explicitly named a model; pass the exact id (or provider/id) and never invent or abbreviate one.",
					]),
		],
		parameters,
		prepareArguments,

		async execute(
			_toolCallId: string,
			params: any,
			signal: AbortSignal | undefined,
			onUpdateParam: AgentToolUpdateCallback<SubagentDetails> | undefined,
			ctx: ExtensionContext,
		): Promise<AgentToolResult<SubagentDetails>> {
			params = structuredClone(params);
			// A started run outlives this tool call: no progress updates after the call has returned.
			const background = (params.operation ?? defaultOperation) === "start";
			const onUpdate = background ? undefined : onUpdateParam;
			const callId = _toolCallId || randomUUID();
			const pinned = [params, ...(params.tasks ?? []), ...(params.chain ?? [])].some(
				(item: any) => item.expectedResolution !== undefined,
			);
			const livePolicy =
				pinned && opts.delegationContract ? opts.delegationContract.observe(delegationEnvironment(ctx)) : undefined;
			const limits = livePolicy?.constraints;
			const stopGraceSeconds = limits?.stopGraceSeconds ?? opts.stopGraceSeconds;
			const effectiveTimeout =
				params.timeout !== undefined ? params.timeout : (limits?.defaultTimeoutSeconds ?? undefined);
			const timeoutSupplied = Object.hasOwn(params, "timeout");
			const validTimeout =
				typeof effectiveTimeout === "number" &&
				Number.isFinite(effectiveTimeout) &&
				effectiveTimeout > 0 &&
				effectiveTimeout <= 2147483;
			// A rejection made while the run is being started is returned to the caller as it is; the run it
			// leaves in the manager is not delivered a second time.
			let starting = true;
			let startRejection: AgentToolResult<SubagentDetails> | undefined;
			const invoke = async (context: ChildRunContext): Promise<AgentToolResult<SubagentDetails>> => {
				const scope = context.scope;
				try {
					// Decision 21: read once — used both for the C2 scope gate below and
					// threaded to getChildServices so the child's own settingsManager
					// reflects the real trust value (untrusted also withholds the child's
					// project-local settings.json, not just .pi/agents/).
					const projectTrusted = ctx.isProjectTrusted();
					const { scope: agentScope, warnings: scopeWarnings } = resolveEffectiveAgentScope(
						params.agentScope,
						opts.agentScope,
						() => projectTrusted,
					);
					if (scopeWarnings.length > 0) {
						for (const w of scopeWarnings) console.warn(`[subagent] ${w}`);
					}

					const discovery = discoverAgents(ctx.cwd, agentScope);
					const agents = discovery.agents;

					// Resolve context mode: per-call param > global option > "none"
					const contextMode: ContextMode = params.contextMode ?? opts.contextMode;
					const handoffText: string | undefined = params.handoff;
					const nested: boolean = (livePolicy?.constraints?.nested ?? opts.nested) && (params.nested ?? true);
					const hostDepthLimit = livePolicy?.constraints?.depthLimit ?? opts.depthLimit;
					const depthLimit: number = Math.min(Math.max(0, params.depthLimit ?? hostDepthLimit), hostDepthLimit);

					// Fork mode: extract parent messages from session manager
					let parentMessages: InheritedMessage[] | undefined;
					if (contextMode === "inherit") {
						try {
							parentMessages = ctx.sessionManager.getBranch().flatMap((entry) => {
								if (entry.type !== "message") return [];
								const message = entry.message;
								return message.role === "user" ||
									message.role === "assistant" ||
									message.role === "toolResult" ||
									message.role === "custom" ||
									message.role === "bashExecution"
									? [message]
									: [];
							});
						} catch {
							parentMessages = undefined;
						}
					}

					// L2: capture parent anchor VALUES eagerly — the live ctx accessors
					// die on a mid-flight host replacement (later chain/parallel children
					// would otherwise crash instead of degrading to in-memory).
					const parent: ParentSessionRef | undefined = (() => {
						try {
							const sm = ctx.sessionManager as any;
							const file = sm?.getSessionFile?.() as string | undefined;
							if (!file) return undefined;
							const id = sm?.getSessionId?.() as string | undefined;
							const leafId = (sm?.getLeafId?.() as string | null | undefined) ?? null;
							return {
								getSessionFile: () => file,
								getSessionId: id !== undefined ? () => id : undefined,
								getLeafId: () => leafId,
							};
						} catch {
							return undefined;
						}
					})();

					// A virtual host model has no registration in a child runtime: a child that
					// inherits it would fail its first request. Resolved once, eagerly, for the
					// same reason as the parent anchors above.
					const inheritedModel: InheritedModel = (() => {
						try {
							return resolveInheritedModel(ctx.model, ctx.modelRegistry, () => ctx.sessionManager.getBranch());
						} catch {
							return { model: ctx.model };
						}
					})();

					const hasChain = (params.chain?.length ?? 0) > 0;
					const hasTasks = (params.tasks?.length ?? 0) > 0;
					const hasSingle = Boolean(params.agent && params.task);
					const modeCount = Number(hasChain) + Number(hasTasks) + Number(hasSingle);

					const makeDetails =
						(mode: "single" | "parallel" | "chain") =>
						(results: PersistableResult[], termination?: ChildRunTermination): SubagentDetails => ({
							mode,
							callId,
							agentScope,
							projectAgentsDir: discovery.projectAgentsDir,
							// Strip the child transcript before persisting (decision #2 縮退).
							results: results.map(({ messages: _messages, ...rest }) => ({
								...rest,
								...(rest.delegation ? { delegation: structuredClone(rest.delegation) } : {}),
							})),
							...(scopeWarnings.length > 0 ? { scopeWarnings } : {}),
							...(termination ? { termination } : {}),
						});

					// One exit formatter for validation, single, chain and parallel. Ordinary
					// success stays byte-for-byte unchanged; the decision-B conditions put
					// outcome (then task lines) ahead of even the scope warning.
					const prependScopeWarnings = (
						text: string,
						termination: ChildRunTermination,
						rows: RunningResult[] = [],
					): string => {
						const showOutcome =
							timeoutSupplied ||
							scope.stopRequestedAt !== undefined ||
							termination.outcome === "error" ||
							Boolean(termination.unconfirmedDescendants?.length);
						const lines = showOutcome
							? [
									formatChildRunOutcomeLine(termination),
									...rows.map((r, index) =>
										formatChildRunOutcomeLine(
											r.termination ??
												errorTermination(scope, r.errorMessage ?? "Child result has no termination"),
											"subagent",
											{ index: r.step ?? index + 1, agent: r.agent },
										),
									),
								]
							: [];
						lines.push(...scopeWarnings.map((w) => `[subagent] warning: ${w}`));
						return lines.length ? `${lines.join("\n")}\n\n${text}` : text;
					};

					const mode: "single" | "parallel" | "chain" = hasChain ? "chain" : hasTasks ? "parallel" : "single";
					const validationResult = (
						message: string,
						rejectionState?: "blocked" | "stale",
					): AgentToolResult<SubagentDetails> => {
						const termination = errorTermination(scope, message);
						const rejection: AgentToolResult<SubagentDetails> = {
							content: [{ type: "text", text: prependScopeWarnings(message, termination) }],
							details: {
								...makeDetails(mode)([], termination),
								...(rejectionState
									? {
											rejection: {
												state: rejectionState,
												startState: "never_started" as const,
												reason: message,
											},
										}
									: {}),
							},
						};
						if (starting) startRejection = rejection;
						return rejection;
					};

					if (limits) {
						const positive = (value: number) => Number.isFinite(value) && value > 0;
						if (
							!positive(limits.maxTimeoutSeconds) ||
							limits.maxTimeoutSeconds > 2147483 ||
							!Number.isInteger(limits.maxParallelTasks) ||
							limits.maxParallelTasks < 1 ||
							limits.maxParallelTasks > MAX_PARALLEL_TASKS ||
							!Number.isInteger(limits.maxConcurrency) ||
							limits.maxConcurrency < 1 ||
							limits.maxConcurrency > MAX_CONCURRENCY ||
							!Number.isInteger(limits.depthLimit) ||
							limits.depthLimit < 0 ||
							!positive(limits.stopGraceSeconds) ||
							(limits.defaultTimeoutSeconds !== null &&
								(!positive(limits.defaultTimeoutSeconds) ||
									limits.defaultTimeoutSeconds > limits.maxTimeoutSeconds)) ||
							limits.skills !== "enabled" ||
							limits.tools !== "agent-declaration-clamp" ||
							normalizeCwd(limits.cwd, ctx.cwd) !== normalizeCwd(ctx.cwd, ctx.cwd)
						)
							return validationResult(
								"Published delegation constraints are invalid or unsupported by this entry.",
								"blocked",
							);
						if (validTimeout && effectiveTimeout > limits.maxTimeoutSeconds)
							return validationResult("Requested timeout exceeds the published delegation limit.", "blocked");
						if (hasTasks && params.tasks.length > limits.maxParallelTasks)
							return validationResult("Parallel task count exceeds the published delegation limit.", "blocked");
					}

					// Reject placement and value even when an upstream schema ignores unknown
					// properties (or execute is invoked directly). No services are built.
					if (params.tasks?.some((item: any) => item && Object.hasOwn(item, "timeout")))
						return validationResult("Invalid parameters. Set timeout at the top level, not as tasks[].timeout.");
					if (params.chain?.some((step: any) => step && Object.hasOwn(step, "timeout")))
						return validationResult("Invalid parameters. Set timeout at the top level, not as chain[].timeout.");
					if (timeoutSupplied && !validTimeout)
						return validationResult(
							"Invalid timeout: must be a positive finite number of seconds at most 2147483.",
						);
					if (validTimeout && effectiveTimeout > childRuns.timeoutSeconds)
						return validationResult(
							`Requested timeout exceeds the delegation limit of ${childRuns.timeoutSeconds} seconds (pi.childSession.timeoutSeconds).`,
						);
					if (background && currentDepth > 0)
						return validationResult(
							"operation=start is available to the top-level session only; a nested subagent runs its children with operation=run (the default there).",
						);
					if (modeCount !== 1) {
						const available = agents.map((a) => a.name).join(", ") || "none";
						return validationResult(
							`Invalid parameters. Provide exactly one mode:\n  single   -> { "agent": "...", "task": "..." }\n  parallel -> { "tasks": [{ "agent": "...", "task": "..." }, ...] }\n  chain    -> { "chain": [{ "agent": "...", "task": "..." }, ...] }\nAvailable agents: ${available}`,
						);
					}
					if (params.effort !== undefined && params.model !== undefined)
						return validationResult("Invalid parameters. Pass either effort or model, not both.");
					if (hasTasks && params.effort !== undefined)
						return validationResult(
							"Invalid parameters. Set effort on each parallel task as tasks[].effort, not at the top level.",
						);
					if (hasChain && params.effort !== undefined)
						return validationResult(
							"Invalid parameters. Set effort on each chain step as chain[].effort, not at the top level.",
						);
					if (hasTasks && params.model !== undefined)
						return validationResult(
							"Invalid parameters. Set model on each parallel task as tasks[].model, not at the top level.",
						);
					if (hasChain && params.model !== undefined)
						return validationResult(
							"Invalid parameters. Set model on each chain step as chain[].model, not at the top level.",
						);
					if (hasTasks && params.tasks.some((item: any) => item.effort !== undefined && item.model !== undefined))
						return validationResult("Invalid parameters. Pass either effort or model on each task, not both.");
					if (hasChain && params.chain.some((step: any) => step.effort !== undefined && step.model !== undefined))
						return validationResult(
							"Invalid parameters. Pass either effort or model on each chain step, not both.",
						);
					if ((hasTasks || hasChain) && params.expectedResolution !== undefined)
						return validationResult("Set expectedResolution on each task/step, not at the top level.");
					if (
						[params, ...(params.tasks ?? []), ...(params.chain ?? [])].some(
							(item: any) =>
								item.expectedResolution !== undefined &&
								(typeof item.expectedResolution !== "string" || !item.expectedResolution.trim()),
						)
					)
						return validationResult("expectedResolution must be a non-empty resolution reference.");
					if (hasTasks && params.tasks.length > MAX_PARALLEL_TASKS)
						return validationResult(
							`Too many parallel tasks (${params.tasks.length}). Max is ${MAX_PARALLEL_TASKS}.`,
						);

					// Environment default extension set (decision 11): load only after
					// validation. A slow provider must not outlive the invocation deadline.
					let childExtensions: ChildExtensionsConfig = opts.childExtensions ?? { entries: [], defaultAll: false };
					if (!opts.childExtensions && opts.childExtensionsProvider) {
						try {
							const prepared = await scope.beforeStart(() =>
								opts.childExtensionsProvider!(ctx.cwd, { projectTrusted }),
							);
							if (prepared.termination) {
								const termination = prepared.termination;
								return {
									content: [{ type: "text", text: prependScopeWarnings("(no output)", termination) }],
									details: makeDetails(mode)([], termination),
								};
							}
							childExtensions = prepared.value;
						} catch (error) {
							return validationResult(error instanceof Error ? error.message : String(error));
						}
					}

					// ---------- Chain mode ----------
					if (params.chain && params.chain.length > 0) {
						const results: RunningResult[] = [];
						let previousOutput = "";

						for (let i = 0; i < params.chain.length; i++) {
							const step = params.chain[i];
							const taskWithContext = step.task.replace(/\{previous\}/g, () => previousOutput);

							const chainUpdate: OnUpdateCallback | undefined = onUpdate
								? (partial) => {
										const currentResult = partial.details?.results[0];
										if (currentResult) {
											onUpdate({
												content: partial.content,
												details: makeDetails("chain")([...results, currentResult]),
											});
										}
									}
								: undefined;

							const result = await runSingleAgent({
								defaultCwd: ctx.cwd,
								agents,
								agentName: step.agent,
								task: taskWithContext,
								cwd: step.cwd,
								step: i + 1,
								scope,
								onUpdate: chainUpdate,
								makeDetails: makeDetails("chain"),
								parent,
								hostModelRegistry: ctx.modelRegistry,
								ctxModel: inheritedModel.model,
								inheritedModelWarning: inheritedModel.warning,
								ctxThinkingLevel: ctx.thinkingLevel,
								contextMode,
								handoffText,
								parentMessages,
								nested,
								depthLimit,
								depth: currentDepth,
								childExtensions,
								servicesCache,
								projectTrusted,
								hostAgentScope: opts.agentScope,
								executionProfiles,
								explicitModels,
								effort: step.effort,
								modelParam: step.model,
								callId,
								expectedResolution: step.expectedResolution,
								delegationContract: opts.delegationContract,
								rootProviderRegistrations: opts.rootProviderRegistrations,
								launchContext: ctx,
								agentScope,
								stopGraceSeconds,
								observe: (child) => context.attach(child),
								childRuns,
								recordUsage,
							});
							results.push(result);

							const isError =
								result.exitCode !== 0 || result.stopReason === "error" || result.stopReason === "aborted";
							if (isError) {
								const stopped =
									result.termination?.outcome === "stopped" ||
									result.termination?.outcome === "stop_unconfirmed" ||
									result.termination?.outcome === "not_started";
								const errorMsg = stopped
									? resultOutput(result)
									: `${warningLines(result)}${result.errorMessage || getFinalOutput(result.messages) || "(no output)"}`;
								const termination = aggregateTermination(scope, results);
								return {
									content: [
										{
											type: "text",
											text: prependScopeWarnings(
												`Chain stopped at step ${i + 1} (${step.agent}): ${errorMsg}`,
												termination,
												results,
											),
										},
									],
									details: makeDetails("chain")(results, termination),
								};
							}
							previousOutput = getFinalOutput(result.messages);
						}
						const lastResult = results[results.length - 1]!;
						const termination = aggregateTermination(scope, results);
						return {
							content: [
								{ type: "text", text: prependScopeWarnings(resultOutput(lastResult), termination, results) },
							],
							details: makeDetails("chain")(results, termination),
						};
					}

					// ---------- Parallel mode ----------
					if (params.tasks && params.tasks.length > 0) {
						const allResults: RunningResult[] = new Array(params.tasks.length);
						for (let i = 0; i < params.tasks.length; i++) {
							allResults[i] = {
								agent: params.tasks[i].agent,
								agentSource: "unknown",
								task: params.tasks[i].task,
								exitCode: -1,
								messages: [],
								usage: {
									input: 0,
									output: 0,
									cacheRead: 0,
									cacheWrite: 0,
									cost: 0,
									contextTokens: 0,
									turns: 0,
								},
							};
						}

						const emitParallelUpdate = () => {
							if (onUpdate) {
								const running = allResults.filter((r) => r.exitCode === -1).length;
								const done = allResults.filter((r) => r.exitCode !== -1).length;
								onUpdate({
									content: [
										{
											type: "text",
											text: `Parallel: ${done}/${allResults.length} done, ${running} running...`,
										},
									],
									details: makeDetails("parallel")([...allResults]),
								});
							}
						};

						const results = await mapWithConcurrencyLimit(
							params.tasks,
							limits?.maxConcurrency ?? MAX_CONCURRENCY,
							async (t: any, index: number) => {
								const result = await runSingleAgent({
									defaultCwd: ctx.cwd,
									agents,
									agentName: t.agent,
									task: t.task,
									cwd: t.cwd,
									step: undefined,
									scope,
									onUpdate: onUpdate ? () => emitParallelUpdate() : undefined,
									makeDetails: makeDetails("parallel"),
									parent,
									hostModelRegistry: ctx.modelRegistry,
									ctxModel: inheritedModel.model,
									inheritedModelWarning: inheritedModel.warning,
									ctxThinkingLevel: ctx.thinkingLevel,
									contextMode,
									handoffText,
									parentMessages,
									nested,
									depthLimit,
									depth: currentDepth,
									childExtensions,
									servicesCache,
									projectTrusted,
									hostAgentScope: opts.agentScope,
									executionProfiles,
									explicitModels,
									effort: t.effort,
									modelParam: t.model,
									callId,
									expectedResolution: t.expectedResolution,
									delegationContract: opts.delegationContract,
									rootProviderRegistrations: opts.rootProviderRegistrations,
									launchContext: ctx,
									agentScope,
									stopGraceSeconds,
									observe: (child) => context.attach(child),
									childRuns,
									recordUsage,
								});
								allResults[index] = result;
								emitParallelUpdate();
								return result;
							},
						);

						// Surface each task's output, or its error message when it produced no
						// assistant text (e.g. a rejected cwd), so failures are not silently
						// dropped from the aggregate. (AgentToolResult has no isError field in
						// this fork — chain reports errors the same way, via content text.)
						const parts = results
							.map((r) => {
								const out = getFinalOutput(r.messages);
								if (out) return resultOutput(r);
								if (r.errorMessage) return `${warningLines(r)}[${r.agent}] error: ${r.errorMessage}`;
								return "";
							})
							.filter(Boolean);
						const termination = aggregateTermination(scope, results);
						return {
							content: [
								{
									type: "text",
									text: prependScopeWarnings(parts.join("\n\n---\n\n") || "(no output)", termination, results),
								},
							],
							details: makeDetails("parallel")(results, termination),
						};
					}

					// ---------- Single mode ----------
					const singleResult = await runSingleAgent({
						defaultCwd: ctx.cwd,
						agents,
						agentName: params.agent!,
						task: params.task!,
						cwd: params.cwd,
						step: undefined,
						scope,
						onUpdate: onUpdate
							? (partial) => {
									onUpdate({
										content: partial.content,
										details: makeDetails("single")(partial.details?.results ?? []),
									});
								}
							: undefined,
						makeDetails: makeDetails("single"),
						parent,
						hostModelRegistry: ctx.modelRegistry,
						ctxModel: inheritedModel.model,
						inheritedModelWarning: inheritedModel.warning,
						ctxThinkingLevel: ctx.thinkingLevel,
						contextMode,
						handoffText,
						parentMessages,
						nested,
						depthLimit,
						depth: currentDepth,
						childExtensions,
						servicesCache,
						projectTrusted,
						hostAgentScope: opts.agentScope,
						executionProfiles,
						explicitModels,
						effort: params.effort,
						modelParam: params.model,
						callId,
						expectedResolution: params.expectedResolution,
						delegationContract: opts.delegationContract,
						rootProviderRegistrations: opts.rootProviderRegistrations,
						launchContext: ctx,
						agentScope,
						stopGraceSeconds,
						observe: (child) => context.attach(child),
						childRuns,
						recordUsage,
					});

					const termination =
						singleResult.termination ??
						errorTermination(scope, singleResult.errorMessage ?? "Child result has no termination");
					return {
						content: [{ type: "text", text: prependScopeWarnings(resultOutput(singleResult), termination) }],
						details: makeDetails("single")([singleResult], termination),
					};
				} finally {
					scope.close();
				}
			};

			const parentKey = parentRunId?.() ?? ctx.sessionManager.getSessionId();
			const startSessionId = background ? parentKey : undefined;
			// One live check for a started run's follow-up and its usage records: both go to the parent only while
			// it is still the session the run was started in.
			const isLive = (): boolean => {
				if (starting || startRejection) return false;
				try {
					return ctx.sessionManager.getSessionId() === startSessionId;
				} catch {
					return false;
				}
			};
			const usageSink = opts.usageSink;
			// Without a delivery target a started run has no live check, so its usage is not recorded.
			const recordUsage =
				usageSink === undefined || (background && !opts.resultDelivery)
					? undefined
					: (record: UsageRecord) => {
							if (background && !isLive()) return;
							usageSink(record, { parentKey });
						};
			const mode = params.chain?.length ? "chain" : params.tasks?.length ? "parallel" : "single";
			const names: string[] = (params.chain ?? params.tasks ?? [{ agent: params.agent }]).map((item: any) =>
				String(item?.agent ?? "?"),
			);
			const handle = childRuns.start<AgentToolResult<SubagentDetails>>({
				parentKey,
				kind: "subagent",
				label: `${mode}: ${names.join(", ")}`.slice(0, 120),
				// A value the manager cannot take is not passed on; the checks in invoke report it as a rejection.
				...(validTimeout && effectiveTimeout <= childRuns.timeoutSeconds
					? { timeoutSeconds: effectiveTimeout }
					: {}),
				// A foreground call ends with its tool call; a started run outlives it, so the call's signal does not stop it.
				...(background || !signal ? {} : { signal }),
				...(background && opts.resultDelivery
					? {
							deliver: {
								pi: opts.resultDelivery.pi,
								customType: opts.resultDelivery.customType ?? "subagent-result",
								isLive,
							},
						}
					: {}),
				execute: async (context) => {
					const result = await invoke(context);
					// The evidence line also heads the output that wait, stop and the follow-up carry; the foreground
					// caller gets it from the outer wrapper, which prepends it to `value`.
					const evidence = pinnedEvidenceLine(result.details);
					return {
						termination:
							result.details?.termination ?? errorTermination(context.scope, "Child result has no termination"),
						output: [
							...(evidence === undefined ? [] : [evidence]),
							...result.content.map((block) => (block.type === "text" ? block.text : "")),
						].join("\n"),
						value: result,
						details: { subagent: result.details },
					};
				},
			});
			starting = false;

			if (background) {
				if (startRejection) return startRejection;
				const status = handle.status();
				const started = {
					operation: "start",
					runId: handle.runId,
					state: status.state,
					startedAt: status.startedAt,
					deadlineAt: status.deadlineAt,
					timeoutSeconds: status.timeoutSeconds,
					pollSeconds: childRuns.maxWaitSeconds,
					steerAfterSeconds: status.steer.afterSeconds,
					note: opts.resultDelivery
						? `Running in the background. Call subagent with operation=wait and this runId (waitSeconds up to ${childRuns.maxWaitSeconds}) until it ends; its result also arrives as a follow-up message when nobody is waiting.`
						: `Running in the background. Call subagent with operation=wait and this runId (waitSeconds up to ${childRuns.maxWaitSeconds}) until it ends. No follow-up message arrives in this host: the result is returned only by wait, status and stop.`,
				};
				return {
					content: [{ type: "text", text: JSON.stringify(started) }],
					details: {
						mode,
						callId,
						agentScope: resolveEffectiveAgentScope(params.agentScope, opts.agentScope, () =>
							ctx.isProjectTrusted(),
						).scope,
						projectAgentsDir: null,
						results: [],
						run: { operation: "start", runId: handle.runId, state: status.state, status: started },
					},
				};
			}

			const settled = await handle.result;
			if (settled.execution.value) return settled.execution.value;
			throw new Error(settled.execution.termination.errorMessage ?? "subagent run failed");
		},
	} satisfies ToolDefinition<typeof SubagentParams, SubagentDetails>;
	return {
		...tool,
		outputSchema: Type.Object(
			{
				mode: Type.String(),
				callId: Type.String(),
				agentScope: Type.String(),
				projectAgentsDir: Type.Union([Type.String(), Type.Null()]),
				results: Type.Array(
					Type.Object({ agent: Type.String(), exitCode: Type.Number() }, { additionalProperties: true }),
				),
			},
			{ additionalProperties: true },
		),
		async execute(...args: Parameters<typeof tool.execute>): Promise<AgentToolResult<SubagentDetails>> {
			const [callId, params, signal, , ctx] = args;
			const operation: unknown = (params as { operation?: unknown } | null)?.operation ?? defaultOperation;
			if (operation !== "run" && operation !== "start") {
				const agentScope = params.agentScope ?? opts.agentScope ?? "user";
				if (operation !== "wait" && operation !== "status" && operation !== "steer" && operation !== "stop") {
					const text = `Invalid parameters. operation must be one of ${SUBAGENT_OPERATIONS.join(", ")}.`;
					const details: SubagentDetails = {
						mode: "single",
						callId,
						agentScope,
						projectAgentsDir: null,
						results: [],
					};
					return {
						content: [{ type: "text", text }],
						details,
						structuredContent: JSON.parse(JSON.stringify(details)),
					};
				}
				const controlled = await executeRunOperation({
					operation,
					params,
					signal,
					parentKey: parentRunId?.() ?? ctx.sessionManager.getSessionId(),
					childRuns,
					thresholds: healthThresholds,
					callId,
					agentScope,
				});
				return { ...controlled, structuredContent: JSON.parse(JSON.stringify(controlled.details)) };
			}
			const pins = (input: any) => [
				input?.expectedResolution ?? null,
				Array.isArray(input?.tasks) ? input.tasks.map((item: any) => item?.expectedResolution ?? null) : [],
				Array.isArray(input?.chain) ? input.chain.map((item: any) => item?.expectedResolution ?? null) : [],
			];
			let original: any;
			let recordUnavailable = false;
			try {
				const entries = opts.delegationContract ? (ctx.sessionManager.getBranch?.() ?? []) : [];
				for (const entry of [...entries].reverse()) {
					if (entry.type !== "message" || entry.message.role !== "assistant") continue;
					const call = entry.message.content.find((block) => block.type === "toolCall" && block.id === callId);
					if (call?.type === "toolCall") {
						original = call.arguments;
						break;
					}
				}
			} catch {
				recordUnavailable = true;
			}
			const changed =
				original &&
				pins(original)
					.flat()
					.some((value) => value !== null) &&
				JSON.stringify(pins(original)) !== JSON.stringify(pins(params));
			const reason = recordUnavailable
				? "The SDK tool-call record could not be observed."
				: "Approved resolution references changed between the SDK tool-call record and launch entry.";
			const rejectionState = recordUnavailable ? ("blocked" as const) : ("stale" as const);
			const result: AgentToolResult<SubagentDetails> =
				changed || (recordUnavailable && opts.delegationContract)
					? {
							content: [{ type: "text", text: `${rejectionState}: ${reason}` }],
							details: {
								mode: params.chain?.length ? "chain" : params.tasks?.length ? "parallel" : "single",
								callId,
								agentScope: params.agentScope ?? opts.agentScope ?? "user",
								projectAgentsDir: null,
								results: [],
								rejection: { state: rejectionState, startState: "never_started", reason },
							},
						}
					: await tool.execute(...args);
			const evidenceLine = pinnedEvidenceLine(result.details);
			if (evidenceLine !== undefined) result.content = [{ type: "text", text: evidenceLine }, ...result.content];
			return { ...result, structuredContent: JSON.parse(JSON.stringify(result.details)) };
		},
	} satisfies ToolDefinition<typeof SubagentParams, SubagentDetails>;
}
