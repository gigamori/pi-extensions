/**
 * Pi extension: SDK-based subagent tool with context modes, CC compatibility,
 * and nested agent support.
 */

import { isDeepStrictEqual } from "node:util";
import { CONFIG_DIR_NAME, type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import {
	buildCliChildExtensionCatalog,
	type ChildExtensionsConfig,
	ChildServicesCache,
	type ChildSessionConfig,
	type ChildSessionConfigScope,
	createSwitchableChildRunManager,
	DelegationContract,
	delegationRevision,
	deliverCommandResult,
	observeChildSessionSettings,
	resolveChildSessionConfig,
	stopChildRunsOnShutdown,
} from "@gigamori/pi-child-session-core";
import { resolveSubagentConfig, type SubagentConfig } from "./config.js";
import { createDelegationContractTool } from "./delegation.js";
import { createSubagentTool, resetBridgedWarn } from "./subagent.js";
import type { ContextMode, SubagentOptions } from "./types.js";

// Model resolution now lives in the core (M1/M2); same alias→exact→prefix shape.
// Profile parsing/resolution moved to the shared core; re-exported so existing
// embedders keep importing it from here.
export {
	parseExecutionProfiles,
	resolveExecutionCandidate,
	resolveModelSpec as resolveModel,
} from "@gigamori/pi-child-session-core";
export { discoverAgents } from "./agents.js";
export { createDelegationContractTool, type DelegationAgentRecord } from "./delegation.js";
export { createSubagentTool } from "./subagent.js";
export { resolveTools } from "./tools.js";
// Re-exports for programmatic use
export type {
	AgentConfig,
	AgentScope,
	AgentSource,
	ContextMode,
	EffortLevel,
	ExecutionCandidate,
	ExecutionProfile,
	ExecutionProfiles,
	ExplicitModelChannel,
	ExplicitModelRef,
	ModelSelectionSource,
	SubagentOptions,
	ThinkingPolicy,
} from "./types.js";

/** The settings the CLI entry holds from one `session_start` to the next. */
interface HeldConfig {
	childSession: ChildSessionConfig;
	settings: ReturnType<typeof observeChildSessionSettings>["settings"];
	subagent: SubagentConfig;
}

/** Read the subagent config and the child-session config it shares with skill-fork, from the same layers. */
function readHeldConfig(scope: ChildSessionConfigScope, warn: (message: string) => void): HeldConfig {
	return {
		childSession: resolveChildSessionConfig(scope, warn),
		settings: observeChildSessionSettings(scope).settings,
		subagent: resolveSubagentConfig(scope, warn),
	};
}

function parseSubagentArgs(args: string): {
	agent: string | undefined;
	context: string | undefined;
	effort: string | undefined;
	model: string | undefined;
	task: string;
} {
	const sepIdx = args.indexOf(" -- ");
	if (sepIdx < 0) {
		if (args.startsWith("-- ")) {
			return { agent: undefined, context: undefined, effort: undefined, model: undefined, task: args.slice(3) };
		}
		return { agent: undefined, context: undefined, effort: undefined, model: undefined, task: args };
	}

	const optsPart = sepIdx === 0 ? "" : args.slice(0, sepIdx);
	const task = args.slice(sepIdx + 4);
	const opts: Record<string, string> = {};
	for (const token of optsPart.split(/\s+/).filter(Boolean)) {
		const colonIdx = token.indexOf(":");
		if (colonIdx > 0) {
			opts[token.slice(0, colonIdx)] = token.slice(colonIdx + 1);
		}
	}
	return { agent: opts.agent, context: opts.context, effort: opts.effort, model: opts.model, task };
}

/**
 * CLI default set for children (decision 22 extended to the CLI): the parent's
 * settings `packages` and local extensions, resolved with the parent's trust,
 * with `defaultAll: true`; host-bound packages stay declaration-only. Built
 * once per (cwd, trust) per provider; the extension makes a new provider at
 * each session_start.
 */
export function createCliChildExtensionsProvider(
	agentDir?: string,
): (cwd: string, env: { projectTrusted: boolean }) => Promise<ChildExtensionsConfig> {
	const cache = new Map<string, Promise<ChildExtensionsConfig>>();
	return (cwd, { projectTrusted }) => {
		const key = `${cwd}\u0000${projectTrusted}`;
		let config = cache.get(key);
		if (!config) {
			config = buildCliChildExtensionCatalog({ cwd, projectTrusted, ...(agentDir ? { agentDir } : {}) })
				.then((entries) => ({ entries, defaultAll: true }))
				.catch((err) => {
					console.warn(`[subagent] CLI extension catalog build failed: ${(err as Error).message}`);
					return { entries: [], defaultAll: true };
				});
			cache.set(key, config);
		}
		return config;
	};
}

export default function (pi: ExtensionAPI) {
	let cliProvider = createCliChildExtensionsProvider();
	const childExtensionsProvider: SubagentOptions["childExtensionsProvider"] = (cwd, env) => cliProvider(cwd, env);

	// Provisional values from the global layers until session_start reads both layers with the session's cwd and
	// trust. session_start reads the global layers again and reports their problems; warning here too would say each
	// twice.
	let held = readHeldConfig({ agentDir: getAgentDir(), configDirName: CONFIG_DIR_NAME }, () => {});
	// One manager per extension instance: it owns the runs this session starts, and the parent's shutdown stops them.
	// session_start may change its limits; runs started before keep theirs.
	const childRuns = createSwitchableChildRunManager({
		timeoutSeconds: held.childSession.timeoutSeconds,
		stopGraceSeconds: held.childSession.stopGraceSeconds,
	});
	// Session-scoped cache of isolated services bundles, keyed by (cwd, systemPrompt, extensions).
	// Cleared on session_start (covers reload); staleness across a session is accepted. The shutdown handler
	// stops the runs and retires the cache (its bundles' credential writes are waited for on quit).
	const servicesCache = new ChildServicesCache();
	stopChildRunsOnShutdown(pi, childRuns, (ctx) => ctx.sessionManager.getSessionId(), { servicesCache });
	const contract = new DelegationContract((env) => {
		let active: boolean | undefined;
		try {
			active = pi.getActiveTools().includes("subagent");
		} catch {
			active = undefined;
		}
		return {
			scope: "cli-host-managed-delegation",
			routes: {
				native:
					active === true
						? { state: "available", reason: "The subagent tool is active in this session." }
						: {
								state: "unavailable",
								reason:
									active === false
										? "The subagent tool is not active in this session."
										: "The session's active tool list could not be read.",
							},
			},
			settings: held.settings,
			explicitModels: held.subagent.explicitModels,
			generation: delegationRevision({ childSession: held.childSession, subagent: held.subagent }),
			constraints: {
				cwd: env.cwd,
				nested: held.subagent.nested,
				depthLimit: held.subagent.depthLimit,
				maxParallelTasks: 8,
				maxConcurrency: 4,
				maxTimeoutSeconds: held.childSession.timeoutSeconds,
				defaultTimeoutSeconds: held.childSession.timeoutSeconds,
				stopGraceSeconds: held.childSession.stopGraceSeconds,
				skills: "enabled",
				tools: "agent-declaration-clamp",
			},
		};
	});
	pi.registerTool(createDelegationContractTool(contract, () => held.subagent.agentScope ?? "user"));
	const subagentOptions = (config: HeldConfig): SubagentOptions => ({
		delegationContract: contract,
		contextMode: config.subagent.contextMode,
		nested: config.subagent.nested,
		depthLimit: config.subagent.depthLimit,
		childExtensionsProvider,
		agentScope: config.subagent.agentScope,
		executionProfiles: config.childSession.executionProfiles,
		explicitModels: config.subagent.explicitModels,
		stopGraceSeconds: config.childSession.stopGraceSeconds,
		timeoutSeconds: config.childSession.timeoutSeconds,
		childRuns,
		resultDelivery: { pi, customType: "subagent-result" },
		// The parent's session totals and footer count a child's usage once it is recorded here. A `pi` left
		// behind by a session replacement throws (stale); the record is then dropped with a warning.
		usageSink: (record) => {
			try {
				pi.appendUsage(record);
			} catch (error) {
				console.warn(`[subagent] child usage not recorded: ${(error as Error).message}`);
			}
		},
	});
	let options = subagentOptions(held);

	// D3/S3: activate-time registration has no live cwd/trust yet, so the catalog
	// is built from process.cwd() treated as untrusted. session_start
	// (startup/reload — the only points trust can actually change, per U2/F1)
	// reads the config again, rebuilds against the real cwd/trust and
	// re-registers only when the description or the parameters changed (diff
	// suppression, F6: baseline is the last registration). `tool` is always the
	// latest instance; the command handler and every registered definition run
	// it, so a setting that neither the description nor the parameters show
	// (contextMode, nested, depthLimit, the profiles' candidates) applies too.
	let tool = createSubagentTool(options, 0, servicesCache);
	const register = (built: typeof tool): void => {
		pi.registerTool({ ...built, execute: (...args: Parameters<typeof built.execute>) => tool.execute(...args) });
	};
	register(tool);
	let registered = tool;

	pi.on("session_start", (_event, ctx) => {
		servicesCache.clear();
		cliProvider = createCliChildExtensionsProvider();
		resetBridgedWarn();

		held = readHeldConfig(
			{
				agentDir: getAgentDir(),
				configDirName: CONFIG_DIR_NAME,
				cwd: ctx.cwd,
				projectTrusted: ctx.isProjectTrusted(),
			},
			(message) => console.warn(`[subagent] ${message}`),
		);
		childRuns.reconfigure({
			timeoutSeconds: held.childSession.timeoutSeconds,
			stopGraceSeconds: held.childSession.stopGraceSeconds,
		});
		options = subagentOptions(held);

		// Catalog rebuild uses captured `pi.registerTool` post-bind. The authoring
		// guide mandates try/catch + console fallback for any captured-`pi` use in
		// a handler: if this runtime generation has been invalidated, registerTool
		// throws a stale error — degrade to the previous catalog instead of
		// surfacing an extension error every session_start.
		try {
			const rebuilt = createSubagentTool(options, 0, servicesCache, {
				cwd: ctx.cwd,
				isProjectTrusted: () => ctx.isProjectTrusted(),
			});
			if (
				rebuilt.description !== registered.description ||
				!isDeepStrictEqual(rebuilt.parameters, registered.parameters)
			) {
				register(rebuilt);
				registered = rebuilt;
			}
			tool = rebuilt;
		} catch (e) {
			console.warn(`[subagent] catalog rebuild skipped: ${(e as Error).message}`);
		}
	});

	pi.registerCommand("subagent", {
		description: "Delegate a task to a subagent",
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			if (!trimmed) {
				ctx.ui.notify(
					"Usage: /subagent [agent:<name>] [context:inherit] [effort:<level>] [model:<id>] -- <task>",
					"info",
				);
				return;
			}

			const parsed = parseSubagentArgs(trimmed);
			if (!parsed.task.trim()) {
				ctx.ui.notify("Task is required", "error");
				return;
			}

			const agent = parsed.agent || "general-purpose";
			if (parsed.context && parsed.context !== "none" && parsed.context !== "inherit") {
				ctx.ui.notify(`Unknown context mode "${parsed.context}", using "none". Valid: none, inherit`, "warning");
			}
			const contextMode: ContextMode = parsed.context === "inherit" ? "inherit" : "none";
			if (parsed.effort && !Object.hasOwn(held.childSession.executionProfiles, parsed.effort)) {
				ctx.ui.notify(`Execution effort '${parsed.effort}' is not configured.`, "error");
				return;
			}
			// The command path bypasses the tool schema, so the channel gate that the
			// schema provides for LLM calls must be repeated here.
			if (parsed.model && held.subagent.explicitModels === undefined) {
				ctx.ui.notify("Explicit model channel is not configured.", "error");
				return;
			}

			const ac = new AbortController();
			const unsubInput = ctx.ui.onTerminalInput((data) => {
				if (data === "\x1b") {
					ac.abort();
					ctx.ui.notify("Subagent aborted", "info");
					return { consume: true };
				}
				return undefined;
			});
			ctx.ui.setStatus("subagent", `⏳ ${agent}: running... (Esc to abort)`);

			const result = await tool.execute(
				`cmd-${Date.now()}`,
				{
					operation: "run",
					agent,
					task: parsed.task,
					agentScope: "both",
					contextMode,
					nested: held.subagent.nested,
					depthLimit: held.subagent.depthLimit,
					...(parsed.effort === undefined ? {} : { effort: parsed.effort }),
					...(parsed.model === undefined ? {} : { model: parsed.model }),
				},
				ac.signal,
				(partial) => {
					const preview = partial.content?.[0];
					const msg = preview && preview.type === "text" ? preview.text : "(running...)";
					const short = msg.length > 80 ? `${msg.slice(0, 80)}...` : msg;
					ctx.ui.setStatus("subagent", `⏳ ${agent}: ${short}`);
				},
				ctx,
			);

			unsubInput();
			ctx.ui.setStatus("subagent", undefined);

			const text = result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
			// D1 command chain: sendMessage → ctx.ui.notify → console terminal.
			// Fixes the previously unguarded pi.sendMessage (stale throw lost the
			// result AND the details; lineage is durable child-side now, L1).
			deliverCommandResult(pi, ctx, {
				name: agent,
				customType: "subagent-command-result",
				content: [{ type: "text", text }],
				outputText: text,
				// Persist the (transcript-stripped) SubagentDetails, incl. per-result
				// sessionLineage, so the command path is analyzable like the tool path.
				details: result.details,
				childSessionPath: result.details?.results?.find((r) => r.sessionLineage)?.sessionLineage?.childSessionPath,
			});
		},
	});
}
