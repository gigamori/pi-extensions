import { registerSessionResourceCleanup } from "@earendil-works/pi-ai/compat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { terminateChildSession } from "../src/services.js";

const state = vi.hoisted(() => ({ forceUninitialized: false }));

vi.mock("@earendil-works/pi-ai/compat", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@earendil-works/pi-ai/compat")>();
	return {
		...actual,
		cleanupSessionResources: (sessionId?: string) => {
			if (state.forceUninitialized) {
				throw new TypeError("sessionResourceCleanups is not iterable");
			}
			return actual.cleanupSessionResources(sessionId);
		},
	};
});

const session = { abort: async () => {} };

let warn: ReturnType<typeof vi.spyOn>;
let debug: ReturnType<typeof vi.spyOn>;
const unregisters: Array<() => void> = [];

beforeEach(() => {
	state.forceUninitialized = false;
	warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	debug = vi.spyOn(console, "debug").mockImplementation(() => {});
});

afterEach(() => {
	while (unregisters.length > 0) unregisters.pop()?.();
	vi.restoreAllMocks();
});

function registerThrowingCleanup(message: string): void {
	unregisters.push(
		registerSessionResourceCleanup(() => {
			throw new Error(message);
		}),
	);
}

describe("terminateChildSession cleanup reporting", () => {
	it("keeps warn for a real cleanup failure", async () => {
		registerThrowingCleanup("boom-cleanup");

		await terminateChildSession(session, "session-a");

		expect(warn).toHaveBeenCalledTimes(1);
		expect(debug).not.toHaveBeenCalled();
		expect(warn.mock.calls[0]?.[0]).toContain("Failed to cleanup session resources");
	});

	it("spells out the aggregated errors instead of the fixed AggregateError message", async () => {
		registerThrowingCleanup("boom-cleanup");

		await terminateChildSession(session, "session-a");

		const line = String(warn.mock.calls[0]?.[0]);
		expect(line).toContain("boom-cleanup");
		expect(line).not.toContain("\n");
	});

	it("calls a cleanup on the process-wide hub with the child's id only, not one in this pi-ai", async () => {
		const seen: Array<string | undefined> = [];
		const key = Symbol.for("@gigamori/pi-child-session-core:session-cleanups");
		const scope = globalThis as Record<symbol, unknown>;
		scope[key] = new Set([(id?: string) => seen.push(id)]);
		try {
			await terminateChildSession(session, "session-a");
			await terminateChildSession(session);
		} finally {
			delete scope[key];
		}
		expect(seen).toEqual(["session-a"]);
	});

	it("drops an uninitialized cleanup registry to debug", async () => {
		state.forceUninitialized = true;

		await terminateChildSession(session, "session-a");

		expect(warn).not.toHaveBeenCalled();
		expect(debug).toHaveBeenCalledTimes(1);
		expect(debug.mock.calls[0]?.[0]).toContain("cleanup registry uninitialized");
	});
});
