# role-mode

This README is for developers of the package. To learn how to use role-mode, read [the role-mode page of the pi-studio manual](https://github.com/gigamori/pi-studio/blob/main/docs/manual/en/role-mode.md) ([Japanese](https://github.com/gigamori/pi-studio/blob/main/docs/manual/ja/role-mode.md)).

A `pi` coding agent extension that lets the user declare a **cognitive mode** and/or a **role** for each turn via colon-prefixed slugs in the prompt. When at least one slug is present, the framework header + active declaration + matching mode rules are injected into the LLM context for that turn only. When no slug is present, **nothing is injected** and the agent behaves exactly as it would without the extension.

`pi` uses the same colon-prefixed slug syntax as the Claude Code version (`mode:plan`, `role:engineer`). The previous slash command form (`/mode plan`, `/role engineer`) has been removed.

## Slug syntax

```
mode:<name>
role:<value>
role:"<multi word value>"
```

- `<name>` matches `[A-Za-z][A-Za-z0-9_-]*`. Lowercased at capture.
- Unquoted `role:<value>` captures a single token (`[A-Za-z][A-Za-z0-9_-]*`). For multi-word roles use quotes: `role:"senior engineer"`.
- Quoted `role:"<value>"` captures everything between the double quotes verbatim.
- Both slugs are optional; injection fires when at least one is present.
- Multiple occurrences: only the first match per kind is used.
- Backtick-quoted slugs never invoke: `` `mode:execute` `` is a mention, not an invocation. Inline code spans (single-line) are masked before detection — this closes a measured path where an agent reply quoting its own mode rule flipped the calling session into that mode.

### Available modes (built-in)

| Mode | Aliases | Use it when... |
|---|---|---|
| `mode:ask` | | Direct, grounded answer to a single question |
| `mode:discuss` | | Expert opinion or decision-driving conversation |
| `mode:brainstorm` | | Diverse ideas without judgment or evidence pressure |
| `mode:organize` | | Help structuring fragmented thoughts |
| `mode:explain` | | Teach a concept or mechanism to the audience's level |
| `mode:survey` | | Fact collection — no solutions, no proposals |
| `mode:plan` | | Actionable steps with clear criteria, no final deliverables |
| `mode:execute` | `implement` | Apply the plan strictly, no scope expansion |
| `mode:debug` | `verify` | Root-cause analysis, no premature fixes |
| `mode:review-process` | | Process evaluation and lessons learned |
| `mode:review-dev` | | Review a development artifact (design-primary, implementation-secondary) against quality dimensions, calibrated verdict |
| `mode:review-doc` | | Review a written artifact (report, proposal, spec prose, guide, slide text) for its audience and stated purpose, calibrated verdict |
| `mode:auto-survey` | | Choose sources, order, and method within a fact-finding survey |
| `mode:auto-plan` | | Choose a design within the stated requirements |
| `mode:auto-execute` | | Choose open local details while following the approved plan |

The full `NEVER` / `DO` rules for each mode are bundled in `dist/default-modes.yaml`.

## Installation

From npm:

```bash
pi install npm:@gigamori/pi-role-mode
```

Inside this monorepo:

```bash
# from pi-extensions/ root
pnpm install
pnpm --filter @gigamori/pi-role-mode run build
```

`pnpm install` from the monorepo root is required so that the `yaml ^2.8.2` runtime dependency is linked into `packages/role-mode/node_modules/yaml/`. The compiled `dist/index.js` resolves it from there via Node's module resolution.

End users can then load the extension in either of two ways:

```bash
# 1) Direct path (recommended)
pi --extension /abs/path/to/pi-extensions/packages/role-mode/dist/index.js

# 2) Auto-discover from the agent dir
cp -r /abs/path/to/pi-extensions/packages/role-mode/dist ~/.pi/agent/extensions/role-mode
```

## User overrides

Custom modes / overrides are loaded from a single YAML file. Two override layers are searched (in addition to the bundled default), with **later sources fully overriding earlier ones at the entry level** (M1 merge — the entire `modes[name]` entry is replaced, not deep-merged):

| Layer | Path | Required | Read when |
|---|---|---|---|
| 1. Built-in default | `<dist>/default-modes.yaml` | yes (bundled) | always |
| 2. Global user | `<agentDir>/extensions/role-mode/modes.yaml` (`~/.pi/agent/...` unless `PI_CODING_AGENT_DIR` is set) | optional | always |
| 3. Project-local user | `<cwd>/.pi/extensions/role-mode/modes.yaml` (pi's `CONFIG_DIR_NAME`) | optional | only when pi trusts the project (`ctx.isProjectTrusted()`; headless runs need `--approve`) |

Every key of `modes.yaml` may be set in the project-local file. In an untrusted project the project-local file is not read, and when it exists a warning says so; its modes are then not injected.

The files are read on `session_start` and kept until the next `session_start`, so an edit applies after `/reload` or `/new`. Hosts that bundle role-mode (pi-studio) follow the same rules. A change of the trust decision is different: the pi CLI decides a project's trust once per working directory and keeps it for the life of the process, so a decision saved with `/trust` applies after pi restarts (as `/trust` itself says), not after `/reload` or `/new`.

`loadAndMergeModes({ cwd, agentDir, configDirName, projectTrusted }, opts)` is the exported loader; `projectTrusted` decides whether layer 3 is read.

### `modes.yaml` schema

```yaml
meta: |
  # framework header for role-less turns (Mode axis only) — replaces the built-in meta when set
  Mode = HOW you process — rules, constraints, procedures.

meta_role: |
  # framework header for role-carrying turns (both axes)
  Two response axes:
  - Role: WHO you are — expertise, stance, tone (stable)
  - Mode: HOW you process — rules, constraints, procedures (dynamic)

common: |
  # appended to every mode injection
  - NEVER: overstep(mode boundary), change-mode-silently
  - DO: declare(current mode), report(transition needs)
  Answer starting with `[Mode: current_mode]`

modes:
  my-custom:
    body: |
      - Basic Behavior: ...
      - NEVER: ...
      - DO: ...
  debug:
    aliases: [verify]
    body: |
      <fully replaces the built-in debug entry, including aliases>
```

Notes:

- Mode names and aliases must match `^[A-Za-z][A-Za-z0-9_-]*$`.
- Aliases must be unique across all modes; the same alias under two modes is a validation error.
- An entry-level override of `debug` that omits `aliases` will lose the built-in `verify` alias — re-declare it if you want to keep it.
- Back-compat: an overlay that sets only `meta:` (the pre-split single-header format) supplies BOTH variants — the same text is used for role-less and role-carrying turns. Set `meta_role:` as well to keep the two variants distinct.
- Schema validation runs on `session_start`. If the merged config fails validation, a warning is shown and the extension falls back to the bundled default.

## What gets injected

The framework header comes in two variants, selected per turn by whether a role is present (mirroring the Claude Code plugin): `meta` (role-less, Mode axis only) and `meta_role` (both axes). "Role present + unknown mode" still gets the role variant.

| Slugs present | Injected blocks (in order) |
|---|---|
| `mode:` only | `meta` + `mode: <displayed>` + mode `body` + `common` |
| `role:` only | `meta_role` + `role: <value>` |
| Both | `meta_role` + `role: <value>` + `mode: <displayed>` + mode `body` + `common` |
| Neither / unknown mode only | nothing (handler returns no message) |

The displayed `mode: <displayed>` line uses the user-typed slug verbatim, so `mode:verify` shows `mode: verify` while running the `debug` body underneath (alias preservation).

## Interaction with the system-prompt-editor override

role-mode injects **only** by appending to the `systemPrompt` field in its `before_agent_start` handler (`return { systemPrompt: `${event.systemPrompt}\n\n${content}` }`); it does not use the separate custom-`message` channel (that path was abandoned because it interacts poorly with pi-studio's WebView `chunk_start` handling). This makes its injection subject to being overwritten by other extensions that also modify `systemPrompt`.

When the [`@gigamori/pi-system-prompt-editor`](../system-prompt-editor/) extension is also loaded and the user has set an override via `/systemprompt`, that extension's `before_agent_start` handler ignores the incoming `event.systemPrompt` and **fully replaces** it with its stored fixed string. Because the host applies each extension's `before_agent_start` handler sequentially in extension load order, and a later handler can overwrite an earlier one's `systemPrompt`, the outcome depends on load order:

| Load order | Effect on role-mode injection |
|---|---|
| role-mode → system-prompt-editor | role-mode's appended block is discarded — the editor's fixed string replaces it. The mode/role rules are **not** applied for that turn. |
| system-prompt-editor → role-mode | role-mode appends onto the editor's fixed string, so its injection survives (but the base it appends to is the frozen override snapshot, not the freshly rebuilt base prompt). |

Load order is determined by how the host discovers/loads extensions and is not something role-mode controls. If you rely on both extensions together, be aware that an active `/systemprompt` override may silently suppress role-mode's per-turn injection depending on that order.

## Built-in sync

`src/default-modes.yaml` is a derived artifact generated from the Claude Code role-mode plugin's `prompts/modes/*.md`. Do **not** edit it by hand — re-run the sync script:

```bash
# from pi-extensions/ root — the filter needs the full package name
pnpm --filter @gigamori/pi-role-mode run sync-defaults
```

The script reads `{_meta,_meta_role,_common,_subagent,ask,discuss,brainstorm,organize,explain,survey,plan,execute,debug,review-process,review-dev,review-doc,auto-survey,auto-plan,auto-execute}.md` from the ai-agent-toolkit checkout's `plugins/role-mode/prompts/modes/` directory. That directory is located relative to the script itself, assuming ai-agent-toolkit is checked out beside the repo containing pi-extensions; set `ROLE_MODE_SRC_DIR` to point elsewhere if it is not. The script outputs them directly into `src/default-modes.yaml` (no slug rewriting — `mode:xxx` references in the source Markdown are preserved as-is). It is a no-op when the regenerated content matches the existing file. Aliases (`debug.aliases = [verify]`, `execute.aliases = [implement]`) are hardcoded in the script because the Claude Code prompts do not encode them.

### Check the upstream user docs on every sync

The Claude Code plugin's README is not copied. It is what the pi-studio manual (`docs/manual/en/role-mode.md` and its `ja/` counterpart) is checked against, so diff it whenever the `# source:` line of `src/default-modes.yaml` changes. `<old>` is the commit in that line before the sync:

```
git -C <path-to-ai-agent-toolkit> diff <old>..HEAD -- plugins/role-mode/README.md plugins/role-mode/USER_GUIDE.md plugins/role-mode/REFERENCE.md
```

The range ends at `HEAD`, not at the new `# source:` commit, because that line names the last commit that changed the mode prompts and a README change can come after it. The plugin has only a README today; the other two paths match nothing until it gets them.

Decide for each change in the diff which of these it is:

- to be reflected in the manual
- not needed, because pi does not have the feature
- nothing to add, because the manual already says it or only the wording changed

The upstream README describes the Claude Code plugin. Before you put a change in the manual, confirm what pi does in `src/`.

Record the decisions in the commit message of the sync, including when the diff is empty.

## Bun binary compatibility

This extension is **not yet compatible** with `pi` builds shipped as a Bun-compiled binary (`build:binary`). Bun mode restricts extension imports to a fixed `VIRTUAL_MODULES` list and `yaml` is not in it. Node.js mode (the npm-installed `pi`) works because the Node module resolver walks up to `pi-extensions/node_modules/yaml/`.

A future upstream PR to `pi-mono` to add `yaml` to `VIRTUAL_MODULES` will resolve this.

## License

MIT — see [LICENSE](../../LICENSE).
