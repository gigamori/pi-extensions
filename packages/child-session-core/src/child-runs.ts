/**
 * Child runs owned by the core: start (also in the background), list, status, wait, steer, stop,
 * delivery of a finished result, and stopping the children of a parent that shuts down.
 *
 * A consumer (subagent, skill-fork, taskflow's agent-tool) keeps building its child session and
 * model; it hands that work to {@link ChildRunManager.start} as `execute`. The manager supplies the
 * run scope (deadline, stop, grace), watches the child's events for `status`, and keeps the record.
 */

import { randomUUID } from "node:crypto";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { PiSendLike } from "./delivery.js";
import {
	type ChildRunOutcome,
	type ChildRunScope,
	type ChildRunSession,
	type ChildRunTermination,
	type ChildStopCause,
	createChildRunScope,
	DEFAULT_CHILD_TIMEOUT_SECONDS,
	DEFAULT_STOP_GRACE_SECONDS,
	formatChildRunOutcomeLine,
	isValidTimerSeconds,
} from "./run-control.js";
import { type ChildServicesCache, shutdownChildServices } from "./services-cache.js";

/** Longest single wait, in seconds. */
export const DEFAULT_MAX_WAIT_SECONDS = 600;
/**
 * A run is due for a steer once this many seconds or fewer remain before its deadline: room for a
 * 600 s foreground command that is already running plus 300 s to summarize. With the default 3300 s
 * deadline that is 2400 s into the run.
 */
export const STEER_REMAINING_SECONDS = 900;
/** Message a steer carries when the caller gives none. */
export const DEFAULT_CHILD_STEER_MESSAGE =
	"Time is running short. At your next stopping point, record your progress (what is done, what remains, and the information needed to continue), then finish with a response that summarizes it, keeping the closing form your instructions require for a reply. Do not start long new work.";

const RECENT_OUTPUT_CHARS = 500;
const RETAINED_FINISHED_RUNS = 100;
const STOP_CONFIRM_MARGIN_MS = 1000;
const CHARS_PER_TOKEN = 4;

export type ChildRunKind = "subagent" | "skill-fork" | "agent-tool";

/** `running` and `stop_requested` while the child is live, otherwise the run's outcome. */
export type ChildRunState = "running" | "stop_requested" | ChildRunOutcome;

/** What happened to the finished result of a run. */
export type ChildRunDeliveryState =
	/** Handed to the parent as a follow-up message. */
	| "delivered"
	/** A waiter was holding the run, so the result went back through that wait. */
	| "collected"
	/** The run was started without a delivery target; the record is all there is. */
	| "no_target"
	/** The target's parent session had ended or been replaced; the record is all there is. */
	| "parent_gone"
	/** Sending to the parent failed; the record is all there is. */
	| "failed";

/** The child session as the manager observes and steers it. */
export type ChildRunObservedSession = ChildRunSession & { steer?: AgentSession["steer"] };

export interface ChildRunDeliveryTarget {
	pi: PiSendLike;
	/** customType of the follow-up message. */
	customType: string;
	/** False once the parent session ended or was replaced; the result is then only recorded. */
	isLive?: () => boolean;
}

export interface ChildRunContext {
	readonly runId: string;
	readonly scope: ChildRunScope;
	/**
	 * Start watching a child session (status, steer). Call once per session the run drives, as soon as it
	 * exists; a run with several children (parallel tasks, chain steps) attaches each. The counts that
	 * judge a stall or a runaway are kept per child. The returned function stops watching that child
	 * (call it when the child ends); the run's own end stops watching all of them.
	 */
	attach(session: ChildRunObservedSession): () => void;
}

export interface ChildRunExecution<T = unknown> {
	termination: ChildRunTermination;
	/** Final text of the child; delivered and returned with the control line. */
	output?: string;
	/** Consumer's own result, handed back through {@link ChildRunSettled}. */
	value?: T;
	/** Merged into the details of a delivered message. */
	details?: Record<string, unknown>;
}

