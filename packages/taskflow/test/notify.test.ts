import { describe, expect, it, vi } from "vitest";
import { createHookGate } from "../src/notify.js";

function fakePi(sendMessage: (...args: unknown[]) => void = vi.fn()) {
	return { sendMessage } as unknown as Parameters<typeof createHookGate>[0];
}

describe("createHookGate", () => {
	it("starts enabled", () => {
		const gate = createHookGate(fakePi(), vi.fn());
		expect(gate.disabled()).toBe(false);
	});

	it("disables the gate and sends exactly one message on the first failure", () => {
		const sendMessage = vi.fn();
		const gate = createHookGate(fakePi(sendMessage), vi.fn());
		gate.reportFailure("boom");
		expect(gate.disabled()).toBe(true);
		expect(sendMessage).toHaveBeenCalledTimes(1);
		const [message, options] = sendMessage.mock.calls[0] as [{ display: boolean; content: string }, unknown];
		expect(message.display).toBe(true);
		expect(message.content).toContain("boom");
		expect(options).toEqual({});
	});

	it("ignores further failures once disabled", () => {
		const sendMessage = vi.fn();
		const gate = createHookGate(fakePi(sendMessage), vi.fn());
		gate.reportFailure("first");
		gate.reportFailure("second");
		expect(sendMessage).toHaveBeenCalledTimes(1);
	});

	it("falls back to log when sendMessage throws", () => {
		const sendMessage = vi.fn(() => {
			throw new Error("no ui");
		});
		const log = vi.fn();
		const gate = createHookGate(fakePi(sendMessage), log);
		gate.reportFailure("boom");
		expect(log).toHaveBeenCalledWith("error", expect.stringContaining("boom"));
	});

	it("re-enables after reset and warns again on the next failure", () => {
		const sendMessage = vi.fn();
		const gate = createHookGate(fakePi(sendMessage), vi.fn());
		gate.reportFailure("first");
		gate.reset();
		expect(gate.disabled()).toBe(false);
		gate.reportFailure("second");
		expect(gate.disabled()).toBe(true);
		expect(sendMessage).toHaveBeenCalledTimes(2);
	});

	it("warns once about timeouts and keeps the gate enabled", () => {
		const sendMessage = vi.fn();
		const gate = createHookGate(fakePi(sendMessage), vi.fn());
		gate.reportTimeout("slow");
		gate.reportTimeout("slower");
		expect(gate.disabled()).toBe(false);
		expect(sendMessage).toHaveBeenCalledTimes(1);
		const [message, options] = sendMessage.mock.calls[0] as [{ display: boolean; content: string }, unknown];
		expect(message.display).toBe(true);
		expect(message.content).toContain("slow");
		expect(options).toEqual({});
	});

	it("falls back to log when sendMessage throws for a timeout", () => {
		const sendMessage = vi.fn(() => {
			throw new Error("no ui");
		});
		const log = vi.fn();
		const gate = createHookGate(fakePi(sendMessage), log);
		gate.reportTimeout("slow");
		expect(log).toHaveBeenCalledWith("error", expect.stringContaining("slow"));
	});

	it("warns about a timeout again after reset", () => {
		const sendMessage = vi.fn();
		const gate = createHookGate(fakePi(sendMessage), vi.fn());
		gate.reportTimeout("first");
		gate.reset();
		gate.reportTimeout("second");
		expect(sendMessage).toHaveBeenCalledTimes(2);
	});

	it("still disables the gate on a failure after a timeout", () => {
		const sendMessage = vi.fn();
		const gate = createHookGate(fakePi(sendMessage), vi.fn());
		gate.reportTimeout("slow");
		gate.reportFailure("boom");
		expect(gate.disabled()).toBe(true);
		expect(sendMessage).toHaveBeenCalledTimes(2);
	});
});
