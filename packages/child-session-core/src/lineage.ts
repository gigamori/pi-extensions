/**
 * Child session creation + durable lineage (design L1-L5).
 *
 * The lineage record of authority is a child-side `session-lineage` custom
 * entry written immediately after newSession, BEFORE the child runs (L1).
 * The child SessionManager is our own object, unaffected by host extension
 * runtime invalidation, so lineage survives any result-delivery failure
 * (the root fix for pi_link edges degrading to 'fork'). Parent anchors are
 * captured eagerly (L2) because the event ctx dies on mid-flight host
 * replacement. Note: SessionManager defers all disk writes until the first
 * user or assistant message, so canonical inherited conversation can
 * materialize the entry and file before the child task starts. Setup-only
 * children still leave no file and hence no lineage target.
 */

import { dirname, join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";

export type ChildKind = "subagent" | "skill-fork";

/** Parent-side lineage block, embedded in persisted details (L3, unchanged shape). */
export interface SessionLineage {
	kind: ChildKind;
	childSessionId: string;
	childSessionPath: string;
}

/** Child-side `session-lineage` entry payload (handoff decision #4 scheme, extended). */
export interface LineageEntryData {
	kind: ChildKind;
	parentSessionId?: string;
	parentSessionPath: string;
	parentLeafId?: string;
	goal: string;
}

/** `customType` of the child-side lineage entry. Shared by the writer below and by lineage-scan (the reader). */
export const LINEAGE_CUSTOM_TYPE = "session-lineage";

/** Key of `LineageEntryData` that names the parent session file. Shared by the writer below and by lineage-scan. */
export const LINEAGE_PARENT_PATH_KEY = "parentSessionPath" satisfies keyof LineageEntryData;

const GOAL_MAX_CHARS = 200;

/** Minimal read surface of the parent (ctx.sessionManager); getSessionFile is not on the readonly type, hence optional. */
export interface ParentSessionRef {
	getSessionFile?: () => string | undefined;
	getSessionId?: () => string;
	getLeafId?: () => string | null;
}

export interface CreateChildSessionOptions {
	kind: ChildKind;
	cwd: string;
	/** What the child was asked to do (L4): task text or `/skill:<name> <args>`; truncated to 200 chars. */
	goal: string;
	/** The parent's session manager (from ctx). In-memory parent (no file) → in-memory child, no lineage. */
	parent: ParentSessionRef | undefined;
}

export interface ChildSessionHandle {
	sessionManager: SessionManager;
	/** Undefined for in-memory children (no persisted file to point at). */
	lineage?: SessionLineage;
}

/**
 * Create the child SessionManager under `<parentDir>/subagents/` (invisible
 * to /resume enumeration) and write the child-side lineage entry. Falls back
 * to an in-memory child when the parent has no session file.
 */
export function createChildSessionManager(opts: CreateChildSessionOptions): ChildSessionHandle {
	// Defensive reads: on a mid-flight host replacement (e.g. a later chain
	// step) the parent ctx accessors themselves throw stale — degrade to an
	// in-memory child rather than crashing the run.
	const read = <T>(fn: (() => T) | undefined): T | undefined => {
		try {
			return fn?.();
		} catch {
			return undefined;
		}
	};
	const parentSessionFile = read(opts.parent?.getSessionFile?.bind(opts.parent));
	if (!parentSessionFile) {
		return { sessionManager: SessionManager.inMemory() };
	}

	// L2: capture parent anchors eagerly, before the child runs.
	const parentSessionId = read(opts.parent?.getSessionId?.bind(opts.parent));
	const parentLeafId = read(opts.parent?.getLeafId?.bind(opts.parent)) ?? undefined;

	const childDir = join(dirname(parentSessionFile), "subagents");
	const sessionManager = SessionManager.create(opts.cwd, childDir);
	sessionManager.newSession({ parentSession: parentSessionFile });

	const goal = opts.goal.length > GOAL_MAX_CHARS ? opts.goal.slice(0, GOAL_MAX_CHARS) : opts.goal;
	const entry: LineageEntryData = {
		kind: opts.kind,
		parentSessionId,
		[LINEAGE_PARENT_PATH_KEY]: parentSessionFile,
		parentLeafId,
		goal,
	};
	try {
		sessionManager.appendCustomEntry(LINEAGE_CUSTOM_TYPE, entry);
	} catch (err) {
		// Fail-visible: lineage loss must never be silent.
		console.error(`[child-session] failed to write child lineage entry: ${(err as Error).message}`);
	}

	const childSessionPath = sessionManager.getSessionFile();
	const lineage: SessionLineage | undefined = childSessionPath
		? { kind: opts.kind, childSessionId: sessionManager.getSessionId(), childSessionPath }
		: undefined;
	return { sessionManager, lineage };
}
