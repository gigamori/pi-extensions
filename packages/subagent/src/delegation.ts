import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
	type DelegationContract,
	type DelegationEnvironment,
	delegationRevision,
	THINKING_LEVELS,
} from "@gigamori/pi-child-session-core";
import { Type } from "typebox";
import { discoverAgents } from "./agents.js";
import { StringEnum } from "./string-enum.js";
import type { AgentConfig, AgentScope, AgentSource } from "./types.js";

export function delegationEnvironment(ctx: ExtensionContext): DelegationEnvironment {
	return {
		sessionId: ctx.sessionManager.getSessionId(),
		cwd: ctx.cwd,
		projectTrusted: ctx.isProjectTrusted(),
		thinkingLevel: ctx.thinkingLevel,
		registry: ctx.modelRegistry,
		isVirtual: (model) => model.api === "pi-virtual",
	};
}

export function delegationTarget(agent: AgentConfig, scope: AgentScope): string {
	return delegationRevision({ agent, scope });
}

/**
 * The definition a resolve call found, as declared in its frontmatter. `null` means the key is absent
 * (or, for `model`, declares nothing); `[]` is an explicit empty tool list. Not part of resolutionRef or revision.
 */
export interface DelegationAgentRecord {
	name: string;
	source: AgentSource;
	filePath: string | null;
	tools: string[] | null;
	disallowedTools: string[] | null;
	model: string[] | null;
	scope: { requested: AgentScope; effective: AgentScope; projectTrusted: boolean };
}

export function delegationAgentRecord(
	agent: AgentConfig,
	scope: DelegationAgentRecord["scope"],
): DelegationAgentRecord {
	return {
		name: agent.name,
		source: agent.source,
		filePath: agent.source === "built-in" ? null : agent.filePath,
		tools: agent.tools ?? null,
		disallowedTools: agent.disallowedTools ?? null,
		model: agent.model ?? null,
		scope,
	};
}

/**
 * Independent of the execution tool: observation never acquires child services or runs extension factories.
 * `defaultScope` is the scope of a resolve call that gives no `agentScope`; a function is called at each such call.
 */
export function createDelegationContractTool(
	contract: DelegationContract,
	defaultScope: AgentScope | (() => AgentScope) = "user",
) {
	const parameters = Type.Object({
		operation: StringEnum(["observe", "resolve"] as const),
		agent: Type.Optional(Type.String()),
		agentScope: Type.Optional(StringEnum(["user", "project", "both"] as const)),
		request: Type.Optional(
			Type.Object({
				model: Type.Optional(Type.String()),
				effort: Type.Optional(StringEnum(["basic", "pro", "ultra"] as const)),
				thinking: Type.Optional(StringEnum(THINKING_LEVELS)),
			}),
		),
		requiredEffort: Type.Optional(StringEnum(["basic", "pro", "ultra"] as const)),
	});
	return {
		name: "delegation_contract",
		label: "Delegation contract",
		description:
			"Read delegation v2 native route availability (available|unavailable with a reason), enforced constraints and child model settings without starting a child. operation=resolve resolves exactly one model or effort request, optionally with request.thinking, against the existing host catalog snapshot; returns a resolutionRef for subagent expectedResolution. It performs no network, authentication refresh, child service initialization or child prompt. An unavailable native route blocks resolution and pinned dispatch. Permission is not published: a refusal is decided per call at the host's call boundary and returned as that call's result. model and effort are mutually exclusive. Pass request.thinking only for a level the user named, relayed verbatim, or a level your instructions (for example a skill's execution profile) pair with the model or effort they select; never choose a level yourself. It needs the host's explicit model channel (observe publishes explicitModels; without it resolve is blocked), pins that level for the child (fixed), and when the model does not support it the result is unavailable and the level is never clamped. Omit it otherwise: thinking then comes from the effort settings or the parent session. A reference obtained with request.thinking is passed alone, without model or effort, as expectedResolution. requiredEffort is task classification, not a second model request. Pass resolutionRef unchanged as expectedResolution; treat it as opaque and obtain it only from resolve. It stays valid across reloads and restarts and does not pin the agent. A resolve result also carries agent: the definition found (source user|project|built-in, filePath, and tools, disallowedTools and model as declared, null when absent) and scope (requested, effective after the trust gate, projectTrusted); an unknown agent fails the call.",
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		parameters,
		outputSchema: Type.Object({
			operation: StringEnum(["observe", "resolve"] as const),
			result: Type.Object({}, { additionalProperties: true }),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const env = delegationEnvironment(ctx);
			let result: object;
			if (params.operation === "observe") result = contract.observe(env);
			else {
				if (!params.agent || !params.request || !params.requiredEffort)
					throw new Error("Resolve requires agent, request and requiredEffort.");
				const requestedScope =
					params.agentScope ?? (typeof defaultScope === "function" ? defaultScope() : defaultScope);
				const scope = env.projectTrusted ? requestedScope : "user";
				const agent = discoverAgents(ctx.cwd, scope).agents.find((candidate) => candidate.name === params.agent);
				if (!agent) throw new Error(`Unknown agent: ${params.agent}`);
				result = {
					...contract.resolve(env, params.request, params.requiredEffort),
					agent: delegationAgentRecord(agent, {
						requested: requestedScope,
						effective: scope,
						projectTrusted: env.projectTrusted,
					}),
				};
			}
			const data = JSON.parse(JSON.stringify({ operation: params.operation, result }));
			return { content: [{ type: "text", text: JSON.stringify(data) }], details: data, structuredContent: data };
		},
	} satisfies ToolDefinition<typeof parameters>;
}
