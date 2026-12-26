# @gigamori/pi-skill-fork

Pi coding agent extension: runs skills marked `context: fork` in an isolated, in-process subagent session instead of expanding them inline.

A forkable skill behaves like a one-shot subagent: it gets its own system prompt, tool set, and model, runs in an isolated child session, and returns its result to the host conversation.

## Interception points

The extension hooks two events:

- `input`: the user invokes `/skill:<name>` from the editor. The skill runs in an isolated session and its output is surfaced as the response.
- `tool_result`: the model reads a forkable `SKILL.md` (e.g. via a skill tool). The tool result is replaced with the isolated session's output, so the model never sees the raw skill body. The file is recognised by the path pi's `read` tool opens, however the `path` is spelled (`~`, `file://`, and on Windows the `/c/…`, `/mnt/c/…` and `/cygdrive/c/…` drive forms; when the path as written names nothing, the first spelling the tool then tries that does, such as the path with its Unicode spaces as plain spaces), not only by its plain absolute or cwd-relative path. A leading `@` is part of the name, as it is for the tool.

A skill participates only when its `SKILL.md` frontmatter sets `context: fork`. All other skills are left to the host's normal inline handling.

### Trust boundary (S2)

Skills are classified by **scope**:

- `user` — installed in `~/.pi/skills` or equivalent. Always trusted: both `input` and `tool_result` paths run the fork and execute shell injections.
- `project` / `temporary` — installed in `<cwd>/.pi/skills` or ephemeral. Trusted **by default**
  (`trustProjectSkills` defaults to `true`: opening a workspace implies trusting its
  project-scope skills), so they also fork and execute shell injections.

**Opt-out**: pass `trustProjectSkills: false` (in pi-studio: `pi.skillFork.trustProjectSkills: false`)
to treat project/temporary scope as untrusted:

