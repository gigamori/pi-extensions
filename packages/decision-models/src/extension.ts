/**
 * The decision-models extension: registers the configured decision servers as classifier
 * providers for the session, offers the `decision_model` codemode tool and, in the pi
 * CLI, the `/decision-models` command.
 *
 * Providers are registered at `session_start`, not in the factory: the factory runs before
 * project trust is decided and has no `ctx`, so it cannot tell whether the workspace file
 * may be read. Sessions can share one ModelRuntime, so each provider records the sessions
 * that list its server. A session gives up its hold at `session_shutdown`, and the provider is
 * removed when no live session on the runtime holds it, so a server dropped from the
 * configuration does not linger once every session that listed it has reloaded or closed.
 */

import {
	CONFIG_DIR_NAME,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	getAgentDir,
	type ModelRegistry,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { type DecisionResolveCause, resolveDecisionModel } from "./classify.js";
import {
	type DecisionModelsConfig,
	type DecisionServerConfig,
	readConfigFile,
	readDecisionModelsConfig,
	registrableServers,
	removeServerFromConfigFile,
	userDecisionModelsConfigPath,
	workspaceDecisionModelsConfigPath,
	writeRoleBinding,
	writeServerModels,
} from "./config.js";
import {
	modelsJsonPath,
	OLDER_PI_WARNING,
	readModelsJsonDecisionServers,
	type WriteDecisionServerOptions,
	writeDecisionServerToModelsJson,
} from "./models-json.js";
import {
	createDecisionServerProvider,
	isDecisionServerProvider,
	isHeld,
	type ProviderHolder,
	providerHolders,
	withHolders,
} from "./provider.js";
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

		let held: Array<{ holders: Set<ProviderHolder>; holder: ProviderHolder }> = [];
		const release = (): boolean => {
			const had = held.length > 0;
			for (const { holders, holder } of held) holders.delete(holder);
			held = [];
			return had;
		};
		const removeUnheld = (registry: ModelRegistry): number => {
			let removed = 0;
			for (const id of registry.getRegisteredProviderIds()) {
				const provider = registry.getRegisteredNativeProvider(id);
				const holders = providerHolders(provider);
				if (!holders || isHeld(id, provider, holders)) continue;
				pi.unregisterProvider(id);
				removed++;
			}
			return removed;
		};

		pi.on("session_start", (_event, ctx) => {
			// A decision server declared in models.json is registered by pi itself. An older
			// `servers` entry of the same name is skipped, so models.json wins.
			const modelsFile = modelsJsonPath(agentDir());
			const declared = readModelsJsonDecisionServers(modelsFile, warn);
			const declaredNames = new Set(declared.map((server) => server.name));
			for (const server of declared) {
				if (!server.hasApiKey) {
					warn(
						`models.json provider "${server.name}" has no "apiKey"; add "apiKey": "local" for a keyless server, or store a key with /login.`,
					);
				}
			}
			const oldServers = registrableServers(readConfig(ctx), warn);
			// Only after the reads: if one throws, the earlier holds stay. No await from here to the
			// end, so no other session sees a gap.
			release();
			if (oldServers.length > 0) {
				warn(
					`"servers" is deprecated: declare decision servers in ${modelsFile} as "type": "classifier" entries${options.command === false ? "" : " (/decision-models, Move servers to models.json moves them)"}.`,
				);
			}
			for (const server of oldServers) {
				if (declaredNames.has(server.name)) {
					warn(`server "${server.name}" is also declared in ${modelsFile}; the models.json entry is used.`);
					continue;
				}
				const existing = ctx.modelRegistry.getProvider(server.name);
				if (existing && !isDecisionServerProvider(ctx.modelRegistry.getRegisteredNativeProvider(server.name))) {
					warn(
						`server "${server.name}": a provider with this id already exists; rename the server so they do not clash.`,
					);
				}
				// The new object takes over the holds on the one it replaces.
				const current = ctx.modelRegistry.getRegisteredNativeProvider(server.name);
				const holders = providerHolders(current) ?? new Set<ProviderHolder>();
				pi.registerProvider(withHolders(createDecisionServerProvider(server), holders));
				holders.add(ctx);
				held.push({ holders, holder: ctx });
			}
			removeUnheld(ctx.modelRegistry);
		});

		pi.on("session_shutdown", (_event, ctx) => {
			const released = release();
			// Removing a provider makes pi read models.json again. A shutdown that only gave up a
			// hold does it here, so /reload still picks up a server that was moved there by hand.
			if (removeUnheld(ctx.modelRegistry) === 0 && released) {
				void ctx.modelRegistry.refresh({ allowNetwork: false });
			}
		});

		registerDecisionModelTool(pi, readConfig);

		if (options.command !== false) {
			pi.registerCommand("decision-models", {
				description:
					"Bind decision-model uses to models, or check a decision server (--workspace: write the workspace file)",
				handler: (args, ctx) => runDecisionModelsCommand(pi, args, ctx, readConfig, agentDir(), options),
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
const MOVE_SERVERS = "Move servers to models.json";
const CLEAR_BINDING = "(clear the binding)";

async function runDecisionModelsCommand(
	pi: ExtensionAPI,
	args: string,
	ctx: ExtensionCommandContext,
	readConfig: (ctx: ExtensionContext) => DecisionModelsConfig,
	agentDir: string,
	options: DecisionModelsExtensionOptions,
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
	const choice = await ctx.ui.select("Decision models", [...labels, CHECK_SERVER, MOVE_SERVERS]);
	if (!choice) return;
	if (choice === CHECK_SERVER) {
		await checkServerFromCommand(listServers(ctx, agentDir, options), ctx, agentDir);
		return;
	}
	if (choice === MOVE_SERVERS) {
		await moveServersFromCommand(listServers(ctx, agentDir, options), ctx, agentDir);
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
			`No decision model is available${apis ? ` for the ${apis.join(", ")} API` : ""}. Declare a decision server in models.json (or under "servers") and reload.`,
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

/** Where a listed server is declared. */
type ServerSource = "models.json" | "user" | "workspace" | "host";

interface ListedServer {
	server: DecisionServerConfig;
	source: ServerSource;
}

/**
 * The decision servers of every source: models.json first, then the older `servers` of the user
 * and (when trusted) workspace config files, or of the host's configuration. A server whose name
 * models.json declares is listed once, as the models.json one.
 */
function listServers(
	ctx: ExtensionCommandContext,
	agentDir: string,
	options: DecisionModelsExtensionOptions,
): ListedServer[] {
	const declared = readModelsJsonDecisionServers(modelsJsonPath(agentDir)).map(
		({ name, url, models }): ListedServer => ({ server: { name, url, models }, source: "models.json" }),
	);
	const names = new Set(declared.map((entry) => entry.server.name));
	const old: ListedServer[] = [];
	if (options.config) {
		for (const server of options.config().servers) old.push({ server, source: "host" });
	} else {
		const ignore = () => {};
		const workspace = ctx.isProjectTrusted()
			? readConfigFile(workspaceDecisionModelsConfigPath(ctx.cwd, CONFIG_DIR_NAME), ignore).servers
			: [];
		const workspaceNames = new Set(workspace.map((server) => server.name));
		for (const server of workspace) old.push({ server, source: "workspace" });
		for (const server of readConfigFile(userDecisionModelsConfigPath(agentDir), ignore).servers) {
			if (!workspaceNames.has(server.name)) old.push({ server, source: "user" });
		}
	}
	return [...declared, ...old.filter((entry) => !names.has(entry.server.name))];
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

async function checkServerFromCommand(listed: ListedServer[], ctx: ExtensionCommandContext, agentDir: string) {
	if (listed.length === 0) {
		ctx.ui.notify(
			`No decision server is configured. Declare one in ${modelsJsonPath(agentDir)} as a "type": "classifier" entry.`,
			"warning",
		);
		return;
	}
	const labels = listed.map((entry) => `${entry.server.name} (${entry.server.url}) [${entry.source}]`);
	const picked = await ctx.ui.select("Server to check", labels);
	if (!picked) return;
	const entry = listed[labels.indexOf(picked)];
	if (!entry) return;
	const { server, source } = entry;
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
	if (source === "host") {
		ctx.ui.notify(`The models of "${server.name}" come from the host's settings; change them there.`, "info");
		return;
	}
	const modelsFile = modelsJsonPath(agentDir);
	const target =
		source === "models.json"
			? modelsFile
			: source === "workspace"
				? workspaceDecisionModelsConfigPath(ctx.cwd, CONFIG_DIR_NAME)
				: userDecisionModelsConfigPath(agentDir);
	const write = await ctx.ui.confirm(
		`Write the models of "${server.name}"?`,
		`Set the models of "${server.name}" to ${result.models.join(", ")} in ${target}.`,
	);
	if (!write) return;
	let written: boolean;
	try {
		if (source === "models.json") {
			let allowRewriteComments = false;
			for (;;) {
				const outcome = writeDecisionServerToModelsJson(
					modelsFile,
					{ ...server, models: result.models },
					{ mode: "replace", addKeylessKey: false, allowRewriteComments },
				);
				if (outcome.ok) break;
				if (outcome.reason === "has_comments" && !allowRewriteComments) {
					if (await ctx.ui.confirm("Rewrite models.json?", `${outcome.detail}. Rewrite it anyway?`)) {
						allowRewriteComments = true;
						continue;
					}
					return;
				}
				ctx.ui.notify(`Nothing was written: ${outcome.detail}.`, "error");
				return;
			}
			written = true;
		} else {
			written = writeServerModels(target, server.name, result.models);
		}
	} catch (error) {
		ctx.ui.notify(`Could not write ${target}: ${errorText(error)}`, "error");
		return;
	}
	ctx.ui.notify(
		written
			? `Saved. Run /reload to register the models of "${server.name}".`
			: `${target} does not list the server "${server.name}"; nothing was written.`,
		written ? "info" : "warning",
	);
}

const MOVE_ALL = "(all)";

/**
 * Moves servers of the user's config.json to models.json: models.json is written first and the
 * config.json entry removed after, so a failure in between loses nothing. Workspace servers are not
 * moved: models.json is user-wide and a workspace has none.
 */
async function moveServersFromCommand(listed: ListedServer[], ctx: ExtensionCommandContext, agentDir: string) {
	const modelsFile = modelsJsonPath(agentDir);
	const userFile = userDecisionModelsConfigPath(agentDir);
	const movable = listed.filter((entry) => entry.source === "user");
	if (movable.length === 0) {
		const workspace = listed.some((entry) => entry.source === "workspace");
		ctx.ui.notify(
			`No decision server in ${userFile} to move.${workspace ? " Workspace servers stay where they are: models.json is user-wide." : ""}`,
			"info",
		);
		return;
	}
	let chosen = movable;
	if (movable.length > 1) {
		const names = movable.map((entry) => entry.server.name);
		const picked = await ctx.ui.select("Server to move", [...names, MOVE_ALL]);
		if (!picked) return;
		if (picked !== MOVE_ALL) chosen = movable.filter((entry) => entry.server.name === picked);
	}
	const ok = await ctx.ui.confirm(
		"Move to models.json?",
		`Move ${chosen.map((entry) => entry.server.name).join(", ")} to ${modelsFile} and remove it from ${userFile}. ${OLDER_PI_WARNING}`,
	);
	if (!ok) return;
	const isReserved = (name: string) =>
		ctx.modelRegistry.getProvider(name) !== undefined &&
		!isDecisionServerProvider(ctx.modelRegistry.getRegisteredNativeProvider(name));
	const moved: string[] = [];
	for (const { server } of chosen) {
		if (server.models.length === 0) {
			ctx.ui.notify(`"${server.name}" lists no models; check it first. Not moved.`, "warning");
			continue;
		}
		const writeOptions: WriteDecisionServerOptions = { mode: "merge", addKeylessKey: true, isReserved };
		let outcome = writeDecisionServerToModelsJson(modelsFile, server, writeOptions);
		while (!outcome.ok) {
			if (outcome.reason === "has_comments" && !writeOptions.allowRewriteComments) {
				if (!(await ctx.ui.confirm("Rewrite models.json?", `${outcome.detail}. Rewrite it anyway?`))) return;
				writeOptions.allowRewriteComments = true;
			} else if (outcome.reason === "needs_key_confirmation" && !writeOptions.allowKeyForOtherModels) {
				if (!(await ctx.ui.confirm("Add an API key?", `${outcome.detail}. Add it anyway?`))) break;
				writeOptions.allowKeyForOtherModels = true;
			} else {
				break;
			}
			outcome = writeDecisionServerToModelsJson(modelsFile, server, writeOptions);
		}
		if (!outcome.ok) {
			ctx.ui.notify(`"${server.name}" was not moved: ${outcome.detail}.`, "error");
			continue;
		}
		moved.push(server.name);
		try {
			removeServerFromConfigFile(userFile, server.name);
		} catch (error) {
			ctx.ui.notify(
				`"${server.name}" is now in models.json, but could not be removed from ${userFile} (${errorText(error)}); the models.json entry is used.`,
				"warning",
			);
		}
	}
	if (moved.length > 0) ctx.ui.notify(`Moved ${moved.join(", ")} to ${modelsFile}. Run /reload.`, "info");
}
