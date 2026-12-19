/**
 * The decision-models extension: registers the configured decision servers as classifier
 * providers for the session, offers the `decision_model` codemode tool and, in the pi
 * CLI, the `/decision-models` command.
 *
 * Providers are registered at `session_start`, not in the factory: the factory runs before
 * project trust is decided and has no `ctx`, so it cannot tell whether the workspace file
 * may be read. They are removed at `session_shutdown`, so a server dropped from the
 * configuration does not linger after `/reload`.
 */

import {
	CONFIG_DIR_NAME,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { type DecisionResolveCause, resolveDecisionModel } from "./classify.js";
import {
	type DecisionModelsConfig,
	readDecisionModelsConfig,
	registrableServers,
	userDecisionModelsConfigPath,
	workspaceDecisionModelsConfigPath,
	writeRoleBinding,
	writeServerModels,
} from "./config.js";
import { createDecisionServerProvider, isDecisionServerProvider } from "./provider.js";
import { collectDecisionRoles, type DecisionRole, type DecisionRoleEntry, listDecisionRoles } from "./roles.js";
import { checkDecisionServer } from "./server-check.js";

export interface DecisionModelsExtensionOptions {
	/**
	 * The configuration, read at each use. A host with its own settings (pi-studio) passes
	 * it; no config file is read then.
	 */
	config?: () => DecisionModelsConfig;
	/** Where the user config file lives; defaults to pi's agent directory. */
	agentDir?: string;
	/** Register the `/decision-models` command. Defaults to true; pi-studio passes false. */
	command?: boolean;
	/** Receives warnings about the configuration; defaults to console.warn. */
	log?: (message: string) => void;
}

/** Name of the codemode tool. */
export const DECISION_MODEL_TOOL_NAME = "decision_model";

const SERVER_CHECK_TIMEOUT_MS = 15_000;

/** The decision-models extension factory. */
export function createDecisionModelsExtension(options: DecisionModelsExtensionOptions = {}) {
	return (pi: ExtensionAPI): void => {
		const log = options.log ?? ((message: string) => console.warn(message));
		const warned = new Set<string>();
		const warn = (message: string) => {
			if (warned.has(message)) return;
			warned.add(message);
			log(`[decision-models] ${message}`);
		};
		const agentDir = () => options.agentDir ?? getAgentDir();
		const readConfig = (ctx: ExtensionContext): DecisionModelsConfig =>
			options.config
				? options.config()
				: readDecisionModelsConfig({
						agentDir: agentDir(),
						cwd: ctx.cwd,
						trusted: ctx.isProjectTrusted(),
						configDirName: CONFIG_DIR_NAME,
						warn,
					});

		let registered: string[] = [];
		const unregisterAll = () => {
			for (const name of registered) pi.unregisterProvider(name);
			registered = [];
		};

		pi.on("session_start", (_event, ctx) => {
			unregisterAll();
			for (const server of registrableServers(readConfig(ctx), warn)) {
				const existing = ctx.modelRegistry.getProvider(server.name);
				if (existing && !isDecisionServerProvider(ctx.modelRegistry.getRegisteredNativeProvider(server.name))) {
					warn(
						`server "${server.name}": a provider with this id already exists; rename the server so they do not clash.`,
					);
				}
				pi.registerProvider(createDecisionServerProvider(server));
				registered.push(server.name);
			}
		});

		pi.on("session_shutdown", () => {
			unregisterAll();
		});

		registerDecisionModelTool(pi, readConfig);

		if (options.command !== false) {
			pi.registerCommand("decision-models", {
				description:
					"Bind decision-model uses to models, or check a decision server (--workspace: write the workspace file)",
				handler: (args, ctx) => runDecisionModelsCommand(pi, args, ctx, readConfig, agentDir()),
			});
		}
	};
}

const RESOLVE_CAUSES = ["unbound", "not_found", "unsupported_api", "no_credentials"] as const;

/** What the `decision_model` tool returns. */
export type DecisionModelToolResult =
	| { kind: "bound"; provider: string; id: string; measuredMatch: boolean }
	| { kind: "unavailable"; cause: DecisionResolveCause; detail: string };

function registerDecisionModelTool(pi: ExtensionAPI, readConfig: (ctx: ExtensionContext) => DecisionModelsConfig) {
	const outputSchema = Type.Union([
		Type.Object({
			kind: Type.Literal("bound"),
			provider: Type.String(),
			id: Type.String(),
			measuredMatch: Type.Boolean(),
		}),
		Type.Object({
			kind: Type.Literal("unavailable"),
			cause: Type.Union(RESOLVE_CAUSES.map((cause) => Type.Literal(cause))),
			detail: Type.String(),
		}),
	]);
	pi.registerTool({
		name: DECISION_MODEL_TOOL_NAME,
		label: "Decision model",
		description:
			"Returns the decision model bound to a use: { kind: 'bound', provider, id, measuredMatch }, or { kind: 'unavailable', cause, detail } when none is usable. Pass { provider, id } to models.classify().",
		parameters: Type.Object({ role: Type.String({ description: "Use id, a key under roles in the configuration" }) }),
		outputSchema,
		exposure: "codemode",
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const role: DecisionRole = collectDecisionRoles(pi.events).find((entry) => entry.id === params.role) ?? {
				id: params.role,
				label: params.role,
				description: "",
			};
			const resolution = await resolveDecisionModel(role, readConfig(ctx), ctx.modelRegistry, { signal });
			const structured: DecisionModelToolResult = resolution.ok
				? {
						kind: "bound",
						provider: resolution.model.provider,
						id: resolution.model.id,
						measuredMatch: resolution.measuredMatch,
					}
				: { kind: "unavailable", cause: resolution.cause, detail: resolution.detail };
			return {
				content: [{ type: "text", text: JSON.stringify(structured) }],
				details: structured,
				structuredContent: structured,
			};
		},
	});
}

