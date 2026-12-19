import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expandShellInjections } from "../src/skill-fork-expand.js";

const state = vi.hoisted(() => ({
	config: undefined as { shell: string; args: string[]; commandTransport?: "argv" | "stdin" | "env" } | undefined,
	error: undefined as Error | undefined,
	calls: [] as unknown[][],
}));

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => ({
	...(await importOriginal<any>()),
	getShellConfig: (...callArgs: unknown[]) => {
		state.calls.push(callArgs);
		if (state.error) throw state.error;
		return state.config;
	},
}));

const ARGV_ECHO = ["-e", "process.stdout.write('argv:' + process.argv.slice(1).join('|'))", "--"];
const STDIN_ECHO = [
	"-e",
	"let d='';process.stdin.setEncoding('utf8');process.stdin.on('data',c=>{d+=c}).on('end',()=>process.stdout.write('stdin:'+d))",
];
const ENV_ECHO = ["-e", "process.stdout.write('env:' + process.env.PI_BASH_COMMAND)"];

describe("expandShellInjections — shell chosen by getShellConfig()", () => {
	let cwd: string;
	let prevPath: string | undefined;

	beforeEach(() => {
		state.config = undefined;
		state.error = undefined;
		state.calls = [];
		cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-skillfork-shell-"));
		prevPath = process.env.PATH;
	});

	afterEach(() => {
		if (prevPath === undefined) delete process.env.PATH;
		else process.env.PATH = prevPath;
		fs.rmSync(cwd, { recursive: true, force: true });
	});

	it("spawns the shell getShellConfig() returns, with its args followed by the command", () => {
		state.config = { shell: process.execPath, args: ARGV_ECHO };
		const result = expandShellInjections("!`echo hi`", cwd, "bash");
		expect(result).toBe("argv:echo hi");
	});

	it("calls getShellConfig() without arguments (the shellPath setting is not read)", () => {
		state.config = { shell: process.execPath, args: ARGV_ECHO };
		expandShellInjections("!`echo hi`", cwd, "bash");
		expect(state.calls).toEqual([[]]);
	});

	it("sends the command on stdin when the config asks for stdin transport", () => {
		state.config = { shell: process.execPath, args: STDIN_ECHO, commandTransport: "stdin" };
		const result = expandShellInjections("!`echo hi`", cwd, "bash");
		expect(result).toBe("stdin:echo hi");
	});

	it("passes the command in PI_BASH_COMMAND when the config asks for env transport", () => {
		state.config = { shell: process.execPath, args: ENV_ECHO, commandTransport: "env" };
		const result = expandShellInjections("!`echo hi`", cwd, "bash");
		expect(result).toBe("env:echo hi");
	});

	it("uses the same shell for the fenced form", () => {
		state.config = { shell: process.execPath, args: ARGV_ECHO };
		const result = expandShellInjections("```!\necho one\n```", cwd, "bash");
		expect(result).toBe("argv:echo one");
	});

	it("does not ask getShellConfig() for the powershell shell", () => {
		expandShellInjections("!`echo hi`", cwd, "powershell");
		expect(state.calls).toEqual([]);
	});

	it("reports a failed command instead of throwing when getShellConfig() throws (no bash found)", () => {
		state.error = new Error("No bash shell found");
		process.env.PATH = cwd;
		const result = expandShellInjections("before !`echo hi` after", cwd, "bash");
		expect(result).toMatch(/^before \[shell command failed: .*\] after$/);
	});
});
