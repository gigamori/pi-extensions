import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { terminateChildSession } from "./services.js";

export type ChildRunOutcome = "completed" | "error" | "stopped" | "stop_unconfirmed" | "not_started";
export type ChildStopCause = "deadline" | "cancel" | "delegation";

export interface ChildRunTermination {
	outcome: ChildRunOutcome;
	cause?: ChildStopCause;
	runId?: string;
	sessionPath?: string;
	startedAt: string;
	deadlineAt?: string;
	stopRequestedAt?: string;
	settledAt?: string;
	returnedAt: string;
	lastStopReason?: string;
	errorMessage?: string;
	unconfirmedReason?: "grace_exhausted" | "descendant_unconfirmed";
	unconfirmedDescendants?: string[];
}

interface RegistryEntry {
	parentKey: string;
	// Snapshot the ancestry before settled parents are removed from the registry.
	ancestors: Set<string>;
	state: "running" | "stop_requested";
	settled: Promise<void>;
	resolveSettled: () => void;
}

const REGISTRY_KEY = Symbol.for("@gigamori/pi-child-session-core/run-registry");

function runRegistry(): Map<string, RegistryEntry> {
	const globals = globalThis as typeof globalThis & Record<symbol, Map<string, RegistryEntry> | undefined>;
	if (!globals[REGISTRY_KEY]) globals[REGISTRY_KEY] = new Map<string, RegistryEntry>();
	return globals[REGISTRY_KEY];
}

function descendantsOf(runId: string): string[] {
	return [...runRegistry()]
		.filter(([, entry]) => entry.ancestors.has(runId))
		.map(([id]) => id)
		.sort();
}

function registerRun(runId: string, parentKey: string): RegistryEntry {
	const registry = runRegistry();
	if (registry.has(runId)) throw new Error(`Child run already registered: ${runId}`);
	const parent = registry.get(parentKey);
	let resolveSettled = () => {};
	const settled = new Promise<void>((resolve) => {
		resolveSettled = resolve;
	});
	const entry: RegistryEntry = {
		parentKey,
		ancestors: new Set([parentKey, ...(parent?.ancestors ?? [])]),
		state: "running",
		settled,
		resolveSettled,
	};
	registry.set(runId, entry);
	return entry;
}

function unregisterRun(runId: string, entry: RegistryEntry): void {
	if (runRegistry().get(runId) === entry) {
		runRegistry().delete(runId);
		entry.resolveSettled();
	}
}

export type ChildRunSession = Pick<
	AgentSession,
	"sessionId" | "sessionFile" | "sessionManager" | "subscribe" | "prompt" | "clearQueue" | "abortCompaction" | "abort"
>;

export interface ChildRunScopeOptions {
	parentKey: string;
	signal?: AbortSignal;
	timeoutSeconds?: number;
	stopGraceSeconds?: number;
}

export type BeforeChildRunStart<T> =
	| { value: T; termination?: never }
	| { termination: ChildRunTermination; value?: never };

export interface ChildRunScope {
	readonly startedAt: string;
	readonly deadlineAt: string | undefined;
	readonly stopRequestedAt: string | undefined;
	readonly stopCause: ChildStopCause | undefined;
	beforeStart<T>(work: () => Promise<T>): Promise<BeforeChildRunStart<T>>;
	run(
		session: ChildRunSession,
		prompt: string,
		parentKey?: string | (() => string),
		onPromptStart?: () => void,
	): Promise<ChildRunTermination>;
	requestStop(cause: ChildStopCause): void;
	close(): void;
}

export const DEFAULT_STOP_GRACE_SECONDS = 30;
/** Default and upper bound of one delegated child run, in seconds (`pi.childSession.timeoutSeconds`). */
export const DEFAULT_CHILD_TIMEOUT_SECONDS = 3300;
/** The longest delay, in seconds, that a Node timer accepts. */
export const MAX_TIMER_SECONDS = 2147483;

/** True for a finite number above 0 and at most {@link MAX_TIMER_SECONDS}. */
export function isValidTimerSeconds(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= MAX_TIMER_SECONDS;
}

function validSeconds(value: number): boolean {
	return isValidTimerSeconds(value);
}

