# @gigamori/pi-taskflow

This README is for developers of the package. To learn how to use taskflow, read
[the taskflow page of the pi-studio manual](https://github.com/gigamori/pi-studio/blob/main/docs/manual/en/taskflow.md)
([Japanese](https://github.com/gigamori/pi-studio/blob/main/docs/manual/ja/taskflow.md)).

Pi coding agent extension for project-based task/progress management.
This package is a faithful TypeScript port of the Claude Code `taskflow`
plugin. Two behaviors the CC plugin does not have are the `input`
rewrite and the `child-ledger` run of `child_context.py`, both described
under Status.

## Status

Current state of the port:

- 9 of the CC plugin's 10 hook mappings run: `tool_call` (notes index
  reminder, notes scan gate), `tool_result` (progress rebuild, touched
  capture, read capture), `session_compact` (compact reset),
  `before_agent_start` (session init — also reads
  `_projects/_state/<sessionId>.json`'s `project` field for
  `onProjectResolved` once the hook has run), `agent_end` (progress capture
  / Stop block), and `session_before_compact` (PreCompact — see below).
  A run started by an idle `pi.sendMessage(..., { triggerTurn: true })` runs
  no `before_agent_start` hook: the handler returns at once, so no context
  message is added and `onProjectResolved` is not called.
- `input` (full mode only; the CC plugin has no counterpart) rewrites a
  typed `pj:<project> [mode:<m>] [role:<r>] /progress <args>` or
  `/progress <args> pj:<project>` to `/skill:progress <args>`, and the same
  for `/pj-rules`, `/skill:progress` and `/skill:pj-rules`. The host
  expands a skill only when the text starts with `/skill:`, and
  `session_init.py` reads `pj:` only from the first 500 characters of its
  prompt, which the expanded skill body pushes the arguments out of. So the adapter removes the project, keeps it for
  that one turn, and puts `pj:<project> ` in front of the prompt it passes
  to the `before_agent_start` hook; the prompt the model sees is
  unchanged. `mode:` and `role:` tokens stay at the end of the arguments
  because role-mode reads them from the rewritten text; a `mode:` or `role:`
  inside the arguments stays where it is. `pj:none` is rewritten.
  A `pj:` inside the arguments counts only when it is a whole
  whitespace-separated token (`pj:` plus ASCII letters, digits, `_` or `-`,
  or `?`; `"pj:demo"`, `pj:demo.`, `xpj:demo` and `pj:日本語` do not count),
  and starts within
  the first 500 characters of the typed text (the window `session_init.py`
  reads). As in `session_init.py`, a backtick code span or fence does not
  hide it. It may sit anywhere in the
  arguments, including the middle, and is removed from them. A `pj:` that
  starts past the 500th character is left in the arguments and is ignored
  silently. The same value given more than once counts once. Nothing is
  rewritten when no `pj:` counts, when two different values count, for
  `pj:?`, for a message another extension sends (`source: "extension"`),
  or for a queued one (`streamingBehavior` set). Known limit: a `pj:foo`
  written as plain words in a `/pj-rules` rule text or a `/progress` task
  name reads as a project and is removed from the text; to keep it, put
  the backticks right against the token (`` `pj:foo` ``), which is then not
  a whole token. `child-ledger` mode registers no `input` handler. The
  `pj:`-first form was observed through `pi --mode rpc` on 2026-11-07 for
  `/progress check`, `audit` and `rebuild` (3 runs each, one model,
  `openai-codex/gpt-6.1-sol`). The `pj:` inside the arguments, for
  `/progress`, `/skill:progress`, `/pj-rules` and `/skill:pj-rules`, was run
  through `pi --mode rpc` on 2026-11-08 with a stub model that returns a
  fixed reply; only the saved prompt text, the injected context and
  `_projects/_state` were checked, not model behaviour. The queued and
  extension-sent paths and the registration order against role-mode at run
  time are covered by unit and hook-integration tests or source reading
  only; they have not been run through a host after this change.
- The Stop hook `session_sync.py` does not run. It copies Claude Code's own
  plans and auto-memory (`~/.claude`, or `CLAUDE_CONFIG_DIR`) into the
  project, and Pi has no counterpart.
- As in Claude Code, the `tool_result` hooks run only for a tool call that
  succeeded (Claude Code fires `PostToolUse` only on success), and the
  `agent_end` hook is skipped when the turn ended on a user abort or an
  error (Claude Code fires no `Stop` on a user interrupt, and `StopFailure`
  instead on an API error). `read`/`write`/`edit`/`grep` paths reach the hooks as
  absolute paths, resolved against the session cwd the way Pi's own tools
  resolve them.
- `session_before_compact` runs `precompact_flush.py`. A non-empty text
  output makes this package run the SDK's own `compact()` in place of Pi's
  default compaction. The summary goes through the session model's own
  provider (its `streamSimple`, with the auth, headers, env, and `baseUrl`
  that `ModelRegistry.getApiKeyAndHeaders` resolves), so a provider an
  extension registers, such as `pi-claude-agent-sdk`, works too. As on
  Pi's own compaction request, the request carries Pi's client identity
  (a detailed `User-Agent` with Pi's version and Pi's provider attribution;
  requests to pi.dev and its subdomains, such as Radius, also end the
  `User-Agent` with `pi-coding-agent`).
  The legacy `enableInstallTelemetry` setting and `PI_TELEMETRY` environment
  variable do not control this attribution. Requests to OpenCode also carry
  OpenCode's session header. Its instructions are a manual
  `/compact <instructions>`'s own instructions,
  if any, followed by the hook's line. Falls back to the default compaction
  path with one warning if `ctx.model` is unset, its provider cannot be
  found, `ModelRegistry.getApiKeyAndHeaders` fails, or `compact()` itself
  throws. This path does not use the host's own request timeout, retry, or
  header transforms. Both branches have been observed live over CLI e2e runs
  (`pi --mode rpc` with the `pi-claude-agent-sdk` provider): on 2026-09-18,
  with nothing pending, Pi's own default compaction ran; on 2026-09-25, with
  pending progress, the summary came from that provider and Pi recorded the
  compaction as one an extension provided.
- The `progress` and `pj-rules` skills are generated from the vendored copy
  (`${CLAUDE_PLUGIN_ROOT}` replaced with the resolved vendor path, written
  with forward slashes so the skills' bash commands keep it intact) and
  returned from `resources_discover`. If generation fails, the log says
  whether reading the vendored skill or writing the generated copy failed,
  and a half-written temporary file is removed.
- If a hook cannot be started (for example, `uv` is missing), hooks are
  disabled for the rest of the session with one warning, instead of failing
  on every event. A hook that times out counts as producing no output: the
  first timeout in a session shows one warning, later ones are only logged,
  and hooks keep running. A user abort neither stops a running hook nor
  disables hooks.
- `Agent`: resolves a `taskflow:<name>` `subagent_type` to a vendored
  `agents/<name>.md`, runs it in an isolated child session (the agent's body,
  with `${CLAUDE_PLUGIN_ROOT}` replaced the same way as in the skills, is the
  child's system prompt, as Claude Code does when it loads an agent; its declared
  `tools:`/`disallowedTools:` clamp the child's active tools; its model comes
  from `agentModel(subagent_type)`, then the agent's own `model:`
  frontmatter, then the parent's model, with a warning when the call falls
  back to the parent's model because no declared model resolved; a virtual
  model among these, which the child runtime does not register, is replaced
  by the physical model of the parent's latest successful response, with a
  warning, or kept when the parent has none yet), and
  returns its final text. A model that fails before the child makes any tool
  call does not end the call: when the last assistant message has
  `stopReason` `error`, or `session.prompt` throws, with no tool call or tool
  result collected and no abort, the next candidate runs (each declared model
  that resolves, then the parent's model), every attempt in a new child
  session. In that call, later candidates on the failed provider are skipped,
  and later `Agent` calls, of every agent, skip that provider for 10 minutes;
  the cooldown is cleared on `session_start`, not on success. When every
  candidate is cooling down, the last one is tried anyway, and when the
  candidates are used up without a success, the last cooled candidate whose
  provider has not failed in this call is tried once. Each move to a next
  candidate logs a warning naming the failed model and the next one (and the
  candidates skipped for cooldown); the last failure has no warning, because
  the thrown error carries it. A result produced after a fallback ends with a
  `[Agent tool: model fallback — …; ran on <provider>/<model>]` line. A
  failure after a tool call or tool result, or while the call is aborted, is
  thrown without moving on, as is an exception from `session.prompt` in those
  cases. A final message cut at the output length limit (`stopReason`
  `length`) does not move on and records no cooldown: its text is returned,
  followed by an `[Agent tool: output truncated — …]` line, with a warning.
  When no candidate succeeds, the call throws `failed on all candidates: …`,
  listing each candidate's error or skip reason. The call runs as one run of
  `@gigamori/pi-child-session-core`'s run manager (kind `agent-tool`) and the
  tool waits for it inside `execute`, so the parent's model never polls it. The
  whole call, every candidate tried in turn included, has one deadline: 600
  seconds by default and at most. `agentToolTimeoutMs` (the key of
  `config.json` for the CLI, see Configuration; a host passes the
  `agentToolTimeoutMs` option) changes it, in milliseconds like the hook
  timeout: an integer of at least 1, a larger value is cut to 600 seconds, and
  anything else is ignored. The environment variable
  `TASKFLOW_AGENT_TOOL_TIMEOUT_MS` is not read. When the deadline
  passes, the running child is stopped, no further candidate is tried, and the
  call throws the same `failed on all candidates: …` error: the stopped
  candidate reads `stopped at the call deadline`, the candidates not reached
  read `skipped: not tried`, and the message ends with the deadline. A
  candidate stopped this way records no provider cooldown. Shutting down the
  parent session stops its calls that are still running. `subagent_type` values
  outside the `taskflow:`
  namespace, or whose name is not that of a `.md` file directly under
  `agents/` (a path such as `taskflow:../x` included), are rejected. An abort
  before the child starts ends the call without running the child; an abort
  while it runs aborts the child. Concurrent `Agent` calls with the same agent
  each get their own child services bundle; calls that run one after another
  reuse one. The child also loads a
  `childExtensionFactories` entry (a self-instance running in `child-ledger`
  mode by default) so its `touched_capture.py`/`read_capture.py` rows run
  inside the child, attributed to the *parent's* ledger, and its `grep`
  calls go through `notes_scan_gate.py` (see next bullet). Before its first
  prompt, each child session gets a `taskflow-agent` custom entry, so that
  instance's `child_context.py` row adds nothing to it. What each attempt's
  child consumed in its run (summed per provider/model by
  `@gigamori/pi-child-session-core`'s `recordChildUsage`) is recorded in the
  calling session with `pi.appendUsage` when the attempt ends: one usage entry
  per provider/model, with `kind: "agent-tool"` and the `subagent_type` as
  `note`. Every attempt that ran is recorded, whether it succeeded, moved on to
  the next candidate, or ended the call with a throw, and the entries come
  before the tool result, so the parent's session totals include every
  attempt. If `pi.appendUsage` throws because the session was replaced while
  the call ran (a stale `pi`), that record is dropped with a warning.
- No question tool. The host provides one: pi-studio registers its
  `ask_user` tool whenever taskflow is enabled. The `progress` and
  `pj-rules` skills ask for approval without naming a tool. With a question
  tool available they tell the model to ask with it; the bare pi CLI has
  none, so the model asks in the chat and ends its turn. Either way it acts
  only on an answer that explicitly approves the plan: the approve choice,
  or a free-text answer or next message that plainly approves it. Any other
  answer cancels, including one that adds conditions, a question closed
  without an answer, or a failed question tool.
- `mode: "child-ledger"` runs two CC-mapped rows and one row of its own,
  and nothing else — no other CC-mapped event, no tool, no
  `resources_discover`:
  - The `tool_result` ledger rows. They substitute the parent's session id
    (`lineage-sid.ts`'s `getParentSessionId`, reading the `session-lineage`
    custom entry written by `child-session-core`) into the stdin, so the
    child's `touched_capture.py`/`read_capture.py` writes land in the
    parent's `.touched`/`.reads` files instead of a child-specific one. A
    child session with no lineage entry runs these rows as a no-op. A CLI
    e2e on 2026-09-18 observed real subagent invocations' writes landing in
    the parent's ledger.
  - The `tool_call` row for `notes_scan_gate.py`: a child's `grep` the gate
    denies is blocked with the gate's reason, as in a full instance. CC runs
    plugin PreToolUse hooks on a subagent's calls too, so a child must not
    escape a deny its parent obeys. The stdin keeps the child's own session
    id (the gate reads only `path`, `pattern` and `cwd`), so a child with no
    lineage entry is gated too. Only this deny row runs: the
    `notes_index_reminder.py` row stays full-only, so a child's
    `write`/`edit` under `project-notes/` sends no reminder.
  - The `before_agent_start` row for `child_context.py`. The CC plugin
    ships this hook but does not register it in `hooks.json`, because no
    Claude Code event can reach it. On each user run of the child (not a
    run started by a custom message), it reads `pj:<project>` from the
    first 500 characters of the child's prompt by `session_init.py`'s own
    rule. It then adds that project's `index.md` and the body of its
    `rules.md` (frontmatter removed) as a `taskflow-child-context` message
    with `display: false`, a customType separate from the parent's
    `taskflow-context`. A `pj:` that names no directory under `_projects/`
    adds a one-line notice instead. `pj:none`, `pj:?`, `norouter` or no
    `pj:` adds nothing. The row reads and writes nothing under
    `_projects/_state/`, calls no `onProjectResolved`, and has no `input`
    rewrite. A `subagent` child's prompt is `Task: <task>`, or in handoff
    mode the handoff followed by `Task: <task>`, so the token has to sit
    within the first 500 characters of that text. A child the `Agent` tool
    started holds a `taskflow-agent` custom entry, and the row adds
    nothing to it. Unit and hook-integration tests cover these cases. A
    CLI e2e on 2026-11-27 (`pi --mode rpc`, a `subagent` call and an
    `Agent` call, both driven by a stub model that returns fixed tool calls
    and replies) observed the following:
    - A child whose task starts with `pj:<project>`, or whose handoff
      does, kept one `taskflow-child-context` message, and its model
      request carried it.
    - A child without the token kept none.
    - The `Agent` child held the entry and kept none.
    - No child added a file under `_projects/_state/`.

    Whether a child follows the injected rules was not checked.
- Loading. pi's loader calls a package's default export once with the
  api, so the default export registers the full instance, configured from
  the `config.json` files described under Configuration (`-e <package>` or
  settings `packages`). A host that passes options imports
  `createTaskflowExtension` instead, as pi-studio does; it reads no
  `config.json`. `dist/child.js` registers the `child-ledger` instance: the
  CLI child catalog of `@gigamori/pi-child-session-core` loads it, in place
  of the default entry, into a `subagent` or `skill-fork` child that
  inherits this package from the parent's settings `packages`.

`onProjectResolved` is not called for a turn whose state file cannot be read
(missing, invalid JSON, a top level that is not an object, or a `project`
that is not a string), so the previous value is left alone rather than
treated as an empty project. An empty `project` is passed on as-is. The
callback's second argument is the id of the session whose state file was
read, that is, the session whose turn started, so a host showing several
sessions can tell which one the project belongs to.

## Configuration (CLI)

The default entry (the pi CLI) reads its settings from two `config.json`
files, each a flat JSON object:

| Layer | Path | Read |
|---|---|---|
| global | `<agentDir>/extensions/taskflow/config.json` (`~/.pi/agent/...` by default) | always |
| workspace | `<cwd>/.pi/extensions/taskflow/config.json` | only when pi trusts the project (`ctx.isProjectTrusted()`) |

`.pi` is pi's project config directory name. Keys:

| Key | Value | Default | Environment variable | Workspace may set |
|---|---|---|---|---|
| `reminderMode` | `"full"` or `"manifest"` | `full` | `TASKFLOW_GUIDELINES_REMINDER` | yes |
| `contextDoneRowsMax` | integer >= 0 (0 = every row) | 10 | `TASKFLOW_CONTEXT_DONE_ROWS_MAX` | yes |
| `notesPush` | `"off"`, `"lexical"` or `"auto"` | `auto` | `TASKFLOW_NOTES_PUSH` | yes |
| `qmdTimeout` | seconds, a number > 0 | 6 | `TASKFLOW_QMD_TIMEOUT` | yes |
| `sweepMax` | integer >= 0 (0 removes none) | 50 | `TASKFLOW_SWEEP_MAX` | no |
| `projectRoots` | non-empty string, `;`-separated `_projects` directories | `<workspace>/_projects` | `TASKFLOW_PROJECT_ROOTS` | no |
| `qmdBin` | non-empty string, path of qmd's `bin/qmd` | found next to `qmd` on `PATH` | `TASKFLOW_QMD_BIN` | no |
| `lockTimeout` | seconds, a number >= 0 | 3 | `TASKFLOW_LOCK_TIMEOUT` | no |
| `lockStale` | seconds, a number >= 0 | 10 | `TASKFLOW_LOCK_STALE` | no |
| `routerProvider`, `routerModel` | non-empty strings, both in the same file | the agents' own `model:` | — | yes |
| `hookTimeoutMs` | integer from 1 to 2147483647, for every hook | 30000 for the `before_agent_start` hooks, 600000 for the others | — (`TASKFLOW_CC_HOOK_TIMEOUT_MS` is not read) | yes |
| `agentToolTimeoutMs` | integer >= 1, cut to 600000 | 600000 | — (`TASKFLOW_AGENT_TOOL_TIMEOUT_MS` is not read) | yes |

- Precedence. For a key with an environment variable: the environment
  variable < the global file < the workspace file. The environment variable
  is used only when neither file has a valid value. For the other keys: the
  global file < the workspace file. A key the workspace may not set (it gives
  permission-like control: what runs, which data, concurrent-write safety, how
  much is deleted) is ignored in the workspace file, with a warning; put it in
  the global file.
- `routerProvider` and `routerModel` choose the model of the
  `taskflow:project-router` and `taskflow:progress-router` agents, as
  pi-studio's `pi.taskflow.routerProvider`/`routerModel` do. A file that
  gives only one of the two is warned about and gives neither.
- Errors. A missing file is skipped silently. An invalid value is warned
  about and the value of the layer below stays. A file that cannot be read,
  is not valid JSON, or whose top level is not an object is warned about and
  skipped as a whole. Keys this file does not define are ignored. Warnings
  go to stderr with a `[taskflow]` prefix, at each `session_start`.
- When it applies. The global file is read when the extension loads; both
  files are read again at every `session_start` and held until the next one.
  A change to either file takes effect at the next `/reload` or `/new`, not
  in the running session.
- `process.env`. The hooks and the scripts the model runs (for example
  `view_progress.py` through the bash tool) read the keys that have an
  environment variable from their environment, as in Claude Code. So the
  default entry writes them to `process.env` of the pi process: the value
  from the files, else the value the process started with, and it deletes
  the variable when neither has one. It records the values the process
  started with once per process, so `/reload` does not take a value it wrote
  for one the user set. Consequences: a value in `config.json` beats the same
  `TASKFLOW_*` variable set in the shell or the OS; every process pi starts
  and every extension that reads the same names sees the written values; one
  pi process is assumed to work in one workspace. To keep Claude Code and Pi
  on the same value, leave the key out of `config.json` or write the same
  value there. A program that embeds taskflow through the SDK passes
  `createTaskflowExtension({ env })` instead, which leaves `process.env`
  alone.
- `dist/child.js` (the `child-ledger` entry of a CLI child) reads
  `hookTimeoutMs` from the same files and nothing else, and writes nothing to
  `process.env`: the parent's default entry has already written it. It does
  not repeat the parent's warnings.
- A host that calls `createTaskflowExtension` passes `hookTimeoutMs` and
  `agentToolTimeoutMs` as options: functions called for each hook run or
  `Agent` call that return the value in milliseconds or `undefined` for the
  default.

## Read-only host mode

An embedding host can pass `TASKFLOW_READONLY=1` and an absolute `TASKFLOW_STATE_DIR` in the adapter's `env`. Taskflow reads project context without changing `_projects`; hooks put session state in the separate directory rather than the project's `_state`. With no valid state directory there is no state and the adapter does not fall back to owner state. The adapter does not rewrite `/progress` or `/pj-rules` in this mode. Hosts must still prevent callers from invoking the mutating scripts or skills themselves.

### Hook view (`prepareHookView`)

A host that must keep the hooks away from the session's own working directory (the project owner's tree) passes `prepareHookView` in `TaskflowOptions`. The types `PrepareHookView` and `TaskflowHookView` are exported from the package root.

```ts
prepareHookView?: (
  cwd: string,                  // the session's working directory
  includeProjectFiles: boolean, // see below
) => { cwd: string; dispose: () => void | Promise<void> } | Promise<{ cwd: string; dispose: () => void | Promise<void> }>;
```

The callback may be synchronous or asynchronous. The contract, per hook entry (one entry may run several scripts):

- The callback is called before any script of the entry starts. Every script of the entry runs with the returned `cwd` as its working directory and as `cwd` in its stdin JSON. Put an empty `_projects/_state` directory in the view: this anchors the vendor's state-root search in the view rather than letting it walk to an ancestor. Live state still belongs in `TASKFLOW_STATE_DIR`.
- `transcript_path` in stdin is blank, so a hook cannot open the owner's transcript or look through the directory that holds it. `session_id` and explicit `tool_input` paths stay the session's own.
- `dispose` is called exactly once after a valid entry's scripts have all settled, whatever their outcome. After killing a timed-out hook, the adapter waits for the process to close for at most 5 seconds before releasing its view. A `dispose` that throws is logged as a warning and changes nothing else.
- `includeProjectFiles` is true only for a UserPromptSubmit entry whose scripts are all `session_init.py` or `child_context.py`, the hooks that read project content. For every other entry it is false: the view needs the state-root marker but no project files.
- The option requires `TASKFLOW_READONLY=1` in the hooks' environment (the process environment overlaid by `env`). Without it no hook runs. When the callback throws or rejects, or returns something without a non-empty string `cwd` and a `dispose` function, no hook runs either. The adapter never falls back to the session's own directory. Each of these cases is reported once as a `taskflow-hook-error` message and disables the hooks for the rest of the session, as a spawn failure does; the next `session_start` clears it.
- Without the option nothing changes: hooks run in the session's directory with the transcript path as before.
- The option reaches the `child-ledger` self-instance that the `Agent` tool gives its children when `childExtensionFactories` is not set. A host that supplies its own `childExtensionFactories` must pass the same option to the instance it builds. `dist/child.js` takes no options, so it has no view: a read-only host must not load taskflow that way.

What the hooks still touch, checked against the vendored scripts in read-only mode:

- `session_init.py` and `child_context.py` read the project under the view's `_projects/` and, for `session_init.py`, keep session state under `TASKFLOW_STATE_DIR`. Give `TASKFLOW_STATE_DIR` as an absolute path: the hooks resolve a relative one against the view, the adapter's own project lookup against the session's directory.
- `notes_index_reminder.py`, `task_rebuild_progress.py`, `precompact_flush.py` and `session_progress_capture.py` return before reading stdin or touching any path.
- `session_compact_reset.py`, `touched_capture.py` and `read_capture.py` read only `session_id` and write to `TASKFLOW_STATE_DIR`. `touched_capture.py` and `read_capture.py` also look at the `tool_input` paths of `write`, `edit`, `bash` and `read` calls, but only as strings and, for a `bash` command, with an `isdir` check. They never open those files. Those paths are absolute paths in the owner's tree, so outside the view's root `read_capture.py` records no read.
- `notes_scan_gate.py` (Grep) takes `path` and `pattern` from `tool_input` and checks with `isfile` whether the searched path is one existing file. It reads no file content. With a view the adapter fills in the missing `path` of a Grep with the session's directory, so the gate judges the directory the Grep searches and not the view. If the host's sandbox hides that path from the hook, `isfile` is false and the gate treats it as a directory, which denies a Grep over several notes; it never allows one that should be denied.

## Requirements

- [`uv`](https://docs.astral.sh/uv/) must be installed and on `PATH`. The
  adapter runs the vendored CC hook scripts via `uv run`.
- Standalone `typebox` is exact `1.3.27` as both peer and development
  dependency; `src/agent-tool.ts` imports `Type` from it directly.

## Vendor

`vendor/taskflow/` is an unmodified copy of the CC plugin's `hooks/`,
`scripts/`, `prompts/`, `agents/`, `skills/progress/`, and `skills/pj-rules/`
directories (the `kanban` skill is out of scope for this port). Each file is
byte-identical to its git blob at the commit recorded in
`vendor/taskflow/VENDOR.md`, not to the CC repository's working tree, whose
checkout may convert line endings. `VENDOR.md` also records the plugin
version and copy date; per-file checksums are in
`vendor/taskflow/MANIFEST.json`.

To re-sync after an upstream change to the CC plugin (`<commit>` defaults to
`HEAD`):

```
pnpm run sync-vendor <path-to-ai-agent-toolkit>/plugins/taskflow [<commit>]
```

If the CC plugin has a skill directory that is neither vendored nor listed as
out of scope, the sync stops before touching `vendor/`; add it to
`VENDOR_SUBDIRS` or `EXCLUDED_SKILLS` in `scripts/sync-vendor.mjs` first.

Do not hand-edit anything under `vendor/taskflow/`. If the vendored behavior
needs to change, change the CC plugin and re-vendor. `vendor/.npmignore`
keeps Python bytecode (`__pycache__/`, `*.pyc`) out of the published package.

### Check the upstream user docs on every re-sync

The CC plugin's user docs are not vendored. They are what the pi-studio manual
(`docs/manual/en/taskflow.md` and its `ja/` counterpart) is checked against, so
diff them whenever the `Commit:` in `VENDOR.md` changes. `<old>` is the commit
recorded before the sync, `<new>` the one recorded after it:

```
git -C <path-to-ai-agent-toolkit> diff <old>..<new> -- plugins/taskflow/README.md plugins/taskflow/USER_GUIDE.md plugins/taskflow/REFERENCE.md
```

Decide for each change in the diff which of these it is:

- to be reflected in the manual
- not needed, because pi does not have the feature
- nothing to add, because the manual already says it or only the wording changed

The upstream docs describe the Claude Code plugin. Before you put a change in
the manual, confirm what pi does in the vendored code or in `src/`. A file that
is new in the range appears in full although most of its text may have moved from
another file; compare it with the manual directly.

Record the decisions in the commit message of the re-sync, including when the
diff is empty.

## License

MIT, Takamichi Yanai. See `LICENSE`.
