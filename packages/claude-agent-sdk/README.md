# @gigamori/pi-claude-agent-sdk

Registers a custom **pi** provider that routes LLM calls through the **Claude Agent SDK**
(the `claude` binary, using Claude Code login or an API key) while driving Claude as a
**plain pi model — not as Claude Code**.

It drives Claude purely as a pi model: pi's own system prompt and tools are used, the SDK's
Claude Code behavior (built-in tools, presets, config loading) is turned off, and pi runs the
tools itself. In the model requests the `claude` binary is used only as a transport to Anthropic.

The one exception is the pair of optional pi tools `claude_web_search` and `claude_web_fetch`,
which are offered only while a model of this provider is selected. Their `execute` starts a
separate, throwaway `claude` query in which a single built-in WebSearch or WebFetch is enabled.
See [Web tools](#web-tools).

## How it works

- **System prompt**: the current prompt is replayed from canonical `TranscriptContext.messages`
  with `getCurrentSystemPrompt` (no `claude_code` preset), including section updates and null
  removals, but
  with its identity clause rewritten by `rewriteAgentIdentityToClaude` — the fixed
  "operating inside pi" phrasing in pi's default intro is replaced with "Claude" so the wire
  prompt does not contradict the SDK's unconditional `You are a Claude agent` header. So the
  prompt is neither sent verbatim nor does it tell the model it is running inside pi.
- **Tools**: `getCurrentTools(context.messages)` replays additions, removals and same-name
  redefinitions. Every currently active pi tool is exposed through one in-process MCP
  server named `cc`, using **pi's own schema** (converted from TypeBox/JSON Schema to the
  Zod raw shape the SDK requires). The model sees them as `mcp__cc__<toolName>`.