export interface StartChildRunOptions<T = unknown> {
	/** Identity of the parent session; runs are listed and controlled per parent. */
	parentKey: string;
	kind: ChildRunKind;
	label?: string;
	/** Seconds, at most the manager's limit. Omitted: the manager's default. */
	timeoutSeconds?: number;
	signal?: AbortSignal;
	deliver?: ChildRunDeliveryTarget;
	execute(context: ChildRunContext): Promise<ChildRunExecution<T>>;
}

export interface ChildRunFinalResult {
	output: string;
	controlLine: string;
	termination: ChildRunTermination;
}

export interface ChildRunStatus {
	runId: string;
	kind: ChildRunKind;
	label?: string;
	state: ChildRunState;
	startedAt: string;
	deadlineAt: string;
	timeoutSeconds: number;
	elapsedSeconds: number;
	childSessionId?: string;
	childSessionPath?: string;
	lastEventAt?: string;
	secondsSinceLastEvent?: number;
	/** Assistant responses the child has completed. */
	modelCalls: number;
	/** Tokens the child has generated, thinking included (estimated from the stream until the provider reports). */
	outputTokens: number;
	thinkingTokens: number;
	/** Tokens generated since the child last started or finished a tool. */
	tokensSinceToolActivity: number;
	activeTools: Array<{ toolName: string; runningSeconds: number }>;
	/** Tail of the child's latest text. */
	recentOutput: string;
	steer: { afterSeconds: number; due: boolean; count: number; lastSentAt?: string };
	stop?: { requestedAt: string; cause?: ChildStopCause; requestedBy?: "caller" | "parent_shutdown" };
	delivery?: { state: ChildRunDeliveryState };
	result?: ChildRunFinalResult;
}

export interface ChildRunSummary {
	runId: string;
	kind: ChildRunKind;
	label?: string;
	state: ChildRunState;
	startedAt: string;
	deadlineAt: string;
	elapsedSeconds: number;
	delivery?: ChildRunDeliveryState;
}

export interface ChildRunSettled<T = unknown> {
	runId: string;
	execution: ChildRunExecution<T>;
	status: ChildRunStatus;
}

export interface ChildRunHandle<T = unknown> {
	readonly runId: string;
	/** Settles when the run is over. Never rejects: a throwing `execute` becomes outcome `error`. */
	readonly result: Promise<ChildRunSettled<T>>;
	status(): ChildRunStatus;
}

export interface ChildRunWaitResult {
	status: ChildRunStatus;
	timedOut: boolean;
	appliedSeconds: number;
}

export type ChildRunSteerResult =
	| { ok: true; sentAt: string; activeTools: ChildRunStatus["activeTools"] }
	| { ok: false; reason: "unknown_run" | "not_running" | "no_session" | "rejected"; error?: string };

export type ChildRunStopResult =
	| { found: false }
	| { found: true; confirmed: boolean; alreadyFinished: boolean; status: ChildRunStatus };

export interface ChildRunManagerOptions {
	/** Default and upper bound of a run in seconds. Default 3300. */
	timeoutSeconds?: number;
	/** Grace to wait for a stopped child, in seconds. Default 30. */
	stopGraceSeconds?: number;
	/** Longest wait in seconds. Default 600. */
	maxWaitSeconds?: number;
	/**
	 * Elapsed seconds after which `status.steer.due` is true, for every run. Omitted: each run is due
	 * once `STEER_REMAINING_SECONDS` (900) or fewer seconds remain before its own deadline.
	 */
	steerAfterSeconds?: number;
}

export interface ChildRunManager {
	readonly timeoutSeconds: number;
	readonly stopGraceSeconds: number;
	readonly maxWaitSeconds: number;
	/** The explicit `steerAfterSeconds` option; undefined when each run's own deadline decides. */
	readonly steerAfterSeconds: number | undefined;
	readonly steerRemainingSeconds: number;
	start<T = unknown>(options: StartChildRunOptions<T>): ChildRunHandle<T>;
	list(parentKey: string): ChildRunSummary[];
	status(parentKey: string, runId: string): ChildRunStatus | undefined;
	wait(
		parentKey: string,
		runId: string,
		options?: { seconds?: number; signal?: AbortSignal },
	): Promise<ChildRunWaitResult | undefined>;
	steer(parentKey: string, runId: string, message?: string): Promise<ChildRunSteerResult>;
	stop(parentKey: string, runId: string): Promise<ChildRunStopResult>;
	/** Stops every live run of the parent (every live run of the manager when no parent is given). */
	stopAll(parentKey?: string, options?: { parentShutdown?: boolean }): Promise<ChildRunStopResult[]>;
}

