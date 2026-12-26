/**
 * Skill Fork Extension.
 *
 * Intercepts skills with `context: fork` in their SKILL.md frontmatter
 * and runs them in an isolated in-process AgentSession instead of inline.
 *
 * Two interception points:
 * - input event: user invokes `/skill:name` → handled by an isolated session
 * - tool_result event: model reads a forkable SKILL.md → result replaced with session output
 *
 * Either way, what the fork consumed is recorded in the session that started it
 * (`pi.appendUsage`, kind "skill-fork", one record per provider/model) before
 * the result is handed back.
 *
 * Isolation (道2) now rides on @gigamori/pi-child-session-core: declared-only limited
 * extension load (noExtensions + catalog selection), Claude-Code-parity tool
 * inheritance/clamp, child-side durable lineage, stale-safe result delivery,
 * and dispose-free termination. Canonical designs:
 * dou2-extension-tool-propagation-design.md (decisions 1-15) and
 * dou2-shared-core-p0-remainder-design.md (M/L/D/E).
 */

import { readFileSync } from "node:fs";
import type { Message } from "@earendil-works/pi-ai";
import { getApiProvider } from "@earendil-works/pi-ai/compat";
import {
	createAgentSessionFromServices,
	type ExtensionContext,
	type ExtensionFactory,
	ModelRegistry,
	parseFrontmatter,
	type SessionManager,
	type UsageRecord,
} from "@earendil-works/pi-coding-agent";
import {
	applyToolClamp,
	applyWebToolsExtensionDeclaration,
	buildCatalog,
	buildChildServicesKey,
	buildCliChildExtensionCatalog,
	buildToolClampAllowlist,
	type CachedServices,
	type ChildExtensionsConfig,
	type ChildRunContext,
	type ChildRunManager,
	type ChildRunTermination,
	ChildServicesCache,
	type ChildWebTools,
	CLAUDE_AGENT_SDK_PACKAGE_ID,
	childSessionConstructionOptions,
	createChildRunManager,
	createChildSessionManager,
	createChildSessionWithWebTools,
	deliverForkResult,
	type EffortLevel,
	type ExecutionProfiles,
	type ExtensionCatalogEntry,
	explainUnrunnableModel,
	formatChildRunOutcomeLine,
	formatUnhonoredDenyWarnings,
	formatWidenedToolWarnings,
	getChildServices,
	getChildServicesEventBus,
	getFinalOutput,
	readChildWebToolsMode,
	recordChildUsage,
	releaseChildServices,
	resolveDeclaredDenylist,
	resolveInheritedModel,
	type SessionLineage,
	selectExtensions,
	stopChildRunsOnShutdown,
	syncHostProviders,
	terminateChildSession,
} from "@gigamori/pi-child-session-core";
import { discoverAgents } from "./agents.js";
import { resolveForkModel } from "./resolve-fork-model.js";
import { expandSkillContent } from "./skill-fork-expand.js";
import { type ForkableSkillEntry, ForkableSkillRegistry } from "./skill-fork-registry.js";

// Re-exported from the core for compatibility (tests, embedders).
export { buildForkResultFallbackText } from "@gigamori/pi-child-session-core";

/** This package's own id: never loaded into its own fork children (decision 7). */
const SELF_PACKAGE_ID = "@gigamori/pi-skill-fork";

// ============================================================================
// Helpers
// ============================================================================

interface ForkSessionResult {
	output: string;
	termination: ChildRunTermination;
	sessionLineage?: SessionLineage;
}

function forkResultTag(name: string, result: ForkSessionResult): string {
	const { termination } = result;
	const attributes = [
		`name="${name}"`,
		...(termination.outcome !== "completed" ? [`outcome="${termination.outcome}"`] : []),
		...(termination.outcome !== "completed" && termination.cause ? [`cause="${termination.cause}"`] : []),
		...(termination.outcome !== "completed" && termination.runId ? [`run="${termination.runId}"`] : []),
	];
	return `<skill-fork-result ${attributes.join(" ")}>\n${result.output}\n</skill-fork-result>`;
}

