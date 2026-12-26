/**
 * agent-tool: registerTool "Agent" (§6.1, D-5, D-9, D-10, D-13).
 *
 * Drives an isolated child AgentSession the same way subagent.ts /
 * skill-fork.ts do (D-5): session.subscribe collects message_end, and the
 * child runs under the core run scope (scope.run), which also terminates it
 * when each attempt ends.
 *
 * The whole call is one core run (kind "agent-tool", nonblocking-subagent D9): the tool starts it
 * through the core's run manager and waits for it itself, so the parent's model
 * never polls it. Its deadline (nonblocking-subagent D13, options.ts resolveAgentToolTimeoutMs)
 * covers every model candidate tried in turn; once it passes, the running
 * candidate is stopped, no further candidate is tried, and the call throws the
 * same `failed on all candidates` error.
 *
 * A child that fails before any tool ran is retried on the next model candidate
 * (one child session per attempt); a provider that failed this way is skipped
 * by later calls for PROVIDER_COOLDOWN_MS.
 *
 * What each attempt's child consumed is recorded in the calling session
 * (`pi.appendUsage`, kind "agent-tool", one record per provider/model) when the
 * attempt ends, whether it succeeded, moved on to the next candidate or ended
 * the call with a throw.
 */

import { readdirSync, readFileSync } from "node:fs";
import type { Message, Model } from "@earendil-works/pi-ai";
import {
	type AgentToolResult,
	createAgentSessionFromServices,
	type ExtensionAPI,
	parseFrontmatter,
	type SessionManager,
	type UsageRecord,
} from "@earendil-works/pi-coding-agent";
import {
	applyToolClamp,
	buildToolClampAllowlist,
	type CachedServices,
	type ChildRunExecution,
	type ChildRunSession,
	type ChildRunTermination,
	ChildServicesCache,
	childSessionConstructionOptions,
	createChildRunManager,
	createChildSessionManager,
	formatUnhonoredDenyWarnings,
	formatWidenedToolWarnings,
	getChildServices,
	getFinalOutput,
	type InlineExtensionInput,
	type ModelSpec,
	parseAgentDeclaration,
	parseModelList,
	recordChildUsage,
	releaseChildServices,
	resolveDeclaredDenylist,
	resolveInheritedModel,
	resolveModelSpec,
	stopChildRunsOnShutdown,
	terminateChildSession,
} from "@gigamori/pi-child-session-core";
import { Type } from "typebox";
import { AGENT_MARKER_CUSTOM_TYPE, type AgentMarkerData } from "./agent-marker.js";
import type { TaskflowLogFn } from "./hook-runner.js";
import { MAX_AGENT_TOOL_TIMEOUT_MS, resolveAgentToolTimeoutMs, type TaskflowOptions } from "./options.js";
import { expandPluginRoot } from "./plugin-root.js";

/** D-13's own literal example id for the default self-instance factory (a services.ts cache-key component only). */
export const SELF_CHILD_LEDGER_EXTENSION_ID = "@gigamori/pi-taskflow#child-ledger";
const SUBAGENT_TYPE_PREFIX = "taskflow:";
const AGENT_FILE_EXTENSION = ".md";
/** D-5: a path separator or `..` never names an agent, whatever is on disk. */
const PATH_SEPARATOR = /[/\\]/;
const PARENT_SEGMENT = "..";
/** D7: how long a provider that failed before any tool call is skipped by later calls. */
const PROVIDER_COOLDOWN_MS = 10 * 60 * 1000;
/** D1: leading characters of a child's error kept in errors and warnings. */
const ERROR_HEAD_CHARS = 300;
/** D5: leading characters of a child's error kept in the notice line appended to the result. */
const NOTICE_ERROR_HEAD_CHARS = 120;
/** nonblocking-subagent D13: how the candidate that was running when the call's deadline passed appears in the error. */
const DEADLINE_FAILURE = "stopped at the call deadline";

export interface AgentToolConfig {
	vendorRoot: string;
	agentModel: TaskflowOptions["agentModel"];
	childExtensionFactories: InlineExtensionInput[];
	extensionIds: string[];
	log: TaskflowLogFn;
	/** options.ts's `agentToolTimeoutMs`, called for each call; unset leaves the default deadline. */
	agentToolTimeoutMs?: () => number | undefined;
}