/** A {@link ChildRunManager} whose limits can be changed while runs it started keep going. */
export type SwitchableChildRunManager = ChildRunManager & {
	/**
	 * Apply new options. Nothing happens when `timeoutSeconds` and `stopGraceSeconds` (defaults
	 * applied) equal the current ones. Otherwise a new manager made from `options` takes the next
	 * starts, and the previous one is kept until none of its runs is still running. Throws a
	 * RangeError for invalid options and keeps the current manager.
	 */
	reconfigure(options: ChildRunManagerOptions): void;
};

/** Structural view of the host's `pi` that can register a session_shutdown handler. */
export interface ShutdownHookLike {
	on(event: "session_shutdown", handler: (event: any, ctx: any) => unknown): unknown;
}

interface RunRecord {
	runId: string;
	parentKey: string;
	kind: ChildRunKind;
	label?: string;
	scope: ChildRunScope;
	timeoutSeconds: number;
	startedAtMs: number;
	deliver?: ChildRunDeliveryTarget;
	/** One per attached child session, in attach order. */
	trackers: ChildTracker[];
	/** The child that produced output last; its text is the run's `recentOutput`. */
	latest?: ChildTracker;
	lastEventAtMs?: number;
	steerCount: number;
	lastSteerAt?: string;
	stopRequestedBy?: "caller" | "parent_shutdown";
	parentGone: boolean;
	waiters: number;
	delivery?: ChildRunDeliveryState;
	finished?: { execution: ChildRunExecution<any>; controlLine: string };
	done: Promise<void>;
	resolveDone: () => void;
}

/** What the manager counts for one attached child session. */
interface ChildTracker {
	session: ChildRunObservedSession;
	unsubscribe: () => void;
	/** False once detached or the run is over: such a child no longer counts toward a stall or a runaway. */
	live: boolean;
	modelCalls: number;
	committedTokens: number;
	committedThinking: number;
	inflightChars: number;
	inflightThinkingChars: number;
	toolBaseTokens: number;
	activeTools: Map<string, { toolName: string; startedAtMs: number }>;
	recentOutput: string;
}

function tokensOf(tracker: ChildTracker): number {
	return tracker.committedTokens + Math.ceil(tracker.inflightChars / CHARS_PER_TOKEN);
}

function thinkingTokensOf(tracker: ChildTracker): number {
	return tracker.committedThinking + Math.ceil(tracker.inflightThinkingChars / CHARS_PER_TOKEN);
}

function stopWatching(tracker: ChildTracker): void {
	tracker.live = false;
	tracker.activeTools.clear();
	tracker.unsubscribe();
}

/**
 * `controlLine`, a blank line and `output`. The control line is not repeated when `output` already
 * carries it: a line of the output's leading block (the lines before its first blank line) is the
 * control line, as when the consumer put it there itself, possibly behind a line of its own.
 */
export function formatChildRunResultText(controlLine: string, output: string): string {
	const leadingBlock = output.split(/\r?\n\r?\n/, 1)[0] ?? "";
	return leadingBlock.split(/\r?\n/).includes(controlLine) ? output : `${controlLine}\n\n${output}`;
}

function finishedOf(record: RunRecord): RunRecord["finished"] {
	return record.finished;
}

function secondsSince(startMs: number, nowMs: number): number {
	return Math.max(0, Math.round(nowMs - startMs) / 1000);
}

function textOfAssistant(message: unknown): string {
	const content = (message as { content?: unknown })?.content;
	if (!Array.isArray(content)) return "";
	return content
		.flatMap((block) =>
			block && typeof block === "object" && (block as { type?: unknown }).type === "text"
				? [String((block as { text?: unknown }).text ?? "")]
				: [],
		)
		.join("\n");
}

function tail(text: string): string {
	return text.length > RECENT_OUTPUT_CHARS ? text.slice(text.length - RECENT_OUTPUT_CHARS) : text;
}

