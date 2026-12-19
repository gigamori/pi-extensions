/**
 * LLM-facing description builder for the subagent tool.
 */

import type { AgentConfig, AgentScope, EffortLevel, ExplicitModelChannel } from "./types.js";
import { MAX_CONCURRENCY, MAX_PARALLEL_TASKS } from "./types.js";

/** D7: a multi-line agent description could otherwise forge extra catalog lines. */
function normalizeCatalogText(text: string): string {
	return text.replace(/\r?\n/g, " ");
}

/**
 * Class B fix: the catalog used to list every agent unconditionally. It is built once and
 * pinned into the tool description for the whole session (see README "Tool description
 * catalog"), so an agent past this cap is undiscoverable by name for that entire session —
 * generous on purpose. Unmeasured: no corpus of real `~/.pi/agent/agents` directory sizes
 * was sampled to derive this number (see change report).
 */
const MAX_CATALOG_AGENTS = 50;

const EMPTY_CATALOG_TEXT: Record<AgentScope, string> = {
	user: "  (no agents installed in ~/.pi/agent/agents)",
	project: "  (no project agents installed in .pi/agents)",
	both: "  (no agents installed in ~/.pi/agent/agents or .pi/agents)",
};

const SCOPE_LINE: Record<AgentScope, string> = {
	user: 'Default scope is ~/.pi/agent/agents. Set agentScope: "both" to also include .pi/agents in the project tree.',
	project: "Scope is limited to project-local agents (.pi/agents).",
	both: "Scope includes both ~/.pi/agent/agents and the project's .pi/agents.",
};

const DOWNGRADE_NOTE =
	"Note: project-local agents (.pi/agents) are excluded from this catalog because the workspace is not trusted.";

const EFFORT_GUIDANCE: Record<EffortLevel, string> = {
	basic: "mechanical extraction, formatting, or simple transformation with no ambiguity to judge",
	pro: "normal analysis, implementation, or writing; use this when uncertain",
	ultra: "design, diagnosis, critical review, or replanning",
};

function buildEffortSection(efforts: EffortLevel[]): string {
	if (efforts.length === 0) {
		return "## Execution effort (not configured)\n\nThis host has no execution profiles configured. Do not pass `effort`; omit it to use the agent model policy, then the parent model.";
	}
	const choices = efforts.map((effort) => `- \`${effort}\`: ${EFFORT_GUIDANCE[effort]}`).join("\n");
	return `## Execution effort (optional)\n\nChoose \`effort\` after contextMode and nested, before writing the task. The host selects the concrete model and thinking depth; do not invent model IDs, providers, or thinking levels.\n\n${choices}\n\nSet effort only when an execution profile is required. Omit it to use the agent model policy, then the parent model. An explicit effort whose configured candidates cannot resolve with their required thinking level returns an error and does not silently downgrade.`;
}

function buildExplicitModelSection(channel: ExplicitModelChannel | undefined): string {
	if (channel === undefined) {
		return "## Explicit model (not configured)\n\nThis host has no explicit model channel configured. Do not pass `model`; omit it to use the agent model policy, then the parent model.";
	}
	const intro =
		"## Explicit model (optional)\n\nThe host allows naming an explicit model for a child. Pass `model` only when the user explicitly named a model, relayed verbatim: the exact model id (ids may contain slashes) or `provider/id`. Matching is case-sensitive and generation aliases (e.g. `sonnet`) are not applied. Do not invent a model ID; an unknown or ambiguous id returns an error listing the available models.";
	if (channel.source === "registry") {
		return `${intro}\n\nThe available set is the host's model registry at call time, so it is not enumerated here.`;
	}
	const list = channel.models
		.map((ref) => `- \`${ref.provider === undefined ? ref.model : `${ref.provider}/${ref.model}`}\``)
		.join("\n");
	return `${intro}\n\nConfigured models:\n\n${list}`;
}

/** Values the description states about runs; omitted, the description names the defaults of the core. */
export interface RunLimitsDescription {
	timeoutSeconds: number;
	maxWaitSeconds: number;
	/** An explicit steer point for every run; undefined when each run's own deadline decides. */
	steerAfterSeconds: number | undefined;
	/** A run is due for a steer once this many seconds or fewer remain before its deadline. */
	steerRemainingSeconds: number;
	runawayTokens: number;
	/** Whether the result of a run nobody is waiting for is delivered to the parent as a follow-up message. */
	resultDelivery: boolean;
}

const DEFAULT_RUN_LIMITS: RunLimitsDescription = {
	timeoutSeconds: 3300,
	maxWaitSeconds: 600,
	steerAfterSeconds: undefined,
	steerRemainingSeconds: 900,
	runawayTokens: 50000,
	resultDelivery: false,
};

function steerPointText(limits: RunLimitsDescription): string {
	if (limits.steerAfterSeconds !== undefined) return `${limits.steerAfterSeconds} seconds into the run`;
	const within = Math.max(0, limits.timeoutSeconds - limits.steerRemainingSeconds);
	return `${limits.steerRemainingSeconds} seconds or fewer remain before the run's deadline, which is ${within} seconds into a run with the full ${limits.timeoutSeconds}-second deadline`;
}

