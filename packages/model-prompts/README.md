# @gigamori/pi-model-prompts

Model-specific system prompt extension for [`@earendil-works/pi-coding-agent`](https://github.com/earendil-works/pi). While a particular provider or model is selected, the bodies of matching Markdown files are appended to the end of the system prompt; with no matching file, nothing is added. Instructions one model needs and another does not go here, instead of one prompt that hedges for every model.

## Install

Install from npm:

```sh
pi install npm:@gigamori/pi-model-prompts
```

Or, from a checkout, load the built package root in the pi CLI:

```sh
pi -e /path/to/pi-extensions/packages/model-prompts        # package root (has package.json)
pi install /path/to/pi-extensions/packages/model-prompts   # persist in settings.json packages
```

`peerDependencies`:

- `@earendil-works/pi-coding-agent ^1.5.0`

Hosts that bundle the package (pi-studio) do not load this entry; they import `createModelPromptsExtension` and construct their own factory (see below).

## Where to put the files

- `~/.pi/agent/model-prompts/*.md` — applied in every workspace. The directory is under pi's agent config directory, so it follows `PI_CODING_AGENT_DIR` when that is set.
- `<workspace>/.pi/model-prompts/*.md` — read only by hosts that enable project exploration with the trust gate (pi-studio). **This standalone entry never reads the project directory**, whether or not the session runs with approvals (`--approve` included).

Only `.md` files directly in the directory are read; subdirectories are not. A project file replaces a global file with the same name, and upper and lower case are not told apart (`opus.md` replaces `Opus.md`), so the rule is the same on every OS. Files with different names all apply. Files in the same directory are never merged, even when their names differ only in case.

## Writing a file

```markdown
---
provider: anthropic
model: [claude-opus-*, claude-sonnet-*]
---

Text added to the end of the system prompt while one of these models is selected.
```

- `provider` is matched against the provider id of the selected model, and `model` against its model id.
- Each key takes one glob or a list of globs. `*` matches any run of characters, `/` included, and `?` matches one character; every other character is literal. A glob must match the whole id, and case matters.
- A list matches when any of its globs matches. When a file has both keys, both must match. A key you leave out entirely matches every value.
- A key you write with no value is an error: `model:`, `model: ~`, `model: ""` and `model: []` all skip the file with a warning, so a half-written condition never matches every model. To match every value, leave the key out.
- The values are read as YAML. Put quotes around a glob that starts with anything but a letter or a digit, for example `model: "*-mini"` or `model: ["*opus*", "gpt-*"]`. Without quotes, a value that starts with `*`, `@`, `%`, `|`, `>`, `{`, a backtick or an unclosed `[`, and a value that contains `: `, make the frontmatter invalid: the file is skipped with a warning that says so. Quoting every glob is always safe. The text below the frontmatter is not read as YAML.
- A file with neither key is skipped with a warning. For text that every model should get, use pi's `APPEND_SYSTEM.md`.
- A file whose body is empty adds nothing.

## What is added, and when

- The bodies of all matching files are added to the end of the system prompt, in file-name order (by character code, so `B.md` comes before `a.md`), separated by blank lines. To choose the order, start the names with numbers such as `10-` and `20-`. The text is not wrapped in a tag.
- The files are read again for every message you send, so an edited, added or removed file applies from the next message. No restart is needed.
- After you switch models, the next message gets the files for the new model. A response that is already running keeps the text it started with.
- A file that cannot be read, whose frontmatter is broken, that has a key with no value, or that has neither key is skipped and the other files still apply. The warning, prefixed `[model-prompts]`, goes to the console (one line per file version per process); in a session that has a UI it is also shown as a warning notification, once per file version for as long as the host process lives.

## Library use

```ts
import { createModelPromptsExtension } from "@gigamori/pi-model-prompts";

// Global directory only (the same shape as this package's CLI entry).
createModelPromptsExtension();

// Also read <cwd>/.pi/model-prompts/ when the host reports the project as trusted.
createModelPromptsExtension({ exploreProject: true });

// Options: agentDir (default: pi's agent dir), exploreProject, log (default: console.warn).
```

Loading the module and building a factory do no file access and raise no notifications; the directories are listed on every run inside the `before_agent_start` handler. Warnings are deduplicated per extension host by module-level sets, so a bundled host (one window or web-host process) and a CLI process each count their own.

## Limits

- A model id that is an alias, such as the Claude Agent provider's `default`, is matched as written. A glob cannot see which model the alias stands for.
- The extension only appends to the prompt it receives in `before_agent_start`; where that text ends up in a host's pipeline is the host's decision.
