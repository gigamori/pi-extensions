/**
 * Pi extension: shell-timeout — gives the bash and PowerShell tools a timeout.
 *
 * A `tool_call` handler rewrites `event.input.timeout` in place before the tool runs: a call
 * with no timeout gets the configured `seconds`, and a longer one is cut back to it. pi does not
 * validate the arguments again after a handler changes them, so the range is checked here.
 *
 * Off unless enabled. A host that must always bound the commands of a session it creates
 * passes `enabled: true`, which wins over the config file.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { type ExtensionAPI, type ExtensionFactory, getAgentDir } from "@earendil-works/pi-coding-agent";

/** Default and upper bound of the timeout, in seconds. */
export const DEFAULT_SHELL_TIMEOUT_SECONDS = 600;

/** The largest timeout, in seconds, that pi's bash and PowerShell tools accept. */
export const MAX_SHELL_TIMEOUT_SECONDS = 2_147_483;

/** Tool names whose `timeout` argument is rewritten. */
export const SHELL_TIMEOUT_TOOL_NAMES: readonly string[] = ["bash", "powershell"];

export interface ShellTimeoutConfig {
	enabled: boolean;
	seconds: number;
}

export interface ShellTimeoutOptions {
	/** Where `extensions/shell-timeout/config.json` lives; defaults to pi's agent dir. */
	agentDir?: string;
	/** Replaces the config file's `enabled`. `true` turns the rewrite on whatever the file says. */
	enabled?: boolean;
	/** Replaces the config file's `seconds`. */
	seconds?: number;
	/**
	 * Upper bound of the timeout, in seconds, whatever `seconds` (option or file) says: a larger value
	 * is cut back to it, a smaller one stays. A host that must bound every command of a session it
	 * creates passes this so the config file cannot raise the bound. An invalid value warns and is ignored.
	 */
	maxSeconds?: number;
	/** Receives warnings about an unreadable or invalid config; defaults to console.warn. */
	log?: (message: string) => void;
}

/** `<agentDir>/extensions/shell-timeout/config.json`. */
export function shellTimeoutConfigPath(agentDir: string): string {
	return path.join(agentDir, "extensions", "shell-timeout", "config.json");
}

export function isValidShellTimeoutSeconds(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= MAX_SHELL_TIMEOUT_SECONDS;
}

/**
 * Read the config file. A missing file is the defaults without a warning; an unreadable or
 * malformed file, and a field of the wrong type or range, warn and take that field's default.
 */
export function loadShellTimeoutConfig(
	agentDir: string,
	warn: (message: string) => void = (message) => console.warn(message),
): ShellTimeoutConfig {
	const defaults: ShellTimeoutConfig = { enabled: false, seconds: DEFAULT_SHELL_TIMEOUT_SECONDS };
	const configPath = shellTimeoutConfigPath(agentDir);
	let raw: string;
	try {
		raw = fs.readFileSync(configPath, "utf-8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			warn(`cannot read ${configPath}: ${(error as Error).message} — using defaults`);
		}
		return defaults;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		warn(`failed to parse ${configPath}: ${(error as Error).message} — using defaults`);
		return defaults;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		warn(`${configPath} must hold a JSON object — using defaults`);
		return defaults;
	}
	const record = parsed as Record<string, unknown>;
	const config = { ...defaults };
	if (record.enabled !== undefined) {
		if (typeof record.enabled === "boolean") config.enabled = record.enabled;
		else warn(`invalid enabled in ${configPath}: must be true or false — using ${defaults.enabled}`);
	}
	if (record.seconds !== undefined) {
		if (isValidShellTimeoutSeconds(record.seconds)) config.seconds = record.seconds;
		else {
			warn(
				`invalid seconds in ${configPath}: must be a number above 0 and at most ${MAX_SHELL_TIMEOUT_SECONDS} — using ${defaults.seconds}`,
			);
		}
	}
	return config;
}

/**
 * The timeout to run a call with, in seconds.
 *
 * No timeout (`undefined` or `null`) becomes `seconds`; a number above `seconds` (`Infinity`
 * included) becomes `seconds`; a number up to `seconds` stays. Anything else (zero, a negative
 * number, NaN, a value that is not a number) is returned as it is: pi's tools reject it with an
 * "Invalid timeout" error instead of running without a bound.
 */
export function resolveShellTimeout(timeout: unknown, seconds: number): unknown {
	if (timeout === undefined || timeout === null) return seconds;
	if (typeof timeout === "number" && timeout > seconds) return seconds;
	return timeout;
}

export function createShellTimeoutExtension(options: ShellTimeoutOptions = {}): ExtensionFactory {
	return (pi: ExtensionAPI) => {
		const warned = new Set<string>();
		const log = options.log ?? ((message: string) => console.warn(message));
		const warn = (message: string) => {
			if (warned.has(message)) return;
			warned.add(message);
			log(`[shell-timeout] ${message}`);
		};

		const current = (): ShellTimeoutConfig => {
			const secondsOptionValid = options.seconds !== undefined && isValidShellTimeoutSeconds(options.seconds);
			const fromFile =
				options.enabled !== undefined && secondsOptionValid
					? undefined
					: loadShellTimeoutConfig(options.agentDir ?? getAgentDir(), warn);
			let seconds = fromFile?.seconds ?? DEFAULT_SHELL_TIMEOUT_SECONDS;
			if (options.seconds !== undefined) {
				if (secondsOptionValid) seconds = options.seconds;
				else warn(`invalid seconds option ${String(options.seconds)} — using ${seconds}`);
			}
			if (options.maxSeconds !== undefined) {
				if (isValidShellTimeoutSeconds(options.maxSeconds)) seconds = Math.min(seconds, options.maxSeconds);
				else warn(`invalid maxSeconds option ${String(options.maxSeconds)} — not applied`);
			}
			return { enabled: options.enabled ?? fromFile?.enabled ?? false, seconds };
		};

		pi.on("tool_call", async (event) => {
			if (!SHELL_TIMEOUT_TOOL_NAMES.includes(event.toolName)) return undefined;
			const config = current();
			if (!config.enabled) return undefined;
			const input = event.input as { timeout?: unknown };
			const resolved = resolveShellTimeout(input.timeout, config.seconds);
			if (resolved !== input.timeout) input.timeout = resolved;
			return undefined;
		});
	};
}