function describeEntry(entry: DecisionRoleEntry): string {
	const bound = entry.binding ? `${entry.binding.provider}/${entry.binding.model}` : "not bound";
	const notes: string[] = [];
	if (!entry.definition) notes.push("no loaded extension defines this use");
	const measured = entry.definition?.measured;
	if (measured && entry.binding && entry.binding.model !== measured.model) {
		notes.push(`measured with ${measured.model}`);
	}
	return `${entry.id}: ${bound}${notes.length > 0 ? ` (${notes.join("; ")})` : ""}`;
}

const CHECK_SERVER = "Check a decision server";
const CLEAR_BINDING = "(clear the binding)";

async function runDecisionModelsCommand(
	pi: ExtensionAPI,
	args: string,
	ctx: ExtensionCommandContext,
	readConfig: (ctx: ExtensionContext) => DecisionModelsConfig,
	agentDir: string,
): Promise<void> {
	const toWorkspace = args.trim().split(/\s+/u).includes("--workspace");
	if (toWorkspace && !ctx.isProjectTrusted()) {
		ctx.ui.notify("The workspace is not trusted, so its decision-models file is not used.", "error");
		return;
	}
	const target = toWorkspace
		? workspaceDecisionModelsConfigPath(ctx.cwd, CONFIG_DIR_NAME)
		: userDecisionModelsConfigPath(agentDir);
	const config = readConfig(ctx);
	const entries = listDecisionRoles(pi.events, config);
	const labels = entries.map(describeEntry);
	if (!ctx.hasUI) {
		ctx.ui.notify(labels.length > 0 ? labels.join("\n") : "No decision-model use is defined or bound.", "info");
		return;
	}
	const choice = await ctx.ui.select("Decision models", [...labels, CHECK_SERVER]);
	if (!choice) return;
	if (choice === CHECK_SERVER) {
		await checkServerFromCommand(config, ctx, target);
		return;
	}
	const entry = entries[labels.indexOf(choice)];
	if (entry) await bindRoleFromCommand(entry, ctx, target);
}

async function bindRoleFromCommand(entry: DecisionRoleEntry, ctx: ExtensionCommandContext, target: string) {
	const apis = entry.definition?.apis;
	const candidates = (await ctx.modelRegistry.getAvailableOfType("classifier")).filter(
		(model) => !apis || apis.includes(model.api),
	);
	const labels = candidates.map((model) => `${model.provider}/${model.id}`);
	const options = entry.binding ? [...labels, CLEAR_BINDING] : labels;
	if (options.length === 0) {
		ctx.ui.notify(
			`No decision model is available${apis ? ` for the ${apis.join(", ")} API` : ""}. Add a server under "servers" and reload.`,
			"warning",
		);
		return;
	}
	const picked = await ctx.ui.select(`Model for "${entry.id}"`, options);
	if (!picked) return;
	const model = picked === CLEAR_BINDING ? undefined : candidates[labels.indexOf(picked)];
	const binding = model ? { provider: model.provider, model: model.id } : undefined;
	try {
		writeRoleBinding(target, entry.id, binding);
	} catch (error) {
		ctx.ui.notify(`Could not write ${target}: ${error instanceof Error ? error.message : String(error)}`, "error");
		return;
	}
	ctx.ui.notify(
		binding
			? `"${entry.id}" now uses ${binding.provider}/${binding.model} (${target}). It takes effect on the next call.`
			: `Cleared the binding of "${entry.id}" (${target}).`,
		"info",
	);
	const measured = entry.definition?.measured;
	if (binding && measured && binding.model !== measured.model) {
		ctx.ui.notify(`"${entry.id}" was measured with ${measured.model}, not ${binding.model}.`, "warning");
	}
}

async function checkServerFromCommand(config: DecisionModelsConfig, ctx: ExtensionCommandContext, target: string) {
	if (config.servers.length === 0) {
		ctx.ui.notify(`No decision server is configured. Add one under "servers" in ${target}.`, "warning");
		return;
	}
	const labels = config.servers.map((server) => `${server.name} (${server.url})`);
	const picked = await ctx.ui.select("Server to check", labels);
	if (!picked) return;
	const server = config.servers[labels.indexOf(picked)];
	if (!server) return;
	const result = await checkDecisionServer(server.url, { signal: AbortSignal.timeout(SERVER_CHECK_TIMEOUT_MS) });
	if (result.kind === "unreachable") {
		ctx.ui.notify(`${server.name}: ${result.detail}`, "error");
		return;
	}
	if (result.kind === "no_decision_model") {
		ctx.ui.notify(
			`${server.name} lists no decision model${result.models.length > 0 ? ` (models: ${result.models.join(", ")})` : ""}.`,
			"warning",
		);
		return;
	}
	ctx.ui.notify(`${server.name} lists the decision models: ${result.models.join(", ")}`, "info");
	const same =
		result.models.length === server.models.length && result.models.every((model) => server.models.includes(model));
	if (same) return;
	const write = await ctx.ui.confirm(
		`Write the models of "${server.name}"?`,
		`Set "models" of "${server.name}" to ${result.models.join(", ")} in ${target}.`,
	);
	if (!write) return;
	let written: boolean;
	try {
		written = writeServerModels(target, server.name, result.models);
	} catch (error) {
		ctx.ui.notify(`Could not write ${target}: ${error instanceof Error ? error.message : String(error)}`, "error");
		return;
	}
	ctx.ui.notify(
		written
			? `Saved. Run /reload to register the models of "${server.name}".`
			: `${target} does not list the server "${server.name}"; nothing was written.`,
		written ? "info" : "warning",
	);
}