function safeAbort(session: ChildRunSession): void {
	try {
		void session.abort().catch((error: unknown) => console.warn("[child-session] abort failed:", error));
	} catch (error) {
		console.warn("[child-session] abort failed:", error);
	}
}

function safeAbortCompaction(session: ChildRunSession): void {
	try {
		session.abortCompaction();
	} catch (error) {
		console.warn("[child-session] abortCompaction failed:", error);
	}
}

function stopSession(session: ChildRunSession, clearQueue: boolean): void {
	if (clearQueue) {
		try {
			session.clearQueue();
		} catch (error) {
			console.warn("[child-session] clearQueue failed:", error);
		}
	}
	safeAbortCompaction(session);
	safeAbort(session);
}

function lastErrorMessage(error: unknown): string {
	try {
		return error instanceof Error ? error.message : String(error);
	} catch {
		return "<unstringifiable error>";
	}
}

/** One scope per tool invocation. Call close() after all parallel/chain children have returned. */
export function createChildRunScope(options: ChildRunScopeOptions): ChildRunScope {
	if (options.timeoutSeconds !== undefined && !validSeconds(options.timeoutSeconds)) {
		throw new RangeError("timeoutSeconds must be positive, finite and at most 2147483");
	}
	const graceSeconds = options.stopGraceSeconds ?? DEFAULT_STOP_GRACE_SECONDS;
	if (!Number.isFinite(graceSeconds) || graceSeconds <= 0) {
		throw new RangeError("stopGraceSeconds must be positive and finite");
	}

	const startedAt = new Date().toISOString();
	const deadlineAt =
		options.timeoutSeconds === undefined
			? undefined
			: new Date(Date.now() + options.timeoutSeconds * 1000).toISOString();
	let stopRequestedAt: string | undefined;
	let stopCause: ChildStopCause | undefined;
	let closed = false;
	let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
	let graceTimer: ReturnType<typeof setTimeout> | undefined;
	let graceStartedAt: number | undefined;
	let finishGrace = () => {};
	const graceExpired = new Promise<void>((resolve) => {
		finishGrace = resolve;
	});
	const stopListeners = new Set<() => void>();

	function scheduleGrace(): void {
		const remaining = graceSeconds * 1000 - (Date.now() - graceStartedAt!);
		if (remaining <= 0) {
			finishGrace();
			return;
		}
		// Long but finite settings must not overflow Node's 32-bit setTimeout delay.
		graceTimer = setTimeout(scheduleGrace, Math.min(remaining, MAX_TIMER_SECONDS * 1000));
		graceTimer.unref?.();
	}

	function requestStop(cause: ChildStopCause): void {
		if (closed || stopRequestedAt) return;
		stopRequestedAt = new Date().toISOString();
		stopCause = cause;
		graceStartedAt = Date.now();
		scheduleGrace();
		for (const listener of stopListeners) listener();
	}

	const onAbort = () => requestStop("cancel");
	if (options.signal?.aborted) requestStop("cancel");
	else options.signal?.addEventListener("abort", onAbort, { once: true });
	if (options.timeoutSeconds !== undefined && !stopRequestedAt) {
		deadlineTimer = setTimeout(() => requestStop("deadline"), options.timeoutSeconds * 1000);
		deadlineTimer.unref?.();
	}

	function termination(outcome: ChildRunOutcome, extra: Partial<ChildRunTermination> = {}): ChildRunTermination {
		return {
			outcome,
			...(stopCause ? { cause: stopCause } : {}),
			startedAt,
			...(deadlineAt ? { deadlineAt } : {}),
			...(stopRequestedAt ? { stopRequestedAt } : {}),
			returnedAt: new Date().toISOString(),
			...extra,
		};
	}

	return {
		startedAt,
		deadlineAt,
		get stopRequestedAt() {
			return stopRequestedAt;
		},
		get stopCause() {
			return stopCause;
		},
		requestStop,
		async beforeStart<T>(work: () => Promise<T>): Promise<BeforeChildRunStart<T>> {
			if (closed) throw new Error("Child run scope is closed");
			if (stopRequestedAt) return { termination: termination("not_started") };
			let onStop = () => {};
			const stopped = new Promise<{ termination: ChildRunTermination }>((resolve) => {
				onStop = () => resolve({ termination: termination("not_started") });
			});
			stopListeners.add(onStop);
			try {
				return await Promise.race([
					Promise.resolve()
						.then(work)
						.then((value) => ({ value })),
					stopped,
				]);
			} finally {
				stopListeners.delete(onStop);
			}
		},
		async run(session, prompt, parentKey = options.parentKey, onPromptStart): Promise<ChildRunTermination> {
			if (closed) throw new Error("Child run scope is closed");
			const runId = session.sessionId;
			const sessionPath = session.sessionFile;
			const identity = { runId, ...(sessionPath ? { sessionPath } : {}) };
			async function record(kind: string, result: ChildRunTermination): Promise<void> {
				await terminateChildSession(session, runId);
				try {
					session.sessionManager.appendCustomEntry(kind, result);
				} catch (error) {
					console.warn(`[child-session] ${kind} entry failed for ${runId}:`, error);
				}
			}
			if (stopRequestedAt) {
				const result = termination("not_started", identity);
				await record("child-run-termination", result);
				return result;
			}
			const key = typeof parentKey === "function" ? parentKey() : parentKey;
			const entry = registerRun(runId, key);
			let lastStopReason: string | undefined;
			let assistantError: string | undefined;
			const unsubscribe = session.subscribe((event) => {
				if (event.type === "agent_start" && stopRequestedAt) stopSession(session, false);
				if (event.type === "compaction_start" && stopRequestedAt) {
					// Seal immediately for installed controllers and again for versions that install after notification.
					safeAbortCompaction(session);
					queueMicrotask(() => {
						if (stopRequestedAt) safeAbortCompaction(session);
					});
				}
				if (event.type === "message_end" && event.message.role === "assistant") {
					lastStopReason = event.message.stopReason;
					assistantError = event.message.errorMessage;
				}
			});
			const stopThisRun = () => {
				entry.state = "stop_requested";
				stopSession(session, true);
			};
			stopListeners.add(stopThisRun);
			if (stopRequestedAt) stopThisRun();

			let settledAt: string | undefined;
			let promptError: string | undefined;
			let stoppedBeforeSettlement = false;
			let stoppedBeforePrompt = false;
			// A rejection is a settlement, not an unhandled promise or an idle check.
			const promptSettled = Promise.resolve()
				.then(() => {
					if (stopRequestedAt) {
						stoppedBeforePrompt = true;
						return;
					}
					onPromptStart?.();
					return session.prompt(prompt);
				})
				.then(
					() => {
						stoppedBeforeSettlement = stopRequestedAt !== undefined;
						settledAt = new Date().toISOString();
					},
					(error: unknown) => {
						stoppedBeforeSettlement = stopRequestedAt !== undefined;
						settledAt = new Date().toISOString();
						promptError = lastErrorMessage(error);
					},
				);
			let notifyStop = () => {};
			try {
				const first = stopRequestedAt
					? await Promise.race([
							promptSettled.then(() => "settled" as const),
							graceExpired.then(() => "grace" as const),
						])
					: await Promise.race([
							promptSettled.then(() => "settled" as const),
							new Promise<"stopped">((resolve) => {
								notifyStop = () => resolve("stopped");
								stopListeners.add(notifyStop);
								if (stopRequestedAt) notifyStop();
							}),
						]);
				let classification = first;
				if (classification === "stopped") {
					classification = await Promise.race([
						promptSettled.then(() => "settled" as const),
						graceExpired.then(() => "grace" as const),
					]);
				}
				if (stoppedBeforePrompt) {
					const result = termination("not_started", identity);
					try {
						await record("child-run-termination", result);
					} finally {
						unregisterRun(runId, entry);
					}
					return result;
				}
				if (classification === "grace") {
					const pending = descendantsOf(runId);
					const result = termination("stop_unconfirmed", {
						...identity,
						...(settledAt ? { settledAt } : {}),
						...(lastStopReason ? { lastStopReason } : {}),
						unconfirmedReason: settledAt ? "descendant_unconfirmed" : "grace_exhausted",
						...(pending.length ? { unconfirmedDescendants: pending } : {}),
					});
					if (settledAt) {
						try {
							await record("child-run-termination", result);
						} finally {
							unregisterRun(runId, entry);
						}
					} else {
						// Keep the seal, registry entry and prompt observer alive until the real settlement.
						void promptSettled
							.then(async () => {
								try {
									await record(
										"child-run-late-settle",
										termination("stop_unconfirmed", {
											...identity,
											settledAt,
											lastStopReason,
											...(promptError ? { errorMessage: promptError } : {}),
										}),
									);
								} finally {
									unregisterRun(runId, entry);
								}
								console.warn(`[child-session] child-run-late-settle run=${runId} settledAt=${settledAt}`);
							})
							.catch((error: unknown) =>
								console.warn(`[child-session] late cleanup failed for ${runId}:`, error),
							);
					}
					return result;
				}

				if (stoppedBeforeSettlement) {
					// A prompt can settle before grandchildren do. Wait only within the same grace.
					while (descendantsOf(runId).length > 0) {
						const pending = descendantsOf(runId);
						const waiting = pending
							.map((id) => runRegistry().get(id)?.settled)
							.filter((p): p is Promise<void> => !!p);
						if (!waiting.length) break;
						const next = await Promise.race([
							Promise.race(waiting).then(() => "settled" as const),
							graceExpired.then(() => "grace" as const),
						]);
						if (next === "grace") break;
					}
				}
				const pending = descendantsOf(runId);
				const outcome: ChildRunOutcome = stoppedBeforeSettlement
					? pending.length
						? "stop_unconfirmed"
						: "stopped"
					: promptError || lastStopReason === "error" || lastStopReason === "aborted"
						? "error"
						: "completed";
				const result = termination(outcome, {
					...identity,
					settledAt,
					...(lastStopReason ? { lastStopReason } : {}),
					...(outcome === "error"
						? { errorMessage: promptError ?? assistantError ?? `Child stopReason: ${lastStopReason}` }
						: {}),
					...(pending.length ? { unconfirmedDescendants: pending } : {}),
					...(stoppedBeforeSettlement && pending.length
						? { unconfirmedReason: "descendant_unconfirmed" as const }
						: {}),
				});
				try {
					await record("child-run-termination", result);
				} finally {
					unregisterRun(runId, entry);
				}
				if (!stoppedBeforeSettlement) unsubscribe();
				return result;
			} finally {
				stopListeners.delete(stopThisRun);
				stopListeners.delete(notifyStop);
			}
		},
		close(): void {
			if (closed) return;
			closed = true;
			if (deadlineTimer) clearTimeout(deadlineTimer);
			if (graceTimer) clearTimeout(graceTimer);
			options.signal?.removeEventListener("abort", onAbort);
			stopListeners.clear();
		},
	};
}

