/**
 * Skill content expansion: variable substitution + dynamic context injection.
 *
 * Follows CC spec: substitution runs once over the original file.
 * Command output is inserted as plain text and is not re-scanned.
 */

import { spawnSync } from "node:child_process";
import { getShellConfig, SHELL_COMMAND_ENV_VAR } from "@earendil-works/pi-coding-agent";

const SHELL_TIMEOUT_MS = 30_000;

interface BashInvocation {
	shell: string;
	args: string[];
	/**
	 * How the command reaches the shell: `argv` appends it to `args`, `stdin` writes it to the shell's
	 * stdin, `env` sets it in the `SHELL_COMMAND_ENV_VAR` environment variable.
	 */
	commandTransport: "argv" | "stdin" | "env";
}

/**
 * Resolve the bash used for `bash` shell injections through Pi's public getShellConfig(), so a
 * skill expands with the same bash Pi's own bash tool runs. The `shellPath` setting is not read
 * (getShellConfig() is called without an argument). When getShellConfig() throws (no bash found),
 * fall back to the bare executable name so the spawn fails and execShellCommand reports
 * `[shell command failed: ...]`.
 */
function resolveBashInvocation(): BashInvocation {
	try {
		const { shell, args, commandTransport } = getShellConfig();
		return { shell, args, commandTransport: commandTransport ?? "argv" };
	} catch {
		return { shell: process.platform === "win32" ? "bash.exe" : "bash", args: ["-c"], commandTransport: "argv" };
	}
}

// ============================================================================
// Argument parsing (shell-style quoting)
// ============================================================================

export function parseArguments(raw: string): string[] {
	const args: string[] = [];
	let current = "";
	let inDouble = false;
	let inSingle = false;

	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i]!;
		if (ch === '"' && !inSingle) {
			inDouble = !inDouble;
		} else if (ch === "'" && !inDouble) {
			inSingle = !inSingle;
		} else if (ch === " " && !inDouble && !inSingle) {
			if (current.length > 0) {
				args.push(current);
				current = "";
			}
		} else {
			current += ch;
		}
	}
	if (current.length > 0) args.push(current);
	return args;
}

// ============================================================================
// Variable substitution
// ============================================================================

export function substituteVariables(
	body: string,
	rawArgs: string,
	parsedArgs: string[],
	namedArguments: string[] | undefined,
	skillDir: string,
): string {
	let result = body;

	// ${CLAUDE_SKILL_DIR}
	result = result.replace(/\$\{CLAUDE_SKILL_DIR\}/g, skillDir);

	// Named arguments: $name → positional
	if (namedArguments && namedArguments.length > 0) {
		for (let i = 0; i < namedArguments.length; i++) {
			const name = namedArguments[i]!;
			const value = parsedArgs[i] ?? "";
			result = result.replace(new RegExp(`\\$${name}\\b`, "g"), () => value);
		}
	}

	// $ARGUMENTS[N] and $ARGUMENTS
	result = result.replace(/\$ARGUMENTS\[(\d+)\]/g, (_, n) => parsedArgs[Number(n)] ?? "");
	result = result.replace(/\$ARGUMENTS/g, () => rawArgs);

	// $N shorthand (only digits, not preceded by $ or alphanumeric)
	result = result.replace(/(?<![a-zA-Z0-9$])\$(\d+)\b/g, (_, n) => parsedArgs[Number(n)] ?? "");

	return result;
}

// ============================================================================
// Dynamic context injection
// ============================================================================

function execShellCommand(command: string, cwd: string, shell: string): string {
	try {
		let exe: string;
		let args: string[];
		let input: string | undefined;
		let env: NodeJS.ProcessEnv | undefined;
		if (shell === "powershell") {
			exe = "powershell.exe";
			args = ["-Command", command];
		} else {
			const bash = resolveBashInvocation();
			exe = bash.shell;
			args = bash.commandTransport === "argv" ? [...bash.args, command] : bash.args;
			input = bash.commandTransport === "stdin" ? command : undefined;
			env = bash.commandTransport === "env" ? { ...process.env, [SHELL_COMMAND_ENV_VAR]: command } : undefined;
		}
		const result = spawnSync(exe, args, {
			cwd,
			env,
			timeout: SHELL_TIMEOUT_MS,
			encoding: "utf-8",
			input,
			stdio: ["pipe", "pipe", "pipe"],
		});
		if (result.error) throw result.error;
		return ((result.stdout as string) ?? "").trimEnd();
	} catch (e) {
		const msg = e instanceof Error ? e.message : String(e);
		return `[shell command failed: ${msg}]`;
	}
}

/** Replace shell injection patterns with a placeholder instead of executing them. */
export function redactShellInjections(body: string): string {
	const PLACEHOLDER = "[shell injection skipped: untrusted source]";
	let result = body;
	result = result.replace(/^```!\s*\n[\s\S]*?^```\s*$/gm, PLACEHOLDER);
	result = result.replace(/(?<=^|\s)!`[^`]+`/gm, PLACEHOLDER);
	return result;
}

export function expandShellInjections(body: string, cwd: string, shell: "bash" | "powershell" = "bash"): string {
	let result = body;

	// Fenced form: ```! ... ```
	result = result.replace(/^```!\s*\n([\s\S]*?)^```\s*$/gm, (_, commands: string) => {
		return execShellCommand(commands.trim(), cwd, shell);
	});

	// Inline form: !`command` (only at start of line or after whitespace)
	result = result.replace(/(?<=^|\s)!`([^`]+)`/gm, (_, command: string) => {
		return execShellCommand(command, cwd, shell);
	});

	return result;
}

// ============================================================================
// Combined expansion
// ============================================================================

export function expandSkillContent(
	body: string,
	rawArgs: string,
	options: {
		skillDir: string;
		namedArguments?: string[];
		shell?: "bash" | "powershell";
		/** When false, shell injection patterns are replaced with a placeholder instead of executed. */
		allowShell?: boolean;
	},
): string {
	const parsedArgs = parseArguments(rawArgs);

	// Step 1: variable substitution
	// ${CLAUDE_SKILL_DIR} is substituted into text that may itself become a bash
	// command (Step 2, via `!`command`` / ```! ...``` injections). On Windows,
	// skillDir can be a backslash path (e.g. from path.win32.dirname); bash's `-c`
	// parser treats unquoted backslashes as escape characters and mangles the path.
	// Forward-slash the dir for bash targets; PowerShell accepts (and expects)
	// native Windows backslash paths, so leave it untouched there.
	const substitutionSkillDir =
		options.shell === "powershell" ? options.skillDir : options.skillDir.replace(/\\/g, "/");
	let result = substituteVariables(body, rawArgs, parsedArgs, options.namedArguments, substitutionSkillDir);

	// Step 2: shell injection (one pass, no re-scan)
	if (options.allowShell === false) {
		result = redactShellInjections(result);
	} else {
		result = expandShellInjections(result, options.skillDir, options.shell);
	}

	return result;
}