- **Built-in Claude Code tools are disabled** (`tools: []`) in the model requests of both request
  paths. The throwaway query of a Web tool call is the exception; see [Web tools](#web-tools).
- **pi executes tools**, not the SDK: pi's own agent loop runs the tool and re-invokes the
  provider with the result. How the SDK side is kept from running a tool differs between the two
  request paths; see [Permissions and tools](#permissions-and-tools). The Web tools are pi tools
  too, but their `execute` runs a built-in tool in a separate query.
- **Two request paths**: by default one `claude` process is kept per pi session and sent only what
  is new; see [Resident session](#resident-session). With `residentSession: "off"` every pi call
  starts a new `claude` process and sends the whole history flattened into one message.
- **Isolation**: `settingSources: []` and `--strict-mcp-config` by default, so no CLAUDE.md,
  `~/.claude` settings, project `.mcp.json`, or auto-loaded MCP servers leak in.
- **Thinking**: pi's thinking level is translated into the SDK's own thinking/effort options per
  model capability, and "no level requested" means thinking is explicitly disabled rather than
  left to the SDK default. See [Thinking levels](#thinking-levels) for the full mapping.

The only non-pi content the SDK adds to the wire system prompt is a fixed billing header and
a one-line `You are a Claude agent, built on Anthropic's Claude Agent SDK.` block, which the
SDK injects unconditionally and cannot be removed via options.

## Provider observers and cancellation

`onProviderStreamEvent` receives the parsed inner Anthropic event and model, not the SDK
wrapper or result message. It runs before usage/content/tool-call normalization and its
returned Promise is awaited on both flattened and resident requests. Observer throws and
rejections terminate the stream as errors.

An AbortSignal listener is attached before invoking the observer. A pre-aborted request
skips the query and observer. Abort while an observer is pending releases the adapter wait
without waiting for the callback or SDK interrupt response, closes the query once, and
emits one aborted terminal event. A resident request still issues interrupt before close,
but does not wait for its receipt while an observer is pending. Resident cleanup or shutdown
also releases an unsettled observer wait and its listener without requiring signal abort.
Ordinary resident teardown keeps the bounded interrupt/result wait. Late callback
resolution/rejection cannot normalize the event or save successful model specs; rejection
handlers remain attached. Close failures are reported as warnings, not treated as confirmed
process shutdown.

This does not stop independent callback work or synchronous CPU work. Without abort or
resident teardown, an unresolved callback has no provider timeout. SDK close invocation alone is not
proof that its child exited. `onPayload` and `onResponse` remain unsupported: the public
SDK query boundary does not provide the required HTTP request/response seam.

## Rate-limit diagnostics

The SDK reports the subscription's rate-limit state in `rate_limit_event` messages
(`SDKRateLimitEvent`: `status` `allowed` / `allowed_warning` / `rejected`, `resetsAt` in epoch
seconds, `rateLimitType`, and more). The provider keeps the latest one of each call. When the call
ends in a failed `result` (`subtype !== "success"` or `is_error`) and the latest info has
`status: "rejected"`, it appends one diagnostic to the failed `AssistantMessage`
(`diagnostics`, `appendAssistantMessageDiagnostic` from `@earendil-works/pi-ai`):

```ts
{
	type: "claude_rate_limit",
	timestamp: number,            // when the diagnostic was attached (epoch ms)
	details: {
		rateLimitInfo: JsonObject, // the SDK's rate_limit_info, a JSON copy with every field
		receivedAt: number,        // when the event was received (epoch ms)
	},
}
```

- Nothing else changes: `errorMessage` (`Subprocess failed: ...`), `stopReason`, the stream events
  and every successful message are the same as without the diagnostic, except after a binding
  retry (below). The diagnostic has no `error` field.
- Nothing is attached when the latest info is `allowed` or `allowed_warning`, when no
  `rate_limit_event` arrived, or when the call succeeds. A later event replaces an earlier one, so
  `rejected` then `allowed` attaches nothing.
- `rateLimitInfo` is copied as received, so fields the SDK's type does not declare (for example
  `unifiedWindows`) are kept. A consumer must check the type of each field it reads. An event whose
  `rate_limit_info` is not a plain object is ignored.
- Both request paths behave the same. On the [resident path](#resident-session), an event that
  arrives while no pi call is in progress is held by the session, becomes the starting value of the
  next call (an event inside that call replaces it) and is then dropped. It is not carried to the
  call after that. A session that is closed takes the held value with it.
- Binding retry (resident path): when the first try fails with a rejected binding before anything
  was streamed, the call is served a second time with the same output message. A diagnostic that
  the first try attached stays on it, so a retry that succeeds carries that diagnostic, and a retry
  that fails too carries two (a reader should take the last one). Read from the code; no test
  covers it.
- Seen through this provider, in pi-studio, for the 5-hour limit only: when a real 5-hour
  limit was hit, a `rejected` event with `rateLimitType: "five_hour"` arrived before the failed
  `result` and the diagnostic was attached. Its `resetsAt` matched the reset time in the error text.
  The session log does not show whether the call took the resident or the flattened path. Weekly
  and per-model limits have not been observed. Without the event nothing is attached.

The consumer that reads this diagnostic is the host's concern; this package only attaches it.

## Dependencies

| Dependency | Declaration |
| --- | --- |
| Claude Agent SDK | exact `0.3.358` |
| Direct Anthropic SDK | exact `0.129.0` |
| pi-ai / pi-coding-agent peers | `^1.5.0` |
| Standalone TypeBox peer / development | exact `1.3.27` / exact `1.3.27` |

These peer declarations do not establish compatibility with every future 1.x version or
installed-host/native/auth/wire acceptance.

## Setup

1) Install:

```
pi install npm:@gigamori/pi-claude-agent-sdk
```

2) Authenticate (choose one):

- **Claude Code login** (Pro/Max): `npx @anthropic-ai/claude-code` (ensure no API key env vars are set).
- **API key**: `export ANTHROPIC_API_KEY=sk-ant-...`

This extension does not read, store or send credentials itself. The `claude` binary it starts
authenticates on its own, so if you are already logged in with `claude`, that login is used as
is; there is nothing more to set up. pi's environment is passed to `claude` unchanged, so when
`ANTHROPIC_API_KEY` is set there, it reaches `claude` and requests are billed as API-key usage
instead of your subscription (see [Troubleshooting](#troubleshooting)). Unset it to use the
subscription login.

3) Reload pi: `/reload`

## Provider ID

`pi-claude-agent-sdk` — e.g. `/model pi-claude-agent-sdk/haiku` (model aliases: `default`, `sonnet`, `haiku`).

## Configuration

Optional. The provider reads two `config.json` files. Each holds one flat JSON object with the keys
below at its top level:

| Layer | Path | Read |
| --- | --- | --- |
| global | `<agentDir>/extensions/claude-agent-sdk/config.json` | always |
| workspace | `<cwd>/.pi/extensions/claude-agent-sdk/config.json` | only when pi trusts the project |

`<agentDir>` defaults to `~/.pi/agent` and follows `PI_CODING_AGENT_DIR` when set; `.pi` is pi's
project config directory name.

```json
{
  "entrypoint": "my-ps10",
  "settingSources": [],
  "strictMcpConfig": true,
  "promptCacheTtl": "auto",
  "residentSession": "on",
  "webTools": "auto"
}
```

| Key | Where it is read |
| --- | --- |
| `settingSources`, `strictMcpConfig`, `promptCacheTtl`, `residentSession`, `webTools` | the global file, and the workspace file of a trusted project |
| `entrypoint` | the global file only (user-only) |

How the two files combine:

- Key by key, a valid value in the workspace file of a trusted project replaces the global value. A key
  the workspace file does not carry, or carries with an invalid value, keeps the global value.
- A missing file is skipped without a warning. An invalid value is ignored with a warning, as if unset,
  so the value below it stays. A file that cannot be read, is not valid JSON, or does not hold a JSON
  object is ignored as a whole, with a warning. An `entrypoint` in the workspace file is ignored with a
  warning. Each warning is printed once, not on every call. Keys the provider does not define are
  ignored without a warning.
- No key is taken from an environment variable. The environment variables at the end of this section
  switch behaviour on their own; they are not config keys, and no config key overrides them.
- Both files are read again on every model call, at each gate of the Web tools and on each Web call, so a
  change applies from the next of these without `/reload`. How each key's change shows is under that
  key.
- The `claudeAgentSdkProvider` block of `settings.json` (global or project) is not read, and nothing
  warns about it. To keep its values, move its keys unchanged to the top level of the global
  `config.json` (or, except `entrypoint`, of a trusted project's).

The keys:

- `entrypoint` (default `"my-ps10"`): the `CLAUDE_CODE_ENTRYPOINT` passed to `claude` for model calls,
  WebSearch/WebFetch and the next model catalog fetch. This key is read only from the user's global
  `config.json` in the Pi CLI, never from the project. In Pi Studio, use the VS Code user
  setting `pi.claudeAgentSdk.entrypoint`; changing it does not update the Pi CLI file. Surrounding whitespace is
  trimmed; empty values and values with a line break or NUL are treated as unset. Changing the
  effective value replaces a resident process on its next provider call. Saving does not trigger a
  new catalog fetch. The setting does not guarantee any particular billing or usage behavior.
- `settingSources` (default `[]`): which filesystem config sources the SDK loads
  (`"user"` / `"project"` / `"local"`). Default `[]` = full isolation (no CLAUDE.md, no
  `~/.claude` settings, no project `.mcp.json`). Set e.g. `["user"]` to opt back in.
- `strictMcpConfig` (default `true`): ignore MCP servers from `~/.claude.json` / `.mcp.json`;
  only the in-process `cc` MCP server is used. Set `false` to allow auto-loaded MCP servers
  (pure token overhead in this provider, since pi executes tools).
- `promptCacheTtl` (default `"auto"`): how long the CLI asks Anthropic to keep prompt-cache entries —
  `"auto"`, `"1h"` or `"5m"`; any other value is ignored, as if unset. `"auto"` adds nothing, so the CLI
  decides, and a `CLAUDE_CODE_PROMPT_CACHE_TTL` or `FORCE_PROMPT_CACHING_5M` in the parent environment
  still applies. `"1h"` sets `CLAUDE_CODE_PROMPT_CACHE_TTL=1h` for the `claude` process, replacing a
  parent value, and also removes `FORCE_PROMPT_CACHING_5M` (name matched without regard to case) from
  that process's environment: that variable otherwise beats `CLAUDE_CODE_PROMPT_CACHE_TTL=1h` and keeps
  the cache at 5 minutes, so `"1h"` overrides a parent environment that forces 5 minutes. `"5m"` sets
  `CLAUDE_CODE_PROMPT_CACHE_TTL=5m` and leaves `FORCE_PROMPT_CACHING_5M` alone. A valid value of a trusted
  project (including `"auto"`) replaces the global one; a missing or invalid project value leaves the global one
  in place. What each value does on the wire, and what it does not tell you about cost, is under
  [Cache TTL](#cache-ttl). With the resident session on, the value also sets how long an unused
  session is kept (`"5m"`: 5 minutes; `"1h"` and `"auto"`: 60 minutes).
- `residentSession` (default `"on"`): `"on"` keeps one `claude` process per pi session and sends it
  only what is new, instead of starting a process per call; `"off"` uses the flattened path. Any
  other value is ignored, as if unset, so the default applies. A valid value of a trusted project (including `"off"`) replaces the global
  one; a missing or invalid project value leaves the global one in place. The setting is read on every
  call, so turning it off takes effect at the next call of each pi session, which closes that
  session's process. What the mode does, and where it falls back, is under
  [Resident session](#resident-session).
- `webTools` (default `"auto"`): whether the pi tools `claude_web_search` and `claude_web_fetch` are
  offered while a model of this provider is selected; see [Web tools](#web-tools). `"auto"` offers both
  and runs them without asking, `"confirm"` offers both and asks the user before each fetch, `"off"`
  offers neither and refuses a call. Any other value is ignored, as if unset. **A project value needs a
  trusted project:** only a trusted project's valid value replaces the global one, and
  the `webTools` of an untrusted project is not read. An untrusted repository therefore cannot lift a
  global `"off"` or `"confirm"` by writing `"auto"`, and an `"off"` written there has no effect either,
  so write `"off"` in the global file to disable the tools. A missing or invalid project value leaves
  the global one in place. The project file is the one of the session that runs the tool, so a subagent
  or skill-fork child uses its own working directory and trust, not `process.cwd()`.

**Project settings need a trusted project.** `entrypoint` is user-only even in a trusted project. The workspace `config.json` is read only when pi
trusts that project, as pi does for its own project settings. An untrusted repository therefore cannot
make `claude` read its own `.claude/` settings and `.mcp.json` by writing `settingSources: ["project"]` or
`strictMcpConfig: false`, and its `promptCacheTtl` and `residentSession` have no effect either (those two
only change speed and cost). The global file and the host's values (below) are read whatever the trust,
but for a session pi does not trust, and for a call that cannot be tied to a session (below), the provider
narrows what they say about Claude Code's own files: `settingSources` keeps only `"user"` (`"project"` and
`"local"` are removed) and `strictMcpConfig` is `true`. A global `settingSources: ["project"]` or
`strictMcpConfig: false` therefore applies in trusted projects only; the forced `strictMcpConfig: true`
also leaves out the MCP servers of `~/.claude.json` there. The file read is the one of the pi session the
call belongs to (that session's working directory, not `process.cwd()`), and `claude` runs in that same
directory, so the project it reads with `"project"` is the one whose trust was checked. Without a session
`claude` runs in `process.cwd()`. The trust is read when the session starts, when its model is selected
and before each prompt, so a change of the session's trust applies from the next prompt. The throwaway
query of a Web call takes the working directory and trust of the session that runs the tool.

A call that cannot be tied to such a session reads no project file. This covers pi's own summary calls
(compaction and branch summary), which carry a fresh session id and `cacheRetention: "none"`: in a
trusted project, a project `settingSources` or `promptCacheTtl` applies to the conversation but not to
those summaries, which use the global and host values narrowed as above. When no event has recorded the
session either (a use of the provider outside a pi session that emits `session_start`), the project file
is not read and the same narrowing applies.

A host that bundles the package can supply `settingSources`, `strictMcpConfig`, `promptCacheTtl`,
`residentSession` and `webTools` itself: `createPiClaudeAgentExtension({ getProviderSettings })` calls
the getter on every read of the settings above, and each valid value it returns replaces the
`config.json` value (an absent or invalid one leaves it in place). A valid `webTools` from the getter
replaces the whole `webTools` resolution above, global and trusted project alike, so the host is
responsible for keeping an untrusted project from setting it (the other keys of the getter are the host's
own values and are not subject to project trust either, except that the narrowing of `settingSources` and
`strictMcpConfig` above applies to them too). It is read at each gate and each Web call,
never by the reader of the other keys. The host can also supply `entrypoint`; a supplied blank or
invalid value selects the default rather than falling back to the Pi CLI value. Pi Studio uses this
route for its VS Code settings.

Three environment variables switch request-path behaviour; none is a `config.json` key:

- `PI_CLAUDE_AGENT_SDK_RESIDENT=off` switches the resident session off whatever `residentSession`
  says (a kill switch). Any other value is ignored. It is read on every call.
- `PI_CLAUDE_AGENT_SDK_RESIDENT_STATS=<file>` appends one JSON line per resident-session event to that
  file; with the variable unset nothing is written. See [Event log](#event-log).
- `PI_CLAUDE_AGENT_SDK_FLAT_WAIT=off` restores the earlier way the flattened path ends a `tool_use`
  turn: the CLI refuses the tool itself, and the provider stops reading at the first `tool_use` and
  closes the process, after which the CLI sends one more request. Any other value is ignored. It is
  read on every call. See [Flattened path](#flattened-path).

## Loading the SDK from a host (`claudeAgentSdk`)

The package does not import `@anthropic-ai/claude-agent-sdk` when it loads. Without a host's help it
imports the SDK, a dependency of this package, from its own location when the first request or the
model refresh needs it: a pi CLI install behaves as before, and the package loads even when that
import fails (a request, and the refresh, then fail and report why).

A host that does not ship the SDK with the package, or that fetches it itself, passes where to load it
from:

```ts
import { createPiClaudeAgentExtension, type ClaudeAgentSdkSource } from "@gigamori/pi-claude-agent-sdk";

const claudeAgentSdk: ClaudeAgentSdkSource = {
	version: "0.3.354",
	async load(options) {
		// resolve with the SDK module and the directory of its package.json; options?.wait asks
		// to wait for a download in progress
		return { sdk, packageDir };
	},
};
const factory = createPiClaudeAgentExtension({ claudeAgentSdk });
```

- `version` is read before the SDK is loaded. It keys the models cache (the cache records the SDK version
  that wrote it), so the bootstrap registration below does not need the SDK.
- `sdk` needs `query` and `createSdkMcpServer`. `packageDir` is where the SDK's platform binary package is
  looked up (`node_modules/@anthropic-ai/claude-agent-sdk-<platform>-<arch>`), before a `claude` on `PATH`.
  `CLAUDE_CODE_EXECUTABLE` still wins over both.
- When the SDK is not there yet, `load` rejects with an `Error` whose `code` is
  `"CLAUDE_AGENT_SDK_UNAVAILABLE"`; its message is what the user sees. Any other rejection is a load
  failure.
- Until the SDK is loaded, the provider registers the models cache of `version`, or the built-in
  fallback list when there is none, as it does before any refresh.
- The model refresh calls `load({ wait: true })`. When that rejects as unavailable, the refresh is not
  counted as started and runs again at the next registration (`/reload`).
- A request calls `load()` without `wait` and never waits for a download: it ends at once with
  `stopReason: "error"` and the message of the rejection. A Web tool call ends as a failed result
  (`failure: "sdk-error"`) with the same message.
- `onProviderError` is not called for an unavailable SDK, since the host that reports it has told the
  user already. A rejection of another kind, and a failed import without a source, are reported as a
  `models-fetch` or `stream` error like any other failure.
- A load that succeeded is kept until the next `createPiClaudeAgentExtension({ claudeAgentSdk })` with
  another source. A rejected load is not kept: the next call asks the source again.

A host that wants to know which `claude` the provider will start (for example to read its version) calls
`resolveClaudeCodeExecutable(packageDir)` with the `packageDir` it gave. It returns the same path the
provider passes to the SDK, and throws when there is neither a platform binary package nor a `claude`
on `PATH`.

## Cache files

Two files are written directly under `<agentDir>` (not under `extensions/`). Both are caches:
deleting them is safe, and the provider refills them.

- `claude-agent-sdk-models.json` — the model list from the SDK's `supportedModels()`. It lets the
  provider register the real list synchronously at startup instead of waiting for the (async)
  query; a fresh list replaces it on every successful refresh. The file records the SDK version that
  wrote it, and a list from another version (or from the earlier format, which had no version) is
  not used: an alias can resolve to another model under another CLI (`haiku` became `claude-haiku-5-5` under a newer CLI), so the built-in fallback list stands in until the refresh.
- `claude-agent-sdk-model-specs.json` — measured `contextWindow` / `maxOutputTokens` per model.

### Measured model specs

`ModelInfo` carries no context or output limits, so those two numbers start as id-rule constants
in the source (e.g. `claude-haiku-4-5` 200K context and 32000 output; `claude-haiku-5-5`, which `haiku`
resolves to, 1M and 128000, from one successful request). Hardcoded numbers drift silently as
upstream models change, so the provider measures the real values lazily and prefers the
measurement over the constant. Both sources are free — no extra `claude` process is spawned:

- `contextWindow` — `getContextUsage()` piggybacked on the query a request already creates;
- `maxOutputTokens` (and `contextWindow`) — the `modelUsage` record on the result message.

A measurement is committed only from a **successful** request: when the API is unreachable the CLI
reports a degraded window (Sonnet 967000 → 200000, measured), which must not poison the cache. When
a value changes, the provider re-registers the model list so the new number takes effect without a
reload.

Two things to know about the numbers themselves. `maxOutputTokens` is the CLI's *effective* cap and
can sit below a model's advertised ceiling (Sonnet measures 64000 against an advertised 128000);
since this value is never sent on the wire — the CLI decides each request's `max_tokens` — pi uses
it only for display and budgeting, where the effective cap is the truthful number. And the two
sources can disagree on `contextWindow` (Sonnet: 1000000 from `modelUsage`, 967000 from
`getContextUsage`); the effective window wins, which is what compaction should budget against.

Two implementation notes. `modelUsage` can describe more models than the one you asked for — a turn
on `opus[1m]` also reports a Haiku row, from the CLI's own auxiliary calls — and every row is
harvested, so a model can be measured before you ever select it. Cache writes are atomic
(tmp + rename), since a pi CLI and a pi-studio window may share one `<agentDir>`.

## Thinking levels

pi and the Claude Agent SDK model thinking differently, so this provider translates between them.
pi has a single ordered level (`ModelThinkingLevel`); the SDK has two orthogonal knobs — a mode
(`thinking`) and a depth (`effort`) — plus per-model capability flags that decide which of them
the model actually accepts.

| | Values |
|---|---|
| pi `ModelThinkingLevel` | `off` `minimal` `low` `medium` `high` `xhigh` `max` |
| pi `SimpleStreamOptions.reasoning` | the same minus `off` — `off` reaches the provider as `undefined` |
| SDK `EffortLevel` | `low` `medium` `high` `xhigh` `max` (no `minimal`, no "off") |
| SDK `ThinkingConfig` | `{type:"adaptive",display?}` \| `{type:"enabled",budgetTokens?}` \| `{type:"disabled"}` |

### What this provider sends

The branch is picked from the SDK's own per-model capability (`supportsAdaptiveThinking` /
`supportedEffortLevels`, fetched via `supportedModels()`).

| pi level | adaptive-capable model | effort-only model | effort-incapable model (e.g. `claude-haiku-4-5-20251001`) |
|---|---|---|---|
| `off` (`reasoning` unset) | `thinking: disabled` | `thinking: disabled` | `thinking: disabled` |
| `minimal` | adaptive + `effort: low` | `effort: low` | `thinking: enabled`, `budgetTokens: 1024` |
| `low` | adaptive + `effort: low` | `effort: low` | `budgetTokens: 2048` |
| `medium` | adaptive + `effort: medium` | `effort: medium` | `budgetTokens: 8192` |
| `high` | adaptive + `effort: high` | `effort: high` | `budgetTokens: 16384` |
| `xhigh` | adaptive + `effort: xhigh` | clamped to `max`/`high` | `budgetTokens: 16384` (clamps to `high`) |
| `max` | adaptive + `effort: max` | `effort: max` | `budgetTokens: 16384` (clamps to `high`) |

`off` is not offered at all for thinking-locked models (see "On the wire" below): pi drops it from
their picker, so their lowest reachable setting is `minimal`.

`minimal` collapses to `low` because the SDK has no `minimal` — the same collapse pi's own
anthropic provider does. The budget numbers and the `xhigh`/`max` → `high` clamp also match pi's
native defaults, and `SimpleStreamOptions.thinkingBudgets` overrides them. One branch does not set
`thinking` at all: when the capability map has no entry for the model yet (bootstrap, before the
first `supportedModels()` refresh) and a level *was* requested, the SDK default applies.

### On the wire

Verified by intercepting the `claude` binary's HTTP requests. The first two rows hold as written; the
fourth holds on models that are not thinking-locked (seen on `claude-sonnet-4-6`, which verify section E
sends `thinking: {type:"disabled"}` to). The third (`enabled`) is sent only to `haiku`, which resolves to a
thinking-locked model (see below), so it is not reached:

| provider sets | request body |
|---|---|
| `thinking: {type:"adaptive",display:"summarized"}` | `thinking: {"type":"adaptive","display":"summarized"}` |
| `effort: "high"` / `"xhigh"` / `"max"` | `output_config: {"effort":"…"}` — **not** a top-level `effort` |
| `thinking: {type:"enabled",budgetTokens:N}` | `thinking: {"type":"enabled","budget_tokens":N}` |
| `thinking: {type:"disabled"}` | `thinking: {"type":"disabled"}` |

Three CLI behaviors are worth knowing. Passing `effort` with no `thinking` makes the CLI add
`thinking: {"type":"adaptive","display":"updates"}` on its own (seen on `default`). The
mirror case also holds on most models: sending
`thinking: {"type":"disabled"}` with no `effort` still puts `output_config: {"effort":"high"}` on
the wire for an effort-capable model — the CLI fills the effort in itself, while leaving the
`thinking: {"type":"disabled"}` field intact (unlike the thinking-locked models below, where `thinking` is
replaced instead; seen on `claude-sonnet-4-6`, with effort `high`).
An effort-incapable model (`claude-haiku-4-5-20251001`) gets no `output_config` in the same scenario. The
value is the CLI's own default, not a `~/.claude/settings.json` `effortLevel` — the capture ran with
`settingSources: []`. And some models cannot turn thinking off at all: for them
`thinking: {"type":"disabled"}`, `settings: {alwaysThinkingEnabled: false}`, and both together each produce
an identical request in which `thinking: {"type":"adaptive","display":"updates"}` takes the place of the
disabled setting and an `output_config.effort` is substituted — no error is raised. Section F sends all
three settings to every alias or id in `supportedModels()` that `THINKING_LOCKED_MODEL_IDS` matches, which
depends on the account (here `default`, `fable` (resolving to `claude-fable-5-2`), `haiku`,
`claude-opus-5-5`, `claude-sonnet-5-5`, `claude-fable-5-1` and `claude-fable-5`); the substituted effort is
`medium` on `default`, `fable`, `haiku`, `claude-opus-5-5` and `claude-sonnet-5-5`, and `high` on
`claude-fable-5-1` and `claude-fable-5`. Either way thinking stays on, and
`thinking: {"type":"enabled",...}` on `haiku` (`claude-haiku-5-5`) is replaced the same way (section E).
That is the case for the Fable models, for `claude-opus-5-5`, `claude-opus-5-6` and `claude-sonnet-5-5`, and
for `claude-haiku-5-5` (what `haiku` resolves to); `claude-opus-5-6` is the model that the requests of a
`default` call carried (sections E and F), and `opus` resolves to it. `claude-sonnet-5-6`, which `sonnet`
resolves to here and which the list does not match, was not checked. `claude-opus-5`,
`claude-sonnet-5`, the 4.x Opus/Sonnet models and `claude-haiku-4-5` keep `thinking: {"type":"disabled"}`
on the wire (checked with `thinking` disabled only, by a one-off per-alias capture outside
`verify/pi-native-verify.mjs`). Such models are listed by id in `THINKING_LOCKED_MODEL_IDS` (`thinking-locked.ts`)
and registered with `thinkingLevelMap: { off: null }`, which makes pi drop `off` from their picker
instead of offering a setting that silently does nothing. The SDK exposes no capability flag for
this, so the list is maintained by hand (pi's own model catalog encodes the same fact the same
way).

Model capabilities observed in this environment (subscription auth). The alias set depends on your
account and moves as models ship; here `default` resolves to `claude-opus-5-5` in `supportedModels()` (the
requests of a `default` call carried `claude-opus-5-6`; why the two differ was not checked), `opus` to
`claude-opus-5-6`, `sonnet` to `claude-sonnet-5-6`, `fable` to `claude-fable-5-2` (`claude-fable-5-1` is also
listed as an alias of its own) and `haiku` to `claude-haiku-5-5`:

| model | `supportedEffortLevels` | adaptive |
|---|---|---|
| `default`, `opus`, `sonnet`, `fable`, `haiku`, `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-fable-5-1`, `claude-fable-5`, `claude-sonnet-5`, `claude-opus-5`, `claude-opus-4-8`, `claude-opus-4-7` | `low` `medium` `high` `xhigh` `max` | yes |
| `claude-opus-4-6`, `claude-sonnet-4-6` | `low` `medium` `high` `max` | yes |
| `claude-haiku-4-5-20251001` | — (none) | no |

### Where pi's level comes from

The level is chosen entirely on pi's side, then handed to this provider. Entry points: the
interactive picker / cycle key, `--thinking <level>`, the `:<thinking>` suffix on
`--model provider/id:<level>`, and the `defaultThinkingLevel` setting. pi's default is `medium`.

All of them pass through pi's own gate, which **only offers `xhigh`/`max` for a model whose
registration declares them in `thinkingLevelMap`**; a level that is not offered is silently
clamped to the nearest one that is. This provider derives that map from the SDK capability above,
so `xhigh`/`max` appear exactly for the models that support them. (Before that derivation existed,
they were unreachable from every entry point — including the CLI flag, which accepts the word and
then clamps it.)

### Caveats

- **Claude Code's own thinking settings are not read.** `alwaysThinkingEnabled` and `effortLevel`
  in `~/.claude/settings.json` are ignored under the default `settingSources: []`; pi's level is
  the only input. Opt in via the `settingSources` configuration above if you want them loaded.
  Note that `alwaysThinkingEnabled: false` does not disable thinking on a thinking-locked model
  even when injected directly through the SDK's `settings` option (wire-verified on `default`, `opus`, `sonnet`, `haiku` and the Fable aliases, where the CLI sends adaptive
  thinking in its place).
- **Calls without a reasoning level still think on a thinking-locked model.** Such a call (pi's
  compaction and branch summaries without a thinking level, a host's one-shot classifier such as
  pi-studio's shell review, the one-off query of the Web tools) sets `thinking: {type:"disabled"}`, which
  the CLI replaces with adaptive thinking on these models (see "On the wire"). A thinking block in the
  reply reaches pi as its own `thinking` content block with `thinking_*` stream events, never inside a
  `text` block or the `result` text, and a Web call returns only the built-in tool's structured result.
  A caller that reads the text blocks (pi's `contentText`) or the Web result therefore does not see the
  thinking. Observed against a scripted local
  server that put a thinking block before the text, through pi's `generateSummary` and
  `generateBranchSummary`, pi-studio's shell-review judge and `runWebQuery`; the shapes are pinned by
  `test/reasoningless-thinking.test.ts` and `test/web-tools-query.test.ts`. Not observed: what the API
  itself returns for `display:"updates"`, and the latency and cost of that thinking. A
  `redacted_thinking` block is not kept in pi's message at all.
- **Budget vs. output cap.** The Anthropic API requires `thinking.budget_tokens < max_tokens`, but
  `max_tokens` is not controlled by this provider — the `claude` CLI decides it (a top-level
  `max_tokens` is present on the wire; its value is not pinned here). The budgets above top out at
  16384, so this holds for the models this provider serves today, but a CLI-chosen `max_tokens` at
  or below the budget would make the API reject the request.
- **`maxThinkingTokens` is not used.** The SDK deprecates it in favor of `thinking`; this provider
  only sets `thinking`.

## Prompt caching

How much of a conversation is cached follows from how this provider builds a request and from the
model. This section describes the flattened path (`residentSession: "off"`, and the calls that fall back
to it); the [resident session](#resident-session), the default, changes it. On the flattened path every pi turn
starts a new `claude` session and sends the whole history flattened into one user
message of text blocks (images stay separate blocks). The provider adds no `cache_control` itself: the
CLI forwards more than the API's limit of four breakpoints instead of trimming them (a set of five
injected ones came out as seven on the wire), so an added one could push a request over the limit. The
CLI attaches its own — two on the system blocks and one on the conversation side — and where it puts
the conversation-side one depends on the model.

Seen on Windows with a Claude subscription:

| model | conversation-side breakpoint | what the next turn reads back |
|---|---|---|
| `claude-sonnet-4-6` | last block of the user message | system, tools and the previous conversation; only the increment is written |
| `haiku` | inside the user message (section G wire, fake server) | same pattern in pi session logs (hit rate 0.89, 16 requests; SDK version not recorded per request); no billed run |
| `claude-sonnet-5-5`, `claude-opus-5-5` | a trailing `role: "system"` message holding the Environment text, present only on the first request of a CLI session | system and tools only; the conversation is written in full every turn. The billed section J runs did not reproduce this on `claude-sonnet-5-5` (the only 5.5 model they ran): see below |

The `haiku` row is `claude-haiku-4-5`, which the alias resolved to when the table was measured. `haiku`
now resolves to `claude-haiku-5-5`; a one-off fake-server capture of its request put the
conversation-side breakpoint on a trailing `role: "system"` message holding the Environment text, as in the
5.5 row (section G's `cache_control` checks passed on it: 3 entries, all `1h`). Whether its
conversation is read back was not measured.

`sonnet`, `default` and `opus` currently resolve to the 5.5 models (see [Thinking levels](#thinking-levels)),
so whether the conversation is read back on those aliases is not settled. The measurements in the table
above and the pi session logs say it is not. The billed section J runs (Claude subscription, the built
provider with tools, a system prompt of about 9,000 characters and thinking `medium`) say it is: on the
flattened path, in both arms that ran it, the first request of every call after the first read back all of
the previous call's request except a gap of unread tokens. The gap is up to several hundred tokens, has changed
between CLI versions and is not always the same on every call. It is probably the trailing Environment
message, which ends each of those requests; the request bodies were not saved, so this is not confirmed.
Why the gap changed is not known, and neither is whether those requests carried the CLI's `<total_tokens>`
line (see [Session naming and transcripts](#session-naming-and-transcripts)). Why this differs from the
table above is not known. Two explanations were not told apart: a change on the server after the table was
measured, and the difference between that request and the synthetic history without tools that the
section H rows below used. Billed measurements (`result.usage`,
`cacheRead / cacheWrite` tokens, three consecutive turns of a synthetic history; the relay
run reproduced the provider as it was before the `title` and block-layout changes below, the section H
rows ran on the current code):

| run | model | turn 1 | turn 2 | turn 3 |
|---|---|---|---|---|
| relay to the API | `claude-sonnet-4-6` | 0 / 5,899 | 5,899 / 1,274 | 7,173 / 1,274 |
| | `claude-sonnet-5-5` | 0 / 8,246 | 3,177 / 7,365 | 3,177 / 9,661 |
| section H | `claude-sonnet-4-6` | 0 / 3,344 | 3,344 / 6,122 | 9,466 / 664 |
| | `claude-sonnet-5-5` | 0 / 5,111 | 0 / 14,674 | 0 / 15,723 |

On `claude-sonnet-4-6` each turn reads the whole previous entry and writes only the increment. On
`claude-sonnet-5-5` the read stays at the system and tools part (3,177 tokens in the relay run; 0 in
section H, whose system prompt is 217 characters and which has no tools) while the whole conversation is
written again. pi session logs show the same split: hit rate 0.82 over 213
`claude-sonnet-4-6` requests, 0.09 over 108 requests on the `default` alias (`claude-opus-5-5`) and 0.08
over 19 on `sonnet`; those logs alone were confounded with session type, and the billed runs are what tie
the difference to the model. The CLI chooses the placement by model id, and no environment variable that
turns it off was found. A single resident `query()` with one user message per turn did read the
conversation back on `claude-sonnet-5-5` (three turns, no tool calls), but the flattened
path starts a new session every turn, so it does not benefit. The resident session keeps one session
open for that reason; what was and was not measured for it is under
[Resident session](#resident-session).

### Block layout

An assistant message and the tool results that follow it are sent as one text block; a user message keeps
its label and each content part as separate blocks, and images are separate blocks. A turn that adds k
parallel tool results therefore adds 1 block instead of 2 + 2k (text only; each image adds one or two).
The text the model sees is unchanged — only block boundaries moved (`test/prompt-cache.test.ts` compares
the concatenated text with recorded output of the previous layout; how the API treats the boundary
between adjacent text blocks was not examined). A breakpoint looks back at most 20 block positions for an
earlier entry (Anthropic's prompt-caching documentation), so a turn that adds many
blocks can miss the previous entry.

Section H measured this on `claude-sonnet-4-6` with 12 parallel tool results added at turn 2: the shipped layout added 1 block and read back the previous entry (3,344 of 3,344 tokens);
the layout used before this change added 26 blocks and read 0 of 3,345 tokens, then read everything at
turn 3 (4 blocks added). It has a warm-up request per arm (a run without it was inconclusive and is not counted). Only 1 and 26 added blocks were tried, so 20 is not isolated as the
threshold, and the prompt is small (217-character system prompt, no tools). Sessions already running
when the layout changed miss once in full (expected, not measured).

While a tool call has no result in the context and the [ledger](#tool-result-ledger) fills the gap, its
note is appended to the end of the history on every turn. On `claude-sonnet-4-6` that should move the end
of the cache entry each turn and keep the conversation from being read back (inference from the cache
rules, not measured; none of the 359 requests in the logs above had one).

### Cache TTL

`promptCacheTtl` (see [Configuration](#configuration)) sets `CLAUDE_CODE_PROMPT_CACHE_TTL` for the CLI.
On the wire (fake server, Windows, subscription; three entries per
request in every setting): `"auto"` and
`"1h"` write `ttl: "1h"` on every entry the CLI attaches and send the `extended-cache-ttl-2025-04-11`
beta header; `"5m"` writes no `ttl` (the API default, 5 minutes) and drops that header. Only one
capture showed the header under `"auto"`; its absence under `"5m"` was not re-observed. The CLI's own
help text, read from the binary and not observed on the wire, says automatic means 1 hour on a
subscription within its usage limit and 5 minutes with an API key, Bedrock, Vertex or Foundry, and that
a 1-hour write is billed at a higher price. On those authentications `"auto"` is therefore 5 minutes
(not observed) and `"1h"` changes the result.

`FORCE_PROMPT_CACHING_5M` in the parent environment keeps every entry at 5 minutes even when
`CLAUDE_CODE_PROMPT_CACHE_TTL=1h` is also set (observed on Windows, where a lower-case spelling forces it
too; Linux and macOS not tried). With `"auto"` or `"5m"` the provider leaves that variable in place. With
`"1h"` it removes it from the environment of the `claude` process, and only there, so a parent
environment that forces 5 minutes is overridden: with `FORCE_PROMPT_CACHING_5M=1` in the parent,
`"auto"` gave 5-minute entries and `"1h"` gave `ttl: "1h"` (fake server).

`"1h"` adds no conversation reads on the 5.5 models, whose conversation is not read back; it can only
help where the conversation is read back (`claude-sonnet-4-6`, and `haiku` by the logs) and the system
and tools part on every model. How a Claude subscription
counts cache writes and reads against its usage limit is not known, so the effect of any value on cost or
limit use under a subscription is UNKNOWN; only token counts were measured. With `promptCacheTtl` unset
the CLI's own choice applies, as before the setting existed.

### Session naming and transcripts

By default the CLI sends a second request on every `query()` whose prompt is not very short (a
6-character prompt drew none, a 74-character one did; the threshold is not known) to name the session:
a "naming a coding session" system prompt, the same model as the main request, the whole history (about
1.04 million characters went through untruncated) and no `cache_control`. The provider passes `title` — the pi
session key (`session:<id>`), or `pi` when the call has no session id or is one of pi's summary calls
(`cacheRetention: "none"`) — which suppresses that request
(fake server: one `/v1/messages` instead of two, with a no-title control on
`haiku`; the request was also absent on `claude-sonnet-4-6` and `claude-sonnet-5-5` in section H; the
main request is otherwise identical apart from `metadata.user_id` and, in some runs, an optional
`<total_tokens>` line, below). Verify section G answers `/v1/messages` with 200 and a minimal SSE reply (a
JSON title for the naming request), so the CLI sends each request once and G counts every request without
folding any. An answer of 400 draws re-sends from the CLI whose shape changes with the version (a
byte-identical copy, a copy without `thinking.display` and `context_management`, a copy with the messages
rebuilt), and a rule that folds them has to follow each change, so G does not use 400. With 200 the titled
arm sends one request and the no-title arm two (main and naming). The naming request's billed size was
not measured, so no saving is claimed. pi's usage figures do not change either way, since they come from
the main request's stream events.

The CLI can also add a line `<total_tokens>15000000 tokens left</total_tokens>`, followed by a blank line,
to the `# Environment` text of `messages[1]` in a request. It appears in some section G runs only, in the
titled arm or in the untitled arm; why is not known. The binary names the setting
`CLAUDE_CODE_TOTAL_TOKENS_REMINDER` (`off`, `infinite`, `fixed`, `countdown`, `padded-countdown`) and a
default budget of 15,000,000; with the variable set to `off` neither arm carried the line and with
`padded-countdown` both did (fake server, two rounds each), and with it unset 0 of 16 arms did. With
`padded-countdown` set, the Section G comparison passes with the line in both arms. Section G
removes a line of exactly that form (the whole line and up to one following blank line) from the
strings under `text` or `content` in `messages` of the titled and untitled main bodies before it compares
them, and logs how many it removed per arm; every other difference, including a byte of the same text,
still fails the comparison (the session id aside, below). A change in which
arm carries the line is therefore no longer visible to section G. `VERIFY_G_SAVE_DIR=<dir>` saves the
compared values and bodies (with `metadata.user_id` removed, before the other normalization) when that
comparison fails.

The CLI can also add a line `Scratchpad directory: <temp>\claude\<hash>\<session id>\scratchpad`, followed
by an instruction to keep temporary files there instead of `/tmp`, to the same `# Environment` text. The
path holds the CLI's session id, so the line differs between any two sessions, and a titled/untitled
comparison that does not replace the session id first fails on it alone when the line is present. The line is not tied to the SDK version (the same
SDK version compared equal before the line appeared); what brings it in is not known (the binary checks a
setting it names `tengu_scratch` before adding it, read from its strings, not run). Section G takes each
arm's session id from its `system`/`init` message and replaces it with `<session-id>` in every string of
the main body before any body comparison (after removing `metadata.user_id`, before removing the
`<total_tokens>` line), and logs the session ids and the count per arm. It also captures the titled arm a
second time and checks, as a precondition, that the two titled main bodies are identical after the same
normalization, so a session-scoped value that is not the session id fails that precondition too and the
failed title comparison is not read as an effect of the title. The systemPrompt control is normalized the
same way and passes only when a path under `$.system` differs. Because the id is replaced before the
comparison, the line does not make Section G fail: the session id is replaced once in each of the four main
bodies, and the control differs at `$.system.2.text` only.

`persistSession: false` stops the CLI from writing a transcript for every call. Before, each call left
one `.jsonl` under `~/.claude/projects` (`$CLAUDE_CONFIG_DIR/projects` when set) holding the system
prompt and the conversation. With the option set, a run left none (a nonce in each prompt, `haiku`, fake
server; a control run without the option left one file containing both prompts).
Files from
earlier versions stay, since this provider does not delete them, and sessions started through it no
longer show up to tools that read that directory.

The model-spec probe still works without a transcript. A live check (alias `sonnet`, which resolved to
`claude-sonnet-5-5`, subscription) returned `rawMaxTokens` 1,000,000 from `getContextUsage()`, the value
recorded for that alias earlier with the option unset. In the same check a 400 response and a refused
connection also gave 1,000,000, so the lowered window described under
[Measured model specs](#measured-model-specs) did not reproduce there; a measurement is still committed
only after a successful request. The 967,000 quoted there for Sonnet from `getContextUsage()` comes from
an earlier measurement; what moved it is not known (the SDK version and the option differ, and the alias
may resolve to another model). Not tried:
other aliases, and the option unset in that check.

### Not known, and how to re-check

- How a Claude subscription counts cache writes and reads, hence the cost effect of the TTL, the block
  layout and `title`.
- The wire of the billed requests: only fake-server wires were captured, and the same requests are
  assumed.
- Repeatability (single runs), a billed run on `haiku` or `claude-opus-5-5`, and a production-size
  system prompt and tool list.

`node verify/pi-native-verify.mjs G` re-checks the TTL, `title`, transcript and `cache_control`-count
facts above for free, on `haiku` (a fake server on 127.0.0.1; its `auto` TTL check assumes subscription
authentication). `node verify/pi-native-verify.mjs H` repeats the three-turn billed measurement on
`claude-sonnet-4-6` and `claude-sonnet-5-5` (12 requests), after a free phase that also checks the 4.6 and 5.5 breakpoint placement on the wire; it is not
part of the no-argument run and is run by hand.

## Permissions and tools

Both request paths expose the active pi tools on the in-process MCP server `cc` (the model sees
`mcp__cc__<toolName>`) with pi's own parameter schema, set `tools: []` (no Claude Code built-in tool)
and use `permissionMode: "dontAsk"`. pi runs every tool in both paths. The only query that enables a
built-in tool is the separate one a Web tool call starts from inside its `execute` (see
[Web tools](#web-tools)); the Web tools themselves reach the model on these paths like any other pi
tool, as `mcp__cc__claude_web_search` and `mcp__cc__claude_web_fetch`. The two paths differ in who
answers the model's tool call:

| | Flattened path (`residentSession: "off"` and fallbacks) | Flattened path with `PI_CLAUDE_AGENT_SDK_FLAT_WAIT=off` | Resident path (default) |
|---|---|---|---|
| `allowedTools` | every pi tool, as `mcp__cc__<toolName>` | not set | every pi tool, as `mcp__cc__<toolName>` |
| `canUseTool` | not set | set, always denies | not set |
| MCP tool handler | waits until the call's process is interrupted, then returns "Tool execution is unavailable in this environment." as an error | a stub that returns the same text as an error at once | waits until pi has run the tool, then returns pi's result |
| The model's tool call meets | the handler | the CLI's own refusal | the handler |

### Flattened path

pi runs the tool and calls the provider again with the result folded into the next prompt, so the
`claude` process of a call that ends in `tool_use` has nothing left to do. The provider ends pi's call at
the response's `message_stop`, as before, and then ends the process in the order the resident path uses
(see [Closing](#closing)):

1. It waits for the CLI to call the tool handler, up to 2 seconds. The handler does not answer, so the
   CLI waits in it. With several `tool_use` blocks only the first handler is called, because the CLI
   calls handlers one at a time.
2. It calls `interrupt()` and waits for the `result` the interrupt produces, up to 2 seconds.
3. It calls `close()`. A handler still waiting is then answered with the error text above; one the
   interrupt has already aborted is answered at that point.

Nothing the process sends after `message_stop` reaches pi. A tool name the model makes up has no
handler: the CLI refuses it itself, and the provider interrupts once the 2-second wait has passed.

The reason for the order: a handler that answers, or a `close()` while a handler waits, makes the CLI
send one more request; interrupting first and waiting for its `result` sent none in the fake-server
probes of the resident design (`docs/dev/test-constraints.md` of the pi-extensions repository, "Closing
a session whose tool handler is waiting"). The vitest suite fixes this call order with the SDK mocked.
On the wire, verify section I (fake server, 8 pi calls with 2 `tool_use` turns) counts one request per call and no request
carrying a `tool_result`, while its control with `PI_CLAUDE_AGENT_SDK_FLAT_WAIT=off` sends one extra
request after each `tool_use` turn (10 for 8). Billed section J records the same on the real API without a
verdict when its `off-fixed` arm is named (4 requests for 4 calls, 2 of them `tool_use` turns).

`PI_CLAUDE_AGENT_SDK_FLAT_WAIT=off` restores the earlier ending, for comparison. Under `dontAsk` the CLI
then refuses a tool that is not in `allowedTools`. In the one fake-server run made neither `canUseTool` nor the MCP handler was called, and the `tool_result` the model got
was the CLI's own text ("Permission to use mcp__cc__read has been denied because Claude Code is running
in don't ask mode"). With `permissionMode: "default"` `canUseTool` was called once and its denial was
the result. The provider stops reading at the first `tool_use` and closes the process, but the CLI still
sent a second request that answers its own refusal (in every fake-server run tried): pi never sees it.
In the resident-session wire script (8 pi calls, 2 of them tool turns) the resident mode off sent 10
requests where the mode on sent 8; in real pi 15 requests for 12 assistant messages (3 tool turns)
against 12. Those runs predate the current ending, so they measured this earlier one. What such a
request costs under a subscription has not been observed.

### Resident path

The tools are in `allowedTools` and the handler answers. It waits until pi has run the tool and returns
pi's result, so the CLI sends no request while pi works (nothing in the 2.5 s observed after each
`tool_use` call in the wire script; in a separate probe a 900-second wait sent nothing, and one request
followed 31 ms after the release).

- A handler is matched to pi's result by the `tool_use` id the CLI passes in
  `extra._meta["claudecode/toolUseId"]`. The SDK does not document that key. Verify section `I` checks
  that every handler call is matched by it (event log `handler-match`), against a control run whose CLI
  output has the key removed; the CLI passes it on both handler calls of that
  script, and the control is matched by order and name. If it stops arriving, the match falls back to call order and tool name; a call
  that matches neither closes the session and counts as an anomaly (see [Stop rules](#stop-rules)).
- No tool carries `readOnlyHint`, so the CLI calls handlers one at a time and returns the results in
  `tool_use` order, also when pi's results arrive in another order.
- Text and image blocks of a result go to the CLI as they are, and an image reached the model with the
  same data. For an error result (`isError`) the CLI turns the content into a string, so an image in
  it is dropped. An empty result is shown to the model as `(mcp__cc__<tool> completed with no output)`,
  not as an error, and the session goes on.
- Result size: each tool declares `_meta["anthropic/maxResultSizeChars"]` of 10,000,000. Without it the
  CLI replaces a result of about 50,000 characters or more (41,000 passed, 51,200 was replaced) with an
  excerpt of about 2,300 characters and a file path, and writes the full result to a file under its
  config directory even with `persistSession: false`. With it, results pass up to a ceiling of 500,000
  characters of text (500,000 passed, 500,001 was replaced). The provider hands a result over only up to
  300,000 characters of text, a margin because images, error results and several text blocks in one
  result were not measured. A larger result is an `oversize` fallback, and the new session's first
  message carries the whole text. The wire script found nothing written under the CLI config directory.

Settings loaded from Claude Code: with the default `settingSources: []` the CLI loads no permission
rules. A `user`, `project` or `local` source can bring deny rules written for Claude Code; a rule that
matches `mcp__cc__*` would keep the handler from running, and the CLI would answer its own refusal with
an extra request (inference, not tested).

## Web tools

The package registers two pi tools that run Claude Code's built-in web tools:

| pi tool | Input | Runs |
|---|---|---|
| `claude_web_search` | `query`; optional `allowed_domains`, `blocked_domains` | WebSearch |
| `claude_web_fetch` | `url`, `prompt` | WebFetch |

The model requests above are not changed: the model sees the tools as `mcp__cc__claude_web_search`
and `mcp__cc__claude_web_fetch` like any other pi tool, and pi runs them. Their `execute` starts a
separate, throwaway `claude` query in which only the matching built-in tool is enabled. That query is
the one place where the package lets the SDK run a built-in tool. Both tools are defined inactive
(`defaultActive: false`) and run one at a time (`executionMode: "sequential"`).

### When they are offered and run

They are offered to the model only while the selected model belongs to this provider
(`pi-claude-agent-sdk`) and `webTools` is `"auto"` or `"confirm"` ([Configuration](#configuration)).
A gate keeps the active tool set in line with that: for another provider, or with `"off"`, it removes
this package's Web tools and changes nothing else. It runs at `session_start`, at `model_select` and
before each agent start. `execute` checks the same conditions again, and also that the package still
owns the tool name; if any fails, it returns an error and starts no query.

### Entry points and registration

- The default export, which `pi -e` and a settings `packages` entry load, registers for a single CLI
  parent. At `session_start`, after every extension has loaded, it asks pi for the registered tools and
  registers only the Web names that are not taken yet.
- The named factory `createPiClaudeAgentExtension(opts)`, which pi-studio uses, has no such route. It
  provides Web tools only to a session whose creator delivered them first, through
  `opts.webToolsPrepareHandle`; without a handle, or for a session nobody prepared, it provides none.
  With `opts.receivePrepareOnEvents: true` it also takes the delivery request on `pi.events`, as the
  default export does, but still never registers for a CLI parent. A host that loads the factory into
  its child sessions' services passes this flag there, and keeps `webToolsPrepareHandle` for its main
  sessions only, so a child's load never rebinds the main handle.
  The provider itself is registered the same way by both entries.
- A child session (subagent, skill-fork) gets the tools from its creator before the child exists; see
  [subagent](../subagent/README.md#frontmatter-extensions-loading-extension-tools-into-the-child) and
  [skill-fork](../skill-fork/README.md#tools-and-extensions-in-the-fork).

### Name collisions

A Web name that is already taken keeps its owner.

- At registration the package looks at every registered tool, active or not. A name already present is
  not registered, and a warning says so (CLI parent: `tool '<name>' is already registered; …`; child:
  `tool '<name>' already exists; …`). The other Web tool and the provider are unaffected.
- If another extension registers the same name later and wins by load order, the package notices that
  it no longer owns the name, warns once (`'<name>' is now provided by another extension; …`) and stops
  offering and running that name. A name that is missing because `--tools` or `--exclude-tools`
  filtered it out is not a loss and gives no warning.
- Not detected: when this package loads before an extension that registers the name only later, the later
  one loses by load order and is hidden without any warning. In a child, a same-name tool registered
  after the package's tools were attached is hidden as well: the SDK definition stays, and one warning
  per name is given (`an extension registered '<name>' after …`).

### Removing a tool by hand, and `--tools`

If the user or another extension takes a Web tool out of the active set while it is offered, the
package does not put it back when the model is switched later, and does not remove it again. That
memory lives in the process only: `/reload` and restoring a session (seen with `--continue`) lose it,
and the tool is offered again.

When `--tools` names a Web tool, another extension's registration after startup makes pi refresh the
active set. That can bring back a Web tool the gate had removed (for a non-SDK model, or with `"off"`);
the gate removes it again before the next agent start. The same refresh can bring back a tool you
removed by hand, which the gate does not remove again. In both cases the check in `execute` still
applies.

### The throwaway query

- The model is the one of the session that runs the tool (`ctx.model.id`), not a fixed one.
- The options are the provider's base options with no reasoning level, then limited: `tools` and
  `allowedTools` hold only the matching built-in tool, `includePartialMessages` is `false`, the system
  prompt is a fixed instruction to relay the one call, and `mcpServers` and `canUseTool` are removed.
  `persistSession: false` and the session `title` stay as the base options set them. The conversation
  and pi's system prompt are not sent.
- `settingSources`, `strictMcpConfig` and `promptCacheTtl` come from the reader of the other settings,
  with the working directory and trust of the session that runs the tool ([Configuration](#configuration)).
  With the default `settingSources: []` Claude Code's own user and project settings are not read, so deny
  rules written there cannot be relied on to restrict a call.
- The query's stream events are not passed to `onProviderStreamEvent`, and the query is not part of a
  resident session.

### Result, failure and stop

- The result is the first top-level call of the matching built-in tool whose input equals the request
  (`query`, `url` and `prompt` as strings, the domain lists as sets) and whose structured tool result
  has the expected shape. The inner model's own reply is never returned. A search returns the query,
  the title and URL of each hit and any commentary; a fetch returns the URL, the HTTP status and the
  result of applying the prompt. `details` keeps the checked raw output.
- A call fails (the pi tool returns an error) with `details.failure` set to `no-tool-call`,
  `no-tool-result`, `tool-error`, `input-mismatch`, `invalid-shape`, `sdk-error`, `aborted`, `timeout`
  or `stream-ended`. pi's abort always fails the call, and a late result never turns a failure into a
  success.
- Once the result is held, the query is stopped in the order interrupt, wait up to 2 s for the terminal
  result, close. Abort and the deadline use the same order; the abort controller is called last, after
  the close, and only when no terminal result came within the 2 s. The deadline is 120 s from the start
  of the query and does not count the wait for a confirmation; if it passes while a result is already
  held, that result is returned. Both 120 s and 2 s are provisional.
- When a CLI session shuts down, its running throwaway queries are stopped through the same abort path;
  whether pi waits for that cleanup before it exits has not been observed.
- `details.usage` is `reported` when the SDK's terminal result arrived and `unavailable` otherwise; it
  is never filled with zeros, and it is not added to pi's cost display.
- Not established: how long `claude` takes to exit after a stop, and whether any request follows it. In
  the fake-server runs an extra request after a WebFetch result appeared in some direct SDK runs and in none of the runs through pi or of the searches; the rate is not known.

### Confirmation and outbound traffic

- `"auto"` runs searches and fetches without asking. `"confirm"` asks before each fetch, in a dialog
  titled `Fetch URL with Claude WebFetch?` that shows the URL and the prompt, and never asks before a
  search. A fetch is refused, and no query starts, when the user declines or when there is no UI. A
  subagent child had no UI in the fake-server runs, so its confirm-mode fetches were refused; a
  skill-fork child is created the same way, but that case was not run.
- A confirmation is not an access list for domains. The inner model can change the arguments, a fetch
  can redirect, and nested requests are not constrained by what the dialog showed. `allowed_domains`
  and `blocked_domains` are inputs of a search only; they are no policy for fetches or for the rest of
  the traffic.
- What the model puts into a search query or a URL leaves the machine, and a fetched result is
  untrusted external content. Failures that come from the account, the organisation's settings or
  billing are not prevented by these tools.
- WebFetch first checks the domain with a request to `https://api.anthropic.com/api/web/domain_info?domain=…`,
  whatever `ANTHROPIC_BASE_URL` or a gateway is set to. If that check cannot complete, the fetch fails;
  this was seen against a fake server that refused the host.

### Resident session and module state

- With `residentSession: "on"`, the gate's change to the active tool set can be one cause of the
  `config:tools` fallback ([Extending and falling back](#extending-and-falling-back)), because the
  resident configuration comparison includes the tool set. This is read from the source; the runs
  below used `"off"`, so the combination was not tested.
- The module variables `activePi`, `latestInfos`, `modelsRefreshStarted` and `providerErrorHandler`
  exist once per module instance. A child that loads this package (a subagent or skill-fork child with
  a Web tool in its allowlist does) either shares the instance with its parent, in which case a later
  model-spec re-registration can go to the child's runtime, or has its own instance, which fetches the
  model list at startup by starting a `claude` process. Which one happens depends on how the package is
  loaded; in the CLI runs here the parent and the child had separate instances (inferred).

### What has been verified

Unit tests with the SDK mocked (`test/web-tools-settings.test.ts`, `test/web-tools-query.test.ts`,
`test/web-tools-gate.test.ts`, and the tests of child-session-core, subagent and skill-fork) and one
round of runs against a fake server on 127.0.0.1 (CLI parent, subagent, skill-fork). Nothing was run
against the real API, so billing, model availability and the pi-studio UI are not checked. The stop
order on abort and deadline was corrected after those runs and is covered by unit tests only.

## Resident session

By default (`residentSession` unset or `"on"`) the provider keeps one streaming-input `claude` process per
pi session and, from the second call on, sends only what pi added since the last call (user messages and
tool results), instead of starting a process per call and flattening the whole history. It is the default so that the conversation can be read back from the prompt cache on the models whose
flattened requests are not (see [Prompt caching](#prompt-caching)); `residentSession: "off"` or
`PI_CLAUDE_AGENT_SDK_RESIDENT=off` returns to the flattened path. It adds a long-lived process per pi
session (subagent and skill-fork children have their own pi session, so each one counts toward the limit
of 4 live sessions below) and a new kind of failure (a wrong judgment that the history only grew), and the
shipped code has been run billed against the real API (verify section J), which did not settle what the mode
saves (see [Not known](#not-known-resident-session)).

Observed against a fake server on 127.0.0.1 with a fake API key, so no request reached the API
(`claude-sonnet-5-5` in the wire script, alias `sonnet` in real pi; Windows 11; verify section `I`, every
arm except `idle`, re-checks these):

- One `/v1/messages` request per pi call, none while a tool handler waits for pi, none after a session is
  closed. With the mode off the same script sent an extra request after each `tool_use` turn (the
  flattened path's earlier ending, now `PI_CLAUDE_AGENT_SDK_FLAT_WAIT=off`; see
  [Flattened path](#flattened-path)).
- From a session's second request on, the 5.5 Environment text is a plain string at message index 1
  instead of the last block, and the requests of consecutive calls share their prefix up to the last
  `cache_control` breakpoint. This was checked with a local prefix-match model of the server's cache, not
  with the server's own cache.
- The same in real pi (`pi --mode rpc` against the fake server): 12 requests for the 12 assistant
  messages of a script with tool, parallel-tool, steering, `/compact` and retry turns; with the mode off
  15 (the same earlier ending). With this provider loaded before role-mode, switching between prompts with and without a `mode:`
  did not start a new session.

What it saves on the server was not measured: see [Not known](#not-known-resident-session).

### Which calls use it

A call takes the flattened path instead when any of these holds:

| Condition | Result |
|---|---|
| `residentSession` is `"off"`, or `PI_CLAUDE_AGENT_SDK_RESIDENT=off` | flattened path |
| the call has no pi session id (one-shot calls such as btw) | flattened path |
| `cacheRetention` is `"none"`: pi's summary calls (compaction, branch summary) | flattened path; no resident session is created for the call |
| another call of the same pi session is still running | the second call is flattened; the running session is left alone |
| the session was stopped (see [Stop rules](#stop-rules)) | flattened for the rest of the pi session |
| 4 sessions are live and none is idle | flattened |

pi sends each summary call with a fresh session id. Before summary calls were routed to the flattened
path, every `/compact` left a resident `claude` process behind (observed in real pi). Now
the provider log holds no key but pi's own and no process first seen in the compact step is left at the
end of the run. Any call that carries `cacheRetention: "none"` is routed this way, summary or
not. Flattened requests still carry the CLI's own `cache_control`, so a summary call is not guaranteed
to leave the cache unwritten.

### Extending and falling back

Both request paths replay the current prompt and tools from canonical transcript system messages.
Resident configuration comparison uses that replayed authority, including section updates/null
deletions and tool removal/redefinition. System messages stay out of the conversation ledger and
user delta: an unchanged authority update alone is not a history edit.

For each call the provider compares pi's conversation messages with what the session already holds. When the new
part is only user messages, or pi's results for the tools the session waits for followed by user
messages, the call extends the session:

- User messages go to the CLI as one `USER:`-labelled message with `client_composed: true`. Without the
  flag a message whose text starts with `/` is run as a slash command: `/compact` made the CLI compact
  and send a summary request in place of the turn; with it the text arrives as ordinary text. (In the
  wire script the `USER:` label alone also kept `/compact` from running; the flag is the second guard.)
- A user message that follows tool results (steering) is sent before the results are handed over. The
  CLI folds it into the one request the results set off, where the model sees it as a system message
  ("The user sent a new message while you were working: ...") and not as a user turn.

Otherwise the session cannot be extended. It is closed in order (interrupt, wait up to 2 s for the CLI's
result, close) and, in the same call, a new session is seeded with the whole history flattened as in the
default path. The order matters: `close()` alone, while a handler waits, let one more request out. That
call writes the conversation again, as the default path does (inference); the next call extends the new
session. The reasons appear in the [event log](#event-log):

| Reason | Cause | Counts towards stopping |
|---|---|---|
| `edit` | an earlier message differs from what the session holds: compaction, a `/tree` move, an edited history, a `context` hook rewriting past messages | yes |
| `config:<item>` | the model, base system prompt, tool set, thinking or effort level, cwd or provider settings (`model`, `systemPrompt`, `tools`, `thinking`, `cwd`, `settings`) changed | no |
| `delta-shape` | the new part is not the expected shape, for example some awaited tool results are missing, or an assistant message that carries content is in it | yes |
| `oversize` | a tool result is over 300,000 characters of text | yes |
| `interrupted` | the new part holds pi's own failure response with nothing the model could see (an assistant message ending in `error` or `aborted` with empty content) | no |

`session_compact` and `session_tree` close the session at once, before the next call has to notice.

Aborting while a tool runs is the usual source of `interrupted`: pi records a failure response of its
own and its next call reaches the provider with that response in the new part. The provider closes the
session and starts a new seeded one. Between the abort and your next prompt the old session stays open
waiting for tools; the idle timeout closes it if no prompt comes. Each such abort costs one rewrite of
the conversation (inference). In real pi the next prompt after a tool abort was one request in a new session, the leg's only
fallback was `interrupted`, and the prompt after that continued the new session. That `interrupted` does
not count towards stopping is pinned by tests with a mocked SDK; the real-pi leg had one abort, which
cannot tell counted from not counted.

### Stop rules

Resident mode stops for the rest of a pi session, with one warning on the console, when 3 or more of the
last 6 resident calls and anomalies are counted fallbacks (`edit`, `delta-shape`, `oversize`) or
anomalies; when it has had 2 anomalies (a request the CLI made on its own, a compaction or reset the CLI
did by itself, a tool handler call that matches neither a `tool_use` id nor call order and name); or
after 2 calls in a row that failed because the CLI process or its stream ended. `config:*` and
`interrupted` are not counted, so changing the model or role-mode's mode, or aborting running tools,
does not stop it however often.

A 400 error that names the thinking signature or binding is retried once on a new seeded session, if
nothing had been streamed yet; if the retry fails too, or something had been streamed, the error is
returned and resident mode stops. The wording of such an error has not been observed: the one check made
(a changed prefix) gave a 200 with the thinking dropped, not a 400, so the retry is untested against the
API.

### Closing

A session is closed on `session_shutdown` (every reason: quit, reload, new, resume, fork), on
`session_tree` and `session_compact`, when the setting or the kill switch turns the mode off, and when it
is evicted, errors, is aborted or is found abnormal. In the wire script the process was gone 2.6 s after
`session_shutdown` for an idle session and 0.6 s for one waiting for tools, with no request after it.

- Idle timeout: a session nobody calls, or one that waits for pi's tools, is closed after 5 minutes with
  `promptCacheTtl: "5m"` and after 60 minutes otherwise (past the cache TTL a resident session saves
  almost nothing over a new one). The 5-minute case was seen in real time (closed 301 s after the last
  call); the 60-minute case only with a fake timer. A 15-minute wait for a tool, in a separate probe, was
  fine.
- Limit: at most 4 sessions per pi process. A new session closes the idle one used longest ago. A
  session in a call or waiting for pi's tools is never taken; if no session is idle the new call is
  flattened. One `claude.exe` held 182 to 205 MB of working set and 311 to 379 MB of private bytes
  (small conversations, Windows), so 4 are about 0.8 GB and 1.5 GB (inference).
- A finished subagent's session id got no `session_shutdown` (in every run tried), so the provider registers a
  cleanup that closes the resident session of the session id it is given (interrupt, then close, without
  waiting; an unspecified id is ignored). It registers it with pi-ai's `registerSessionResourceCleanup`
  when pi-ai has that export, and in every case in a process-wide set that child-session-core's
  `terminateChildSession` calls with the session id of the subagent, skill-fork or taskflow child it
  ends. In headless `pi --mode rpc` with a subagent called as a tool, before the set was added (through
  pi-ai's registration), the child's `claude` process was closed in every run tried, about 2.5 s after the cleanup call in the runs where that was timed. Where the provider and child-session-core do not
  share one pi-ai module instance, a child that child-session-core ends is still closed through that set
  (seen for subagent children). On a pi whose pi-ai has no such export only the set reaches the
  provider, so such a child is closed the same way if child-session-core loads there (it imports
  `cleanupSessionResources` from its own pi-ai); this follows from the code and was not run. Where
  neither cleanup runs, a finished child's session stays until the idle timeout and holds one of the 4
  slots and a process. A provider installed outside pi-extensions (for example from npm), skill-fork
  children and pi-studio were not checked.
- At process exit the provider can only call `close()`, without the interrupt, so a session that waits
  for tools may send one more request. A normal quit closes every session through `session_shutdown`
  first.
- When the host process was killed (`taskkill /F`), the `claude.exe` of an idle session and of one waiting
  for a tool was gone at the first check in every run tried (Windows), within 1 s. Other kinds of abnormal exit were not tried.

### Context size

The CLI's own compaction is off in the resident path (`settings: { autoCompactEnabled: false }`): its
history grows at pi's speed, and it would otherwise summarize behind pi's back at a point of its own.
With it off, the CLI refuses a prompt locally, without a request, once its own estimate of the prompt
passes a boundary about 23,000 tokens below the model's window (with the fake server reporting the input
size: 976,875 tokens passed and 977,031 stopped on the 1M window of 5.5; 176,800 passed and 177,100
stopped on the 200K window of 4.6). The error reaches pi unchanged as
`Subprocess failed: Prompt is too long`; pi's own overflow check recognizes that text. pi's default
compaction threshold is its window minus 16,384, about 6,600 tokens above the CLI's, so pi should compact
and retry (source reading, not run end to end). The session is closed on that error, and the next call
starts a new one (the wire script's third call did). The flattened path leaves the CLI's compaction at its
default (on).

### System prompt: base and addendum

The CLI session's system prompt is fixed when the session is created. That is the base: the prompt as the
provider's `before_agent_start` handler recorded it (pi's own prompt, when this extension loads first),
or the whole prompt of the first call when the record is not a shorter prefix of it. Text a later
extension appends to the prompt (role-mode's mode injection) is the addendum. A change of the addendum
neither forces a new session nor changes the base. The addendum is sent as the first text block of the
next user message,
labelled `SYSTEM ADDENDUM (this turn only):`: with the first call of each run when there is one, and
again whenever the prompt changes inside a run. A tool-loop call with an unchanged prompt does not repeat
it. A change of the base itself (anything that edits the part of the prompt before the addendum) is a
`config:systemPrompt` fallback and starts a new session.

Past addenda stay in the conversation, and the model keeps seeing them. The label says an addendum
applied to its turn only; it does not take it back. The provider never clears them. If an earlier
addendum (an old role-mode mode, say) keeps steering answers when it should not, switch the pi session
by hand (`/new`, or resume or fork: any change of session id). A new session id gets a new resident
session, and the old one is closed on `session_shutdown`. The default flattened path shows the model
only the current prompt, so this difference exists only in the resident mode. How often it arises: in
the pi session logs of past use of this provider (3 top-level sessions), 10 of 63 prompts carried a
role-mode mode or role, and 16 of 60 consecutive prompt pairs differed in it.

Load this provider before role-mode. Handlers run in extension load order, and the provider records the
prompt its `before_agent_start` handler is given. Loaded first it sees pi's own prompt; loaded after
role-mode it sees a prompt that already holds the injection, and the first prompt's injection becomes
part of the base. Real pi, four prompts (`mode:execute`, none, `mode:plan`, none): provider
first gave one session, no fallback, and the addendum with prompts 1 and 3; role-mode first gave two
sessions and one `config:systemPrompt` fallback at prompt 2, a prompt without a mode. In that order a new
session also starts whenever a prompt does not begin with the base the session was created with. The
order in those runs was the order of the `-e` flags (`-e <provider> -e <role-mode>`); how installed
packages are ordered was not checked.

### Event log

With `PI_CLAUDE_AGENT_SDK_RESIDENT_STATS=<file>` set, one JSON line per event is appended:
`{"t": <ISO time>, "key": <first 12 hex digits of the SHA-256 of the session key>, "model": <model id>,
"event": ..., "reason": ...}`. Messages, system prompts, tool arguments and error texts are never
written. A failed write warns once and does not stop the call. The provider never deletes the file.

| `event` | `reason` |
|---|---|
| `session-new` | `new`, `after-fallback`, `retry` |
| `base` | `hint` (the base is a shorter prefix of the prompt, taken from the `before_agent_start` record) or `prompt` (the base is the whole prompt) |
| `extend` | `user`, `tool-results` |
| `fallback` | the reasons in the table above |
| `addendum` | `length:<characters>` of the addendum sent |
| `anomaly` | the kind of anomaly |
| `handler-match` | how a tool handler call was matched to its `tool_use`: `id` (by the id the CLI passed), `order:no-id` (by call order and tool name; the CLI passed no id), `order:id-not-in-round` (by call order and tool name; the id the CLI passed is not an unanswered call of the response) |
| `stop` | `churn`, `anomaly`, `process-failure`, `binding-rejected` |
| `teardown` | what closed the session (`fallback`, `abort`, `error`, `anomaly`, `after-call`, `evicted`, `idle-timeout`, `setting-off`, `stopped`, `session_shutdown`, `session_tree`, `session_compact`, `session-cleanup`) |

### Not known (resident session)

- What it saves on the server: billed runs of the shipped provider (verify section J) did not settle it.
  The resident arms sent one request per pi call. In the runs that judge the read by tokens, each judged
  5.5 resident request read back all of the previous request (0 tokens unread; the read check passed),
  while each flattened 5.5 call after the first read back all of the previous call's request but a gap of
  up to several hundred tokens (see [Verification](#verification)). That gap was measured on one conversation of
  about 5,000 tokens. Subscription counting and the amount of the extra
  requests it avoids were not measured. The billed resident-query figure under
  [Prompt caching](#prompt-caching) comes from a single `query()` driven directly (a synthetic history,
  no tools), not from this provider.
- OAuth (subscription login): the runs listed under [Resident session](#resident-session) used an
  API-key-shaped fake server, so the reminder blocks OAuth adds to the first user message were not present
  there. Verify section J ran on the subscription login through a relay: the session id was
  readable from `metadata.user_id`, and the judged requests of the 5.5 resident arm (from the third request
  of a CLI session on) read back the previous request's read plus write (ratio 1.000). Whether the reminder
  blocks were present was not recorded. The same holds for the `<total_tokens>` line described under
  [Session naming and transcripts](#session-naming-and-transcripts): section J saves no request bodies, so whether that
  line was in the requests of any billed run is not known. The CLI also sent `HEAD /api/hello` and
  `POST /v1/messages/count_tokens`, which the relay refused; the effect of refusing them was not examined,
  and all forwarded `/v1/messages` requests were answered 200.
- Real API token counts and the point at which the CLI refuses a prompt on a real conversation.
- The 60-minute idle timeout in real time, memory growth over long conversations, and any platform but
  Windows 11.
- A pi-studio tab: whether closing it delivers `session_shutdown`.
- Automatic compaction (threshold or overflow), split-turn and branch summaries and btw through the
  `cacheRetention: "none"` routing: only a manual `compact` was run.
- Any normal call that carries `cacheRetention: "none"` would also be routed to the flattened path; whether
  such a call exists was not checked.

## Tool-result ledger

When a turn's context is missing a tool result for a tool call the assistant already made
(the SDK dropped it, or the transcript was truncated upstream), this provider re-injects it
from its own per-session ledger of completed tool executions, as a synthetic
`TOOL RESULT (recovered ...)` block ahead of the prompt — or `TOOL RESULT (missing execution
...)` when the ledger has no record either. This runs every turn a gap exists, so both cuts it
makes are bounded and reported inline rather than silent:

- At most the 4 most-recently-missing tool calls are recovered per turn (oldest first is
  dropped). Once there are more than 4, a leading `(4 of N missing tool results shown)` line
  says so.
- A recovered result's content is shown up to 1200 characters. Ledger entries themselves are
  capped at 4000 characters when first recorded, so a longer original can already have lost the
  tail before this second clip — either way, when the content shown is less than the tracked
  original, a trailing `(shown 1200 of <original> chars)` note on that block's header names the
  true total.

On the resident path the note is added to a session's first (seed) message only. A later call that
lacks awaited tool results does not extend the session; it falls back (`delta-shape`) and seeds a new
one, where the note applies again.

The ledger records the executions of tool calls the model made, and a call that another tool made
through `ctx.executeTool()` (a nested call, such as one from a codemode script) is not recorded.

## Notes

- No `pi-mono` patch is required — this provider uses only the public `ExtensionAPI`.
- Tools are presented to the model as `mcp__cc__<toolName>`; pi executes them, the SDK does not. The
  Web tools are run by pi too, but their `execute` starts a separate query that uses the SDK's
  built-in WebSearch / WebFetch (see [Web tools](#web-tools)).
- `settingSources: []` (default) fully isolates the SDK from Claude Code config — no CLAUDE.md,
  `~/.claude` settings, or project `.mcp.json` leak in.

## Troubleshooting

**Claude models missing from the model list (`--list-models`, `/model`, `/models`) even though
the extension loaded.** This provider registers `apiKey: "none"` on purpose — do not change it
back to an env reference. pi's model registry only lists models that pass `hasConfiguredAuth`
(`ModelRegistry.getAvailable()`): a model is shown when either `~/.pi/agent/auth.json` has an
entry keyed by the **exact** provider name (`pi-claude-agent-sdk`), or the provider's registered
`apiKey` is "configured" per `isConfigValueConfigured`. A `$ENV`-style apiKey such as
`"$ANTHROPIC_API_KEY"` is treated as *unconfigured* whenever that env var is unset — which is
exactly the documented Claude Code subscription-login setup (Setup step 2 says to set no API-key
env vars). In that state every `pi-claude-agent-sdk/*` model is silently filtered out of **all**
model lists, even though the extension registered fine and the `claude` binary is authenticated.
Registering `apiKey: "none"` (a literal with no env reference — the same convention a local
`llama-cpp` provider uses) makes this bridged provider always visible. The value is inert for
requests: `streamClaudeAgentSdk` spawns the `claude` binary, which self-authenticates; pi never
sends this apiKey on the wire nor into the subprocess env.

Caveats for maintainers:

- Do **not** register the apiKey as `"$ANTHROPIC_API_KEY"` or any `$ENV` reference. Setting
  `ANTHROPIC_API_KEY` to make models appear is also wrong — it flips the `claude` binary from
  subscription auth to API-key billing (see Setup).
- The auth gate matches by **exact provider name**. Renaming `PROVIDER_ID` orphans any
  `auth.json` workaround entry (and any `defaultProvider` / `enabledModels` value) keyed to the
  old name. This can look like "the rename broke the model list".
- Model **visibility** (above) is independent from model **cycling**: pi's `enabledModels`
  setting scopes the Ctrl+P / `/model` switcher and can still exclude these models even after
  they show in `--list-models`. Re-enable them via `/models` if the switcher omits them.

## Verification

`verify/pi-native-verify.mjs` reproduces the production query configuration and checks tool
exposure / tool_use emission, the wire system prompt, and the `thinking` field on the wire across
`applyThinking` scenarios (reasoning unset vs. set, effort-capable vs. effort-incapable models).
It is billed (uses your Claude subscription):

```
node verify/pi-native-verify.mjs
```

Section `I` re-checks the [resident session](#resident-session) claims without billing: it talks
to a scripted fake server on 127.0.0.1 with a fake API key, an isolated `CLAUDE_CONFIG_DIR` and a
fixture agent directory, and imports the built `dist/index.js` (the section fails if `dist` is older
than the sources, so run `pnpm run build` first; the check compares only `index`, `model-fallback`,
`paths` and `thinking-locked`, not `web-tools`, so a stale `dist/web-tools.js` is not detected). Its
`pi-*` arms write `webTools: "off"` into the fixture settings, so their request counts do not include
Web tool requests; one Web call adds the requests of its own throwaway query (outer and nested) on top
of any session total. In `perm` the CLI refused a `Bash` and a
`WebFetch` tool_use on both paths with `<tool_use_error>Error: No such tool available: Bash. Bash is disabled
for this session, in subagents as well as here.</tool_use_error>` (and the same with `WebFetch`); on the
resident path the CLI sends that refusal's follow-up request while no pi call is in progress, which closes the
session as a `request-outside-call` anomaly; the second one (the two built-ins of the arm) stopped the mode for
that pi session (see [Stop rules](#stop-rules)). It is not part of the no-argument run:

```
node verify/pi-native-verify.mjs I
```

`VERIFY_I_ARMS=<comma list>` runs only the named arms; the `pi-*` arms start `pi --mode rpc` against the
fake server, and the `idle` arm, which waits out the 5-minute idle timeout, runs only when named. The `perm`
arm checks the permission path on the wire: the scripted server asks for the built-ins `Bash` and `WebFetch`,
which the query does not offer, and the CLI must answer each with an error `tool_result` of its own (not the
provider's denial text, and without the output the command would print), on the resident and the flattened
path; its control runs the same script against a query that allows `Bash`. Its real-pi leg adds that pi's
`tool_call` event does not fire for a built-in's name and fires once for a pi tool. The `pi-main`, `pi-abort`
and `pi-child` legs load a probe (`verify/pi-tool-call-probe.mjs`) and check that pi's `tool_call` event fired
once for each tool call pi ran, and list tool descriptions longer than 2,048 characters. Every
check has a control arm; a control that does not show what it is meant to show makes the check
INCONCLUSIVE, not a pass. The judgment logic is covered by `test/resident-diff.test.ts` and
`test/resident-session.test.ts` (`pnpm test`), where the SDK is mocked.

Section `J` is billed and opt-in: it is not part of the no-argument run and runs only when named. It
drives the built `dist/index.js` against the real API on your Claude subscription through a relay on
127.0.0.1 that counts every `/v1/messages` request on the wire. Without `VERIFY_J_ARMS` it runs one arm,
`main` (5.5 resident: one read, two reads in parallel and one bash call, all in one CLI session), and plans
6 requests. `VERIFY_J_ARMS=<comma list>` runs the named arms instead; the names are `main`, `beta` (5.5
resident with the `thinking-binding-controls-2026-08-01` beta header, 6 requests), `c46` (4.6 resident, 6
requests) and `off-fixed` (5.5 flattened with the shipped ending, recorded only, 4 requests), and `main`
runs first. All four plan 22 requests. An unknown name is a bad argument. An arm that was not named has no check line.
The read check counts unread tokens on top of the earlier ratio: a judged resident
request must read at least 0.9 × the previous request's cached read plus write and may leave at most 64
tokens of it unread. The first two requests of the CLI session are not judged, so the 6 requests of an arm
give 4 judged ones, which the check needs; with fewer, or without a session id on every request, or after an
upstream error, it is INCONCLUSIVE. The request-count check (one forwarded request per pi call, none after the
teardown) has no positive control in section J. Section I's control with `PI_CLAUDE_AGENT_SDK_FLAT_WAIT=off`
counts the requests of a pi call the same way and passes only when each `tool_use` call has an extra request.
The relay forwards at most 40 requests in total; the count is kept in a ledger file
(`VERIFY_J_LEDGER=<file>`, by default `pi-claude-agent-sdk-verify-j-ledger.json` in the OS temp
directory), so a re-run against the same ledger can never pass 40. Before the first request the harness reads
the ledger: when the cap minus its count is less than the planned requests, nothing is sent and the section ends
INCONCLUSIVE. The section also stops (INCONCLUSIVE) when the cap is reached, when the first request lacks a
session id, a 200 or usage, and when the API's safeguards refuse a request (a reply that ends with
`stop_reason: "refusal"`, or a call whose error says the safeguards flagged the message): the relay forwards nothing
more, the running arm is torn down and the later arms are skipped, and the line
`  J stop: safeguards arm=<arm> call=<step> request=<id>` is printed once. An arm that
reaches its own cap (its plan plus 2) stops alone. The exit code is 0 when every check passes, 1 when a check
fails, 2 for a bad argument or variable, and 3 when nothing failed but a precondition did not hold or the
kill switch or the safeguards stop fired (INCONCLUSIVE).
`VERIFY_J_FAKE=1` runs it against a local upstream instead and checks only the harness; `VERIFY_J_SIM_BREAK_READ=1`,
`VERIFY_J_SIM_SHORT_READ=<tokens>`, `VERIFY_J_SIM_DROP_THINKING=1`, `VERIFY_J_SIM_NO_SESSION_ID=1` and
`VERIFY_J_SIM_SAFEGUARD=<t1|t2|t3>` (the first request of that step is answered with a refusal) bend the fake run:

```
VERIFY_J_FAKE=1 VERIFY_J_LEDGER=<file> node verify/pi-native-verify.mjs J
```

What the billed runs of section J show: the resident arms send one request per pi call, and both
request-count checks pass (no request after the teardown). The 4.6 read check passes: the judged requests of the
4.6 resident arm leave 0 tokens unread. The 5.5 read check passes too: each judged request of the 5.5 resident
arm leaves 0 tokens unread (ratio 1.000), while each flattened call after the first, in the control arm that has
since been removed and in the arm with the shipped ending alike, leaves a gap of up to several hundred tokens unread. The size of that gap has
changed between CLI versions and is not always the same on every call; why it changed is not known. An earlier
version of the 5.5 read check judged by a ratio (at least 0.9 of the previous request's read plus write) and was
INCONCLUSIVE, because the flattened control read back about 0.96 of the previous call too, which is why the check
counts unread tokens. That the flattened path reads the conversation back at all disagrees with the 5.5 row
under [Prompt caching](#prompt-caching) (why it changed is not known).

The beta-header check (the `thinking-binding-controls-2026-08-01` beta header) judges the requests of that arm
that resend a thinking block: it passes when every one of them is answered 200 with `input_transformations []`,
and fails when one is answered 400 or carries a non-empty `input_transformations`. A run in which none of them
resends a thinking block, or in which a response carries no `input_transformations` field, is INCONCLUSIVE. Whether
the resend happens varies from run to run, and the 5.5 resident arm without the header resends in some runs too, all
answered 200 (recorded only). The runs save no request bodies, so whether their requests carry the CLI's `<total_tokens>`
line is not known.