/**
 * D-13: when the host (pi-studio) supplies its own `childExtensionFactories`,
 * use them as-is with stable positional ids (no package name to key by).
 * Otherwise fall back to one self-instance running in child-ledger mode,
 * keyed by D-13's own literal example id.
 */
export function resolveChildExtensions(
	childExtensionFactories: InlineExtensionInput[] | undefined,
	buildSelfFactory: () => InlineExtensionInput,
): { childExtensionFactories: InlineExtensionInput[]; extensionIds: string[] } {
	if (childExtensionFactories) {
		return {
			childExtensionFactories,
			extensionIds: childExtensionFactories.map((_, index) => `taskflow:child-extension-factory-${index}`),
		};
	}
	return { childExtensionFactories: [buildSelfFactory()], extensionIds: [SELF_CHILD_LEDGER_EXTENSION_ID] };
}

/**
 * D-5: only `taskflow:<name>` is accepted; anything else is rejected. A
 * thrown Error is this tool's only way to signal isError — AgentToolResult
 * (pi-agent-core/types.ts:316) declares no isError field, matching how
 * llm-wiki's wiki_init/wiki_write tools already report failure.
 */
export function resolveAgentName(subagentType: string): string {
	if (!subagentType.startsWith(SUBAGENT_TYPE_PREFIX)) {
		throw new Error(`Agent tool: subagent_type must start with "${SUBAGENT_TYPE_PREFIX}" (got "${subagentType}")`);
	}
	return subagentType.slice(SUBAGENT_TYPE_PREFIX.length);
}

/** D-5: the `*.md` basenames, extension dropped, directly under `agentsDir`; empty when the dir cannot be read. */
function listAgentNames(agentsDir: string): string[] {
	try {
		return readdirSync(agentsDir, { withFileTypes: true })
			.filter((entry) => entry.isFile() && entry.name.endsWith(AGENT_FILE_EXTENSION))
			.map((entry) => entry.name.slice(0, -AGENT_FILE_EXTENSION.length));
	} catch {
		return [];
	}
}

/** D-5: `name` must be one of those basenames; anything else, a path out of `agents/` included, is rejected. */
function readAgentFile(vendorRoot: string, name: string): string {
	const agentsDir = `${vendorRoot}/agents`;
	const isAgentName =
		!PATH_SEPARATOR.test(name) && !name.includes(PARENT_SEGMENT) && listAgentNames(agentsDir).includes(name);
	if (!isAgentName) {
		throw new Error(`Agent tool: unknown taskflow agent "${name}" (not the name of an agents/*.md file)`);
	}
	return readFileSync(`${agentsDir}/${name}${AGENT_FILE_EXTENSION}`, "utf-8");
}

/** D-5: `session.abort()` does nothing before the child's run starts, so preparation re-checks the call's signal. */
function throwIfAborted(signal: AbortSignal | undefined, subagentType: string): void {
	if (signal?.aborted) {
		throw new Error(`Agent tool: "${subagentType}" was aborted before the child session started`);
	}
}

/** §6.1: a declared model as the fallback warning names it. */
function describeModelSpec(spec: ModelSpec | string): string {
	return typeof spec === "string" ? spec : [spec.provider, spec.model].filter(Boolean).join("/");
}

/** D-10: agentModel(subagent_type) is tried first, then frontmatter's model: list; buildCandidates adds ctx.model as the last candidate. */
export function buildModelSpecs(
	agentModelResult: ModelSpec | undefined,
	frontmatterModel: unknown,
): Array<ModelSpec | string | undefined> {
	return [agentModelResult, ...(parseModelList(frontmatterModel) ?? [])];
}

/** D3: one model the child may run on; `provider` is the provider that actually runs it. */
interface Candidate {
	model: Model<any> | undefined;
	label: string;
	provider: string | undefined;
	warning: string | undefined;
}

type ModelRegistryArg = Parameters<typeof resolveModelSpec>[1];
type BranchGetter = Parameters<typeof resolveInheritedModel>[2];
type AssistantMessage = Extract<Message, { role: "assistant" }>;