function buildRunsSection(limits: RunLimitsDescription): string {
	return `## Background runs and polling

A child that talks to the model over many turns must not block you, so a call without \`operation\` starts a background run (\`operation: "start"\` says the same; same agent/task/tasks/chain parameters; top-level session only) and returns a \`runId\` at once. Then poll it:

- \`operation: "wait"\` with \`runId\` (\`waitSeconds\` up to ${limits.maxWaitSeconds}): returns when the run ends, or after the wait with its status. Call it again until the run ends. ${
		limits.resultDelivery
			? "The result of a run nobody is waiting for also arrives as a follow-up message."
			: "This host sends no follow-up message when a run ends: the result comes back only from `wait`, `status` or `stop`, so keep waiting until the run ends."
	}
- \`operation: "status"\`: the same status without waiting. It reports elapsed time, the last event, model calls, tokens (thinking included), running tools, the tail of the child's output, \`steer.due\`, and \`health\`.
- \`operation: "steer"\` with \`runId\` (optional \`message\`): tells the child to record its progress at its next stopping point and answer with a summary. A tool that is running is not interrupted; the child reads the message when the tool returns. Send it once \`steer.due\` is true (${steerPointText(limits)}).
- \`operation: "stop"\` with \`runId\`: stops the run and confirms that it stopped.

Stop a run when \`health.stalled\` is true (no event within a poll interval and no tool running) or \`health.runaway\` is true (more than ${limits.runawayTokens} tokens generated without a tool call). \`operation: "run"\` blocks until the child ends; use it only for a short child, and in a nested subagent (children with \`nested: true\` run with \`run\`, their default). Every run ends at the delegation deadline: ${limits.timeoutSeconds} seconds by default and at most, so cut serial work into steps that fit.`;
}

export function buildSubagentDescription(
	agents: AgentConfig[],
	effectiveScope: AgentScope,
	downgraded: boolean,
	efforts: EffortLevel[] = [],
	explicitModels?: ExplicitModelChannel,
	runLimits: RunLimitsDescription = DEFAULT_RUN_LIMITS,
): string {
	// Sorted so the cap below drops a deterministic, name-stable tail rather than whatever
	// order the filesystem happened to hand back.
	const sortedAgents = [...agents].sort((a, b) => a.name.localeCompare(b.name));
	const shownAgents = sortedAgents.slice(0, MAX_CATALOG_AGENTS);
	const catalog =
		shownAgents.length > 0
			? shownAgents.map((a) => `- ${a.name}: ${normalizeCatalogText(a.description)}`).join("\n")
			: EMPTY_CATALOG_TEXT[effectiveScope];
	const catalogFooter =
		sortedAgents.length > shownAgents.length
			? `\n\n(${shownAgents.length} of ${sortedAgents.length} agents shown — catalog capped at ${MAX_CATALOG_AGENTS})`
			: "";

	return `Launch a new agent in a separate session for complex, multi-step tasks. Each agent type has specific capabilities listed below.

## Modes (provide exactly one — parameters are top-level, not nested under the mode name)

- single   -> { "agent": "my-agent", "task": "Do something" }
- parallel -> { "tasks": [{"agent": "a1", "task": "Task A"}, {"agent": "a2", "task": "Task B"}] }   — max ${MAX_PARALLEL_TASKS} tasks, ${MAX_CONCURRENCY} concurrent
- chain    -> { "chain": [{"agent": "a1", "task": "Step 1"}, {"agent": "a1", "task": "Step 2: {previous}"}] }   — sequential; use {previous} in \`task\` to splice the prior step's output

Subagents always run in the current session's working directory. Do not pass \`cwd\`; supplying any path other than the session root rejects that task. Optional top-level \`timeout\` is a positive finite number of seconds, at most the delegation limit (${runLimits.timeoutSeconds}), shared by all parallel tasks or chain steps. Do not put \`timeout\` inside tasks[] or chain[]; omit it to use the limit as the deadline.

${buildRunsSection(runLimits)}

## Available agents

${catalog}${catalogFooter}

${SCOPE_LINE[effectiveScope]}${downgraded ? `\n\n${DOWNGRADE_NOTE}` : ""}

## Context modes (optional)

- none: Use for work that is self-contained in the task. The agent sees only its system prompt and task.
- inherit: Use when the task depends on requirements, findings, or decisions in the parent conversation. Do not repeat that history in the task. The agent receives the parent conversation history but not the parent system prompt.
- handoff: Use when selected context should be supplied without the full parent history. Put the selected context in \`handoff\` and avoid repeating it in the task.

## Nested subagents (optional)

Set \`nested: true\` only when the child must delegate further independent work. Keep leaf tasks at \`nested: false\`. \`depthLimit\` (default: 2) can lower the host ceiling but cannot raise it. Nested tools receive the same execution-profile snapshot and the same explicit model channel.

${buildEffortSection(efforts)}

${buildExplicitModelSection(explicitModels)}

## When not to use

If the target is a known file or pattern, use the direct tool (read, bash, grep, find, ls, edit, write). Reserve this tool for open-ended work spanning the codebase, tasks matching one of the agents above, tasks where output quality benefits from a fresh session, or explicit user instruction to delegate.

## Writing the task prompt

If a delegation protocol is provided in the prompt or instructions, follow that protocol's structure. For \`none\`, make \`task\` self-contained: state the goal, relevant paths/findings, what is ruled out, and the expected output shape. For \`inherit\`, give the work and expected output without restating the parent history. For \`handoff\`, keep task-specific instructions distinct from the supplied handoff.

Reason: the agent runs in a separate session and otherwise does not know the parent conversation, tool history, or why the task matters.`;
}
