import { describe, expect, it, vi } from "vitest";
import { DEFAULT_EXEC_TIMEOUT_MS, execLlmwiki, resolveExecTimeout } from "./exec-bridge.js";

type Listener = (...args: unknown[]) => void;

const silentProcess = () => {
	const silentStream = { on: () => {} };
	return {
		stdout: silentStream,
		stderr: silentStream,
		stdin: { write: () => {}, end: () => {} },
		on: () => {},
		kill: () => true,
	};
};

const spawnState = vi.hoisted(() => ({ impl: undefined as undefined | (() => unknown) }));

vi.mock("node:child_process", () => ({
	spawn: () => (spawnState.impl ?? silentProcess)(),
}));

function exitingProcess(out: string, err: string, code: number) {
	const stream = (payload: string) => ({
		on: (event: string, fn: Listener) => {
			if (event === "data" && payload !== "") queueMicrotask(() => fn(Buffer.from(payload)));
		},
	});
	return {
		stdout: stream(out),
		stderr: stream(err),
		stdin: { write: () => {}, end: () => {} },
		on: (event: string, fn: Listener) => {
			if (event === "close") setTimeout(() => fn(code), 5);
		},
		kill: () => true,
	};
}

describe("resolveExecTimeout", () => {
	it("defaults to DEFAULT_EXEC_TIMEOUT_MS when unset", () => {
		expect(resolveExecTimeout(undefined)).toBe(DEFAULT_EXEC_TIMEOUT_MS);
	});

	it("keeps the manifest default aligned with the code fallback", () => {
		expect(
			DEFAULT_EXEC_TIMEOUT_MS,
			"package.json pi.llmWiki.execTimeoutMs must change together with this default",
		).toBe(15000);
	});

	it("honors a positive finite override (config key actually shortens/extends)", () => {
		expect(resolveExecTimeout(1)).toBe(1);
		expect(resolveExecTimeout(30000)).toBe(30000);
	});

	it("clamps non-positive or non-finite values back to the default (fail-open guard)", () => {
		expect(resolveExecTimeout(0)).toBe(DEFAULT_EXEC_TIMEOUT_MS);
		expect(resolveExecTimeout(-5)).toBe(DEFAULT_EXEC_TIMEOUT_MS);
		expect(resolveExecTimeout(Number.NaN)).toBe(DEFAULT_EXEC_TIMEOUT_MS);
		expect(resolveExecTimeout(Number.POSITIVE_INFINITY)).toBe(DEFAULT_EXEC_TIMEOUT_MS);
	});
});

describe("execLlmwiki exit codes", () => {
	it("puts a rejected gate's stdout line ahead of the stderr traceback in the error message", async () => {
		spawnState.impl = () =>
			exitingProcess(
				"REJECTED exists page already exists: wiki/derived/a.md\n",
				"Traceback (most recent call last):\nWriteRejected: page already exists\n",
				1,
			);
		try {
			await expect(execLlmwiki("ingest-apply", [])).rejects.toThrow(
				/exited with code 1: REJECTED exists page already exists: wiki\/derived\/a\.md\nTraceback/,
			);
		} finally {
			spawnState.impl = undefined;
		}
	});

	it("keeps the stderr-only message when stdout is empty", async () => {
		spawnState.impl = () => exitingProcess("", "usage: llmwiki ...\n", 64);
		try {
			await expect(execLlmwiki("bogus", [])).rejects.toThrow(
				/^llmwiki bogus exited with code 64: usage: llmwiki \.\.\.$/,
			);
		} finally {
			spawnState.impl = undefined;
		}
	});

	it("resolves exit 2 as data with stdout intact", async () => {
		spawnState.impl = () => exitingProcess("REFUSED no journal\n", "", 2);
		try {
			await expect(execLlmwiki("ingest-apply", [])).resolves.toMatchObject({
				exitCode: 2,
				stdout: "REFUSED no journal\n",
			});
		} finally {
			spawnState.impl = undefined;
		}
	});
});

describe("execLlmwiki timeout — rejects at timer fire, not at 'close'", () => {
	it("rejects at the timeout even when the process never emits 'close' (hung-grandchild pipes)", async () => {
		await expect(execLlmwiki("resolve-root", [], { timeoutMs: 20 })).rejects.toThrow(/timed out after 20ms/);
	});
});
