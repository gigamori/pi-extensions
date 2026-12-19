import { describe, expect, it, vi } from "vitest";

const spawnCalls: { cmd: string; args: string[] }[] = [];
vi.mock("node:child_process", () => ({
	spawn: (cmd: string, args: string[]) => {
		spawnCalls.push({ cmd, args });
		return {
			stdout: {
				on: (ev: string, cb: (chunk: Buffer) => void) => {
					if (ev === "data") cb(Buffer.from("/some/root\r\npj\r\n"));
				},
			},
			stderr: { on: () => {} },
			stdin: { write: () => {}, end: () => {} },
			on: (ev: string, cb: (code: number) => void) => {
				if (ev === "close") setTimeout(() => cb(0), 0);
			},
			kill: () => true,
		};
	},
}));

const { resolveRoot } = await import("./exec-bridge.js");

describe("resolveRoot --sid threading", () => {
	it("passes --sid <sid> to the CLI when a session id is given", async () => {
		spawnCalls.length = 0;
		const r = await resolveRoot("/cwd", 5000, "sid-123");
		expect(r).toEqual({ root: "/some/root", scope: "pj" });
		const call = spawnCalls.at(-1)!;
		expect(call.args).toContain("--sid");
		expect(call.args[call.args.indexOf("--sid") + 1]).toBe("sid-123");
	});

	it("omits --sid when no session id is given (the resolver skips its pj scope)", async () => {
		spawnCalls.length = 0;
		await resolveRoot("/cwd", 5000);
		const call = spawnCalls.at(-1)!;
		expect(call.args).not.toContain("--sid");
	});
});
