/**
 * The side question as a one-message fork.
 *
 * A disposable in-memory child session holds a copy of the parent branch and
 * runs one prompt through the real agent loop, limited to read-only tools. The
 * parent session gets no entry and the child leaves no file.
 *
 * The child takes the branch without its header: `SessionManager` adopts a
 * header's id, and a child with the parent's id would share the provider's
 * session state and have its cleanup close the parent's resources.
 */

import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import {
	createAgentSessionFromServices,
	type ExtensionCommandContext,
	type ExtensionFactory,
	ModelRegistry,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import {
	aggregateChildUsage,
	applyToolClamp,
	buildCatalog,
	buildChildServicesKey,
	type CachedServices,
	type ChildExtensionsConfig,
	type ChildUsageRecord,
	childSessionConstructionOptions,
	createChildRunScope,
	getChildServices,
	releaseChildServices,
	resolveInheritedModel,
	selectExtensions,
	syncHostProviders,
	terminateChildSession,
} from "@gigamori/pi-child-session-core";

/** The tools a side question may use. An allowlist, so a newly registered tool stays out. */
export const READ_ONLY_TOOLS: readonly string[] = ["read", "grep", "find", "ls"];
export const MAX_MODEL_CALLS = 12;
export const TIMEOUT_SECONDS = 300;

/** How the side question ended. Only "answered" and "truncated" have an answer worth forking. */
export type BtwEnding = "answered" | "truncated" | "no-answer" | "limit" | "timeout" | "aborted" | "error";

export interface BtwRunResult {
	ending: BtwEnding;
	/** Text of the last assistant message. */
	answer: string;
	/** Assistant and tool result messages in order, without the question. */
	messages: Message[];
	/**
	 * What the child consumed, per provider/model: its entries after the copied parent branch. Empty when the
	 * child never ran. Nothing is recorded here; the caller decides where it goes.
	 */
	usage: ChildUsageRecord[];
	/** The failure text when `ending` is "error". */
	errorMessage?: string;
}

/** Progress of a running side question. */
export interface BtwRunEvents {
	/** A new assistant message starts; what the previous one wrote is no longer the answer. */
	onAssistantStart(): void;
	onTextDelta(delta: string): void;
	onToolStart(name: string, args: unknown): void;
}

export interface SideSessionDeps {
	/** Services bundles of this extension. Not shared: they carry the compaction override. */
	servicesCache: Map<string, CachedServices>;
	/** The host's child extensions. Only its mandatory entries (guards) are loaded. */
	childExtensions?: (cwd: string, env: { projectTrusted: boolean }) => Promise<ChildExtensionsConfig>;
}

export interface SideSessionParams {
	question: string;
	/** Role-mode text, appended to the system prompt of this one child. */
	injection?: string;
}

/** Role-mode text of a running side question, by the session manager of its child. */
const injections = new WeakMap<object, string>();

/**
 * Appends the role-mode text to the system prompt, as role-mode does on a normal turn. A system
 * message in the transcript would not hold: once a guard's handler returns a prompt, the session
 * sends that text as the whole prompt and drops the content of every system message.
 */
const injectionExtension: ExtensionFactory = (pi) => {
	pi.on("before_agent_start", (event, ctx) => {
		const injection = injections.get(ctx.sessionManager);
		return injection ? { systemPrompt: `${event.systemPrompt}\n\n${injection}` } : undefined;
	});
};

/** Concatenate the text parts of an assistant message. */
function assistantText(message: AssistantMessage | undefined): string {
	if (!message) return "";
	return message.content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}

export async function runSideSession(
	ctx: ExtensionCommandContext,
	params: SideSessionParams,
	deps: SideSessionDeps,
	signal: AbortSignal,
	events: BtwRunEvents,
): Promise<BtwRunResult> {
	const messages: Message[] = [];
	const scope = createChildRunScope({
		parentKey: `btw:${ctx.sessionManager.getSessionId()}`,
		signal,
		timeoutSeconds: TIMEOUT_SECONDS,
	});
	let session: Awaited<ReturnType<typeof createAgentSessionFromServices>>["session"] | undefined;
	let servicesLease: CachedServices | undefined;
	let managedByCore = false;
	let unsubscribe: (() => void) | undefined;
	let childSessionManager: SessionManager | undefined;
	let seedLength = 0;
	// A failure to sum must not change how the run ended; the usage is then lost.
	const childUsage = (): ChildUsageRecord[] => {
		if (!childSessionManager) return [];
		try {
			return aggregateChildUsage(childSessionManager.getEntries(), seedLength);
		} catch (err) {
			console.warn(`[btw] child usage not summed: ${err instanceof Error ? err.message : String(err)}`);
			return [];
		}
	};
	try {
		const projectTrusted = ctx.isProjectTrusted();
		const warn = (message: string) => console.warn(`[btw] ${message}`);
		const config = await deps.childExtensions?.(ctx.cwd, { projectTrusted });
		const selection = selectExtensions(buildCatalog((config?.entries ?? []).filter((e) => e.mandatory)), undefined, {
			defaultAll: true,
			warn,
		});
		const services = await getChildServices(deps.servicesCache, {
			cwd: ctx.cwd,
			systemPrompt: "",
			extensionIds: selection.ids,
			additionalExtensionPaths: selection.paths,
			extensionFactories: [...selection.factories, injectionExtension],
			warn,
			projectTrusted,
			lease: true,
		});
		servicesLease = services;
		// In memory only: session.setAutoCompactionEnabled would write the user's settings file.
		services.settingsManager.applyOverrides({ compaction: { enabled: false } });
		await syncHostProviders(services, ctx.modelRegistry, warn);

		const inherited = resolveInheritedModel(ctx.model, ctx.modelRegistry, () => ctx.sessionManager.getBranch());
		const model =
			inherited.model && new ModelRegistry(services.modelRuntime).find(inherited.model.provider, inherited.model.id);

		const sessionManager = SessionManager.inMemory(ctx.cwd, undefined, ctx.sessionManager.getBranch());
		// The copied branch is the parent's own consumption: count only what comes after it.
		childSessionManager = sessionManager;
		seedLength = sessionManager.getEntries().length;
		if (params.injection) injections.set(sessionManager, params.injection);
		const created = await createAgentSessionFromServices({
			services,
			model: model ?? inherited.model,
			thinkingLevel: ctx.thinkingLevel,
			sessionManager,
			...childSessionConstructionOptions(),
		});
		session = created.session;
		applyToolClamp(session, { allowedTools: [...READ_ONLY_TOOLS], warn });

		let modelCalls = 0;
		let hitLimit = false;
		let last: AssistantMessage | undefined;
		unsubscribe = session.subscribe((event) => {
			if (event.type === "message_start" && event.message.role === "assistant") {
				events.onAssistantStart();
			} else if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
				events.onTextDelta(event.assistantMessageEvent.delta);
			} else if (event.type === "tool_execution_start") {
				events.onToolStart(event.toolName, event.args);
			} else if (event.type === "message_end") {
				if (event.message.role === "assistant") {
					last = event.message;
					messages.push(event.message);
					modelCalls++;
					if (modelCalls >= MAX_MODEL_CALLS && event.message.stopReason === "toolUse") {
						hitLimit = true;
						scope.requestStop("cancel");
					}
				} else if (event.message.role === "toolResult") {
					messages.push(event.message);
				}
			}
		});

		managedByCore = true;
		const runLease = servicesLease;
		servicesLease = undefined;
		const termination = await scope.run(session, params.question);
		if (termination.outcome === "stop_unconfirmed") {
			deps.servicesCache.delete(buildChildServicesKey(ctx.cwd, "", selection.ids, projectTrusted));
		} else {
			servicesLease = runLease;
		}

		const answer = assistantText(last);
		const usage = childUsage();
		if (hitLimit) return { ending: "limit", answer, messages, usage };
		if (termination.outcome === "stopped" || termination.outcome === "stop_unconfirmed") {
			return { ending: termination.cause === "deadline" ? "timeout" : "aborted", answer, messages, usage };
		}
		if (termination.outcome === "not_started" || last?.stopReason === "aborted") {
			return { ending: "aborted", answer, messages, usage };
		}
		if (termination.outcome === "error") {
			return { ending: "error", answer, messages, usage, errorMessage: termination.errorMessage ?? "unknown error" };
		}
		if (!answer) return { ending: "no-answer", answer, messages, usage };
		return { ending: last?.stopReason === "length" ? "truncated" : "answered", answer, messages, usage };
	} catch (err) {
		return {
			ending: "error",
			answer: "",
			messages,
			usage: childUsage(),
			errorMessage: err instanceof Error ? err.message : String(err),
		};
	} finally {
		scope.close();
		unsubscribe?.();
		if (session && !managedByCore) await terminateChildSession(session, session.sessionId);
		if (servicesLease) releaseChildServices(servicesLease);
	}
}