/** Machine-readable first line; error is last because its value consumes the remainder of the line. */
export function formatChildRunOutcomeLine(
	result: ChildRunTermination,
	label: "subagent" | "skill-fork" | "agent-tool" = "subagent",
	task?: { index: number; agent: string },
): string {
	const parts = [
		`[${label}]`,
		...(task ? [`task=${task.index}`, `agent=${task.agent.replace(/\s+/g, "_")}`] : []),
		`outcome=${result.outcome}`,
		...(result.cause ? [`cause=${result.cause}`] : []),
		...(result.runId ? [`run=${result.runId}`] : []),
		`started=${result.startedAt}`,
		...(result.deadlineAt ? [`deadline=${result.deadlineAt}`] : []),
		...(result.stopRequestedAt ? [`stop_requested=${result.stopRequestedAt}`] : []),
		...(result.settledAt ? [`settled=${result.settledAt}`] : []),
		`returned=${result.returnedAt}`,
		...(result.lastStopReason ? [`last_stop_reason=${result.lastStopReason}`] : []),
		...(result.unconfirmedDescendants?.length
			? [`unconfirmed_descendants=${result.unconfirmedDescendants.join(",")}`]
			: []),
		...(result.errorMessage ? [`error=${result.errorMessage.replace(/\s*\r?\n\s*/g, " ")}`] : []),
	];
	return parts.join(" ");
}