function resolveAgentConfig(
	agentName: string | undefined,
	cwd: string,
	includeProject: boolean,
): {
	systemPrompt: string;
	tools?: string[];
	disallowedTools?: string[];
	extensions?: string[];
	model?: string[];
	effort?: EffortLevel;
	invalidEffort?: string;
} {
	if (!agentName) {
		return { systemPrompt: "" };
	}

	const agents = discoverAgents(cwd, includeProject);
	const agent = agents.find((a) => a.name === agentName);
	if (!agent) {
		return { systemPrompt: "" };
	}

	return {
		systemPrompt: agent.systemPrompt,
		tools: agent.tools,
		disallowedTools: agent.disallowedTools,
		extensions: agent.extensions,
		model: agent.model,
		effort: agent.effort,
		invalidEffort: agent.invalidEffort,
	};
}

// S1 warn seam: surface bridged-provider gaps once per session instead of
// silently degrading to "(no output)". Reset on session_start.
let s1Warned = false;
function warnBridgedOnce(message: string): void {
	if (s1Warned) return;
	s1Warned = true;
	console.warn(`[skill-fork] ${message}`);
}

/** The api-registry question of the S1 predicate, asked of this bundle's pi-ai instance. */
const hasApiProvider = (api: string): boolean => Boolean(getApiProvider(api));

/** Environment default set for fork children (embedder-injected; CLI falls back to settings packages). */
export type { ChildExtensionsConfig } from "@gigamori/pi-child-session-core";

/**
 * Run a forkable skill in an isolated in-process AgentSession (道2) as a run of the core's run
 * manager (deadline, stop, status). The caller needs the result in its handler, so it waits for
 * the run to settle; the run is nonetheless visible to the manager's list, status and parent-shutdown
 * stop. Returns the final assistant text or a visible stop/error result, along with the core run
 * termination for both delivery channels.
 */
async function runForkSession(
	entry: ForkableSkillEntry,
	expandedContent: string,
	goal: string,
	ctx: ExtensionContext,
	servicesCache: Map<string, CachedServices>,
	childExtensions: ChildExtensionsConfig,
	executionProfiles: ExecutionProfiles,
	childRuns: ChildRunManager,
	recordUsage: (record: UsageRecord) => void,
): Promise<ForkSessionResult> {
	const handle = childRuns.start<ForkSessionResult>({
		parentKey: ctx.sessionManager.getSessionId(),
		kind: "skill-fork",
		label: entry.name,
		...(ctx.signal ? { signal: ctx.signal } : {}),
		execute: async (context) => {
			const result = await executeForkSession(
				context,
				entry,
				expandedContent,
				goal,
				ctx,
				servicesCache,
				childExtensions,
				executionProfiles,
				recordUsage,
			);
			return {
				termination: result.termination,
				output: result.output,
				value: result,
				details: { skillName: entry.name },
			};
		},
	});
	const settled = await handle.result;
	if (settled.execution.value) return settled.execution.value;
	const message = settled.execution.termination.errorMessage ?? "Fork failed";
	return { output: message, termination: settled.execution.termination };
}

