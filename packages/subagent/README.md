# @gigamori/pi-subagent

Pi coding agent extension: SDK-based subagent tool with context modes, CC compatibility, and nested agent support.

## Published delegation v2 contract

The CLI extension registers the independent read-only `delegation_contract` tool alongside
`subagent`. Embedders register `createDelegationContractTool(contract, defaultScope)` even
when execution is disabled, and pass the same `DelegationContract` as
`SubagentOptions.delegationContract`. The core exports the typed policy, request, binding,
resolution and setting-state contracts. This adds observation and an opt-in guarded launch;
it does not grant delegation permission or change ordinary unpinned model matching.

### Observe before resolving

`{ "operation": "observe" }` returns `{ operation, result }` in text, `details`, and
`structuredContent` with an output schema. The result publishes version `2`, policy scope,
revision, the native subagent route as `available | unavailable` with a human-readable
`reason`, effort settings, and enforced cwd, recursion, parallelism, deadline,
skill-discovery and agent-tool-clamp constraints. No permission state and no CLI route are
published. It also lists `requestFields`, the `request` fields `resolve` accepts
(`model`, `effort`, `thinking`); it is not part of the policy revision, so adding a field
does not change any revision or reference. A host build that predates `request.thinking` has
no `requestFields`, which is how a caller tells that it cannot honor a thinking request.

`constraints.skills` is `"enabled"` or `"disabled"` and says whether a child started by the
native route loads skills. A `subagent` child does: its resource loader discovers skills the
way a top-level session in the same cwd does (agent directory, project, settings), with no
filtering by name. The choice is fixed for this route; the other child-session consumers
(`btw`, `skill-fork`, the taskflow agent tool) still start their children without skills.
Skills do not widen delegation: a child's contract keeps `scope`
`child-session-host-managed-delegation`, and `routes.native` is `unavailable` unless nesting
is on and the depth allows it. That route, not skill disablement, is what stops a child from
delegating again. The tool rejects a host policy that publishes `"disabled"`, because its
children would not match what the policy says.

Effort settings preserve `configured | absent | unset | invalid | unobservable`.
CLI observation distinguishes a missing configuration file from invalid JSON and unreadable
configuration without changing the legacy configuration loader's fallback behavior.
Observation returns the public setting summary, not credentials, private config paths or
entire config files, and starts no child. A `resolve` result does name the agent definition
file it found (`agent.filePath`, below): that file is a prompt, not configuration. The CLI publishes its active activation-time
configuration; unapplied file edits do not masquerade as effective settings. Reload or
restart to adopt them. Observation/resolution may read agent definition files; they do not
refresh auth, access the network, initialize child services, or execute child extension factories.

The native route is availability only. A refusal is decided per call at the host's call
boundary (a `tool_call` handler, a tool replacement) and returned as that call's result, so
the presence of such a handler decides nothing here. The CLI adapter reports `available`
when `subagent` is among the session's active tools, and `unavailable` with a reason when it
is not or when the active tool list cannot be read. An embedder's reason distinguishes its
own causes (Studio: delegation disabled by configuration, invalid child-session profiles,
no callable tool). An `unavailable` native route blocks resolution (`blocked`, quoting the
reason) and pinned dispatch. There is no managed, pinned CLI subprocess launcher, and shell
availability is not a delegation route.

### Resolve without launching

Example (replace the model with a published, authorized reference):

```json
{
  "operation": "resolve",
  "agent": "general-purpose",
  "requiredEffort": "pro",
  "request": { "model": "<published-model>" }
}
```

Supply exactly one `request.model` or `request.effort`, and optionally `request.thinking`.
`requiredEffort` records the work classification; it is not a second model-selection
channel. Model requests require the host's existing explicit-model channel. The resolver uses only the host's already-loaded
catalog snapshot. Its `discovery` record explicitly reports no child, network, auth refresh
or extension initialization. A model available only after child extension loading is not
promised available by this read-only operation. In v2, list authorization entries match
literal model IDs and optional providers against that available snapshot; an authorization
entry is never expanded as an alias or prefix. A known but unavailable catalog model returns
`unavailable` without a reference. Alias/prefix matching applies only to the request inside
this exact authorized palette. Legacy unpinned model-spec resolution is unchanged and does
not provide this exact-identity authorization guarantee.

The result retains the original request, required effort, candidates considered, state,
match grounds (`exact | alias | prefix | series`), binding and revision. The v2 resolver
supports the published generation aliases `sonnet`, `opus`, and `haiku`; verbatim exact
matches take precedence. Legacy `subagent.model` still applies no aliases. Prefix/series
matching uses the existing explicit-model ambiguity rules; unrelated candidates or
cross-provider ambiguity are never guessed. Configured effort candidates are considered
in order and must support the selected thinking level.

A `resolve` result also carries `agent`, the definition the host found for the named agent,
whatever the resolution `state`. The lookup applies the trust gate first: in an untrusted
workspace a `project` or `both` request is looked up as `user`, so a project definition is
never returned there. An unknown agent fails the call with `Unknown agent: <name>`.

```json
"agent": {
  "name": "worker",
  "source": "user",
  "filePath": "<agent dir>/agents/worker.md",
  "tools": ["read", "Bash(git:*)"],
  "disallowedTools": null,
  "model": ["opus", "sonnet"],
  "scope": { "requested": "both", "effective": "user", "projectTrusted": false }
}
```

| field | value |
|---|---|
| `source` | `user` or `project` for a definition file; `built-in` for the host's `general-purpose`, used only when no file of that name was discovered |
| `filePath` | the absolute path of the definition file as discovered; `null` for `built-in` |
| `tools`, `disallowedTools` | the frontmatter entries as declared, specifiers verbatim; `null` when the key is absent or an empty string (inherits all), `[]` for an explicit empty list. Not the set a child would get after aliasing or dropping unresolved names |
| `model` | the frontmatter `model:` as Pi's ordered list, not resolved against the catalog; `null` when it declares nothing (absent or empty) |
| `scope` | `requested` (the `agentScope` argument, or the host default when omitted), `effective` (after the trust gate) and `projectTrusted` |

`agent` is not part of `resolutionRef` or any revision, and the reference still does not pin
the agent. The same `built-in` value appears as `agentSource` in persisted subagent results.

