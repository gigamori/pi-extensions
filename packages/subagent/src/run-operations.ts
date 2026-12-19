/**
 * `wait`, `status`, `steer` and `stop` of the subagent tool: thin formatting over the core's run manager.
 */

import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import {
	type AgentScope,
	type ChildRunManager,
	type ChildRunStatus,
	formatChildRunResultText,
} from "@gigamori/pi-child-session-core";
import type { SubagentDetails, SubagentRunDetails } from "./types.js";

/**
 * The `[subagent] evidence=` line of a pinned call: the delegation records of the results that carry a
 * resolution reference. `undefined` when no result is pinned.
 */
export function pinnedEvidenceLine(details: SubagentDetails | undefined): string | undefined {
	const evidence = details?.results.flatMap((row) => (row.delegation?.resolutionRef ? [row.delegation] : []));
	return evidence?.length ? `[subagent] evidence=${JSON.stringify(evidence)}` : undefined;
}

/** Tokens a child may generate without starting or finishing a tool before it counts as running away. */
export const DEFAULT_RUNAWAY_TOKENS = 50_000;

export interface RunHealthThresholds {
	/** A live run with no running tool and no event for this many seconds is stalled. */
	stalledSeconds: number;
	/** A live run that generated more than this many tokens since its last tool activity is running away. */
	runawayTokens: number;
}

export interface RunHealth {
	stalled: boolean;
	runaway: boolean;
	reasons: string[];
}

/** The parent's decision aid for one poll: the stall and runaway criteria applied to the core's status. */
export function assessRunHealth(status: ChildRunStatus, thresholds: RunHealthThresholds): RunHealth {
	const reasons: string[] = [];
	let stalled = false;
	let runaway = false;
	if (status.state === "running") {
		const silentSeconds = status.secondsSinceLastEvent ?? status.elapsedSeconds;
		if (status.activeTools.length === 0 && silentSeconds >= thresholds.stalledSeconds) {
			stalled = true;
			reasons.push(`no event for ${silentSeconds}s and no tool running (threshold ${thresholds.stalledSeconds}s)`);
		}
		if (status.tokensSinceToolActivity > thresholds.runawayTokens) {
			runaway = true;
			reasons.push(
				`${status.tokensSinceToolActivity} tokens generated since the last tool activity (threshold ${thresholds.runawayTokens})`,
			);
		}
	}
	return { stalled, runaway, reasons };
}

export interface RunOperationInput {
	operation: Exclude<SubagentRunDetails["operation"], "start">;
	params: { runId?: unknown; waitSeconds?: unknown; message?: unknown };
	signal: AbortSignal | undefined;
	parentKey: string;
	childRuns: ChildRunManager;
	thresholds: RunHealthThresholds;
	callId: string;
	agentScope: AgentScope;
}

function result(input: RunOperationInput, text: string, run: SubagentRunDetails): AgentToolResult<SubagentDetails> {
	return {
		content: [{ type: "text", text }],
		details: {
			mode: "single",
			callId: input.callId,
			agentScope: input.agentScope,
			projectAgentsDir: null,
			results: [],
			run,
		},
	};
}

function rejected(input: RunOperationInput, message: string): AgentToolResult<SubagentDetails> {
	return result(input, `Invalid parameters. ${message}`, { operation: input.operation, ok: false, reason: message });
}

/** The status without the finished result (that is returned as the text body) and without the live tail once ended. */
export function summarizeRunStatus(status: ChildRunStatus, health: RunHealth): Record<string, unknown> {
	const { result: _result, recentOutput, ...rest } = status;
	return {
		...rest,
		...(status.result ? {} : { recentOutput }),
		health,
	};
}

function statusResult(
	input: RunOperationInput,
	status: ChildRunStatus,
	extra: { timedOut?: boolean; appliedSeconds?: number } = {},
): AgentToolResult<SubagentDetails> {
	const health = assessRunHealth(status, input.thresholds);
	const summary = summarizeRunStatus(status, health);
	const header = JSON.stringify({ operation: input.operation, ...extra, ...summary });
	const text = status.result
		? `${header}\n\n${formatChildRunResultText(status.result.controlLine, status.result.output)}`
		: header;
	return result(input, text, {
		operation: input.operation,
		runId: status.runId,
		state: status.state,
		...(extra.timedOut === undefined ? {} : { timedOut: extra.timedOut }),
		health,
		status: summary,
	});
}

export async function executeRunOperation(input: RunOperationInput): Promise<AgentToolResult<SubagentDetails>> {
	const { operation, params, childRuns, parentKey } = input;
	if (typeof params.runId !== "string" || params.runId.trim() === "") {
		return rejected(input, `operation=${operation} requires runId (returned by operation=start).`);
	}
	const runId = params.runId.trim();
	const unknown = () =>
		result(input, `Unknown run: ${runId}. This session did not start it, or its record is no longer kept.`, {
			operation,
			runId,
			found: false,
			ok: false,
			reason: "unknown_run",
		});

	if (operation === "status") {
		const status = childRuns.status(parentKey, runId);
		return status ? statusResult(input, status) : unknown();
	}

	if (operation === "wait") {
		const seconds = params.waitSeconds;
		if (seconds !== undefined && (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0)) {
			return rejected(input, "waitSeconds must be a positive finite number of seconds.");
		}
		const waited = await childRuns.wait(parentKey, runId, {
			...(seconds === undefined ? {} : { seconds }),
			...(input.signal ? { signal: input.signal } : {}),
		});
		return waited
			? statusResult(input, waited.status, { timedOut: waited.timedOut, appliedSeconds: waited.appliedSeconds })
			: unknown();
	}

	if (operation === "steer") {
		const message = params.message;
		if (message !== undefined && (typeof message !== "string" || message.trim() === "")) {
			return rejected(input, "message must be a non-empty string when supplied.");
		}
		const steered = await childRuns.steer(parentKey, runId, message as string | undefined);
		if (steered.ok) {
			return result(
				input,
				JSON.stringify({
					operation,
					runId,
					ok: true,
					sentAt: steered.sentAt,
					activeTools: steered.activeTools,
					note: "Delivered to the child. A tool that is running is not interrupted; the child reads the message once it returns.",
				}),
				{ operation, runId, ok: true },
			);
		}
		if (steered.reason === "unknown_run") return unknown();
		return result(
			input,
			JSON.stringify({
				operation,
				runId,
				ok: false,
				reason: steered.reason,
				...(steered.error ? { error: steered.error } : {}),
			}),
			{ operation, runId, ok: false, reason: steered.reason },
		);
	}

	const stopped = await childRuns.stop(parentKey, runId);
	if (!stopped.found) return unknown();
	const { status } = stopped;
	const header = JSON.stringify({
		operation,
		runId,
		found: true,
		confirmed: stopped.confirmed,
		alreadyFinished: stopped.alreadyFinished,
		state: status.state,
	});
	const text = status.result
		? `${header}\n\n${formatChildRunResultText(status.result.controlLine, status.result.output)}`
		: header;
	return result(input, text, {
		operation,
		runId,
		state: status.state,
		found: true,
		confirmed: stopped.confirmed,
	});
}