/** The fork itself: builds the child session and runs it under the scope the manager supplied. */
async function executeForkSession(
	context: ChildRunContext,
	entry: ForkableSkillEntry,
	expandedContent: string,
	goal: string,
	ctx: ExtensionContext,
	servicesCache: Map<string, CachedServices>,
	childExtensions: ChildExtensionsConfig,
	executionProfiles: ExecutionProfiles,
	recordUsage: (record: UsageRecord) => void,
): Promise<ForkSessionResult> {
	// C3 trust gate: agent def bodies become the child's system prompt, so
	// project-local .pi/agents/ must not be reachable from an untrusted
	// workspace (mirrors the subagent package's C2 gate).
	const scope = context.scope;
	const warnings: string[] = [];
	const warn = (m: string) => {
		warnings.push(m);
		console.warn(`[skill-fork] ${m}`);
	};
	const warnPrefix = () =>
		warnings.length > 0 ? `${warnings.map((w) => `[skill-fork] warning: ${w}`).join("\n")}\n\n` : "";
	let session: Awaited<ReturnType<typeof createAgentSessionFromServices>>["session"] | undefined;
	let childSessionId: string | undefined;
	let childSessionPath: string | undefined;
	let sessionLineage: SessionLineage | undefined;
	// The fork's own SessionManager and its entry count just before the run: what follows is its consumption.
	let childSessionManager: SessionManager | undefined;
	let seedLength: number | undefined;
	let unsub: (() => void) | undefined;
	let managedByCore = false;
	let web: ChildWebTools | undefined;
	// Leased bundle, released in finally once this child is terminated. Kept
	// (never released) while the child may still run; a kept lease only makes
	// the next child on the key build its own bundle.
	let servicesLease: CachedServices | undefined;
	try {
		const projectTrusted = ctx.isProjectTrusted();
		const agentConfig = resolveAgentConfig(entry.agent, ctx.cwd, projectTrusted);
		const systemPrompt = agentConfig.systemPrompt.trim();

		if (entry.agent && !projectTrusted) {
			warn(`agent '${entry.agent}' resolved with project-local .pi/agents/ excluded — the project is not trusted`);
		}

		// extensions: declaration — SKILL.md wins over the agent def (decision 16,
		// same per-field precedence as the B1 model cascade). Omitted = environment
		// default set; explicit = subset of the catalog (decision 11).
		// Effective tool allowlist (SKILL.md wins per field, decision 16).
		const declaredTools = entry.declaration.tools ?? agentConfig.tools;
		// D9 (agent-sdk-web-v1 §8.2, DR2): an allowlisted CC WebSearch/WebFetch
		// brings the Claude Agent SDK extension unless webTools is off (read with
		// ctx.cwd and its trust); an omitted declaration under defaultAll:false
		// becomes [SDK id], and under the CLI's declared-only SDK the default ids
		// plus the SDK. Applied before selection so the cache key includes it.
		const catalog = buildCatalog(childExtensions.entries);
		const declaredExtensions = applyWebToolsExtensionDeclaration(
			entry.declaration.extensions ?? agentConfig.extensions,
			{
				tools: declaredTools,
				defaultAll: childExtensions.defaultAll,
				catalog,
				excludedIds: [SELF_PACKAGE_ID],
				readMode: () => (childExtensions.readWebToolsMode ?? readChildWebToolsMode)(ctx.cwd, projectTrusted),
			},
		).extensions;
		const selection = selectExtensions(catalog, declaredExtensions, {
			defaultAll: childExtensions.defaultAll,
			excludedIds: [SELF_PACKAGE_ID],
			warn,
		});

		const servicesKey = buildChildServicesKey(ctx.cwd, systemPrompt, selection.ids, projectTrusted);
		let pendingServices: Promise<CachedServices> | undefined;
		const preparedServices = await scope.beforeStart(() => {
			pendingServices = getChildServices(servicesCache, {
				cwd: ctx.cwd,
				systemPrompt,
				extensionIds: selection.ids,
				additionalExtensionPaths: selection.paths,
				extensionFactories: selection.factories,
				warn: warnBridgedOnce,
				// Decision 21: use the same trust value as agent discovery.
				projectTrusted,
				lease: true,
			});
			return pendingServices;
		});
		if (preparedServices.termination) {
			// A stop that won the race leaves the acquisition running; release it when it lands.
			pendingServices?.then(releaseChildServices, () => {});
			const termination = preparedServices.termination;
			return { output: `${warnPrefix()}(no output)`, termination };
		}
		const services = preparedServices.value;
		servicesLease = services;
		// Re-sync every fork (idempotent Map.set): picks up providers added
		// mid-session (e.g. via /login), unlike the build-time-only sync.
		await syncHostProviders(services, ctx.modelRegistry, warnBridgedOnce);

		// A virtual host model is not registered in the child runtime (see resolveInheritedModel).
		const inherited = (() => {
			try {
				return resolveInheritedModel(ctx.model, ctx.modelRegistry, () => ctx.sessionManager.getBranch());
			} catch {
				return { model: ctx.model, warning: undefined };
			}
		})();
		// Precedence (B1 + MF2), warnings and the thinking rule all live in
		// resolveForkModel so they can be unit-tested without a services bundle.
		const resolution = resolveForkModel({
			declaredModels: [...(entry.model ?? []), ...(agentConfig.model ?? [])],
			declaredEffort: entry.effort ?? agentConfig.effort,
			invalidEffort: entry.invalidEffort ?? agentConfig.invalidEffort,
			executionProfiles,
			registry: new ModelRegistry(services.modelRuntime),
			ctxModel: inherited.model,
			inheritedModelWarning: inherited.warning,
			ctxThinkingLevel: ctx.thinkingLevel,
		});
		const { model, thinkingLevel } = resolution;
		for (const line of resolution.warnings) warn(line);

		// S1: if the child runtime cannot stream the resolved model (unknown provider, or an
		// api only this pi-ai instance's registry could serve and it has none), the run
		// throws / degrades — warn once.
		const unrunnable = model && explainUnrunnableModel(model, services.modelRuntime, hasApiProvider);
		if (unrunnable) {
			warnBridgedOnce(`${unrunnable} — the fork may yield no output`);
		}

		// L1/L2: child persisted under <parentDir>/subagents/ with the durable
		// child-side session-lineage entry written BEFORE the fork runs.
		const child = createChildSessionManager({
			kind: "skill-fork",
			cwd: ctx.cwd,
			goal,
			parent: ctx.sessionManager as any,
		});
		childSessionId = child.sessionManager.getSessionId();
		childSessionPath = child.sessionManager.getSessionFile();
		sessionLineage = child.lineage;
		childSessionManager = child.sessionManager;

		// Web tools (agent-sdk-web-v1 §7.3): only when the SDK extension is
		// selected, its definitions are prepared before creation and passed as
		// customTools (the fork has no customTools of its own); the created
		// session is then attached (a name that appeared meanwhile discards it
		// and retries once).
		const created = await createChildSessionWithWebTools({
			scope,
			web: selection.ids.includes(CLAUDE_AGENT_SDK_PACKAGE_ID)
				? {
						eventBus: getChildServicesEventBus(services),
						services,
						sessionManager: child.sessionManager,
						cwd: ctx.cwd,
						projectTrusted,
						warn,
					}
				: undefined,
			customTools: [],
			create: async (tools) =>
				(
					await createAgentSessionFromServices({
						services,
						model,
						...(thinkingLevel === undefined ? {} : { thinkingLevel }),
						...(tools.length > 0 ? { customTools: tools } : {}),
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
			const termination = created.termination;
			return {
				output: `${warnPrefix()}(no output)`,
				termination,
				sessionLineage: child.lineage,
			};
		}
		session = created.session;
		context.attach(session);

		// Decision 10 + 17: `allowed-tools:` omitted = inherit EVERY tool
		// (builtin + declared extension tools); [] = allow nothing; declared
		// lists clamp against the child registry. SKILL.md keys win over the
		// agent def per field (decision 16).
		// Decision 19: declared entries are normalized (case / alias / CC
		// argument specifier) before the clamp — previously they went in raw,
		// so a Claude-Code-shaped `allowed-tools:` matched nothing in the
		// registry and clamped the fork to an empty tool set.
		const { allowedTools, widened } = buildToolClampAllowlist(declaredTools);
		// Decision 20: same normalization on the denylist side, minus specifier
		// resolution (a deny specifier would narrow the declared denial into a
		// wider one — see resolveDeclaredDenylist doc comment).
		const { disallowedTools, unhonoredSpecifiers } = resolveDeclaredDenylist(
			entry.declaration.disallowedTools ?? agentConfig.disallowedTools,
		);
		// No alwaysAllow: the delivered Web tools never bypass the clamp (§7.3 step 4).
		let activeTools = applyToolClamp(session, {
			allowedTools,
			disallowedTools,
			inheritAll: true,
			warn,
		});
		// Child Web gate after the clamp: removal only (§7.5).
		if (web.definitions.length > 0) {
			web.gate(session);
			activeTools = session.getActiveToolNames();
		}

		for (const line of formatWidenedToolWarnings(widened, activeTools ?? [])) warn(line);
		for (const line of formatUnhonoredDenyWarnings(unhonoredSpecifiers, activeTools ?? [])) warn(line);

		const messages: Message[] = [];
		unsub = session.subscribe((event: any) => {
			if (event.type === "message_end" && event.message) {
				messages.push(event.message as Message);
			}
		});

		managedByCore = true;
		// Held back until run settles: if run throws, the child's teardown is unknown.
		const runLease = servicesLease;
		servicesLease = undefined;
		seedLength = child.sessionManager.getEntries().length;
		const termination = await scope.run(session, expandedContent);
		if (termination.outcome === "stop_unconfirmed") servicesCache.delete(servicesKey);
		else servicesLease = runLease;
		const output = getFinalOutput(messages).trim();
		const stopped = termination.outcome === "stopped" || termination.outcome === "stop_unconfirmed";
		const body =
			termination.outcome === "error"
				? [
						termination.errorMessage ?? "Fork failed",
						...(output ? [`(partial output before error)\n${output}`] : []),
					].join("\n")
				: stopped && output
					? `(partial output before stop)\n${output}`
					: output || "(no output)";
		return {
			output: `${warnPrefix()}${body}`,
			termination,
			sessionLineage: child.lineage,
		};
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		console.warn(`[skill-fork] in-process fork failed: ${message}`);
		const termination: ChildRunTermination = {
			outcome: "error",
			startedAt: scope.startedAt,
			...(scope.stopCause ? { cause: scope.stopCause } : {}),
			...(scope.stopRequestedAt ? { stopRequestedAt: scope.stopRequestedAt } : {}),
			...(childSessionId ? { runId: childSessionId } : {}),
			...(childSessionPath ? { sessionPath: childSessionPath } : {}),
			returnedAt: new Date().toISOString(),
			errorMessage: message,
		};
		return { output: `${warnPrefix()}${message}`, termination, sessionLineage };
	} finally {
		scope.close();
		if (unsub) unsub();
		// Once per run that started, whatever its outcome, and before the result is returned: the usage entry
		// lands ahead of the `skill-fork-result` message or the read's tool result.
		if (childSessionManager && seedLength !== undefined) {
			recordChildUsage(childSessionManager, seedLength, recordUsage, {
				kind: "skill-fork",
				note: entry.name,
				warn: (message) => console.warn(`[skill-fork] ${message}`),
			});
		}
		if (session && !managedByCore) {
			// A child that did not enter core.run still needs dispose-free teardown.
			await terminateChildSession(session, childSessionId);
		}
		// Abort running Web queries of this child and drop its record (§7.3 step 6).
		if (web) await web.release();
		if (servicesLease) releaseChildServices(servicesLease);
	}
}

// ============================================================================
// Extension factory
// ============================================================================

export interface SkillForkOptions {
	trustProjectSkills?: boolean;
	/**
	 * When false, no skill runs a shell injection (`!`cmd`` or a ```! fence): each one is replaced with a
	 * placeholder, on both the `/skill:` input path and the read-of-SKILL.md path, whatever the skill's scope.
	 * A host that cannot trust its users to choose skills sets this. Default true.
	 */
	allowShell?: boolean;
	/**
	 * Environment default extension set for fork children. pi-studio injects
	 * its include-set, plus the extensions its main session loads, with
	 * defaultAll:true (parity, decisions 14 and 22). When absent (CLI), the
	 * catalog is the parent's settings `packages` and local extensions,
	 * resolved with the parent's trust, with defaultAll:true; host-bound
	 * packages stay declaration-only (`buildCliChildExtensionCatalog`).
	 */
	childExtensions?: ChildExtensionsConfig;
	/**
	 * Read the environment default set at each fork instead of fixing it at
	 * install, so a host whose set changes later (pi-studio's plain `/reload`)
	 * reaches the next fork. Ignored when `childExtensions` is set.
	 */
	childExtensionsProvider?: (cwd: string, env: { projectTrusted: boolean }) => Promise<ChildExtensionsConfig>;
	/** Host-validated effort profiles, shared with the subagent tool. Omitted = frontmatter effort: is inert. */
	executionProfiles?: ExecutionProfiles;
	/**
	 * Read the profiles at each fork instead of fixing them at install, so a host whose profiles change later
	 * reaches the next fork. Ignored when `executionProfiles` is set.
	 */
	executionProfilesProvider?: () => ExecutionProfiles;
	/** Stop confirmation wait after cancellation; omitted uses the core default. */
	stopGraceSeconds?: number;
	/**
	 * Default and upper bound of one fork in seconds (`pi.childSession.timeoutSeconds`). Used to build the
	 * run manager when `childRuns` is not given; the core default (3300) when omitted.
	 */
	timeoutSeconds?: number;
	/**
	 * Run manager that owns the forks. Share the subagent's so one list, status and shutdown stop covers
	 * both; built from `timeoutSeconds` and `stopGraceSeconds` when omitted.
	 */
	childRuns?: ChildRunManager;
}

export function createSkillForkExtension(options?: SkillForkOptions): ExtensionFactory {
	return (pi) => {
		let registry: ForkableSkillRegistry | null = null;
		// Session-scoped cache of isolated services bundles, keyed by (cwd, systemPrompt, extensions).
		// Retired by the shutdown handler below (its bundles' credential writes are waited for on quit).
		const servicesCache = new ChildServicesCache();
		// CLI catalog (the parent's packages and local extensions), built lazily
		// once per session and trust value.
		const cliEntries = new Map<boolean, Promise<ExtensionCatalogEntry[]>>();
		// Host-injected profiles; absent means a frontmatter `effort:` resolves to nothing.
		const executionProfiles = (): ExecutionProfiles =>
			options?.executionProfiles ?? options?.executionProfilesProvider?.() ?? {};
		const childRuns =
			options?.childRuns ??
			createChildRunManager({
				...(options?.timeoutSeconds === undefined ? {} : { timeoutSeconds: options.timeoutSeconds }),
				...(options?.stopGraceSeconds === undefined ? {} : { stopGraceSeconds: options.stopGraceSeconds }),
			});

		function getRegistry(cwd: string): ForkableSkillRegistry {
			if (!registry) {
				registry = new ForkableSkillRegistry(cwd);
			}
			return registry;
		}

		async function getChildExtensionsConfig(cwd: string, projectTrusted: boolean): Promise<ChildExtensionsConfig> {
			if (options?.childExtensions) return options.childExtensions;
			if (options?.childExtensionsProvider) return options.childExtensionsProvider(cwd, { projectTrusted });
			let entries = cliEntries.get(projectTrusted);
			if (!entries) {
				entries = buildCliChildExtensionCatalog({ cwd, projectTrusted }).catch((err) => {
					console.warn(`[skill-fork] CLI extension catalog build failed: ${(err as Error).message}`);
					return [];
				});
				cliEntries.set(projectTrusted, entries);
			}
			return { entries: await entries, defaultAll: true };
		}

		// A fork's consumption counts in this session's totals. A `pi` left behind by a session replacement
		// throws (stale); recordChildUsage then warns and that record is lost.
		const recordUsage = (record: UsageRecord): void => pi.appendUsage(record);

		// The parent's shutdown (quit, reload, new, resume, fork) stops the forks it still has running, and
		// retires the services cache.
		stopChildRunsOnShutdown(pi, childRuns, (ctx) => ctx.sessionManager.getSessionId(), { servicesCache });

		// Reset registry + services cache on session start (covers reload)
		pi.on("session_start", (_event, ctx) => {
			registry = new ForkableSkillRegistry(ctx.cwd);
			servicesCache.clear();
			cliEntries.clear();
			s1Warned = false;
		});

		// ----- Input event: intercept /skill:name for forkable skills -----
		pi.on("input", async (event, ctx) => {
			if (!event.text.startsWith("/skill:")) return { action: "continue" as const };

			const spaceIndex = event.text.indexOf(" ");
			const skillName = spaceIndex === -1 ? event.text.slice(7) : event.text.slice(7, spaceIndex);
			const rawArgs = spaceIndex === -1 ? "" : event.text.slice(spaceIndex + 1).trim();

			const reg = getRegistry(ctx.cwd);
			const entry = reg.getByName(skillName);
			if (!entry) return { action: "continue" as const };

			let body: string;
			try {
				const content = readFileSync(entry.filePath, "utf-8");
				body = parseFrontmatter(content).body.trim();
			} catch {
				return { action: "continue" as const };
			}

			const expanded = expandSkillContent(body, rawArgs, {
				skillDir: entry.skillDir,
				namedArguments: entry.arguments,
				shell: entry.shell,
				allowShell:
					options?.allowShell !== false && (entry.scope === "user" || (options?.trustProjectSkills ?? true)),
			});

			const goal = rawArgs ? `/skill:${entry.name} ${rawArgs}` : `/skill:${entry.name}`;
			const childExtensions = await getChildExtensionsConfig(ctx.cwd, ctx.isProjectTrusted());
			const { output, sessionLineage, termination } = await runForkSession(
				entry,
				expanded,
				goal,
				ctx,
				servicesCache,
				childExtensions,
				executionProfiles(),
				childRuns,
				recordUsage,
			);

			const deliveredOutput =
				termination.outcome === "completed"
					? output
					: `${formatChildRunOutcomeLine(termination, "skill-fork")}\n${output}`;
			// Junction hardening (D1): once the fork has run, its result must never
			// be silently discarded. deliverForkResult tries pi.sendMessage and
			// degrades fail-visibly to the input-transform channel of the live
			// emitting runner (lineage is already durable child-side, L1).
			return deliverForkResult(
				pi,
				{
					name: entry.name,
					customType: "skill-fork-result",
					content: deliveredOutput,
					outputText: deliveredOutput,
					details: { skillName: entry.name, args: rawArgs, sessionLineage, termination },
					childSessionPath: sessionLineage?.childSessionPath,
				},
				{ triggerTurn: true },
			);
		});

		// ----- Tool result event: intercept model's read of forkable SKILL.md -----
		pi.on("tool_result", async (event, ctx) => {
			if (event.toolName !== "read" || event.isError) return undefined;

			const filePath = (event as any).input?.path as string | undefined;
			if (!filePath) return undefined;

			const reg = getRegistry(ctx.cwd);
			const entry = reg.getByPath(filePath, ctx.cwd);
			if (!entry) return undefined;

			// S2 trust boundary: user-scope skills always run the fork automatically;
			// project-scope skills also run by default (trustProjectSkills defaults to true).
			// Opt out with trustProjectSkills:false → project/temporary scope returns
			// undefined (raw read result, no fork/shell).
			if (entry.scope !== "user" && !(options?.trustProjectSkills ?? true)) return undefined;

			const readText = event.content
				.filter((c): c is { type: "text"; text: string } => c.type === "text")
				.map((c) => c.text)
				.join("\n");

			if (!readText.trim()) return undefined;

			const { body } = parseFrontmatter(readText);
			const expanded = expandSkillContent(body.trim(), "", {
				skillDir: entry.skillDir,
				namedArguments: entry.arguments,
				shell: entry.shell,
				allowShell: options?.allowShell !== false,
			});

			const childExtensions = await getChildExtensionsConfig(ctx.cwd, ctx.isProjectTrusted());
			// The return-value channel is pi-independent; lineage rides child-side (L1).
			const result = await runForkSession(
				entry,
				expanded,
				`/skill:${entry.name}`,
				ctx,
				servicesCache,
				childExtensions,
				executionProfiles(),
				childRuns,
				recordUsage,
			);

			return {
				content: [
					{
						type: "text" as const,
						text: forkResultTag(entry.name, result),
					},
				],
			};
		});
	};
}