function observe(record: RunRecord, tracker: ChildTracker, event: any): void {
	record.lastEventAtMs = Date.now();
	switch (event?.type) {
		case "message_update": {
			const inner = event.assistantMessageEvent;
			if (!inner || typeof inner.delta !== "string") return;
			if (inner.type === "text_delta") {
				tracker.inflightChars += inner.delta.length;
				tracker.recentOutput = tail(tracker.recentOutput + inner.delta);
				record.latest = tracker;
			} else if (inner.type === "thinking_delta") {
				tracker.inflightChars += inner.delta.length;
				tracker.inflightThinkingChars += inner.delta.length;
			} else if (inner.type === "toolcall_delta") {
				tracker.inflightChars += inner.delta.length;
			}
			return;
		}
		case "message_end": {
			if (event.message?.role !== "assistant") return;
			tracker.modelCalls += 1;
			const usage = event.message.usage as { output?: unknown; reasoning?: unknown } | undefined;
			const reported = typeof usage?.output === "number" && usage.output > 0 ? usage.output : undefined;
			const reportedThinking = typeof usage?.reasoning === "number" ? usage.reasoning : undefined;
			tracker.committedTokens += reported ?? Math.ceil(tracker.inflightChars / CHARS_PER_TOKEN);
			tracker.committedThinking += reportedThinking ?? Math.ceil(tracker.inflightThinkingChars / CHARS_PER_TOKEN);
			tracker.inflightChars = 0;
			tracker.inflightThinkingChars = 0;
			const text = textOfAssistant(event.message);
			if (text) {
				tracker.recentOutput = tail(text);
				record.latest = tracker;
			}
			return;
		}
		case "tool_execution_start":
			tracker.activeTools.set(String(event.toolCallId), {
				toolName: String(event.toolName),
				startedAtMs: Date.now(),
			});
			tracker.toolBaseTokens = tokensOf(tracker);
			return;
		case "tool_execution_end":
			tracker.activeTools.delete(String(event.toolCallId));
			tracker.toolBaseTokens = tokensOf(tracker);
			return;
	}
}

function snapshot(record: RunRecord, explicitSteerAfterSeconds: number | undefined): ChildRunStatus {
	const nowMs = Date.now();
	const elapsed = secondsSince(record.startedAtMs, nowMs);
	const steerAfterSeconds = explicitSteerAfterSeconds ?? Math.max(0, record.timeoutSeconds - STEER_REMAINING_SECONDS);
	const live = record.trackers.filter((tracker) => tracker.live);
	const sessionOf = record.trackers.at(-1)?.session;
	const finished = record.finished;
	const stopRequestedAt = record.scope.stopRequestedAt;
	const state: ChildRunState = finished
		? finished.execution.termination.outcome
		: stopRequestedAt
			? "stop_requested"
			: "running";
	return {
		runId: record.runId,
		kind: record.kind,
		...(record.label === undefined ? {} : { label: record.label }),
		state,
		startedAt: record.scope.startedAt,
		deadlineAt: record.scope.deadlineAt as string,
		timeoutSeconds: record.timeoutSeconds,
		elapsedSeconds: elapsed,
		...(sessionOf ? { childSessionId: sessionOf.sessionId } : {}),
		...(sessionOf?.sessionFile ? { childSessionPath: sessionOf.sessionFile } : {}),
		...(record.lastEventAtMs === undefined
			? {}
			: {
					lastEventAt: new Date(record.lastEventAtMs).toISOString(),
					secondsSinceLastEvent: secondsSince(record.lastEventAtMs, nowMs),
				}),
		modelCalls: record.trackers.reduce((sum, tracker) => sum + tracker.modelCalls, 0),
		outputTokens: record.trackers.reduce((sum, tracker) => sum + tokensOf(tracker), 0),
		thinkingTokens: record.trackers.reduce((sum, tracker) => sum + thinkingTokensOf(tracker), 0),
		// Per child, then the largest: a sibling that runs a tool does not hide a child that keeps generating,
		// and children that each generate a little do not add up to a runaway.
		tokensSinceToolActivity: live.reduce(
			(most, tracker) => Math.max(most, tokensOf(tracker) - tracker.toolBaseTokens),
			0,
		),
		activeTools: live.flatMap((tracker) =>
			[...tracker.activeTools.values()].map((tool) => ({
				toolName: tool.toolName,
				runningSeconds: secondsSince(tool.startedAtMs, nowMs),
			})),
		),
		recentOutput: record.latest?.recentOutput ?? "",
		steer: {
			afterSeconds: steerAfterSeconds,
			due: !finished && record.steerCount === 0 && elapsed >= steerAfterSeconds,
			count: record.steerCount,
			...(record.lastSteerAt ? { lastSentAt: record.lastSteerAt } : {}),
		},
		...(stopRequestedAt
			? {
					stop: {
						requestedAt: stopRequestedAt,
						...(record.scope.stopCause ? { cause: record.scope.stopCause } : {}),
						...(record.stopRequestedBy ? { requestedBy: record.stopRequestedBy } : {}),
					},
				}
			: {}),
		...(record.delivery ? { delivery: { state: record.delivery } } : {}),
		...(finished
			? {
					result: {
						output: finished.execution.output ?? "",
						controlLine: finished.controlLine,
						termination: finished.execution.termination,
					},
				}
			: {}),
	};
}