/**
 * D3: every declared spec that resolves, then the parent's model, each passed through
 * resolveInheritedModel (a virtual model runs as its physical replacement). Candidates
 * that run on the same provider/id are one. With nothing at all, one candidate without a
 * model keeps the former behavior of handing `undefined` to the session factory.
 */
function buildCandidates(
	specs: Array<ModelSpec | string | undefined>,
	registry: ModelRegistryArg,
	parentModel: Model<any> | undefined,
	getBranch: BranchGetter,
): { candidates: Candidate[]; anySpecResolved: boolean } {
	const seen = new Set<string>();
	const candidates: Candidate[] = [];
	let anySpecResolved = false;
	const add = (resolved: Model<any> | undefined): void => {
		if (!resolved) return;
		const inherited = resolveInheritedModel(resolved, registry, getBranch);
		const model = inherited.model;
		if (!model) return;
		const label = `${model.provider}/${model.id}`;
		if (seen.has(label)) return;
		seen.add(label);
		candidates.push({ model, label, provider: model.provider, warning: inherited.warning });
	};
	for (const spec of specs) {
		const resolved = resolveModelSpec(spec, registry);
		if (resolved) anySpecResolved = true;
		add(resolved);
	}
	add(parentModel);
	if (candidates.length === 0) {
		candidates.push({ model: undefined, label: "(none)", provider: undefined, warning: undefined });
	}
	return { candidates, anySpecResolved };
}

/** D2: a tool ran when the attempt collected a tool call or a tool result. */
function ranTool(messages: Message[]): boolean {
	return messages.some(
		(message) =>
			message.role === "toolResult" ||
			(message.role === "assistant" &&
				message.content.some((part) => typeof part !== "string" && part.type === "toolCall")),
	);
}

/** D1: the last assistant message decides whether the attempt failed. */
function lastAssistantMessage(messages: Message[]): AssistantMessage | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message?.role === "assistant") return message;
	}
	return undefined;
}

function head(text: string, maxChars: number): string {
	return text.length > maxChars ? text.slice(0, maxChars) : text;
}

function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/** nonblocking-subagent D13: the `failed on all candidates` error of a call whose deadline passed; the remaining candidates were not tried. */
function deadlineMessage(subagentType: string, outcomes: string[], deadlineSeconds: number): string {
	const listed = outcomes.length > 0 ? outcomes.join("; ") : "none started";
	return (
		`Agent tool: "${subagentType}" failed on all candidates: ${listed}; ` +
		`the call's ${deadlineSeconds}s deadline was reached, so no further candidate was tried`
	);
}

/**
 * `scope.run` turns a throw of `prompt` into an outcome and keeps only its message, and it ends the child before it
 * returns. The attempt's retry rules need to know that the prompt threw, and with what, and the state of the call
 * when the prompt ended, so the session handed to the run reports both.
 */
