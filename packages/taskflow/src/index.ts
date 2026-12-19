/**
 * index: createTaskflowExtension factory (D-10). Registers handlers.ts's
 * hook-mapped handlers (§5, PreCompact included), the Agent tool (§6.1),
 * and resources_discover (§6.3, skills-gen.ts). It registers no question
 * tool; the host provides one. A child-ledger instance (D-13) registers
 * only the handlers that mode keeps — see below.
 *
 * The default export is the CLI entry: it reads config.ts's layered
 * config.json files and hands their values to the factory.
 */

import { CONFIG_DIR_NAME, type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { registerAgentTool, resolveChildExtensions } from "./agent-tool.js";
import { applySharedEnv, originalSharedEnv, resolveTaskflowConfig, type TaskflowConfig } from "./config.js";
import { registerHandlers } from "./handlers.js";
import { resolveOptions, type TaskflowOptions } from "./options.js";
import { resolvePaths } from "./paths.js";
import { generateSkills } from "./skills-gen.js";

export type { PrepareHookView, TaskflowHookView, TaskflowOptions } from "./options.js";

export function createTaskflowExtension(options: TaskflowOptions = {}): (pi: ExtensionAPI) => void {
	const resolved = resolveOptions(options);
	const paths = resolvePaths({ vendorRoot: options.vendorRoot, generatedDir: options.generatedDir });

	return (pi: ExtensionAPI): void => {
		registerHandlers(pi, {
			vendorRoot: paths.vendorRoot,
			env: resolved.env,
			mode: resolved.mode,
			onProjectResolved: resolved.onProjectResolved,
			log: resolved.log,
			prepareHookView: resolved.prepareHookView,
			hookTimeoutMs: resolved.hookTimeoutMs,
		});

		// D-13: child-ledger mode keeps only the handlers above that run its
		// rows — the tool_result ledger rows, the tool_call notes_scan_gate.py
		// deny row (CC parity; the deny row alone, per the user's decision) and
		// the before_agent_start child_context.py row — and registers no tools
		// and no resources_discover. This also stops the self-instance
		// factory built below from recursing: that nested instance always
		// resolves mode: "child-ledger" and returns here before it would need
		// to build a self-instance of its own.
		if (resolved.mode !== "full") {
			return;
		}

		const { childExtensionFactories, extensionIds } = resolveChildExtensions(resolved.childExtensionFactories, () =>
			createTaskflowExtension({
				vendorRoot: paths.vendorRoot,
				env: resolved.env,
				log: resolved.log,
				prepareHookView: resolved.prepareHookView,
				hookTimeoutMs: resolved.hookTimeoutMs,
				agentToolTimeoutMs: resolved.agentToolTimeoutMs,
				mode: "child-ledger",
			}),
		);

		registerAgentTool(pi, {
			vendorRoot: paths.vendorRoot,
			agentModel: resolved.agentModel,
			childExtensionFactories,
			extensionIds,
			log: resolved.log,
			agentToolTimeoutMs: resolved.agentToolTimeoutMs,
		});

		pi.on("resources_discover", () => {
			const generated = generateSkills(paths.vendorRoot, paths.generatedDir, resolved.log);
			if (!generated) {
				return {};
			}
			return { skillPaths: [generated.progressDir, generated.pjRulesDir] };
		});
	};
}

/** The agents `routerProvider`/`routerModel` apply to, as in pi-studio's `pi.taskflow.routerModel`. */
const ROUTER_AGENT_TYPES: readonly string[] = ["taskflow:project-router", "taskflow:progress-router"];

function warnConfig(message: string): void {
	console.warn(`[taskflow] ${message}`);
}

/**
 * D-10: the full instance, configured from config.json. pi's loader calls a default export once with the api.
 *
 * The config is read now from the global layer, then again at every `session_start` with the workspace layer of a
 * trusted project, and held until the next one. Each read writes the shared variables to `process.env`; the
 * `session_start` handler is registered before the factory's own handlers, so it runs before their hooks do.
 */
export default function (pi: ExtensionAPI): void {
	const original = originalSharedEnv();
	// session_start reads the global layer again and reports its problems; warning here too would say each twice.
	let config: TaskflowConfig = resolveTaskflowConfig(
		{ agentDir: getAgentDir(), configDirName: CONFIG_DIR_NAME },
		() => {},
	);
	applySharedEnv(config, original);
	pi.on("session_start", (_event, ctx) => {
		config = resolveTaskflowConfig(
			{
				agentDir: getAgentDir(),
				configDirName: CONFIG_DIR_NAME,
				cwd: ctx.cwd,
				projectTrusted: ctx.isProjectTrusted(),
			},
			warnConfig,
		);
		applySharedEnv(config, original);
	});
	createTaskflowExtension({
		agentModel: (subagentType) => (ROUTER_AGENT_TYPES.includes(subagentType) ? config.router : undefined),
		hookTimeoutMs: () => config.hookTimeoutMs,
		agentToolTimeoutMs: () => config.agentToolTimeoutMs,
	})(pi);
}