function requireSeconds(name: string, value: number | undefined, fallback: number): number {
	const seconds = value ?? fallback;
	if (!isValidTimerSeconds(seconds)) {
		throw new RangeError(`${name} must be positive, finite and at most 2147483`);
	}
	return seconds;
}

function errorMessageOf(error: unknown): string {
	try {
		return error instanceof Error ? error.message : String(error);
	} catch {
		return "<unstringifiable error>";
	}
}

function sleepOrSettle(ms: number, settled: Promise<void>, signal?: AbortSignal): Promise<void> {
	return new Promise<void>((resolve) => {
		const timer = setTimeout(done, ms);
		const onAbort = () => done();
		function done() {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}
		if (signal?.aborted) return done();
		signal?.addEventListener("abort", onAbort, { once: true });
		void settled.then(done);
	});
}

export function createChildRunManager(options: ChildRunManagerOptions = {}): ChildRunManager {
	const timeoutSeconds = requireSeconds("timeoutSeconds", options.timeoutSeconds, DEFAULT_CHILD_TIMEOUT_SECONDS);
	const stopGraceSeconds = requireSeconds("stopGraceSeconds", options.stopGraceSeconds, DEFAULT_STOP_GRACE_SECONDS);
	const maxWaitSeconds = requireSeconds("maxWaitSeconds", options.maxWaitSeconds, DEFAULT_MAX_WAIT_SECONDS);
	const steerAfterSeconds =
		options.steerAfterSeconds === undefined
			? undefined
			: requireSeconds("steerAfterSeconds", options.steerAfterSeconds, options.steerAfterSeconds);
	const runs = new Map<string, RunRecord>();

	function lookup(parentKey: string, runId: string): RunRecord | undefined {
		const record = runs.get(runId);
		return record && record.parentKey === parentKey ? record : undefined;
	}

	function evictFinished(): void {
		const finished = [...runs.values()].filter((record) => record.finished);
		for (const record of finished.slice(0, Math.max(0, finished.length - RETAINED_FINISHED_RUNS))) {
			runs.delete(record.runId);
		}
	}

	function deliverFinished(record: RunRecord, execution: ChildRunExecution<any>, controlLine: string): void {
		if (record.waiters > 0) {
			record.delivery = "collected";
			return;
		}
		const target = record.deliver;
		if (!target) {
			record.delivery = "no_target";
			return;
		}
		let live = true;
		try {
			live = target.isLive ? target.isLive() : true;
		} catch {
			live = false;
		}
		if (record.parentGone || !live) {
			record.delivery = "parent_gone";
			return;
		}
		const status = snapshot(record, steerAfterSeconds);
		try {
			target.pi.sendMessage(
				{
					customType: target.customType,
					content: formatChildRunResultText(controlLine, execution.output ?? ""),
					display: true,
					details: {
						runId: record.runId,
						kind: record.kind,
						...(record.label === undefined ? {} : { label: record.label }),
						termination: execution.termination,
						...(status.childSessionPath ? { childSessionPath: status.childSessionPath } : {}),
						...(execution.details ?? {}),
					},
				},
				{ triggerTurn: true, deliverAs: "followUp" },
			);
			record.delivery = "delivered";
		} catch (error) {
			record.delivery = "failed";
			console.error(
				`[child-session] result delivery failed for run ${record.runId} (${errorMessageOf(error)}); the record keeps the result`,
			);
		}
	}

	function finalize(record: RunRecord, execution: ChildRunExecution<any>): void {
		for (const tracker of record.trackers) stopWatching(tracker);
		record.scope.close();
		const controlLine = formatChildRunOutcomeLine(execution.termination, record.kind);
		record.finished = { execution, controlLine };
		deliverFinished(record, execution, controlLine);
		record.resolveDone();
		evictFinished();
	}

	async function stopRecord(
		record: RunRecord,
		requestedBy: "caller" | "parent_shutdown",
	): Promise<ChildRunStopResult> {
		if (record.finished) {
			return {
				found: true,
				confirmed: record.finished.execution.termination.outcome !== "stop_unconfirmed",
				alreadyFinished: true,
				status: snapshot(record, steerAfterSeconds),
			};
		}
		if (!record.stopRequestedBy) record.stopRequestedBy = requestedBy;
		if (requestedBy === "parent_shutdown") record.parentGone = true;
		record.scope.requestStop("cancel");
		await sleepOrSettle(stopGraceSeconds * 1000 + STOP_CONFIRM_MARGIN_MS, record.done);
		const status = snapshot(record, steerAfterSeconds);
		const settled = finishedOf(record);
		return {
			found: true,
			confirmed: !!settled && settled.execution.termination.outcome !== "stop_unconfirmed",
			alreadyFinished: false,
			status,
		};
	}

	return {
		timeoutSeconds,
		stopGraceSeconds,
		maxWaitSeconds,
		steerAfterSeconds,
		steerRemainingSeconds: STEER_REMAINING_SECONDS,

		start<T>(startOptions: StartChildRunOptions<T>): ChildRunHandle<T> {
			const runTimeout = requireSeconds("timeoutSeconds", startOptions.timeoutSeconds, timeoutSeconds);
			if (runTimeout > timeoutSeconds) {
				throw new RangeError(`timeoutSeconds must be at most ${timeoutSeconds} (the configured limit)`);
			}
			const runId = randomUUID();
			const scope = createChildRunScope({
				parentKey: startOptions.parentKey,
				...(startOptions.signal ? { signal: startOptions.signal } : {}),
				timeoutSeconds: runTimeout,
				stopGraceSeconds,
			});
			let resolveDone = () => {};
			const done = new Promise<void>((resolve) => {
				resolveDone = resolve;
			});
			const record: RunRecord = {
				runId,
				parentKey: startOptions.parentKey,
				kind: startOptions.kind,
				...(startOptions.label === undefined ? {} : { label: startOptions.label }),
				scope,
				timeoutSeconds: runTimeout,
				startedAtMs: Date.now(),
				...(startOptions.deliver ? { deliver: startOptions.deliver } : {}),
				trackers: [],
				steerCount: 0,
				parentGone: false,
				waiters: 0,
				done,
				resolveDone,
			};
			runs.set(runId, record);

			const context: ChildRunContext = {
				runId,
				scope,
				attach(session) {
					const tracker: ChildTracker = {
						session,
						unsubscribe: () => {},
						live: true,
						modelCalls: 0,
						committedTokens: 0,
						committedThinking: 0,
						inflightChars: 0,
						inflightThinkingChars: 0,
						toolBaseTokens: 0,
						activeTools: new Map(),
						recentOutput: "",
					};
					record.trackers.push(tracker);
					tracker.unsubscribe = session.subscribe((event) => observe(record, tracker, event));
					return () => {
						if (tracker.live) stopWatching(tracker);
					};
				},
			};
			const result = (async (): Promise<ChildRunSettled<T>> => {
				let execution: ChildRunExecution<T>;
				try {
					execution = await startOptions.execute(context);
				} catch (error) {
					execution = {
						termination: {
							outcome: "error",
							...(scope.stopCause ? { cause: scope.stopCause } : {}),
							runId,
							startedAt: scope.startedAt,
							...(scope.deadlineAt ? { deadlineAt: scope.deadlineAt } : {}),
							...(scope.stopRequestedAt ? { stopRequestedAt: scope.stopRequestedAt } : {}),
							returnedAt: new Date().toISOString(),
							errorMessage: errorMessageOf(error),
						},
					};
				}
				finalize(record, execution);
				return { runId, execution, status: snapshot(record, steerAfterSeconds) };
			})();
			return { runId, result, status: () => snapshot(record, steerAfterSeconds) };
		},

		list(parentKey) {
			const nowMs = Date.now();
			return [...runs.values()]
				.filter((record) => record.parentKey === parentKey)
				.map((record): ChildRunSummary => {
					const status = snapshot(record, steerAfterSeconds);
					return {
						runId: record.runId,
						kind: record.kind,
						...(record.label === undefined ? {} : { label: record.label }),
						state: status.state,
						startedAt: status.startedAt,
						deadlineAt: status.deadlineAt,
						elapsedSeconds: secondsSince(record.startedAtMs, nowMs),
						...(record.delivery ? { delivery: record.delivery } : {}),
					};
				});
		},

		status(parentKey, runId) {
			const record = lookup(parentKey, runId);
			return record ? snapshot(record, steerAfterSeconds) : undefined;
		},

		async wait(parentKey, runId, waitOptions = {}) {
			const record = lookup(parentKey, runId);
			if (!record) return undefined;
			const requested = waitOptions.seconds ?? maxWaitSeconds;
			if (typeof requested !== "number" || !Number.isFinite(requested) || requested <= 0) {
				throw new RangeError("seconds must be positive and finite");
			}
			const appliedSeconds = Math.min(requested, maxWaitSeconds);
			if (!record.finished) {
				record.waiters += 1;
				try {
					await sleepOrSettle(appliedSeconds * 1000, record.done, waitOptions.signal);
				} finally {
					record.waiters -= 1;
				}
			}
			return { status: snapshot(record, steerAfterSeconds), timedOut: !record.finished, appliedSeconds };
		},

		async steer(parentKey, runId, message = DEFAULT_CHILD_STEER_MESSAGE) {
			const record = lookup(parentKey, runId);
			if (!record) return { ok: false, reason: "unknown_run" };
			if (record.finished) return { ok: false, reason: "not_running" };
			const targets = record.trackers.filter(
				(tracker) => tracker.live && typeof tracker.session.steer === "function",
			);
			if (targets.length === 0) return { ok: false, reason: "no_session" };
			// Every live child gets the message; it fails only when none took it.
			const settled = await Promise.allSettled(targets.map((tracker) => tracker.session.steer!(message)));
			if (settled.every((entry) => entry.status === "rejected")) {
				return {
					ok: false,
					reason: "rejected",
					error: errorMessageOf((settled[0] as PromiseRejectedResult).reason),
				};
			}
			record.steerCount += 1;
			record.lastSteerAt = new Date().toISOString();
			return { ok: true, sentAt: record.lastSteerAt, activeTools: snapshot(record, steerAfterSeconds).activeTools };
		},

		async stop(parentKey, runId) {
			const record = lookup(parentKey, runId);
			return record ? stopRecord(record, "caller") : { found: false };
		},

		async stopAll(parentKey, stopOptions = {}) {
			const live = [...runs.values()].filter(
				(record) => !record.finished && (parentKey === undefined || record.parentKey === parentKey),
			);
			return Promise.all(
				live.map((record) => stopRecord(record, stopOptions.parentShutdown ? "parent_shutdown" : "caller")),
			);
		},
	};
}