function watchPrompt<S extends ChildRunSession>(
	session: S,
	hooks: { onThrow: (error: unknown) => void; onSettled: () => void },
): S {
	return new Proxy(session, {
		get(target, property) {
			const value = Reflect.get(target, property, target);
			if (property === "prompt") {
				return async (...args: unknown[]) => {
					try {
						return await (value as (...rest: unknown[]) => Promise<unknown>).apply(target, args);
					} catch (error) {
						hooks.onThrow(error);
						throw error;
					} finally {
						hooks.onSettled();
					}
				};
			}
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

/** nonblocking-subagent D9: what the run's `execute` hands back to the tool, which rethrows or returns it. */
type AgentCallValue = { ok: true; result: AgentToolResult<undefined> } | { ok: false; error: unknown };

/** D7: HH:MM in local time. */
function formatClock(epochMs: number): string {
	const at = new Date(epochMs);
	return `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
}

export function registerAgentTool(pi: ExtensionAPI, config: AgentToolConfig): void {
	const servicesCache = new ChildServicesCache();
	// D7: provider -> epoch ms until which later calls skip it; shared by every agent.
	const providerCooldowns = new Map<string, number>();
	// nonblocking-subagent D9: the core's run manager owns each call as a run; its limit is the largest deadline that decision allows.
	const childRuns = createChildRunManager({ timeoutSeconds: MAX_AGENT_TOOL_TIMEOUT_MS / 1000 });
	// The parent's shutdown stops the calls it still has running, and retires the services cache.
	stopChildRunsOnShutdown(pi, childRuns, (ctx) => ctx.sessionManager.getSessionId(), { servicesCache });
	// A child's consumption counts in the calling session's totals. A `pi` left behind by a session
	// replacement throws (stale); recordChildUsage then warns and that record is lost.
	const recordUsage = (record: UsageRecord): void => pi.appendUsage(record);

	// D-9: the child services cache lives for one session (getChildServices' own contract); the shutdown handler above retires it.
	pi.on("session_start", () => {
		servicesCache.clear();
		providerCooldowns.clear();
	});

	pi.registerTool({
		name: "Agent",
		label: "Agent",
		description:
			'Launch a taskflow subagent ("taskflow:<name>", matching a vendored agents/<name>.md) in an ' +
			"isolated child session and return its final assistant text.",
		parameters: Type.Object({
			subagent_type: Type.String({
				description: 'Which taskflow agent to launch, e.g. "taskflow:project-router".',
			}),
			prompt: Type.String({ description: "The task for the agent to perform." }),
			description: Type.Optional(Type.String({ description: "Short task description, for display." })),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx): Promise<AgentToolResult<undefined>> {
			const name = resolveAgentName(params.subagent_type);
			const content = readAgentFile(config.vendorRoot, name);
			const { frontmatter, body } = parseFrontmatter<Record<string, unknown>>(content);
			// CC substitutes the plugin root in an agent's body when it loads the agent; the child gets the same text.
			const systemPrompt = expandPluginRoot(config.vendorRoot, body);
			const declaration = parseAgentDeclaration(frontmatter);
			const { allowedTools, widened } = buildToolClampAllowlist(declaration.tools);
			const { disallowedTools, unhonoredSpecifiers } = resolveDeclaredDenylist(declaration.disallowedTools);
			const modelSpecs = buildModelSpecs(config.agentModel?.(params.subagent_type), frontmatter.model);
			const warn = (message: string): void => config.log("warn", message);
			const cwd = ctx.cwd;
			// nonblocking-subagent D13: one deadline over the whole call, every model candidate included.
			const deadlineSeconds = resolveAgentToolTimeoutMs(config.agentToolTimeoutMs?.()) / 1000;

			// nonblocking-subagent D9: the call runs as a core run and waits for it here; the parent's model never polls it.
			const handle = childRuns.start<AgentCallValue>({
				parentKey: ctx.sessionManager.getSessionId(),
				kind: "agent-tool",
				label: params.subagent_type,
				timeoutSeconds: deadlineSeconds,
				...(signal ? { signal } : {}),
				execute: async (context): Promise<ChildRunExecution<AgentCallValue>> => {
					const scope = context.scope;
					const failedExecution = (
						error: unknown,
						outcome: "error" | "stopped",
					): ChildRunExecution<AgentCallValue> => {
						const message = errorText(error);
						return {
							termination: {
								outcome,
								...(scope.stopCause ? { cause: scope.stopCause } : {}),
								startedAt: scope.startedAt,
								...(scope.deadlineAt ? { deadlineAt: scope.deadlineAt } : {}),
								...(scope.stopRequestedAt ? { stopRequestedAt: scope.stopRequestedAt } : {}),
								returnedAt: new Date().toISOString(),
								errorMessage: message,
							},
							output: message,
							value: { ok: false, error },
						};
					};
					const stoppedError = (): Error =>
						new Error(`Agent tool: "${params.subagent_type}" was stopped before it finished`);

					// D4: one child per attempt; `session` always names the attempt that is running.
					let session: Awaited<ReturnType<typeof createAgentSessionFromServices>>["session"] | undefined;
					// Leased bundle, shared by every attempt and released once, after the last child is terminated.
					let servicesLease: CachedServices | undefined;
					// A child that may still be running keeps the bundle leased, so no later call reuses it.
					let holdLease = false;
					let deadlineStop = false;
					try {
						let pendingServices: Promise<CachedServices> | undefined;
						const preparedServices = await scope.beforeStart(() => {
							pendingServices = getChildServices(servicesCache, {
								cwd,
								systemPrompt,
								extensionIds: config.extensionIds,
								extensionFactories: config.childExtensionFactories,
								hostModelRegistry: ctx.modelRegistry,
								warn,
								projectTrusted: ctx.isProjectTrusted(),
								lease: true,
							});
							return pendingServices;
						});
						if (preparedServices.termination) {
							// A stop that won the race leaves the acquisition running; release it when it lands.
							pendingServices?.then(releaseChildServices, () => {});
							throwIfAborted(signal, params.subagent_type);
							if (scope.stopCause === "deadline") {
								deadlineStop = true;
								throw new Error(deadlineMessage(params.subagent_type, [], deadlineSeconds));
							}
							throw stoppedError();
						}
						const services = preparedServices.value;
						servicesLease = services;
						throwIfAborted(signal, params.subagent_type);

						const { candidates, anySpecResolved } = buildCandidates(
							modelSpecs,
							ctx.modelRegistry,
							ctx.model,
							() => ctx.sessionManager.getBranch(),
						);
						const declaredModels = modelSpecs.filter((spec): spec is ModelSpec | string => spec !== undefined);
						// §6.1: say so when no declared model resolved and the parent's model runs the child instead.
						if (!anySpecResolved && declaredModels.length > 0) {
							warn(
								`Agent tool: declared model(s) '${declaredModels.map(describeModelSpec).join(", ")}' for ` +
									`"${params.subagent_type}" did not resolve — falling back to '${ctx.model?.id ?? "(none)"}'`,
							);
						}

						// D7: candidates on a provider that is cooling down are skipped; when that leaves none, the last one runs.
						const startedAt = Date.now();
						const cooledUntil = new Map<Candidate, number>();
						for (const candidate of candidates) {
							const until =
								candidate.provider === undefined ? undefined : providerCooldowns.get(candidate.provider);
							if (until !== undefined && until > startedAt) cooledUntil.set(candidate, until);
						}
						if (cooledUntil.size === candidates.length) {
							cooledUntil.delete(candidates[candidates.length - 1] as Candidate);
						}

						// D3: after a provider failed in this call, later candidates on it are skipped.
						const failures = new Map<Candidate, string>();
						const failedProviders = new Set<string>();
						const skipReason = (candidate: Candidate): string | undefined => {
							const until = cooledUntil.get(candidate);
							if (until !== undefined) return `cooldown until ${formatClock(until)}`;
							if (candidate.provider !== undefined && failedProviders.has(candidate.provider))
								return "same provider";
							return undefined;
						};

						// D7: when the candidates are used up without a success, the last one skipped for its cooldown runs once.
						const lastResort = (): Candidate | undefined => {
							for (let i = candidates.length - 1; i >= 0; i--) {
								const candidate = candidates[i] as Candidate;
								if (!cooledUntil.has(candidate)) continue;
								if (candidate.provider !== undefined && failedProviders.has(candidate.provider)) continue;
								return candidate;
							}
							return undefined;
						};

						for (let index = 0; index <= candidates.length; index++) {
							let candidate: Candidate;
							if (index < candidates.length) {
								candidate = candidates[index] as Candidate;
								if (skipReason(candidate) !== undefined) continue;
							} else {
								const rescue = lastResort();
								if (rescue === undefined) break;
								candidate = rescue;
							}
							throwIfAborted(signal, params.subagent_type);
							// nonblocking-subagent D13: once the deadline has passed, no further candidate is tried.
							if (scope.stopRequestedAt !== undefined) {
								if (scope.stopCause !== "deadline") throw stoppedError();
								deadlineStop = true;
								break;
							}
							if (candidate.warning !== undefined) warn(`Agent tool: ${candidate.warning}`);

							const messages: Message[] = [];
							let unsub: (() => void) | undefined;
							let childSessionId: string | undefined;
							let promptError: unknown;
							let promptThrew = false;
							let abortedAtEnd = false;
							let managedByCore = false;
							let termination: ChildRunTermination | undefined;
							// This attempt's child and its entry count just before the run: what follows is its consumption.
							let childSessionManager: SessionManager | undefined;
							let seedLength: number | undefined;
							try {
								const child = createChildSessionManager({
									kind: "subagent",
									cwd,
									goal: params.prompt,
									parent: ctx.sessionManager,
								});
								// Each attempt is a new child session, so each one gets the marker that keeps child_context.py out of it.
								const marker: AgentMarkerData = { name };
								child.sessionManager.appendCustomEntry(AGENT_MARKER_CUSTOM_TYPE, marker);
								childSessionId = child.sessionManager.getSessionId();
								childSessionManager = child.sessionManager;
								let pendingSession: ReturnType<typeof createAgentSessionFromServices> | undefined;
								const createdSession = await scope.beforeStart(() => {
									pendingSession = createAgentSessionFromServices({
										services,
										model: candidate.model,
										sessionManager: child.sessionManager,
										...childSessionConstructionOptions(),
									});
									return pendingSession;
								});
								if (createdSession.termination) {
									// A stop that won the race leaves session creation running: end that session when it lands,
									// and release the bundle only then, since the session binds its runtime.
									if (pendingSession) {
										const lateSessionId = childSessionId;
										const lateLease = servicesLease;
										const releaseLate = (): void => {
											if (lateLease) releaseChildServices(lateLease);
										};
										pendingSession.then(async (late) => {
											await terminateChildSession(late.session, lateSessionId);
											releaseLate();
										}, releaseLate);
										holdLease = true;
									}
									throwIfAborted(signal, params.subagent_type);
									if (scope.stopCause !== "deadline") throw stoppedError();
									failures.set(candidate, DEADLINE_FAILURE);
									deadlineStop = true;
									break;
								}
								session = createdSession.value.session;
								context.attach(session);
								throwIfAborted(signal, params.subagent_type);

								const activeTools = applyToolClamp(session, {
									allowedTools,
									disallowedTools,
									inheritAll: true,
									warn,
								});
								for (const line of formatWidenedToolWarnings(widened, activeTools ?? [])) {
									warn(line);
								}
								for (const line of formatUnhonoredDenyWarnings(unhonoredSpecifiers, activeTools ?? [])) {
									warn(line);
								}

								unsub = session.subscribe((event: any) => {
									if (event.type === "message_end" && event.message) {
										messages.push(event.message as Message);
									}
								});

								// D-5: an abort that lands before `prompt` ends the call here; one during the run stops the
								// child through the run's scope, which also enforces the deadline.
								throwIfAborted(signal, params.subagent_type);
								managedByCore = true;
								seedLength = child.sessionManager.getEntries().length;
								termination = await scope.run(
									watchPrompt(session, {
										onThrow: (error) => {
											promptThrew = true;
											promptError = error;
										},
										onSettled: () => {
											abortedAtEnd = signal?.aborted === true;
										},
									}),
									params.prompt,
								);
								if (termination.outcome === "stop_unconfirmed") holdLease = true;
							} finally {
								if (unsub) {
									unsub();
								}
								// A child that did not enter the run is ended here; one that did was ended by it.
								if (session && !managedByCore) {
									await terminateChildSession(session, childSessionId);
								}
								session = undefined;
								// Every attempt that ran, before its outcome is decided: success, a move to the next candidate,
								// or a throw. The usage entries land ahead of the tool result.
								if (childSessionManager && seedLength !== undefined) {
									recordChildUsage(childSessionManager, seedLength, recordUsage, {
										kind: "agent-tool",
										note: params.subagent_type,
										warn: (message) => warn(`Agent tool: ${message}`),
									});
								}
							}
							// nonblocking-subagent D13: the deadline stopped this candidate; it is not the provider's failure, so no cooldown.
							const stoppedRun =
								termination !== undefined &&
								(termination.outcome === "stopped" ||
									termination.outcome === "stop_unconfirmed" ||
									termination.outcome === "not_started");
							if (stoppedRun && scope.stopCause === "deadline") {
								failures.set(candidate, DEADLINE_FAILURE);
								deadlineStop = true;
								break;
							}
							// A stop that is neither the deadline nor the call's own abort (the parent shut down).
							if (stoppedRun && !signal?.aborted) throw stoppedError();

							// D2: an aborted call, or a run that already used a tool, is not retried.
							if (promptThrew && (signal?.aborted || ranTool(messages))) throw promptError;

							// D1: the last assistant message's stopReason decides; getFinalOutput only supplies the text.
							const last = lastAssistantMessage(messages);
							let failure: string | undefined;
							if (promptThrew) {
								failure = head(errorText(promptError), ERROR_HEAD_CHARS);
							} else {
								if (last?.stopReason === "error") {
									const detail = head(last.errorMessage ?? "unknown error", ERROR_HEAD_CHARS);
									if (abortedAtEnd || ranTool(messages)) {
										throw new Error(
											`Agent tool: "${params.subagent_type}" failed on ${candidate.label}: ${detail}`,
										);
									}
									failure = detail;
								}
							}

							if (failure === undefined) {
								const text = getFinalOutput(messages);
								if (!text) {
									throw new Error(`Agent tool: "${params.subagent_type}" returned no text output`);
								}
								// D5: one notice line when an earlier candidate failed or was skipped for its cooldown.
								const notes: string[] = [];
								for (const [position, other] of candidates.entries()) {
									if (other === candidate) continue;
									const earlierFailure = failures.get(other);
									const until = cooledUntil.get(other);
									if (earlierFailure !== undefined) {
										notes.push(`${other.label} failed: ${head(earlierFailure, NOTICE_ERROR_HEAD_CHARS)}`);
									} else if (until !== undefined && position < index) {
										notes.push(`${other.label} on cooldown until ${formatClock(until)}`);
									}
								}
								const notice =
									notes.length > 0
										? `\n[Agent tool: model fallback — ${notes.join("; ")}; ran on ${candidate.label}]`
										: "";
								// D1: a final message cut at the output length limit is still returned, with a notice and a warn.
								let truncation = "";
								if (last?.stopReason === "length") {
									warn(
										`Agent tool: "${params.subagent_type}" output from ${candidate.label} was cut at the output length limit`,
									);
									truncation = `\n[Agent tool: output truncated — ${candidate.label} stopped at the output length limit]`;
								}
								const result: AgentToolResult<undefined> = {
									content: [{ type: "text", text: `${text}${notice}${truncation}` }],
									details: undefined,
								};
								return {
									termination: termination as ChildRunTermination,
									output: text,
									value: { ok: true, result },
								};
							}

							// D2/D7: a failure before any tool call moves on, and puts its provider on cooldown.
							failures.set(candidate, failure);
							if (candidate.provider !== undefined) {
								failedProviders.add(candidate.provider);
								providerCooldowns.set(candidate.provider, Date.now() + PROVIDER_COOLDOWN_MS);
							}
							let next: Candidate | undefined;
							const skippedOnTheWay: Candidate[] = [];
							for (const later of candidates.slice(index + 1)) {
								if (skipReason(later) === undefined) {
									next = later;
									break;
								}
								if (cooledUntil.has(later)) skippedOnTheWay.push(later);
							}
							if (next === undefined && index < candidates.length) next = lastResort();
							if (next !== undefined) {
								const skippedLabels = skippedOnTheWay
									.filter((later) => later !== next)
									.map((later) => `${later.label} ${skipReason(later)}`);
								const skipped = skippedLabels.length > 0 ? ` (skipped: ${skippedLabels.join(", ")})` : "";
								warn(
									`Agent tool: "${params.subagent_type}" failed on ${candidate.label} before any tool call ` +
										`(${failure}) — trying ${next.label}${skipped}`,
								);
							}
						}

						const outcomes = candidates.map((candidate) => {
							const failure = failures.get(candidate);
							if (failure !== undefined) return `${candidate.label}: ${failure}`;
							return `${candidate.label} (skipped: ${skipReason(candidate) ?? "not tried"})`;
						});
						if (deadlineStop) {
							throw new Error(deadlineMessage(params.subagent_type, outcomes, deadlineSeconds));
						}
						throw new Error(
							`Agent tool: "${params.subagent_type}" failed on all candidates: ${outcomes.join("; ")}`,
						);
					} catch (error) {
						return failedExecution(error, deadlineStop ? "stopped" : "error");
					} finally {
						if (servicesLease && !holdLease) {
							releaseChildServices(servicesLease);
						}
					}
				},
			});
			const settled = await handle.result;
			const value = settled.execution.value;
			if (value === undefined) {
				throw new Error(
					settled.execution.termination.errorMessage ?? `Agent tool: "${params.subagent_type}" failed`,
				);
			}
			if (!value.ok) throw value.error;
			return value.result;
		},
	});
}