`request.thinking` is one of `off | minimal | low | medium | high | xhigh | max`; `inherit` and
any other value are `invalid`. Pass it only for a level the user named, relayed verbatim, or a
level the caller's instructions (for example a skill's execution profile) pair with the model or
effort they select; the LLM never chooses a level itself. The host does not check where the level
came from. It is relayed through the explicit-model channel only: with no channel
configured the result is `blocked` ("Explicit model channel is not configured; a thinking
request is relayed only through it."). It combines with either request form:

| request | binding thinking |
|---|---|
| `{ model }` | host-inherited, the parent's level (unchanged) |
| `{ model, thinking }` | fixed at `thinking` |
| `{ effort }` | the effort candidate's configured thinking (unchanged) |
| `{ effort, thinking }` | fixed at `thinking`, replacing each candidate's configured value; a candidate whose model does not support the level is skipped, and the result is `unavailable` when none remains |

A level the model does not support is `unavailable`; it is never clamped to another level.
The LLM-facing `subagent` tool has no `thinking` argument: the level reaches a child only
through the resolved reference.

A resolved binding contains provider/model, granularity (`provider-model` or `harness-ref`),
and fixed or host-inherited thinking. A virtual model is a harness reference, not a promise
of its eventual physical target or routed thinking. Both will be recorded at dispatch.
Provider/model identity is the host registry identity, not remote-server execution attestation.

### Pin and collect evidence

Pass the returned `resolutionRef` as `subagent.expectedResolution` (single),
`tasks[].expectedResolution`, or `chain[].expectedResolution`. Omit `model`/`effort` to use
exactly the approved binding. If supplied, selection arguments must produce the approved
binding under the settings in force; passing both `model` and `effort` is always `stale`.
A selection carries no thinking level, so a reference resolved with `request.thinking` cannot be
reproduced by a selection and is `stale` when `model` or `effort` accompanies it: pass such a
reference alone.
The reference is an opaque value: pass the output of resolve back unchanged, and do not
construct or edit one. Its format is not part of the contract. It stays valid across reloads,
restarts and sessions, and it does not pin the agent. Launch checks the approved
provider/model and thinking level against the host catalog and settings in force.

A native route that became `unavailable` yields `blocked`. A reference yields `stale` when
it is not in a format the host accepts, the approved model is no longer available in the host
catalog, its granularity changed between a harness reference and a physical model, the model
no longer supports the approved thinking level, the settings in force no longer permit the
binding, or selection arguments differ from the approved request. Where the explicit-model
channel is configured, a fixed binding stays permitted while the model is available, supports
its level, and either the channel covers the model (every available model for `"registry"`, the
listed ones for a list) or an effort candidate resolves to it, whatever thinking value that
candidate configures. Changing the `*Thinking` settings therefore does not make such a
reference `stale`, and neither does dropping a candidate while the channel still covers the
model. It becomes `stale` when the channel is removed (unless an effort candidate names the
same model and level), or when neither the channel nor any effort candidate covers the model
any more: removing it from a list channel, or dropping the only candidate that resolved to a
model outside the list. Without the channel, a fixed binding is
permitted only while an effort candidate names the same model and level. A binding that inherits the
parent's thinking level is also `stale` if the parent's level changes before the child's first
model request. An approved agent removed before launch is also `stale`, not `ready`.
Checks occur before child-session creation, after asynchronous preparation, at the guarded
stream entry after model-selection hooks, and around the awaited native payload hook.
A physical binding must
still match dispatched provider/model and thinking. A harness reference pins the selected
virtual identity/initial thinking, while allowing its own routing. No alias/prefix is
re-resolved at launch, and failure never cascades to an agent or parent default. Launch
snapshots arguments before asynchronous work, validates the actual execution agent snapshot,
and compares the child's model with the parent registry's current one on the fields that decide
where and how it is reached: provider, ID, API, base URL, headers, compat, type, reasoning, the
thinking-level map, and any field missing from its classification table. The name, price, context window,
output limit, input types and limits, prompt-cache and sampling defaults are not compared, so
their changes during the run do not stop the child. It also compares the approved provider's
registration in the child runtime with the root host's current one (for nested children too):
the registration kind, a provider object by identity, and for a config registration the set of
function paths, each function by identity or by identical source text that is not native code,
the settings other than credentials and the provider name, and the approved model's entry
restricted to the compared fields. A difference is `stale`
("The child runtime's provider registration differs from the host's for the approved
provider."); a runtime that cannot read provider registrations back is `blocked` ("This runtime
cannot compare provider registrations for the approved model."). Functions are compared by source
text, not by the bindings they close over, and cache-warming requests do not pass the guarded
stream entry; like the payload guard below, this is not a boundary against arbitrary trusted
code in the same process.
When an original
SDK assistant tool-call record is available, changing/removing its resolution references
before entry rejects the entire invocation as `details.rejection` with `stale` and
`never_started`. Direct SDK/command callers without such a record are bound to their entry
argument snapshot; this is not protection against arbitrary trusted code rewriting history.
Hosts using the contract reject an unreadable original-call record as `blocked`; legacy
embedders without the contract do not add this history lookup.

Pinned calls run the existing SDK `onPayload` / `before_provider_request` hook, then refuse
changed input or replacement payloads as `stale` before the provider sends the request.
This intentionally rejects metadata and other non-model transformations too. Native provider
encoding (for example a deployment name instead of the catalog ID) is preserved rather than
guessed from generic JSON fields. Supported snapshots contain data records, arrays, scalar
values and owned `Uint8Array`/`Buffer` bytes; `AbortSignal` remains a live control handle with
identity preserved. Unsupported shapes (including accessors, functions, class instances,
proxies and cycles) are `blocked`, never silently dropped or normalized. The accepted payload
is an owned copy, so references retained by the hook cannot later change its data. The guard
is sealed when the pinned child finishes. Unpinned hooks retain their previous behavior.
This is an extension-level guard for providers honoring the before-send payload callback,
not a universal transport boundary over arbitrary trusted provider/extension code.

Every final result has `structuredContent` matching `details`, including invocation
`callId`. Each child row has `delegation`: call/reference IDs, approval, actual selection
arguments, dispatched and assistant-message-reported provider/model/thinking, and state.
`reported.model` uses the SDK's `responseModel` when present, otherwise the message's model;
`modelSource` distinguishes `provider-response`, nominal `message-model`, and `unknown`.
`requestedModel` preserves the nominal message model and optional `responseModel` preserves
the upstream model report. `thinking` remains the harness-requested level, labeled by
`thinkingSource`; optional `providerThinkingLevel` separately retains native effort without
assuming its labels equal Pi's levels. Undisclosed report fields are `unknown` or absent,
not remote execution attestation. A reported mismatch fails the call
and seals further child model requests, including follow-ups queued by end-of-run handlers.
Update callbacks receive copies of delegation evidence and cannot mutate the private approval.
Contract-triggered stop requests use `cause=delegation`; an unconfirmed prompt or descendant
retains `stop_unconfirmed` and its run identity even when delegation itself failed.
Published tighter timeout/task/concurrency limits are enforced for pinned calls, including
a host default timeout when the caller omits one. Unsupported constraint values block before
child preparation instead of silently using wider defaults. The pi CLI entry publishes
`pi.childSession.timeoutSeconds` (the `timeoutSeconds` of the shared child-session config,
default 3300) as both `defaultTimeoutSeconds` and `maxTimeoutSeconds`.

`startState` distinguishes `never_started`, `session_created`, `prompt_entered`, and
`model_requested`. The last means the guarded SDK stream function was invoked, not proof
that transport or a remote server accepted the request. If the approved binding stops being
available or permitted during session construction, a session may exist without a prompt/model request; the evidence reports that
rather than claiming no session ever existed. Setup extension side effects are not undone.

Pinned calls prepend `[subagent] evidence=<JSON array>` to model-facing content. The array
contains the same per-child delegation evidence as `details.results[].delegation`.
Legacy `[subagent] outcome=... run=...` lines remain conditional; `run` is the child session
ID, not the call ID. Unpinned successful text is unchanged. Schema rejection before tool
execution still uses pi's generic error and cannot carry this tool's evidence.

### Headless availability

Plain pi does not ship a built-in `subagent` tool; `pi -p` can have one when this extension
is loaded. Its presence therefore depends on the running extension/tool loadout, not print
mode alone. The loaded extension's observation tool publishes that distinction without
probing with an agent. A plain CLI without the extension has no v2 observation tool, and
thus no native route to publish.
Host-managed children additionally receive a capability statement in their system prompt:
whether a nested native tool is present. A child's native route is `unavailable` with the
parent's reason when the parent's is, and otherwise follows the nested tool. A child
observation tool is registered subject to the existing agent tool allowlist; `tools: []`
does not acquire an extra tool. Capability information is not a permission grant.

## Design Decisions

### agentScope defaults to "user"

The tool defaults to `agentScope: "user"` (only `~/.pi/agent/agents/`).
Project-local agents (`.pi/agents/`) are repo-controlled prompts that can instruct the model
to read files, run bash commands, etc. Defaulting to "user" prevents accidental execution
of untrusted prompts from cloned repositories when the LLM autonomously invokes the tool.

To include project-local agents, pass `agentScope: "both"` or `"project"`.
Only do this for repositories you trust.

Resolution order for the effective scope is `params.agentScope ?? opts.agentScope ?? "user"`:
the model's own argument wins, then a host-injected default (`SubagentOptions.agentScope`,
e.g. an embedder that wants `"both"` for every child session), then `"user"`. The
`SubagentParams` schema default itself stays `"user"` — hosts that don't set
`SubagentOptions.agentScope` see unchanged behavior.

**Command vs tool call**: The `/subagent` command (user-initiated) uses `"both"` by default
because the user explicitly chooses to invoke it. The tool call (LLM-initiated) keeps
`"user"` as the conservative default to guard against autonomous misuse.

### Project-trust gate on agentScope (breaking, intentional)

Any effective scope of `"project"` or `"both"` — from the model's own argument, from
`SubagentOptions.agentScope`, or from the `/subagent` command's fixed `"both"` — is
downgraded to `"user"` when the current workspace is not trusted (`ctx.isProjectTrusted()`
is `false`), with a fail-visible warning (`[subagent] warning: agentScope '<scope>'
requested but the project is not trusted — downgraded to 'user' ...`) prefixed to the
tool/command result. Agent def bodies become the child session's system prompt, so an
untrusted `.pi/agents/` must never be reachable regardless of which caller asked for it.

This is an intentional behavior change: **in an untrusted directory, `/subagent` can no
longer see project-local agents**, even though it is user-initiated and previously used
`"both"` unconditionally (see "Command vs tool call" above — that default is now a ceiling,
not a guarantee).

### Tool description catalog follows `SubagentOptions.agentScope`, not fixed to "user"

The LLM-facing tool `description` lists the available agents (`## Available agents`) so
the model knows what it can invoke without a param. Previously this catalog snapshot was
built once at factory time from `discoverAgents(process.cwd(), "user")` — always `"user"`
scope, regardless of `SubagentOptions.agentScope` — so a host injecting `agentScope: "both"`
(e.g. pi-studio) never told the model that project-local agents (`.pi/agents/`) existed;
only naming one directly (`/subagent agent:<name>`) would resolve it.

The catalog now tracks the same `opts.agentScope` the host configures, subject to the same
trust gate as execute() (`resolveEffectiveAgentScope`): a host default of `"project"`/`"both"`
in an untrusted workspace still renders `"user"`-only, with a status line appended
(`Note: project-local agents (.pi/agents) are excluded from this catalog because the
workspace is not trusted.`).

This requires the host to rebuild and re-register the tool with a live `cwd`/trust
environment (a `CatalogEnv`), since neither is known at factory time. The CLI extension
(`src/index.ts`) does this on `session_start` (startup/reload — trust itself only
transitions on restart or session switch, and both fire `session_start`; a plain
`/reload` keeps the current trust but does pick up added/removed agent files),
re-registering only when the rendered description text or the parameters changed. The rebuild is
wrapped in try/catch with a console fallback (authoring-guide rule for captured `pi`
inside handlers): on a stale runtime the previous catalog simply stays.
Passing no `CatalogEnv` builds the catalog from `process.cwd()` treated as untrusted, so a
`"project"`/`"both"` scope renders `"user"`-only with the status line appended.

The catalog is sorted by agent name and capped at 50 entries; past that it stops listing
agents and appends `(50 of N agents shown — catalog capped at 50)` instead. Since the
catalog snapshot is pinned for the whole session, an agent past the cap is undiscoverable
by name in the tool description for that entire session — 50 is a generous, unmeasured
ceiling, not a value derived from a sampled corpus of real `~/.pi/agent/agents`
directories. An agent past the cap can still be invoked if named directly.

### CLI configuration

The default entry (the pi CLI) reads its settings from `config.json` files, each a flat
JSON object, in two layers:

| Layer | Path | Read |
|---|---|---|
| global | `<agentDir>/extensions/<name>/config.json` (`~/.pi/agent/...` by default) | always |
| workspace | `<cwd>/.pi/extensions/<name>/config.json` | only when pi trusts the project (`ctx.isProjectTrusted()`) |

`<name>` is `subagent` for the keys of this tool and `child-session` for the keys it
shares with skill-fork (`@gigamori/pi-skill-fork` reads the same `child-session` files).
`.pi` is pi's project config directory name.

`subagent/config.json`:

| Key | Value | Default | Workspace may set |
|---|---|---|---|
| `agentScope` | `"user"`, `"project"` or `"both"` | unset (the tool's own default, `"user"`) | yes |
| `contextMode` | `"none"`, `"inherit"` or `"handoff"` | `"none"` | yes |
| `explicitModels` | `"registry"` or a non-empty array of `{ "model": "<id>", "provider": "<provider>" }` | off | no |
| `nested` | boolean | `false` | no |
| `depthLimit` | integer >= 0; the session that loaded this entry is depth 0 | `2` | no |

`child-session/config.json`:

| Key | Value | Default | Workspace may set |
|---|---|---|---|
| `profiles` | execution profiles (below) | none: call-level effort is unavailable | yes |
| `timeoutSeconds` | seconds, a number > 0 and at most 2147483 | 3300 | yes |
| `stopGraceSeconds` | seconds, a number > 0 and at most 2147483 | 30 | yes |

- Precedence. The global file < the workspace file, key by key. No environment variable
  sets these keys. A key the workspace may not set (the explicit model channel names the
  models a child may run; `nested` and `depthLimit` let a child start further children) is
  ignored in the workspace file, with a warning; put it in the global file. A trusted
  workspace can still choose the models of efforts through `profiles` and the deadline
  through `timeoutSeconds`.
- Errors. A missing file is skipped silently. An invalid value is warned about and the
  value of the layer below stays. A file that cannot be read, is not valid JSON, or whose
  top level is not an object is warned about and skipped as a whole. Keys a file does not
  define are ignored. Warnings go to stderr with a `[subagent]` prefix, at each
  `session_start`.
- Old location. `agentScope` and `explicitModels` in `child-session/config.json` are not
  read, and no warning names them. Move them to `subagent/config.json`.
- When it applies. The global files are read when the extension loads; both layers are
  read again at every `session_start` and held until the next one. A change to a file
  takes effect at the next `/reload` or `/new`, not in the running session. A run started
  before keeps its own deadline and stop grace. The tool is registered again only when its
  description or parameters change; `contextMode`, `nested`, `depthLimit` and the
  candidates of a profile apply to the next call either way.
- pi-studio does not read these files. It passes the values of its VS Code settings
  (`pi.subagent.*`, `pi.childSession.*`) as `SubagentOptions`.

`timeoutSeconds` (`pi.childSession.timeoutSeconds`) is the deadline of one delegation and
its upper bound: a call that gives no `timeout` runs under it, and a longer `timeout` is
rejected.

`<agentDir>/extensions/subagent/config.json`:

```json
{
  "agentScope": "both",
  "explicitModels": "registry"
}
```

`<agentDir>/extensions/child-session/config.json`:

```json
{
  "stopGraceSeconds": 30,
  "timeoutSeconds": 3300,
  "profiles": {
    "basic": {
      "candidates": [
        { "model": "<fast-model>", "thinking": "low" }
      ]
    },
    "pro": {
      "candidates": [
        {
          "provider": "<provider>",
          "model": "<standard-model>",
          "thinking": "medium"
        }
      ]
    },
    "ultra": {
      "candidates": [
        { "model": "<deep-model>", "thinking": "high" },
        { "model": "<fallback-model>", "thinking": "medium" }
      ]
    }
  }
}
```

`agentScope` accepts `"user"` (default), `"project"`, or `"both"`; Project Trust still
reduces project scope to `"user"` in untrusted workspaces. Each profile is an ordered
list of atomic model and thinking candidates. A candidate with `provider` resolves only
within that provider. The first candidate whose model resolves and supports its required
thinking level is used; an explicit effort fails rather than falling back to an agent or
parent model. Omit `profiles` to keep call-level effort selection unavailable.

Invalid profiles produce a warning and leave the profiles of the layer below; with none,
call-level effort selection stays unavailable. The existing agent-frontmatter and
parent-model resolution remains available.

`explicitModels` configures the explicit per-call `model` channel (next section):
`"registry"` or a non-empty array of `{ "model": "<id>", "provider": "<provider>" }`
objects. Omit the field to keep the channel off. Recommended values: on a single-machine
setup use `"registry"` — the agent directory is per-user, so the palette is exactly the
models you yourself can run; on a shared machine list the allowed models explicitly. Only
the global file sets it, so a cloned checkout cannot alter it.

### contextMode defaults to "none"

Fresh context is the default. Each subagent starts with only its system prompt and
the task, ensuring predictable behavior and avoiding context window pollution. The CLI
entry takes the default for calls that omit `contextMode` from the `contextMode` key of
`subagent/config.json` (see "CLI configuration").

- `inherit`: Copies parent conversation messages once into the child SessionManager
  and refreshes its canonical context before the separate child task. Parent system
  metadata and tool authority are excluded; the child's role and clamped tool set
  remain authoritative. Conversation chronology, not the raw position of system
  metadata, defines history order. The corrected command/tool regression and
  offline Anthropic request-shape checks pass for persisted and in-memory parents.
  An independently owned, physically copied dependency graph now passes its
  baseline and detects runtime history-omission, child-role and tool-authority
  ablations through canonical and offline native request assertions. Related
  suite/build/type gates pass. Parent patch review and separate full-extension
  acceptance remain pending; a completed child outcome alone is not evidence
  of successful inheritance.
- `handoff`: Inject specific text between system prompt and task. Designed for
  LLM-mediated use where template slots are expanded before passing.

### nested defaults to false

Recursive subagent spawning is disabled by default to prevent runaway resource
consumption. Enable with `nested: true` and control depth with `depthLimit` (default: 2).
The host sets the ceiling: a call can lower it but not raise it. The CLI entry takes it
from the `nested` and `depthLimit` keys of the global `subagent/config.json` (see "CLI
configuration").

### Frontmatter `tools:` / `disallowedTools:` (permission clamp, extension tools included)

The active tool set of a child session is

```
resolved = (tools ?? every tool in the child registry) − disallowedTools
```

- `tools:` **absent** (or YAML null) — the child inherits EVERY tool in its
  registry that it can call: all built-ins (`read`/`bash`/`powershell`/`edit`/`write`/`grep`/`find`/`ls`) plus
  every tool registered by the extensions loaded into the child. A tool registered with
  `codemode`, `deferred` or `hidden` exposure is not inherited (a `codemode` or `deferred` tool is
  callable only through codemode or `tool_search`, which a child does not have; a `hidden` tool is
  not callable at all), and the same inherited base applies when only `disallowedTools:` is declared.
  A name listed in an explicit `tools:` allowlist is honored whatever its exposure.
- `tools:` **explicit list** — a permission ALLOWLIST over the whole child
  registry, extension-registered tools included. Built-in aliases are normalized
  first (`readfile` → `read`, `glob` → `find`, …); remaining names are matched
  against the child registry — this is how a custom name like `wiki_write`
  becomes usable from frontmatter.
- `tools: []` (explicit empty list) — the child gets NO tools.
- `disallowedTools:` — a denylist subtracted after the allowlist. An empty
  denylist is equivalent to no denylist. Case and built-in aliases normalize
  the same way `tools:` does (`Read` denies `read`), so a denylist copied from
  Claude Code takes effect.

Entries split on commas AND on whitespace outside parentheses, and built-in
names and their aliases are matched case-insensitively, so a list copied from a
Claude Code agent works as-is. Extension-registered names are matched against
the child registry as written (`wiki_write`, not `Wiki_Write`), and an alias
always wins — an extension tool literally named `glob` is not reachable from
frontmatter because `glob` resolves to the built-in `find`.

A Claude Code argument specifier resolves to its leading name: `Bash(git:*)`
grants `bash`. pi's tool layer is all-or-nothing per tool name, so the specifier
cannot be honoured and the grant is WIDER than written — a
`permission WIDENED: …` warning is emitted alongside the result. When a tool
genuinely must be restricted further, give the work to an agent that does not
receive that tool at all.

Names that resolve against neither the aliases nor the child registry are
surfaced as a warning in the subagent result text and in the persisted
`details.results[].warnings` (fail-visible: the agent simply lacks the tool).
`NotebookEdit` has no pi equivalent and is dropped this way rather than being
mapped onto another tool.

`WebSearch` / `WebFetch` are mapped, ignoring case and any specifier, to the tools
`claude_web_search` / `claude_web_fetch` of the `@gigamori/pi-claude-agent-sdk`
extension, and are then matched against the child registry like any other extension
tool name. The child registry has those tools only when that extension is loaded into
the child (see `extensions:` below). When it is not, the mapped name is dropped with
the warning above, for example `unresolved tool names: claude_web_search — ignored`;
the warning shows the mapped name, not the one written in the frontmatter. When the
extension is loaded but the child's model is not a `pi-claude-agent-sdk` model, or
`webTools` is `off`, the tools are taken out of the active set without a warning. A
specifier such as `WebFetch(domain:example.com)` is handled like any other: where the
child holds the tool, the whole tool is granted, with a `permission WIDENED: …` warning. See the package's
[Web tools](../claude-agent-sdk/README.md#web-tools) for what the tools do.

A specifier on a `disallowedTools:` entry is NOT resolved to its leading name,
though — narrowing `Bash(git:*)` to a denial would deny all of `bash`, denying
MORE than declared. Such an entry is dropped from the denylist and reported as
`denial NOT applied: …` (only when the bare tool is still active) instead of
silently doing nothing. The Web names follow the same rule: `disallowedTools: WebFetch`
denies `claude_web_fetch`, and `WebFetch(domain:example.com)` is reported as not applied.

### Frontmatter `extensions:` (loading extension tools into the child)

A built-in tool (read/bash/…) is always available to a child worker, but an
**extension-registered** tool (e.g. llm-wiki's `wiki_write`) is present in the child session
only if its providing extension is loaded there. What loads is decided by the agent def's
`extensions:` declaration against the **environment default set**, which depends on the host:

- **CLI**: the catalog is what the parent loads from settings — `packages` (global, and
  project only when the project is trusted) and top-level local extensions (`local:<name>`,
  or the package name when a package declares the entry in `pi.extensions`, as a
  directory such as `extensions/subagent/` does) — built by `buildCliChildExtensionCatalog` with `defaultAll: true`: an omitted
  `extensions:` gives the child all of them, so a child can use, for example, a virtual
  model that one of the parent's packages registers. `@gigamori/pi-subagent` (itself),
  `@gigamori/pi-todolist`, `@gigamori/pi-btw` and `@gigamori/pi-claude-agent-sdk` are left
  out of that default set (`CLI_CHILD_DECLARED_ONLY_IDS`): a child loads them only when
  `extensions:` names them. A top-level copy of one of these packages is left out the same way.
  The list also names the removed `@gigamori/pi-mcp` package, so a copy installed earlier
  and still in settings is left out too.
  `@gigamori/pi-taskflow` reaches a child through its `dist/child.js` entry (the
  child-ledger instance) instead of the entry the parent loads; an install without that
  file leaves it declaration-only, and a child that declares it then gets the parent's entry.
  The Claude provider still reaches a child through the provider sync. pi's built-in MCP
  extension is not loaded into a child, so a CLI child has no MCP tools
  (`mcp__<server>__<tool>`), even when its parent has them. `-e` extensions are not in
  settings and are not inherited; a parent started with `-ne` still hands its children the
  settings set.
- **Embedder (e.g. pi-studio)**: the host injects its own catalog and default set via
  `SubagentOptions.childExtensions` (`{ entries, defaultAll }`) or
  `childExtensionsProvider`, which is called at each invocation (`childExtensions` wins
  when both are given). pi-studio passes its child-safe extension set through the provider,
  so an open session's next child sees the set a later `/reload` resolved, with
  `defaultAll: true` (parity): an omitted `extensions:` gives the child the same
  extensions the host session has enabled (plus, if the embedder adds them, the extensions
  that session loads from settings `packages` and top-level local extensions —
  `buildInheritedExtensionEntries` in `@gigamori/pi-child-session-core` builds those
  entries; a top-level extension is keyed by its package name when a package declares it in
  `pi.extensions`, else `local:<name>`), and an explicit `extensions:` NARROWS that
  set (it never adds beyond it) — except for any catalog entry the embedder flags as
  **host-mandated** (below).
- `extensions: []` (explicit empty list) loads nothing from the declarable catalog in
  either environment, EXCEPT host-mandated entries. pi-studio flags its safety-mechanism
  extensions (workspace sandbox, permission gate, protected paths) this way, so a
  declared `extensions:` subset or an explicit `[]` can narrow everything else but
  cannot drop them — a child cannot be made fully hermetic there. CLI has no
  host-mandated entries today, so its behavior is unchanged by this.
- **Web tools exception**: when `tools:` names Claude Code's `WebSearch` or `WebFetch` (any
  case, specifier ignored) and `webTools` is `auto` or `confirm`, the declaration gets
  `@gigamori/pi-claude-agent-sdk` added, so the child loads the extension that registers
  `claude_web_search` / `claude_web_fetch`. `webTools` is read with the child's working
  directory and that project's trust, from `settings.json`, or through the embedder's
  `childExtensions.readWebToolsMode(cwd, projectTrusted)` when it supplies one (pi-studio
  passes its VS Code setting there). A concrete list or `[]` gets the id appended once; in
  the CLI, where the SDK is declaration-only, an omitted `extensions:` becomes the default set
  plus that id; where the embedder's catalog has no declaration-only SDK (pi-studio) an
  omitted `extensions:` is left as it is. Nothing is added
  when the id is already declared, when `webTools` is `off`, when `tools:` lists only
  `claude_web_*` names directly, or when the Web names appear only in `disallowedTools:`;
  in the last two cases declare the SDK in `extensions:` yourself. Nested children follow the
  same rule.
- Declared ids match catalog entries by **npm package.json `name`** (exact). An id not in the
  catalog is surfaced as a warning in the subagent result text and in
  `details.results[].warnings` ("not available in this environment — ignored"), never a
  silent drop. The subagent's own package id (`@gigamori/pi-subagent`) is always
  self-excluded (anti-recursion).
- YAML note: a scoped id starting with `@` MUST be quoted in frontmatter
  (`extensions: "@scope/pkg"`); an unquoted `@…` is a reserved-character parse error that
  fails the whole agent def.

Example — an agent that must use llm-wiki's `wiki_write`:

```
tools: read,wiki_write
extensions: "@gigamori/pi-llm-wiki"
```

The declared extension loads in the child and registers `wiki_write`; the `tools:` allowlist
(above) then admits it into the active set. A declared extension's event handlers load
along with its tools (tool behavior may depend on the extension's init handlers).

Web tools in a child (what they do is in the package's
[Web tools](../claude-agent-sdk/README.md#web-tools)):

- In the CLI the SDK must come from settings `packages`. An SDK loaded with `-e` is not in
  the catalog, so the added id is reported as `declared extension
  '@gigamori/pi-claude-agent-sdk' is not available in this environment — ignored`, and the
  Web names are dropped as unresolved.
- The child runs the tools itself; the parent does not run them for it.
- The child's model must be a `pi-claude-agent-sdk` model, otherwise the tools are taken out
  of its active set without a warning. A bare alias in `model:` such as `sonnet` can resolve
  to pi's built-in `anthropic` provider instead, with the same result.
- A child has no UI, so with `webTools: "confirm"` every fetch is refused; searches still run.
- When the child ends, whatever the outcome (`stop_unconfirmed` included), a Web query it
  still has running is aborted.
- `extensions: []` together with a Web name (and `webTools` not `off`) becomes `[<SDK id>]`,
  so the `'extensions: []' cannot opt out of host-mandated extensions` warning, which is
  printed only for an empty declaration, is not printed; the host-mandated entries still
  load. This matters only to an embedder that has host-mandated entries (pi-studio today).
  There the SDK id is not in the child catalog, so the `not available` warning above appears.
- The SDK extension also registers its provider in the child; the host's provider sync
  re-registers that id with the host's config on top but keeps the function fields the
  child's registration already has (such as `streamSimple`), so one registration remains
  and it streams through the child's own SDK instance.

### Call-level `effort` profiles

The LLM-facing tool may expose `effort: "basic" | "pro" | "ultra"` only for the profile
keys configured by the host. The LLM selects task difficulty, not a model or a thinking
level:

- `basic` — mechanical extraction, formatting, or simple transformation
- `pro` — normal analysis, implementation, or writing; the choice when uncertain
- `ultra` — design, diagnosis, critical review, or replanning

Every candidate combines its model reference and thinking policy. `thinking: "inherit"`
uses the parent session thinking level and skips the candidate if it is unavailable or the
model does not support it. Other policies use Pi's `off`, `minimal`, `low`, `medium`,
`high`, `xhigh`, or `max` levels. Profile candidates resolve only after the child services
and child model registry are built, so child-only providers remain selectable. Nested
subagents receive the same profile snapshot.

For single mode, pass `effort` at the top level. For parallel mode, pass it on each
`tasks[]` item; for chain mode, pass it on each `chain[]` item. A top-level `effort` with
parallel or chain mode is an invocation error, not a default for every child. Every started
child result records explicit `requestedEffort`, including unknown-agent and rejected-cwd
failures.

When `effort` is omitted, agent frontmatter is tried first, then the parent model. If both
are absent, Pi chooses the child session default model; the result records that source as
`child-default`.

### Explicit per-call `model` channel

The host can open a channel for the LLM to name an explicit model for a child. When no
channel is configured, the `model` argument is absent from the tool schema entirely, and a
`model` that still arrives (argument validation ignores unknown properties) is rejected
fail-closed (`exitCode 1`, "Explicit model channel is not configured.") instead of silently
cascading to the agent-frontmatter or parent model.

Two host routes configure the same `SubagentOptions.explicitModels` gate:

- **CLI**: the `explicitModels` key of `<agentDir>/extensions/subagent/config.json`
  (above; the workspace file cannot set it). Apply with `/reload` or `/new`.
- **pi-studio**: the `pi.subagent.explicitModels` setting (machine scope). Apply with
  **Pi: Reload Extensions & Settings** (`/reload`).

The value is `"registry"` — every runnable model of the child's registry at call time — or
a non-empty array of `{ "model": "<id>", "provider": "<provider>" }` entries (`provider`
optional). For unpinned calls the entries retain historical model-spec resolution, including
alias/prefix expansion; they are not an exact-identity authorization boundary. Use the v2
contract above when literal authorization is required. List entries that cannot resolve against
the child registry, or whose API provider is not runnable in the environment, are warned and
dropped. A model is runnable when the child's model runtime knows its provider and can
stream the model's `api`: through the provider's own `streamSimple` or Provider object, or
through an API provider registered in pi-ai. A virtual model the child's runtime has
registered is runnable too: every request through it is routed to a physical model first
(the route target cannot be checked ahead of time). The once-per-session `may yield no output`
warning for the model a child resolves, by any route, uses the same check. Single-machine setups
typically want `"registry"`; shared machines should list the allowed models explicitly.

The LLM-facing contract keeps the effort section's "do not invent a model ID" rule: pass
`model` only when the user explicitly named a model, relayed verbatim — the exact model id
(ids may contain slashes) or `provider/id`. Matching is case-sensitive and generation
aliases (`sonnet`, `opus`, `haiku`) are NOT applied. Resolution ladder: exact id first,
then exact `provider/id`, then prefix candidates — composite `provider/id` prefix matches
first, falling back to bare id prefix matches when that set is empty; a multi-candidate
set resolves only
within one provider and only when every candidate differs from the common prefix by a
version-like remainder (dated snapshots, `[1m]`-style variants — the same latest-version
rule as frontmatter `model:`), and is ambiguous otherwise.

A failed resolution is an error, never a fallback: an unknown id returns an error listing
the available models (`provider/id`, capped at 20 entries with the remainder reported as a
count) and an ambiguous id returns the full candidate list, so the parent LLM can
self-correct. Like `effort`, `model` is passed at the top level in single mode and on each
`tasks[]` / `chain[]` item in parallel/chain mode; `effort` and `model` are mutually
exclusive at both levels. Every started child records `modelSource: "explicit"` and the
verbatim input as `requestedModel`, and inherits the host session's thinking level (same
rule as a declared model). Nested subagents receive the same explicit model channel.

The same channel also gates `request.thinking` in `delegation_contract` `resolve` (see
"Resolve without launching"); it adds no `thinking` argument to the `subagent` tool, and no
separate setting enables it. Opening the channel therefore lets a thinking request override
the `*Thinking` effort settings for the models the channel covers.

The `/subagent` command accepts `model:<id>`; with the channel off it reports
"Explicit model channel is not configured." instead of starting a child.

### Frontmatter `model:` (ordered fallback list)

An agent def's `model:` is an ORDERED FALLBACK LIST — a YAML array or a comma-separated
string — not a single id. Each candidate is tried in order (alias expansion → exact id →
latest prefix match, ignoring bracketed variant suffixes like `[1m]` for version comparison,
base id wins on a tie); the first one that resolves against the child's model registry wins.
A bare string with no comma is a one-element list, so a single id/alias works exactly as
before.

```yaml
model: [claude-opus-4-8, opus, gemini-3-flash-preview]
# equivalent:
model: "claude-opus-4-8, opus, gemini-3-flash-preview"
```

`model:` **absent** or an explicit **empty list** (`model: []`) both mean unspecified: the
child falls through to the host session model (`ctx.model`), then Pi's child-session default
when no host model exists. This differs from the `tools:`/`extensions:` empty-list semantics
(decision 17, "load nothing") — a model is not a permission set, so an empty list cannot mean
"no model."

If the agent def declares a non-empty list and every candidate fails to resolve, the child
falls back to `ctx.model` and a `declared model(s) '…' did not resolve — falling back to
'…'` warning is surfaced in the subagent result text and in `details.results[].warnings`
(fail-visible, same channel as the `tools:`/`extensions:` warnings above). When `ctx.model`
is absent, Pi resolves the child session default and the result records `child-default`.

**Virtual host models.** A child has its own `ModelRuntime`, which holds no virtual model
(`pi.registerVirtualModel()`) unless an extension the agent declares registers it; a request for
an unregistered virtual model fails. When the model a child would inherit from `ctx.model` is a
virtual model, the child runs on the physical model of the host session's latest successful
response instead (looked up in the host registry) and the result carries a `virtual model
'<provider>/<id>' cannot be routed in a child session — running on '<provider>/<id>', the
last physical model that answered` warning in the same channel as above. The child therefore
is not routed per request; it keeps that one model. With no successful response on the host
branch yet (or when the registry no longer lists the answering model), the virtual model is kept
and the existing unregistered-provider warning applies. A model the agent declares itself is not
affected: a declared `model:` that the child registry resolves is used as is, so an agent that
wants its own routing declares both the model and the extension that registers it.

### Child session lifecycle, lineage, and delivery

- **Persistence**: when the host session has a file, each child is persisted under
  `dirname(<host session file>)/subagents/` with `header.parentSession` pointing at the
  host file. That subdirectory is invisible to `/resume` enumeration. An in-memory host
  gets in-memory children. On Pi 1.0.2, writes begin when the canonical session
  contains its first user or assistant message; setup entries alone remain in
  memory. A child task can therefore leave a file even without an assistant reply.
  In `inherit` mode, appending parent conversation persists that history and flushes
  lineage before the child task starts, even if the task never runs or is stopped.
  In-memory parents and children remain in memory.
- **Lineage**: immediately after the child session is created (before it runs), a
  `session-lineage` custom entry is written INTO the child:
  `{ kind: "subagent", parentSessionId, parentSessionPath, parentLeafId, goal }`
  (`goal` = the task text, truncated to 200 chars). This is the durable record of the
  parent-child edge, independent of result delivery. The parent-side tool-result
  `details.results[].sessionLineage` (`{ kind, childSessionId, childSessionPath }`)
  is kept as a redundant, human-visible pointer.
- **Termination**: a finished child is torn down with abort + session-scoped resource
  cleanup — deliberately WITHOUT `session.dispose()`, which would permanently
  invalidate the extension runtime shared by the cached services generation (the cache
  key is `(cwd, systemPrompt, declared extensions)`).
- **Services lease**: each child holds its cached services bundle exclusively until it
  is terminated. A child that starts while another child on the same key is running
  gets a bundle of its own, so an extension's captured `pi` (e.g. `pi.sendMessage`)
  reaches the session that triggered it rather than a sibling. Children that run one
  after another still reuse one bundle. After `stop_unconfirmed` the bundle stays held
  and the next child on that key builds a new one.
- **Services cache retirement**: a bundle that leaves the cache (replaced while held, deleted,
  or cleared at `session_start`) has its model runtime disposed once no child holds it, so no
  new OAuth refresh starts on it. On `session_shutdown` the cache is closed and every bundle is
  retired the same way; when the reason is `quit`, the handler also waits for credential writes
  still in progress: the wait starts in parallel with stopping the running children, and lasts at
  most 2 seconds after the stop has finished. The
  bundle of a `stop_unconfirmed` child is not disposed.
- **Usage**: once a child ends, whatever its outcome, what it consumed is recorded in
  the parent session as usage entries (`pi.appendUsage`): one per provider/model, with
  `kind: "subagent"` and the agent name as `note`. The parent's session totals and
  footer then include it. Each parallel task and chain step records its own. A host
  enables this with `SubagentOptions.usageSink`; the CLI entry wires it to
  `pi.appendUsage`. A foreground run records inside the tool call. A run started with
  `operation: "start"` records only while its result could still be delivered, so a
  host without `resultDelivery` records no usage of started runs, and nothing is
  recorded after the parent session ended or was replaced. A nested tool records into
  its own child's session, so the outer child's records include it. A throwing sink
  (for example a `pi` left behind by a session replacement) is logged with a warning
  and does not change the run's result.
- **`/subagent` command delivery**: the command result is sent as a
  `subagent-command-result` custom message; if that channel throws (stale extension
  runtime after a session replacement), delivery degrades fail-visibly to
  `ctx.ui.notify` and finally to the console, and the full result remains recoverable
  from the persisted child session file.

### Common execution context

The factory preserves its concrete `execute(..., ctx: ExtensionContext)` signature and
validates the returned object with `satisfies ToolDefinition`. `/subagent` can therefore
call the same execution body with an `ExtensionCommandContext`, without adding the
tool-only `tools` or `executeTool` members. Registered calls still use pi's real tool
wrapper and receive the real tool context. Child tools, provider selection, trust,
lineage and termination remain managed by the existing child-session path.

The controlled regression covers command dispatch and real registered-tool execution with
fresh (`none`) and inherited context, declared child tools, an inline extension,
model/thinking selection, partial updates and persisted/in-memory lineage. The two
selected regression files pass all four collected cases with no skips. On each captured
child request, the actual public Anthropic converter preserves inherited text, image
and tool-call/result chronology once before the separate task, and carries the child's
role and read-only tool authority without parent authority. Its `onPayload` sentinel
stops before transport, and the fail-closed fetch mock is not called. Public transcript
replay is separate, bounded helper-only evidence, not provider conversion.

The earlier control copy stopped before baseline when coding-agent resolved the wrong
`cross-spawn` version. A new independent graph preserves frozen package-local dependency
identities and ordinary file bytes without links or shared writable dependencies. Its
original-fixture baseline passes all four cases. Each single-mechanism runtime ablation
(history seed omission, child role removal, or admitting `bash`) fails both selected
inherit cases in canonical and native-first assertion orders; the collected `none`
case is deliberately excluded by the selector. All original assertions are retained.
The junction-based instrument remains unrun.

The declared subagent suite passes 112 of 112 cases across 13 files; selected child
stop/cleanup checks pass 21 of 21 and the controlled Claude suite passes 48 of 48.
Child-before-subagent and role-before-btw builds, common-context noEmit and emitted
ExtensionContext declaration checks pass. Parent coherent patch review and separate
full-extension acceptance are still required. This remains offline Anthropic
default-collapse request-shape evidence, not live wire, authentication, installed-host
acceptance, mid-conversation-system-enabled branches or all-provider compatibility.

## Tool Parameters (LLM-facing)

The subagent tool is invoked by the LLM via tool calls. Parameters are **flat** (top-level),
not nested under a mode key.

### Modes (provide exactly one)

| Mode | Required parameters | Description |
|---|---|---|
| single | `agent`, `task` | Invoke one agent |
| parallel | `tasks` | Run multiple agents concurrently (max 8, 4 concurrent) |
| chain | `chain` | Run agents sequentially; `{previous}` in task splices prior output |

### Parameters

| Parameter | Type | Default | Description |
|---|---|---|---|
| `agent` | string | — | Agent name (single mode) |
| `task` | string | — | Task description (single mode) |
| `cwd` | string | workspace | Working directory (single mode) |
| `tasks` | array | — | `[{agent, task, cwd?, effort?, model?}, ...]` (parallel mode; item-level `timeout` is rejected) |
| `chain` | array | — | `[{agent, task, cwd?, effort?, model?}, ...]` (chain mode; item-level `timeout` is rejected) |
| `effort` | configured enum | — | Optional host-configured task difficulty for single mode; use item-level `effort` for parallel or chain |
| `model` | string | — | Explicit model id (or `provider/id`) relayed verbatim for single mode; use item-level `model` for parallel or chain; present only when the host configured the explicit model channel |
| `expectedResolution` | string | — | Approved v2 `resolutionRef`; single mode, or on each parallel/chain item |
| `timeout` | number (seconds) | delegation limit (3300) | Optional positive finite number at most the delegation limit (`pi.childSession.timeoutSeconds`); one deadline for the full call, including services construction, model resolution, parallel wait and all chain steps. No per-item deadlines |
| `operation` | `"run"` \| `"start"` \| `"wait"` \| `"status"` \| `"steer"` \| `"stop"` | `"start"` (`"run"` in a nested subagent) | `start` launches in the background and returns a `runId` at once; `run` blocks until the child ends; the others act on a started run (see "Background runs") |
| `runId` | string | — | Run id returned by `start`; required by `wait`, `status`, `steer` and `stop` |
| `waitSeconds` | number (seconds) | 600 | `wait` only: positive; capped at the longest wait (600) |
| `message` | string | standard wrap-up | `steer` only: the text delivered to the child |
| `agentScope` | `"user"` \| `"project"` \| `"both"` | `"user"` | Agent discovery scope |
| `contextMode` | `"none"` \| `"inherit"` \| `"handoff"` | `"none"` | Context injection mode |
| `handoff` | string | — | Text to inject (handoff mode only) |
| `nested` | boolean | `false` | Allow recursive subagent spawning |
| `depthLimit` | number | `2` | Max recursion depth |

### CC compatibility aliases

The `prepareArguments` shim normalizes Claude Code vocabulary:

- `subagent_type` → `agent`
- `prompt` → `task`
- Agent name matching: `/^[Gg]eneral-?[Pp]urpose$/` normalizes to `"general-purpose"`
- Agent omitted + task present → `agent = "general-purpose"`

## Deadline, stop confirmation and outcome

The deadline begins when the tool's `execute()` starts. An omitted `timeout` runs under the delegation limit (`pi.childSession.timeoutSeconds`, 3300 by default); a `timeout` above that limit is rejected with `outcome=error` before any child starts. Invalid values are fail-closed: no child starts. A top-level `timeout` that is zero, negative, non-numeric, non-finite, or above 2147483 (the tool schema's own bound) violates the tool schema, so pi's argument validation rejects it before `execute()` runs; the result is pi's generic validation error, without a `[subagent] outcome=` line. A `timeout` within the schema but above the delegation limit passes validation and is the one rejected with `outcome=error`, as described above. `tasks[].timeout` / `chain[].timeout` are not in the item schema, which pi ignores unknown properties against, so they reach `execute()` and are rejected there with `outcome=error`. The same runtime check rejects an invalid top-level `timeout` from a caller that bypasses schema validation. A parent cancellation (including Esc on the command path) uses the same stop/grace mechanism.

For unpinned calls, when a deadline is supplied, a stop is requested, a validation error occurs inside `execute()`, or descendants remain unconfirmed, the first line of the tool result is `[subagent] outcome=<value>` followed by space-separated keys when present: `cause`, `run`, `started`, `deadline`, `stop_requested`, `settled`, `returned`, `last_stop_reason`, `unconfirmed_descendants`, and `error`. Times are ISO 8601 UTC; `error` is last and consumes the remainder of its line. Outcomes are `completed`, `error`, `stopped`, `stop_unconfirmed`, `not_started`. The same data is recorded in `details.termination` and, for started children, in `details.results[].termination`. For parallel/chain the first line is the invocation aggregate, followed by `[subagent] task=<n> agent=<name> outcome=…` lines in task order. Priority is `stop_unconfirmed > stopped > error > completed`; `not_started` after a stop counts as `stopped` for aggregation. Scope warnings and any partial output follow these lines; partial text is headed `(partial output before stop)`. An unpinned normal success without a deadline, stop, or unconfirmed descendants keeps its old content, without a new prefix.

`stopped` means the child's initial prompt settled and its registered descendants settled within the stop grace; its agent loop and directly awaited tool executions have finished. It does not undo writes or external effects made before confirmation, guarantee termination of detached OS descendants or extension background work, or guarantee that providers and extensions cooperate. `stop_unconfirmed` means the prompt or a descendant could not be confirmed within grace; the original child may still be running. Late settlements are logged separately. Neither the deadline nor grace is a strict wall-clock upper bound on the entire call (event-loop delays and cleanup are possible).

On pi 1.0.2, stopping during `agent_end` prevents that run from starting queued continuation
or post-run automatic compaction. Output and history already produced remain available;
a follow-up queued after the stop is not consumed by that stopped run. This does not
promise that the queue is empty or determine what a later run will do. Compaction that
has already started is aborted separately, and the child still waits for real prompt
settlement within grace before reporting `stopped`. Pre-start and event seals remain in
place; an unconfirmed prompt or descendant remains `stop_unconfirmed`.

`stopGraceSeconds` belongs in the shared `child-session/config.json` above (default 30, positive finite seconds), applies to every stop, and is passed to nested subagent tools. The grace belongs to the run manager the tool was built with (from the `stopGraceSeconds` option or `childRuns`); a pinned call's published `stopGraceSeconds` is validated but does not change it, so a host that publishes a grace passes the same value as the option. On `stop_unconfirmed`, the subagent deletes the services-cache entry for the affected `(cwd, systemPrompt, declared extensions, project trust)` key; subsequent calls with that key rebuild the bundle. This is key-level, not child-level invalidation: other calls sharing that key are affected for future reuse; already-running siblings keep their previous runtime. No shared-runtime `dispose()` is called.

## Background runs

Every call runs as a run of the core's run manager (`@gigamori/pi-child-session-core`, `createChildRunManager`), so it has a deadline and can be stopped. A child that works over many turns must not block its parent, so a call without `operation` (or with `operation: "start"`) starts a run in the background and returns a `runId` at once; the parent then polls it. `operation: "run"` blocks until the child ends and is for a short child; a nested subagent has no `start` and runs with `run`, its default. The `/subagent` command passes `run`, since the user waits for it. How the parent starts, waits, polls, steers and stops a child is stated in the tool description, not in skills:

| `operation` | Parameters | Result |
|---|---|---|
| `start` (the default) | the mode parameters (`agent`+`task`, `tasks` or `chain`), optional `timeout` | A JSON line with `runId`, `state`, `deadlineAt`, `timeoutSeconds`, `pollSeconds`, `steerAfterSeconds`. Top-level session only; a nested subagent uses `run`. A call the tool would reject (for example no mode) is returned as that rejection and starts no child |
| `wait` | `runId`, optional `waitSeconds` (capped at 600) | Returns at once when the run has ended, otherwise after the wait with the run's status and `timedOut: true` |
| `status` | `runId` | The status without waiting |
| `steer` | `runId`, optional `message` | Delivers the message (default: record progress at the next stopping point, then answer with a summary). A running tool is not interrupted; the child reads the message when it returns. Also reaches a child that has no tool running, and every live child of a parallel run |
| `stop` | `runId` | Stops the run and reports `confirmed` (the run settled within the stop grace) |

The first line of the result of `wait`, `status` and `stop` is one JSON object; once the run has ended, a blank line follows with the control line (`[subagent] outcome=…`) and the child's final output. The status carries `state` (`running`, `stop_requested`, or the outcome), `elapsedSeconds`, `deadlineAt`, `lastEventAt` and `secondsSinceLastEvent`, `modelCalls`, `outputTokens` and `thinkingTokens` (thinking included; estimated from the stream until the provider reports usage), `tokensSinceToolActivity`, `activeTools`, `recentOutput`, `steer` (`due` is true once 900 seconds or fewer remain before the run's own deadline, which is 2400 seconds into a run with the default 3300-second deadline, and the run has not been steered; `afterSeconds` is that point for this run, or the manager's explicit `steerAfterSeconds` when one is set), `stop`, `delivery`, and `health`. For a run of several children (parallel tasks, chain steps) the counts behind `health` are kept per child: `tokensSinceToolActivity` is the largest of the live children's counts, so a sibling that runs a tool does not hide a child that keeps generating, and `activeTools` lists the tools of every live child. For a pinned call the `[subagent] evidence=` line heads the child's output, so `wait`, `stop` and the follow-up carry it as the blocking result does.

`health` applies the parent's decision criteria to the status: `stalled` is true for a live run with no running tool and no event for the poll interval (600 seconds by default; the longest wait), `runaway` is true for a live run that generated more than 50000 tokens since its last tool activity. Both thresholds are `SubagentOptions.health` (`stalledSeconds`, `runawayTokens`). The tool does not stop a run by itself; the parent decides.

The result of a started run that nobody is waiting for is delivered to the parent as a follow-up message (`customType: "subagent-result"`, `triggerTurn: true`) when the host gave the tool a `resultDelivery`; a host without one gets the result only from `wait`, `status` and `stop`, and the tool description and the `start` result say so. It is not delivered when a `wait` collects it, when the parent session ended or was replaced, or when the parent's shutdown stopped it; the run record keeps the result and `status` returns it. A started run is not stopped by the abort of the tool call that started it; the parent's `session_shutdown` stops every run it still has. Runs are listed per parent session: another session's `runId` is unknown.

A host builds the tool with `SubagentOptions.childRuns` (one manager shared with nested tools), or with `timeoutSeconds` and `stopGraceSeconds` from which the tool builds its own; `resultDelivery` names where results of started runs are delivered. The CLI entry wires all of these from the config files (see "CLI configuration"); its manager is made with `createSwitchableChildRunManager`, so a `session_start` that changes `timeoutSeconds` or `stopGraceSeconds` applies them to the runs started afterwards, while a run already running keeps its own and stays reachable through `wait`, `status`, `steer` and `stop` while it runs.

## `/subagent` Command (user-facing)

Directly invoke a subagent from the input editor, bypassing LLM mediation.
Always uses single mode. The command syntax cannot specify `timeout`; Esc requests cancellation (`cause=cancel`) and applies the stop grace.

### Syntax

```
/subagent [options --] <task>
```

- **Without `--`**: entire text is the task (agent=general-purpose, context=none)
- **With `--`**: text before separator = options, text after = task

### Options (before `--`)

| Option | Values | Default | Description |
|---|---|---|---|
| `agent:<name>` | any agent name | `general-purpose` | Agent to invoke |
| `context:<mode>` | `none`, `inherit` | `none` | Context mode (no handoff support) |
| `effort:<level>` | configured profile key | — | Host-configured execution effort |
| `model:<id>` | model id or `provider/id` | — | Explicit model for this invocation; rejected when the explicit model channel is not configured |

### Examples

```
/subagent investigate the auth bug
/subagent agent:investigator -- investigate the auth bug
/subagent context:inherit -- check the current state
/subagent agent:investigator context:inherit -- investigate the auth bug
/subagent agent:reviewer effort:ultra -- review the proposed architecture
/subagent agent:reviewer model:claude-opus-4-8 -- review the proposed architecture
```

Only the first `--` is treated as the separator. Subsequent `--` in the task text
are passed through verbatim (e.g., `agent:foo -- do X -- then Y` → task is `do X -- then Y`).

### Fixed values

| Parameter | Value | Rationale |
|---|---|---|
| cwd | workspace | User is in the workspace |
| agentScope | `"both"` | User-initiated action, but still downgraded to `"user"` in an untrusted workspace — see "Project-trust gate on agentScope" above |
| nested / depthLimit | from the host | Inherited from SubagentOptions (the CLI: `subagent/config.json`) |
| handoff | not supported | Handoff requires LLM-mediated template expansion |

## Dependencies

Standalone `typebox` is exact `1.3.27` as both peer and development dependency; the tool
schemas import `Type` from it directly.

The `@earendil-works/pi-*` peers stay at `^1.5.0`. Recording child usage needs
`pi.appendUsage`, added in pi 1.8.0: on an older pi the call fails, the CLI entry logs
`[subagent] child usage not recorded: …` once per record, and the run itself is
unaffected.