/**
 * A run manager whose limits can be changed by {@link SwitchableChildRunManager.reconfigure}. A
 * manager refuses a run longer than its own limit and fixes the stop grace for all its runs, so a
 * change makes a new manager instead of altering the current one. `start` goes to the current
 * manager; `list` joins every kept manager's runs; `status`, `wait`, `steer` and `stop` go to the
 * manager holding the run; `stopAll` goes to every kept manager. The read-only values are the
 * current manager's. Pass this manager to {@link stopChildRunsOnShutdown} so a shutdown reaches the
 * runs of every kept manager.
 */
export function createSwitchableChildRunManager(options: ChildRunManagerOptions = {}): SwitchableChildRunManager {
	let current = createChildRunManager(options);
	/** Every kept manager, oldest first, with the count of its runs still running; the last is current. */
	const kept: Array<{ manager: ChildRunManager; running: number }> = [{ manager: current, running: 0 }];

	function dropIfIdle(entry: { manager: ChildRunManager; running: number }): void {
		if (entry.manager === current || entry.running > 0) return;
		const index = kept.indexOf(entry);
		if (index >= 0) kept.splice(index, 1);
	}

	function holderOf(parentKey: string, runId: string): ChildRunManager {
		for (const entry of kept) {
			if (entry.manager.status(parentKey, runId) !== undefined) return entry.manager;
		}
		// Unknown everywhere: the current manager gives the not-found answer.
		return current;
	}

	return {
		get timeoutSeconds() {
			return current.timeoutSeconds;
		},
		get stopGraceSeconds() {
			return current.stopGraceSeconds;
		},
		get maxWaitSeconds() {
			return current.maxWaitSeconds;
		},
		get steerAfterSeconds() {
			return current.steerAfterSeconds;
		},
		get steerRemainingSeconds() {
			return current.steerRemainingSeconds;
		},

		reconfigure(next) {
			const timeoutSeconds = next.timeoutSeconds ?? DEFAULT_CHILD_TIMEOUT_SECONDS;
			const stopGraceSeconds = next.stopGraceSeconds ?? DEFAULT_STOP_GRACE_SECONDS;
			if (timeoutSeconds === current.timeoutSeconds && stopGraceSeconds === current.stopGraceSeconds) return;
			const replacement = createChildRunManager(next);
			const previous = kept[kept.length - 1]!;
			current = replacement;
			kept.push({ manager: replacement, running: 0 });
			dropIfIdle(previous);
		},

		start<T>(startOptions: StartChildRunOptions<T>): ChildRunHandle<T> {
			const entry = kept[kept.length - 1]!;
			const handle = entry.manager.start(startOptions);
			entry.running += 1;
			void handle.result.then(() => {
				entry.running -= 1;
				dropIfIdle(entry);
			});
			return handle;
		},

		list(parentKey) {
			return kept.flatMap((entry) => entry.manager.list(parentKey));
		},

		status(parentKey, runId) {
			return holderOf(parentKey, runId).status(parentKey, runId);
		},

		wait(parentKey, runId, waitOptions) {
			return holderOf(parentKey, runId).wait(parentKey, runId, waitOptions);
		},

		steer(parentKey, runId, message) {
			return holderOf(parentKey, runId).steer(parentKey, runId, message);
		},

		stop(parentKey, runId) {
			return holderOf(parentKey, runId).stop(parentKey, runId);
		},

		async stopAll(parentKey, stopOptions) {
			const results = await Promise.all(kept.map((entry) => entry.manager.stopAll(parentKey, stopOptions)));
			return results.flat();
		},
	};
}

/**
 * Stop the child runs of a parent when its session shuts down (quit, reload, new, resume, fork).
 * `parentKey` names the parent; omitted, every live run of the manager is stopped. The results of the
 * stopped runs are not delivered, since the parent that would receive them is gone.
 *
 * With `options.servicesCache` the same handler also retires the cache's bundles and, on `quit`,
 * waits for their credential writes in parallel with the stop (see `shutdownChildServices`); the
 * extension then registers no other `session_shutdown` handler for its cache.
 */
export function stopChildRunsOnShutdown(
	pi: ShutdownHookLike,
	manager: ChildRunManager,
	parentKey?: string | ((ctx: any) => string),
	options: { servicesCache?: ChildServicesCache } = {},
): void {
	pi.on("session_shutdown", async (event, ctx) => {
		let key: string | undefined;
		try {
			key = typeof parentKey === "function" ? parentKey(ctx) : parentKey;
		} catch (error) {
			console.warn(
				`[child-session] parent key unavailable at shutdown (${errorMessageOf(error)}); stopping every run`,
			);
		}
		const stop = () => manager.stopAll(key, { parentShutdown: true });
		if (options.servicesCache) await shutdownChildServices(options.servicesCache, event, stop);
		else await stop();
	});
}
