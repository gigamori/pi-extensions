import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { HookTimeoutError, runHook, toNativePath } from "../src/hook-runner.js";

const stdinFault = vi.hoisted(() => ({ error: undefined as Error | undefined }));

vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	return {
		...actual,
		spawn: (...args: any[]) => {
			const proc = (actual.spawn as (...spawnArgs: any[]) => any)(...args);
			const error = stdinFault.error;
			if (error !== undefined) {
				setImmediate(() => {
					proc.stdin?.emit("error", error);
				});
			}
			return proc;
		},
	};
});

const FIXTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const DUMMY_SCRIPT = "dummy-hook.mjs";

function baseOptions(mode: string, overrides: Record<string, unknown> = {}) {
	return {
		cwd: FIXTURES_DIR,
		vendorRoot: FIXTURES_DIR,
		timeoutMs: 5000,
		command: process.execPath,
		commandArgs: [],
		env: { DUMMY_HOOK_MODE: mode },
		...overrides,
	};
}

describe("toNativePath", () => {
	it("converts an MSYS absolute path on win32, or leaves it as-is elsewhere", () => {
		const result = toNativePath("/c/home/doc/project");
		if (process.platform === "win32") {
			expect(result).toBe("C:/home/doc/project");
		} else {
			expect(result).toBe("/c/home/doc/project");
		}
	});

	it("uppercases the drive letter on win32", () => {
		const result = toNativePath("/d/lower/case");
		if (process.platform === "win32") {
			expect(result).toBe("D:/lower/case");
		} else {
			expect(result).toBe("/d/lower/case");
		}
	});

	it("leaves an already-native Windows path unchanged", () => {
		expect(toNativePath("C:/already/native")).toBe("C:/already/native");
	});

	it("leaves a relative path unchanged", () => {
		expect(toNativePath("relative/path")).toBe("relative/path");
	});
});

describe("runHook", () => {
	it("writes the stdin payload to the process and reads it back", async () => {
		const result = await runHook(DUMMY_SCRIPT, { hello: "world" }, baseOptions("echo"));
		expect(result).toEqual({ kind: "json", value: { received: JSON.stringify({ hello: "world" }) } });
	});

	it("returns none when stdout is empty", async () => {
		const result = await runHook(DUMMY_SCRIPT, {}, baseOptions("empty"));
		expect(result).toEqual({ kind: "none" });
	});

	it("returns text when stdout is not valid json", async () => {
		const result = await runHook(DUMMY_SCRIPT, {}, baseOptions("text"));
		expect(result).toEqual({ kind: "text", text: "not json" });
	});

	it("ignores a non-zero exit code and still parses stdout", async () => {
		const result = await runHook(DUMMY_SCRIPT, {}, baseOptions("badexit"));
		expect(result).toEqual({ kind: "json", value: { ok: true } });
	});

	it("logs an info entry naming the exit outcome", async () => {
		const log = vi.fn();
		await runHook(DUMMY_SCRIPT, {}, baseOptions("empty", { log }));
		const infoCalls = log.mock.calls.filter(([level]) => level === "info");
		expect(infoCalls.length).toBeGreaterThan(0);
		expect(String(infoCalls[0]?.[1])).toContain(DUMMY_SCRIPT);
	});

	it("logs a warn entry when stderr is non-empty", async () => {
		const log = vi.fn();
		await runHook(DUMMY_SCRIPT, {}, baseOptions("stderr", { log }));
		const warnCalls = log.mock.calls.filter(([level]) => level === "warn");
		expect(warnCalls.length).toBeGreaterThan(0);
	});

	it("does not log a warn entry when stderr is empty", async () => {
		const log = vi.fn();
		await runHook(DUMMY_SCRIPT, {}, baseOptions("echo", { log }));
		const warnCalls = log.mock.calls.filter(([level]) => level === "warn");
		expect(warnCalls.length).toBe(0);
	});

	it("rejects when the process exceeds the timeout", async () => {
		await expect(runHook(DUMMY_SCRIPT, {}, baseOptions("sleep", { timeoutMs: 1 }))).rejects.toThrow();
	});

	it("logs a warn entry when the process times out", async () => {
		const log = vi.fn();
		await runHook(DUMMY_SCRIPT, {}, baseOptions("sleep", { timeoutMs: 1, log })).catch(() => {});
		const warnCalls = log.mock.calls.filter(([level]) => level === "warn");
		expect(warnCalls.length).toBeGreaterThan(0);
	});

	it("rejects when the launcher itself cannot be spawned", async () => {
		await expect(
			runHook(DUMMY_SCRIPT, {}, baseOptions("echo", { command: "this-launcher-does-not-exist-anywhere" })),
		).rejects.toThrow();
	});

	it("sets PYTHONDONTWRITEBYTECODE for the hook process", async () => {
		const result = await runHook(DUMMY_SCRIPT, {}, baseOptions("env"));
		expect(result).toEqual({ kind: "json", value: { PYTHONDONTWRITEBYTECODE: "1" } });
	});

	it("decodes a multi-byte character split across two stdout writes", async () => {
		const result = await runHook(DUMMY_SCRIPT, {}, baseOptions("split"));
		expect(result).toEqual({ kind: "json", value: { text: "あ" } });
	});

	it("logs a stdin write error instead of leaving it unhandled", async () => {
		const uncaught: unknown[] = [];
		const onUncaught = (err: unknown): void => {
			uncaught.push(err);
		};
		const log = vi.fn();
		const stdinLogged = (): boolean =>
			log.mock.calls.some(([level, message]) => level === "info" && String(message).includes("stdin"));
		stdinFault.error = Object.assign(new Error("write EOF"), { code: "EOF" });
		process.on("uncaughtException", onUncaught);
		try {
			const result = await runHook(DUMMY_SCRIPT, {}, baseOptions("empty", { log }));
			expect(result).toEqual({ kind: "none" });
			await vi.waitFor(() => {
				expect(uncaught.length > 0 || stdinLogged()).toBe(true);
			});
		} finally {
			stdinFault.error = undefined;
			process.off("uncaughtException", onUncaught);
		}
		expect({ uncaught: uncaught.map(String), stdinLogged: stdinLogged() }).toEqual({
			uncaught: [],
			stdinLogged: true,
		});
	});
});

describe("awaitExitAfterKill", () => {
	function pidHookOptions(pidFile: string, overrides: Record<string, unknown>) {
		return baseOptions("echo", { env: { PID_FILE: pidFile }, timeoutMs: 1500, ...overrides });
	}

	function isAlive(pid: number): boolean {
		try {
			process.kill(pid, 0);
			return true;
		} catch {
			return false;
		}
	}

	it("rejects with the timeout only after the killed process has exited", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-taskflow-hook-runner-"));
		try {
			const pidFile = join(dir, "pid");
			const rejection = await runHook("pid-sleep-hook.mjs", {}, pidHookOptions(pidFile, { awaitExitAfterKill: true })).catch(
				(err) => err,
			);
			expect(rejection).toBeInstanceOf(HookTimeoutError);
			const pid = Number(readFileSync(pidFile, "utf-8"));
			expect(isAlive(process.pid), "the liveness probe can see a live process").toBe(true);
			expect(isAlive(pid), "the hook process is gone when the rejection arrives").toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("still rejects with the timeout when the option is off", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-taskflow-hook-runner-"));
		try {
			const rejection = await runHook("pid-sleep-hook.mjs", {}, pidHookOptions(join(dir, "pid"), {})).catch((err) => err);
			expect(rejection).toBeInstanceOf(HookTimeoutError);
		} finally {
			await new Promise((resolve) => setTimeout(resolve, 500));
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
