# @gigamori/pi-shell-timeout

Command timeout extension for [`@earendil-works/pi-coding-agent`](https://github.com/earendil-works/pi). It gives the `bash` and `powershell` tools a timeout: a call with no `timeout` runs with the configured number of seconds (600 by default), and a call that asks for more is cut back to it. A command that needs longer than that is run in the background and polled.

## Install

Install from npm:

```sh
pi install npm:@gigamori/pi-shell-timeout
```

Or, from a checkout, load the built package root in the pi CLI:

```sh
pi -e /path/to/pi-extensions/packages/shell-timeout        # package root (has package.json)
pi install /path/to/pi-extensions/packages/shell-timeout   # persist in settings.json packages
```

`peerDependencies`:

- `@earendil-works/pi-coding-agent ^1.5.0`

Hosts that bundle the package (pi-studio) do not load this entry; they import `createShellTimeoutExtension` and construct their own factory (see below).

## Turn it on

The extension does nothing until it is enabled. Create `~/.pi/agent/extensions/shell-timeout/config.json` (under pi's agent config directory, so it follows `PI_CODING_AGENT_DIR` when that is set):

```json
{ "enabled": true, "seconds": 600 }
```

| Field | Default | Meaning |
|---|---|---|
| `enabled` | `false` | `true` turns the rewrite on. |
| `seconds` | `600` | Both the timeout given to a call that has none and the longest timeout a call keeps. A number above 0 and at most 2147483 (the largest value pi's tools accept). |

A missing file is the defaults. A file that cannot be read or parsed, a field of the wrong type, or a `seconds` out of range prints a `[shell-timeout]` warning to the console and takes the default for that field; the other field still applies. The file is read again on every `bash` and `powershell` call, so an edit applies from the next call without a restart.

## What it does

On every `bash` and `powershell` call, a `tool_call` handler changes the call's `timeout` argument in place before the tool runs:

| The call's `timeout` | Becomes |
|---|---|
| not given | `seconds` |
| above `seconds` (`Infinity` included) | `seconds` |
| `seconds` or less | unchanged |
| `0`, a negative number, `NaN`, or not a number | unchanged. The tool rejects it with an `Invalid timeout` error, so the command does not run without a bound. |

Other tools are not touched, even one that has its own `timeout` argument. Calls a tool makes on another tool's behalf, such as those of a codemode script, are rewritten the same way. pi does not validate a call's arguments again after a `tool_call` handler changes them, so this handler checks the range itself.

The extension sets the timeout only. It does not move a command to the background and does not stop a command itself; the tool stops it when the timeout runs out.

## Library use

```ts
import { createShellTimeoutExtension } from "@gigamori/pi-shell-timeout";

// Same as this package's CLI entry: follows the config file, which is off unless it says enabled.
createShellTimeoutExtension();

// Always on for the sessions this host creates, whatever the config file says.
createShellTimeoutExtension({ enabled: true });

// A short limit, for a test run.
createShellTimeoutExtension({ enabled: true, seconds: 2 });

// An upper bound the config file cannot raise: seconds above it (option or file) are cut back to it.
createShellTimeoutExtension({ enabled: true, maxSeconds: 600 });

// Options: agentDir (default: pi's agent dir), enabled, seconds, maxSeconds, log (default: console.warn).
```

- `enabled` and `seconds` replace the config file's fields of the same name. When `enabled` and a valid `seconds` are both given, the file is not read.
- An invalid `seconds` option warns once and falls back to the file's `seconds` (600 when there is none).
- `maxSeconds` caps the result: the effective `seconds` is the smaller of `seconds` (option or file) and `maxSeconds`. `@gigamori/pi-child-session-core` passes `maxSeconds: 600` for the child sessions it creates, so a child's foreground command never runs longer than 600 seconds whatever the file says. An invalid `maxSeconds` warns once and is not applied.
- Loading the module and building a factory do no file access; the file is read inside the `tool_call` handler.

Also exported: `resolveShellTimeout`, `loadShellTimeoutConfig`, `shellTimeoutConfigPath`, `isValidShellTimeoutSeconds`, `DEFAULT_SHELL_TIMEOUT_SECONDS`, `MAX_SHELL_TIMEOUT_SECONDS`, `SHELL_TIMEOUT_TOOL_NAMES`.

## Limits

- Only `bash` and `powershell` are covered. A tool that starts a process by other means (an MCP server, a custom tool) is not.
- A timeout bounds one call. It does not bound a command that the call starts in the background.