- `tool_result` path: the gate fires immediately; the model receives the raw `read` result instead of a fork output. No fork, no shell execution.
- `input` path (`/skill:<name>`): the fork runs (the user explicitly invoked it), but shell injection patterns (`` !`cmd` ``, ` ```! ` blocks) are replaced with `[shell injection skipped: untrusted source]` instead of being executed.

The opt-out prevents a cloned repository's `SKILL.md` from executing arbitrary shell commands simply because the model read the file.

### Project-trust gate on agent discovery (C3, separate from `trustProjectSkills`)

This is a **different, host-level** trust axis from the `trustProjectSkills` scope
classification above: it gates whether project-local `.pi/agents/` is even *discoverable*
when a `SKILL.md`'s `agent:` frontmatter is resolved (see `agent` in the frontmatter table
below), not whether a skill's own shell injections run.

Resolving `agent:` calls `ctx.isProjectTrusted()` (the core Project Trust decision for the
current workspace, independent of `trustProjectSkills`). When the workspace is not trusted,
`.pi/agents/` is excluded from discovery — only `~/.pi/agent/agents/` is searched — and a
fail-visible warning is prefixed to the fork result (`[skill-fork] warning: agent '<name>'
resolved with project-local .pi/agents/ excluded — the project is not trusted`). Agent def
bodies become the fork child's system prompt, so an untrusted `.pi/agents/` must never be
reachable regardless of the skill's own scope or `trustProjectSkills` setting.

## SKILL.md frontmatter

| Key | Type | Default | Description |
|---|---|---|---|
| `context` | string | — | Must be `fork` to enable this extension for the skill. |
| `agent` | string | host default | Agent name. Resolved against agents discovered in `~/.pi/agent/agents/`, plus `.pi/agents/` when the workspace is trusted (see "Project-trust gate on agent discovery" above); supplies the system prompt and fallback declarations (model / tools / extensions). |
| `model` | string[] \| string | — | Model fallback list for the fork: a YAML array, or a comma-separated string, tried in order (first that resolves wins). A single id/alias is equivalent to a one-element list. Highest-precedence model source (see below). |
| `effort` | `basic` \| `pro` \| `ultra` | — | Task difficulty; the host maps it to a model + thinking depth via its execution profiles. Consulted only after `model` is empty or exhausted. Case and surrounding whitespace are normalized; an unknown value is dropped with a warning. See "Execution effort" below. |
| `allowed-tools` | string[] \| string | inherit all | Tool allowlist for the fork session. Absent = the fork inherits every callable tool in its registry; `[]` = no tools. Claude Code spelling is accepted (see "Tool names in `allowed-tools`"). See "Tools and extensions in the fork". |
| `disallowed-tools` | string[] \| string | — | Tool denylist, subtracted after the allowlist. |
| `extensions` | string[] \| string | environment default | Extension packages (npm `name`, exact) to load into the fork session. Absent = the environment default set; `[]` = load nothing; `WebSearch` / `WebFetch` in the effective `allowed-tools` add the Claude Agent SDK extension. See "Tools and extensions in the fork". |
| `arguments` | string \| string[] | — | Named argument list. A string is split on whitespace. Each name becomes a `$name` substitution in the body. |
| `shell` | `bash` \| `powershell` | `bash` | Shell used for command injection in the body. |

Unknown frontmatter keys are ignored. When both the fork `SKILL.md` and the referenced
`agent` declare the same key (model / effort / tools / extensions), the `SKILL.md` value wins
per field; fields the `SKILL.md` leaves out fall back to the agent def.

Non-fork skills (no `context: fork`) never run through this extension; `allowed-tools:` /
`disallowed-tools:` written on such a skill are silently ignored (a plain skill has no
isolated session whose tool registry could be clamped).

## Tool names in `allowed-tools`

`allowed-tools` accepts Claude Code's spelling, so a skill ported from Claude Code works
without rewriting its frontmatter:

- **Separators** — entries split on commas AND on whitespace, but only outside
  parentheses. `Bash(uv run python *) Bash(mv *) Read Write Edit` is five entries, not one.
- **Case and aliases** — built-in names and their aliases are matched case-insensitively
  (`Read` → `read`, `readfile` → `read`, `glob` → `find`, …). Extension-registered tool
  names are matched against the child registry **as written** (`wiki_write`, not
  `Wiki_Write`). An alias always wins, so an extension tool that happens to share a
  built-in alias name (e.g. one literally named `glob`) is not reachable from frontmatter.
- **Argument specifiers** — `Bash(git:*)` grants `bash`. pi's tool layer is all-or-nothing
  per tool name, so the specifier cannot be honoured; the grant is therefore WIDER than
  written and a `permission WIDENED: …` warning is emitted on the fork's fail-visible
  warning channel. If a tool must be restricted further, split the work into a separate
  agent that does not get `bash` at all.
- **Names with no pi equivalent** (`NotebookEdit`) stay unresolved and are dropped with an
  `unresolved tool names: …` warning — they are never silently mapped onto another tool.
- **Claude Code Web tools** — `WebSearch` / `WebFetch` (any case, specifier ignored) are mapped
  to `claude_web_search` / `claude_web_fetch`, the tools of the `@gigamori/pi-claude-agent-sdk`
  extension, and matched against the fork's registry like any extension tool name. The fork has
  them only when that extension is loaded into it (see "Tools and extensions in the fork").
  Otherwise the mapped name is dropped with `unresolved tool names: claude_web_search — ignored`
  — the warning shows the mapped name, not the one written in the frontmatter. When the
  extension is loaded but the fork's model is not a `pi-claude-agent-sdk` model, or `webTools`
  is `off`, the tools are taken out of the active set without a warning. A specifier such as
  `WebFetch(domain:example.com)` is handled like any other: where the fork holds the tool, the
  whole tool is granted, with a `permission WIDENED: …` warning. What the tools do is in the
  package's [Web tools](../claude-agent-sdk/README.md#web-tools).

`disallowed-tools` normalizes case and built-in aliases the same way `allowed-tools` does
(`Read` denies `read`), so a denylist copied from Claude Code takes effect instead of silently
matching nothing. A Claude Code argument specifier is NOT resolved here, though — narrowing
`Bash(git:*)` to a denial would deny all of `bash`, denying MORE than declared. Such an entry is
dropped from the denylist and reported as `denial NOT applied: …` (only when the bare tool is
still active) instead; deny the whole tool by name if that's the intent. The Web names follow
the same rule: `disallowed-tools: WebFetch` denies `claude_web_fetch`, and
`WebFetch(domain:example.com)` is reported as not applied.

## Tools and extensions in the fork

The fork session's active tool set is `(allowed-tools ?? every tool in the fork registry) −
disallowed-tools`. "Every tool" includes all built-ins (`read`/`bash`/`powershell`/`edit`/`write`/`grep`/
`find`/`ls`) and every tool registered by the extensions loaded into the fork, except a tool
registered with `codemode`, `deferred` or `hidden` exposure. A `codemode` or `deferred` tool is
callable only through codemode or `tool_search`, which a fork does not have, and a `hidden` tool
is not callable at all, so none of them is inherited (also when only `disallowed-tools:` is
declared). A name listed in an explicit `allowed-tools` is honored whatever its exposure.

Which extensions load is decided by the `extensions:` declaration against the
**environment default set**:

- **CLI**: the catalog is what the parent loads from settings — `packages` (project ones
  only when the project is trusted) and top-level local extensions — with `defaultAll:
  true`: an omitted `extensions:` gives the fork all of them, except the packages that stay
  declaration-only (`CLI_CHILD_DECLARED_ONLY_IDS` in `@gigamori/pi-child-session-core`:
  subagent, todolist, btw, claude-agent-sdk, and the removed `@gigamori/pi-mcp`, whose id stays
  in the list so a copy installed earlier and still in settings is left out too; a top-level
  copy of one of these packages is keyed by its package name and left out the same way).
  `@gigamori/pi-taskflow` reaches the fork through its `dist/child.js` entry (the
  child-ledger instance) instead of the entry the parent loads; an install without that
  file leaves it declaration-only, and a fork that declares it then gets the parent's entry.
  See the subagent README for details.
- **Embedder (e.g. pi-studio)**: the host injects its child-safe extension set via
  `createSkillForkExtension({ childExtensions })`, or via `childExtensionsProvider`,
  which is called at each fork so a set the host changes later reaches the next fork
  (`childExtensions` wins when both are given), with `defaultAll: true` (parity): an
  omitted `extensions:` gives the fork the same extensions the host session has enabled
  (plus, if the embedder adds them, the extensions that session loads from settings
  `packages` and top-level local extensions — `buildInheritedExtensionEntries` in
  `@gigamori/pi-child-session-core` builds those entries; a top-level extension is keyed by
  its package name when a package declares it in `pi.extensions`, else `local:<name>`),
  and an explicit list NARROWS that set — except for any catalog entry the embedder
  flags as **host-mandated**.
- `extensions: []` loads nothing from the declarable catalog in either environment,
  EXCEPT host-mandated entries. pi-studio flags its safety-mechanism extensions
  (workspace sandbox, permission gate, protected paths) this way, so neither a declared
  subset nor an explicit `[]` can drop them — a fork cannot be made fully hermetic
  there. CLI has no host-mandated entries today, so its behavior is unchanged by this.
- **Web tools exception**: when the effective tool allowlist — the `SKILL.md` `allowed-tools`,
  else the `tools` of the referenced agent def — names Claude Code's `WebSearch` or `WebFetch`
  (any case, specifier ignored) and `webTools` is `auto` or `confirm`, the effective
  declaration — the `SKILL.md` `extensions`, else the agent def's — gets
  `@gigamori/pi-claude-agent-sdk` added, so the fork loads the extension that registers
  `claude_web_search` / `claude_web_fetch`. `webTools` is read with `ctx.cwd` and
  `ctx.isProjectTrusted()`, from `settings.json`, or through the embedder's
  `childExtensions.readWebToolsMode(cwd, projectTrusted)` when it supplies one (pi-studio
  passes its VS Code setting there). A concrete list or `[]` gets the id appended once; in the CLI,
  where the SDK is declaration-only, an omitted `extensions:` becomes the default set plus
  that id; where the embedder's catalog has no declaration-only SDK (pi-studio) an omitted
  `extensions:` is left as it is. Nothing is added when the
  id is already declared, when `webTools` is `off`, when `allowed-tools` lists only
  `claude_web_*` names directly, or when the Web names appear only in `disallowed-tools`; in
  the last two cases declare the SDK in `extensions:` yourself.
- Declared ids match by npm package.json `name` (exact); a scoped `@…` id must be quoted
  in YAML. `@gigamori/pi-skill-fork` itself is always self-excluded (anti-recursion).

Unknown declared extension ids and unresolvable tool names are surfaced as
`[skill-fork] warning: …` lines prefixed to the fork result — never a silent drop.

Web tools in a fork (what they do is in the package's
[Web tools](../claude-agent-sdk/README.md#web-tools)):

- In the CLI the SDK must come from settings `packages`. An SDK loaded with `-e` is not in the
  catalog, so the added id is reported as `declared extension
  '@gigamori/pi-claude-agent-sdk' is not available in this environment — ignored`, and the
  Web names are dropped as unresolved.
- The fork runs the tools itself; the host session does not run them for it.
- The fork's model must be a `pi-claude-agent-sdk` model, otherwise the tools are taken out
  of its active set without a warning. A bare alias in `model:` such as `sonnet` can resolve
  to pi's built-in `anthropic` provider instead, with the same result.
- A fork session is created without a UI, so with `webTools: "confirm"` every fetch is
  refused and searches still run. This follows from the source and the subagent runs; no
  fork run with `confirm` was made.
- When the fork ends, whatever the outcome, a Web query it still has running is aborted.
- `extensions: []` together with a Web name (and `webTools` not `off`) becomes `[<SDK id>]`,
  so the `'extensions: []' cannot opt out of host-mandated extensions` warning, which is
  printed only for an empty declaration, is not printed; the host-mandated entries still
  load. This matters only to an embedder that has host-mandated entries (pi-studio today).
  There the SDK id is not in the child catalog, so the `not available` warning above appears.
- The SDK extension also registers its provider in the fork; the host's provider sync
  re-registers that id with the host's config on top but keeps the function fields the
  fork's registration already has (such as `streamSimple`), so one registration remains
  and it streams through the fork's own SDK instance.

## Model resolution

Each `model` declaration is an ORDERED FALLBACK LIST — a YAML array or a comma-separated
string — not a single id. Every candidate is tried in order against the host's available
models (only models with configured auth are considered); the first one that resolves wins.
A bare string with no comma is a one-element list, so a single id/alias works exactly as
before.

Each candidate resolves the same way:

1. Alias expansion — short aliases map to a generation prefix:

   | Alias | Resolves among |
   |---|---|
   | `sonnet` | `claude-sonnet-4-*` |
   | `opus` | `claude-opus-4-*` |
   | `haiku` | `claude-haiku-4-*` |

2. Exact id — if a model's id equals the (alias-expanded) value, it is used.
3. Latest prefix match — otherwise the highest-versioned id that starts with the value is chosen. Bracketed variant suffixes (e.g. the `[1m]` long-context marker) are ignored for version comparison, and the base id wins on a tie, so `opus` resolves to `claude-opus-4-8` rather than `claude-opus-4-8[1m]`.

### Precedence

The model is chosen from four sources, highest first:

1. SKILL.md `model` fallback list
2. the `agent`'s `model` fallback list
3. `effort:` — SKILL.md wins over the agent def (see "Execution effort" below)
4. the host session model (`ctx.model`)

Resolution cascades through EVERY candidate of every source, in order: a present-but-unresolvable
candidate falls through to the next one (within the list, then across sources) instead of
short-circuiting. A `model` the host cannot serve (no configured auth, or an undeployed
provider) is treated as unresolvable. An explicit empty list (`model: []`) means unspecified
— not "no model" — and simply falls through to the next source; this differs from the
`allowed-tools:`/`extensions:` empty-list semantics, since a model is not a permission set.
If every declared candidate (across both SKILL.md and the agent) fails to resolve, the fork
falls back to `ctx.model` and a `[skill-fork] warning: declared model(s) '…' did not resolve
— falling back to '…'` line is prefixed to the fork result (fail-visible, never a silent
fallback).

When the host model that source 4 would inherit is a virtual model (`pi.registerVirtualModel()`),
the fork runs on the physical model of the host session's latest successful response instead,
because a fork's own `ModelRuntime` holds no virtual model and a request for an unregistered one
fails. A `[skill-fork] warning: virtual model '…' cannot be routed in a child session — running
on '…', the last physical model that answered` line is prefixed to the fork result, and the fork
is not routed per request. With no successful response on the host branch yet, the virtual model
is kept (and the unregistered-provider warning applies). Sources 1 to 3 are not affected.

### Execution effort (`effort:`)

`effort: basic | pro | ultra` declares how hard the work is and lets the HOST decide which
model and thinking depth that means. A skill written this way stays portable: it names no
model ID, so it runs on whatever the receiving user has configured.

Host profiles come from the `profiles` key of the shared `child-session/config.json` (see
"CLI configuration"; the subagent tool reads the same files) or from an embedder via
`SkillForkOptions.executionProfiles`, or `SkillForkOptions.executionProfilesProvider`, a
function called at each fork (ignored when `executionProfiles` is set). With no profiles
configured, `effort:` resolves to nothing and the cascade simply continues.

`effort:` sits BELOW `model:` on purpose — an explicit model is more specific than an abstract
difficulty hint — so it is consulted only when the model list is empty or every candidate
failed to resolve. This is the opposite of the subagent tool, where `effort` is chosen by the
model per call and therefore outranks the agent def's static `model:`.

Unlike the subagent tool, an `effort:` whose candidates all fail is NOT an error here: a fork
has no error channel back to a caller, so failing closed would degrade the whole run to
`(no output)`. It warns (fail-visible, prefixed to the fork result) and continues to
`ctx.model`. An unknown or malformed value is dropped with the rest of the frontmatter left
intact — it never removes the skill from the registry — and the rejected value is reported on
the same fail-visible channel (`[skill-fork] warning: invalid effort '…' — ignored; …`), so a
typo cannot silently reroute the fork to the host model.

### Thinking level

A model that came from `model:` or from `ctx.model` inherits the host session's thinking level.
A model that came from `effort:` uses the thinking policy of the profile candidate that
resolved it, since profile candidates pair a model with a thinking depth atomically.

## Content expansion

An embedding host can pass `allowShell: false` to `createSkillForkExtension` to redact shell injections both when invoking `/skill:` and when reading a skill with the file tool. This overrides the shell permission for trusted project and user skills alike; it does not change which skills are discovered.

Before the fork runs, the skill body is expanded once (the output is not re-scanned):

- Variables:
  - `${CLAUDE_SKILL_DIR}` — the skill's directory.
  - `$name` — value of a named argument declared in `arguments`.
  - `$ARGUMENTS` — the raw argument string; `$ARGUMENTS[N]` — the Nth argument.
  - `$N` — shorthand for the Nth argument.
- Shell injection (run in `shell`, 30s timeout, output inserted as plain text):
  - Fenced form:

    ````
    ```!
    git status --short
    ```
    ````

  - Inline form: `` !`command` `` at the start of a line or after whitespace.
- Which bash runs: with `shell: bash` it is the shell Pi's `getShellConfig()` selects when no
  `shellPath` is given, which is the shell Pi's own bash tool uses when `shellPath` is unset. On
  Windows that is Git Bash in the known locations, then (Pi 1.6.1 and later) the Git Bash of the
  `git` on PATH, then `bash.exe` on PATH; if none is found, the injection is replaced by
  `[shell command failed: …]`. On other platforms Pi falls back to `sh` when no bash is found.
  The `shellPath` setting is not read, so a `shellPath` you set applies to Pi's bash tool but not
  to skill injections.

Arguments are parsed with shell-style quoting (single and double quotes group tokens).

## Isolation, persistence, and delivery

- The fork session discovers no settings/project extensions, skills, prompt templates,
  or themes of its own; only the extensions selected by the `extensions:` declaration
  (see above) are loaded. `@gigamori/pi-skill-fork` is self-excluded, so the fork
  cannot re-trigger itself (recursion guard).
- **Persistence**: when the host session has a file, the fork session is persisted under
  `dirname(<host session file>)/subagents/` (invisible to `/resume`), and a
  `session-lineage` custom entry
  (`{ kind: "skill-fork", parentSessionId, parentSessionPath, parentLeafId, goal }`,
  `goal` = the `/skill:<name> <args>` invocation) is written into the fork BEFORE it
  runs — the durable parent-child record, independent of result delivery. Writes are
  deferred until the fork's first assistant message, so a fork that never produced
  output leaves no file. An in-memory host gets an in-memory fork.
- The services bundle (model registry + resource loader) is cached per
  `(cwd, system prompt, declared extensions, project trust)` for the session and cleared on
  `session_start`. A finished fork is torn down with abort + session-scoped resource
  cleanup, deliberately WITHOUT `session.dispose()` (dispose would permanently
  invalidate the extension runtime shared by the cached services generation).
  Each fork holds its bundle exclusively until it is torn down: a fork that starts
  while another fork on the same key is running gets a bundle of its own, so an
  extension's captured `pi` reaches the fork that triggered it rather than a sibling.
  A bundle that leaves the cache (replaced, deleted, or cleared at `session_start`) has its
  model runtime disposed once no fork holds it, so no new OAuth refresh starts on it. On
  `session_shutdown` the cache is closed and every bundle is retired the same way; when the
  reason is `quit`, the shutdown also waits for credential writes still in progress: the wait
  starts in parallel with stopping the running forks, and lasts at most 2 seconds after the stop
  has finished.
  Forks that run one after another still reuse one bundle.
- **Delivery**: on the `input` path the result is sent to the host as a
  `skill-fork-result` custom message (with `sessionLineage` in its details). If that
  send throws (stale extension runtime after a session replacement in a multi-session
  host), delivery degrades fail-visibly to the input-transform channel, so a completed
  fork's output is never silently discarded. On the `tool_result` path the result
  replaces the tool output directly.
- **Usage**: once a fork's child has started its run, what the child consumed from then
  on (its assistant messages, and the usage entries its own children recorded in it,
  summed per provider/model by `@gigamori/pi-child-session-core`'s `recordChildUsage`)
  is recorded in the session that started the fork with `pi.appendUsage`: one usage
  entry per provider/model, with `kind: "skill-fork"` and the skill name as `note`.
  This happens once per fork, whatever its outcome (completed, error, stopped,
  `stop_unconfirmed`), and before the result is handed back, so the usage entries come
  before the `skill-fork-result` message or the read's tool result. The parent's
  session totals then include the fork. If `pi.appendUsage` throws because the session
  was replaced while the fork ran (a stale `pi`), that record is dropped with a
  warning. A `stop_unconfirmed` child may consume more after the record; that part is
  not counted.
- Stop confirmation (read path): the host's abort signal requests cancellation of the fork. The core clears the queue, aborts the session and compaction, and seals later child runs; it waits for the initial prompt and registered descendants to settle, up to the stop grace. A `stopped` outcome means that awaited child work settled. It does not undo already completed writes or external effects, terminate detached OS descendants or background work, or guarantee that a provider/extension cooperates. If settlement cannot be confirmed in grace, the outcome is `stop_unconfirmed`; the child may still run and any later settlement is logged separately. The grace is not a strict wall-clock bound on the whole invocation.
- The shared `child-session/config.json` (see "CLI configuration") accepts a positive finite `stopGraceSeconds` (default 30); an invalid value warns and leaves the value of the layer below. An embedder can pass `SkillForkOptions.stopGraceSeconds`. This applies to every stop. The same file's `timeoutSeconds` (`pi.childSession.timeoutSeconds`, default 3300; `SkillForkOptions.timeoutSeconds`) is the deadline of one fork: a fork that is still running then is stopped (`outcome="stopped" cause="deadline"`). On `stop_unconfirmed`, the affected services-cache entry is deleted by `(cwd, system prompt, declared extensions, project trust)` key. Future calls on that key rebuild the bundle; other calls sharing that key are affected for future reuse, while already-running siblings keep their previous runtime. That bundle's runtime is not disposed while its lease is held, which for an unconfirmed child is until the process ends.
- Result reporting: ordinary successful read replacements keep `<skill-fork-result name="…">`. Any non-`completed` read result adds `outcome="…"` and, when available, `cause="…"` and `run="…"` to that tag. A prompt rejection or assistant error produces `outcome="error"` with the reason instead of silently returning `(no output)`. The `/skill:` delivery keeps normal-success content unchanged; on non-`completed` outcomes its first line is `[skill-fork] outcome=…` followed by available `cause`, `run`, `started`, `stop_requested`, `settled`, `returned`, `last_stop_reason`, `unconfirmed_descendants` and final `error` keys (the error value takes the rest of the line). The custom message also records `details.termination`.
- Run manager: both paths start the fork as a `skill-fork` run of the core's run manager (`SkillForkOptions.childRuns`, or one built from `timeoutSeconds` and `stopGraceSeconds`) and wait for it to settle, because the handler needs the result. The run is listed per parent session, shows its status while it runs, and is stopped when the parent session shuts down (`session_shutdown`). The CLI entry passes a manager made with `createSwitchableChildRunManager`, so a `session_start` that changes `timeoutSeconds` or `stopGraceSeconds` applies them to the forks started afterwards; a fork already running keeps its own.
- `/skill:` input is NOT cancellable: the input handler runs before the parent agent has a run or `ctx.signal`, so Esc cannot request a fork stop through this path. It still reports exceptions as `outcome=error`.

## CLI configuration

The default entry (the pi CLI) reads the settings it shares with the subagent tool from
`child-session/config.json`, a flat JSON object, in two layers. skill-fork has no config
file of its own.

| Layer | Path | Read |
|---|---|---|
| global | `<agentDir>/extensions/child-session/config.json` (`~/.pi/agent/...` by default) | always |
| workspace | `<cwd>/.pi/extensions/child-session/config.json` | only when pi trusts the project (`ctx.isProjectTrusted()`) |

`.pi` is pi's project config directory name. Keys:

| Key | Value | Default | Workspace may set |
|---|---|---|---|
| `profiles` | execution profiles, the same as the subagent tool's (see its README) | none: `effort:` resolves to nothing | yes |
| `timeoutSeconds` | seconds, a number > 0 and at most 2147483 | 3300 | yes |
| `stopGraceSeconds` | seconds, a number > 0 and at most 2147483 | 30 | yes |

- Precedence. The global file < the workspace file, key by key. No environment variable
  sets these keys. A trusted workspace can choose the models of efforts through
  `profiles` and the deadline of a fork through `timeoutSeconds`.
- Errors. A missing file is skipped silently. An invalid value is warned about and the
  value of the layer below stays. A file that cannot be read, is not valid JSON, or whose
  top level is not an object is warned about and skipped as a whole. Keys this file does
  not define (`agentScope` and `explicitModels` belong to the subagent tool's
  `subagent/config.json`) are ignored without a warning. Warnings go to stderr with a
  `[skill-fork]` prefix, at each `session_start`.
- When it applies. The global file is read when the extension loads; both layers are read
  again at every `session_start` and held until the next one. A change to a file takes
  effect at the next `/reload` or `/new`, not in the running session. A fork started
  before keeps its own deadline and stop grace.
- pi-studio does not read these files. It passes the values of its VS Code settings
  (`pi.childSession.*`) as `SkillForkOptions`.

## Bridged providers

The pi extension loader evaluates each extension's `pi-ai` as a separate module instance, so a host-registered (bridged) API provider — e.g. a custom provider such as `pi-claude-agent-sdk` — is not visible to the child session's registry by default. Invoking such a model would otherwise raise `No API provider registered for api: <x>`.

To avoid this, skill-fork re-registers the host's dynamically-registered providers into the child registry on every fork. Registration is idempotent, so it is cheap and also picks up providers added mid-session (e.g. via `/login`). See pi-studio's `child-sessions.md` for the module-instance / provider-registry mechanism.

## Example

```markdown
---
name: summarize
description: Summarize a file in the repo
context: fork
agent: researcher
model: [opus, sonnet, gemini-3-flash-preview]
arguments: path
shell: bash
---

Summarize the file at `$path`.

Current branch:

!`git rev-parse --abbrev-ref HEAD`
```

Invoke it directly with `/summarize src/index.ts`, or let the model read the `SKILL.md` — in both cases the fork runs in isolation and only its final text reaches the host conversation.

## Build / Test

```bash
pnpm install
pnpm --filter @gigamori/pi-skill-fork run build
pnpm --filter @gigamori/pi-skill-fork run test
```
