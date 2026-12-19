# Test Constraints

Facts about the world outside this repository that the test suite depends on.

Test files here carry no prose comments. When a test's shape is driven by
something that cannot be read out of the source — a platform default, a
third-party cost, a measured external limit — that fact is recorded here
instead.

What belongs here, and what does not:

- Belongs: if this test were deleted and rewritten from scratch, the author
  would **not** rediscover this fact by reading the code.
- Does not belong: anything internal to a test (fixture design, case numbering,
  why a mock is shaped a certain way). That dies with the test.

Every entry states when it was observed and how. A constraint with no
provenance cannot be re-checked; do not add one.

This document is allowed to go stale. Nothing verifies it against the test
suite, on purpose. If you find an entry that no longer applies, delete it.

## Platform: Windows

### Python's `print()` emits CRLF

Line endings from a spawned Python process are `
`, not `
`. Any parser
consuming that output must tolerate or strip the carriage return — a mock that
emits a bare `
` passes while the real thing ships a value with a trailing CR.

Pinned by `packages/llm-wiki/src/resolve-root-sid.test.ts`.

### Killing `uv` does not release its Python child's stdio pipes

On Windows, killing the `uv` process can leave the Python grandchild alive and
holding the inherited stdio pipes open, so the parent never sees `close` or
`error`. A timeout has to reject on the timer itself, not from inside a
`close` handler.

Pinned by `packages/llm-wiki/src/exec-bridge.test.ts`.

## Third-party runtimes

### `uv` bootstraps on first invocation

The first `uv run --script` call in a fresh environment pays a one-time cost to
resolve and create the run environment. Warm it once before measuring anything,
and allow a generous timeout on the cold path, or per-test timing measures the
bootstrap rather than the CLI under test.

Pinned by `packages/llm-wiki/src/cli-contract.test.ts`.

### `@anthropic-ai/claude-agent-sdk` is expensive and not CI-stable

Importing the SDK costs roughly 3 seconds per test file. Driving it far enough
to trigger the async model-list refresh additionally requires an installed and
authenticated `claude` binary and a network round trip of roughly 15 seconds.
Neither is available or stable in CI, so behavioural coverage of anything behind
that import has to be bought deliberately rather than assumed.

Not pinned by a test: the tests that would have exercised anything behind that
import were replicas of module-local code and have been deleted.

### The bundled-host cleanup-set shape is unreachable under vitest

A bundled host defers session-resources initialisation behind a lazily-imported
module, which is what produces the uninitialized-cleanup-set state. Loaded as
plain ESM under vitest, the real module initialises its `Set` eagerly, so that
branch can only be reached through a mock.

Pinned by `packages/child-session-core/test/terminate-child-session.test.ts`.

### pi marks a virtual model with an api id that pi-coding-agent does not export

A virtual model registered with `registerVirtualModel()` is a catalog entry whose
`api` is `pi-virtual` (pi `core/virtual-models.ts`, `VIRTUAL_MODEL_API`). The
constant is not exported, and the `ModelRegistry` facade an extension receives
has no `getPhysicalModel`, so `resolveInheritedModel` names the id itself. The
test registers a virtual model in a real `ModelRuntime` and expects the helper
to recognise it, so a renamed id fails there instead of silently disabling the
replacement. Observed 2026-10-17 by reading pi v1.1.0 and by running that test.

Pinned by `packages/child-session-core/test/inherited-model.test.ts`.

## Claude Code CLI behind the claude-agent-sdk provider

The entries below describe the `claude` binary bundled with
`@anthropic-ai/claude-agent-sdk`, as seen on the wire. Observations were made
on 2026-10-07 with SDK 0.3.286 (CLI 2.1.286) on Windows 11, with the CLI logged
in through a Claude subscription; the one entry that is read from documentation
and not observed says so. "Fake server" means a server on 127.0.0.1 that
`options.env.ANTHROPIC_BASE_URL` points the CLI at; it answers either 400 or a
minimal valid streaming reply, so no request reaches the API. Only request
bodies and the `anthropic-beta` header were read; the auth header was not.

### The CLI forwards more than four `cache_control` entries

The API allows four `cache_control` breakpoints per request. When the prompt
handed to `query()` already carries five, the CLI still adds its own and sends
the lot: the body had seven entries (two in `system`, five in `messages`), and
the CLI's own entry replaced the one on the last injected block. A provider that
adds `cache_control` itself cannot count on the CLI to stay under the limit.

Observed with model haiku, streaming input of one user message made of text
blocks, five of them marked `cache_control: {type: "ephemeral"}`, fake server
answering 400; the entries were counted over `tools`, `system` and `messages` of
the `/v1/messages` body. The replacement of the last injected block's entry was
seen in a one-off run, not in the script.

Pinned by the "five cache_control blocks injected" control arm of section G in
`packages/claude-agent-sdk/verify/pi-native-verify.mjs`. That script is run by
hand and is not part of the vitest suite.

### `CLAUDE_CODE_PROMPT_CACHE_TTL=5m` and `FORCE_PROMPT_CACHING_5M=1` both make every CLI-attached entry 5 minutes

With either variable the CLI writes each `cache_control` it attaches without
`ttl` (the API default, 5 minutes) and drops `extended-cache-ttl-2025-04-11`
from the `anthropic-beta` header. With neither set it writes `ttl: "1h"` on
every entry and sends that header. The result for the three entries of a request
that carries no injected `cache_control`:

- nothing set: `ttl: "1h"` on all three, header present
- `CLAUDE_CODE_PROMPT_CACHE_TTL=5m`: no `ttl`, header absent
- `CLAUDE_CODE_PROMPT_CACHE_TTL=1h`: `ttl: "1h"`, header present
- `FORCE_PROMPT_CACHING_5M=1`: no `ttl`, header absent

Observed with models claude-sonnet-4-6 and claude-sonnet-5-5 (the two gave the
same result), streaming input, `title` set, `persistSession: false`, fake server
answering a minimal valid streaming reply; one request per variable setting.
The `ttl` column was also read, with model haiku and a 400-answering fake server,
by section G.

Not observed: API-key, Bedrock, Vertex or Foundry authentication. The CLI's own
help text, read from strings in the binary and not from the wire, says the
automatic choice is 5 minutes there and 1 hour for a subscription within its
usage limit.

Pinned by the TTL arms of section G and by the `promptCacheTtl` tests in
`packages/claude-agent-sdk/test/prompt-cache.test.ts`.

### `FORCE_PROMPT_CACHING_5M` beats `CLAUDE_CODE_PROMPT_CACHE_TTL=1h`, and its name is matched without regard to case on Windows

With `FORCE_PROMPT_CACHING_5M=1` and `CLAUDE_CODE_PROMPT_CACHE_TTL=1h` in the
same environment, every entry has no `ttl` and the beta header is absent, the
same as with the force variable alone. A force variable spelled in lower case
(`force_prompt_caching_5m=1`) forces 5 minutes too, so removing it from a
child environment has to compare names case-insensitively.

Observed on Windows only. The header and the combination were read with the
fake server described above (models claude-sonnet-4-6 and claude-sonnet-5-5);
the lower-case name with model haiku and a 400-answering fake server. Linux and
macOS were not tried. For the TTL variable's own name only one pair was tried:
`claude_code_prompt_cache_ttl=5m` next to `CLAUDE_CODE_PROMPT_CACHE_TTL=1h` in
one environment gave `1h` in both insertion orders.

Pinned by the "FORCE_PROMPT_CACHING_5M=1 with promptCacheTtl 1h" arm of section G
and by the `FORCE_PROMPT_CACHING_5M` tests in
`packages/claude-agent-sdk/test/prompt-cache.test.ts`.

### On claude-sonnet-5-5 and claude-opus-5-5 the first request of a session carries the conversation breakpoint on a trailing system message

The first request of a `query()` ends with a `role: "system"` message of one
block (the Environment text) that holds the only conversation-side
`cache_control`; the user message carries none, and the beta header lists
`mid-conversation-system-2026-04-07`. On claude-sonnet-4-6 there is no system
message in `messages` and the breakpoint sits on the last block of the last user
message. The provider starts a new `query()` for every turn and flattens the
history into one user message, so every request is a first request. Written
into the cache, a 5.5 conversation is then never matched by the next turn, and
only the part before the conversation (tools and system) is read back. In a
single resident `query()` with one user message per turn the shape changes from
the second request on: the Environment stays in `messages[1]` as a plain string
and the breakpoints move to the latest turn, and the conversation is read back.

Observed in two ways. Shape: fake server, model claude-sonnet-5-5 against
claude-sonnet-4-6, one request each (`user` of 3 blocks plus a `system` of 1
block carrying `cache_control`, against one `user` of 6 blocks carrying it on the
last), and the three flattened-history turns of section H's free phase. Billing:
three turns of a synthetic history through a relay to the real API, value
`result.usage`, `cacheRead / cacheWrite` per turn:

- claude-sonnet-5-5, flattened history: 0 / 8,246, then 3,177 / 7,365, then 3,177 / 9,661
- claude-sonnet-4-6, flattened history: 0 / 5,899, then 5,899 / 1,274, then 7,173 / 1,274
- claude-sonnet-5-5, one resident query: 0 / 7,376, then 7,139 / 3,896, then 11,035 / 3,664

The CLI chooses this placement by model id; no environment variable that turns it
off was found.

Pinned by section H in `packages/claude-agent-sdk/verify/pi-native-verify.mjs`:
its claude-sonnet-5-5 arm is expected to show no incremental read and fails if it
does. Section H is billed and is run by hand.

### A turn that adds more than 20 blocks to a flattened history may miss the previous cache entry

Anthropic's prompt-caching documentation (read on 2026-10-07, in the copy
bundled with the claude-api skill) says a breakpoint looks back at most 20
positions for an earlier entry, and that only consecutive `tool_use` blocks, and
consecutive `tool_result` blocks, each count as one position. The provider sends
text blocks only, so every block is a position, and the layout of the provider
before the change added `2 + 2 * k` blocks for a turn of `k` parallel tool
results (26 for 12).

Observed on this provider on 2026-10-07, in one run (SDK 0.3.286, CLI 2.1.286,
Windows, Claude subscription). Section H, billed, 12 requests (per arm one
unmeasured warm-up and three measured turns), model claude-sonnet-4-6, value
`result.usage`, `cacheRead / cacheWrite` per turn; the 12 parallel results are
added at turn 2:

- shipped layout (1 block added at turn 2): 0 / 3,344, then 3,344 / 6,122,
  then 9,466 / 664
- pre-change layout (26 blocks added at turn 2): 0 / 3,345, then 0 / 9,467,
  then 9,467 / 664

The first turns of the two arms are the same request (token totals 3,347 and
3,348), and the turn-2 requests differ only in how the same text is split into
blocks. The pre-change layout read nothing at turn 2 and the whole previous
entry at turn 3 (4 blocks added); the shipped layout read the previous entry
back at both turns. The miss follows the block split of the turn (how many
blocks it adds, and where they start and end), and the cache of that arm works
at turn 3. Nothing in the numbers isolates 20 as the threshold: only 1 and 26
added blocks were run.

Not observed: the wire of the billed requests (the free phase's wire, read from
a fake server, was checked and the same code and options are assumed), numbers
of parallel results other than 12, models other than claude-sonnet-4-6, a
production-size system prompt and tool list (section H uses a 217-character
system prompt and no tools), and a repeat of the run. An earlier run of section
H without a warm-up (03:04 UTC the same day) was inconclusive for the control:
the first request of its shipped arm was 28 tokens shorter than the control's,
and the shipped arm's second turn read nothing too. Section H now sends one
unmeasured warm-up per arm and reports INCONCLUSIVE when the first turns of the
two claude-sonnet-4-6 arms differ by more than 15 tokens in total; whether the
warm-up is what removed the difference is not known.

Pinned by the control arm of section H (the pre-change layout must not read back
at the 12-result turn, the shipped layout must), by the wire check there that
the two layouts add 1 and 26 blocks, and by its precondition on the first turns
of the two claude-sonnet-4-6 arms. Section H is billed and is run by hand.

### A prompt whose last text block starts with `/` loses two of the CLI's four leading reminder blocks

The CLI puts four `<system-reminder>` blocks in front of the prompt in the user
message (Environment, model, context note, date). When the last text block of
the prompt starts with `/`, it sends only the last two: the Environment and model
blocks are missing. The reminders come first, so every request after the first
one without them has a conversation prefix that starts differently, and a cache
entry written under one shape cannot be read under the other.

Observed with claude-sonnet-4-6, fake server answering a minimal streaming reply,
one request per variant, `title` set, `persistSession: false`. A last block
starting with `//` or with a single `/` triggers it, alone or after other blocks;
a block starting with `//` that is not the last one, a last block that starts
with a space before the `//`, and a `//` later in the text do not. It was found
because a synthetic tool result starting with `// path` made one arm of a
three-turn run carry two reminders in one turn and four in the others.

Not checked: claude-sonnet-5-5, whether the CLI treats such a prompt as a slash
command, any effect on the answer or on billing, and how often a provider prompt
ends with such a block (the last block is a user message's text, or the run of
the last assistant message and tool results, which starts with a label).

Pinned by the check in section H's free phase that every turn of an arm carries
the same leading reminders; the section H history avoids text starting with `/`.

### Section G's no-title control needs a prompt of some length, and an unset `persistSession` leaves both prompts on disk

Without `title`, a 6-character prompt ("Say OK") drew no session-naming request
while a 74-character sentence drew one; the length between the two where it
starts is not known. A control that expects the naming request must therefore
use a longer prompt, or it passes for the wrong reason. Observed with model
haiku, streaming input, fake server answering 400, `persistSession: false`.

Without `persistSession: false` the run wrote one `.jsonl` under
`~/.claude/projects` (under `$CLAUDE_CONFIG_DIR/projects` when that is set) that
contained both the system prompt and the user prompt; they were found by a nonce
placed in each. Observed with the same setup, by listing the directory before
and after the run and searching the changed files.

Pinned by the no-title control and the transcript arms of section G.

## Claude Code CLI as a resident session behind the claude-agent-sdk provider

The entries below describe the bundled `claude` binary when one streaming-input
`query()` is kept alive and the MCP tool handlers of the provider wait for pi's
results (`residentSession: "on"`). They correspond, in this order, to the probes Q1
to Q5 in section 0.2 of the resident-session design note
(`_projects/pi-extensions-dev/project-notes/specs/agent-sdk-d4-resident.md` in the
pi workspace, outside this repository). They were observed on 2026-10-07 with
SDK 0.3.286 (CLI 2.1.286, read from the billing header), Node v24.18.0 and Windows
11, model claude-sonnet-5-5, in free probes against a fake server: a server on
127.0.0.1 that `options.env.ANTHROPIC_BASE_URL` points the CLI at and that answers
with SSE (a text block or a tool_use, never thinking), so no request reaches the
API. Unlike the section above, the probes used a fake API key and an isolated
`CLAUDE_CONFIG_DIR`, not a subscription login, so the reminder blocks that OAuth
adds to the first user message were not present. The options copied `queryOptions`
of `index.ts` with `allowedTools: ["mcp__cc__read", "mcp__cc__bash"]` added and
`canUseTool` removed (thinking adaptive, effort high). The `CLAUDECODE`,
`CLAUDE_CODE_*` and `ANTHROPIC_*` variables of the calling shell were removed, and
each arm was one run. The probe scripts lived in a scratch directory and were
deleted after the run, so they cannot be re-run; each entry names the checks that
observe it again.

### Closing a session whose tool handler is waiting needs `interrupt()` and the `result` before `close()`

While an MCP tool handler waited for its result, `close()` on its own was followed
by one more `/v1/messages` request: the CLI's answer to the interrupted tool call
(a `tool_result` reading "The tool call was interrupted…"). `interrupt()`, then
waiting for the `result` message (subtype `error_during_execution`), then `close()`
was followed by no request, neither after the interrupt nor after the close. After
an `interrupt()` the handler's `signal` aborts within milliseconds and the session
stays usable for the next turn.

Observed in the design probe: close only, 1 request; interrupt, wait for the
`result`, close, 0 requests. Observed again later the same day (16:02 to 16:29
UTC), 5 runs per arm: interrupt during the handler wait, 0 requests after the
interrupt and after `close()` (5 of 5); `close()` only, as control, 1 request 10 to
15 ms after the `close()` (5 of 5). An interrupt in the middle of a streamed text
response and of a streamed tool_use response also gave 0 requests (5 of 5 each).

Not observed: the timing of the real API, thinking blocks in the stream, an
interrupt after the second turn of a session.

Pinned by the "resident teardown" and "resident abort" tests of
`packages/claude-agent-sdk/test/resident-session.test.ts` (the SDK is mocked there,
so they fix the call order, not the absence of the request), and by the "no request
after any teardown" and "AC4-16 ... with no request after it (Q1 on the shipped
path)" checks of section I in `packages/claude-agent-sdk/verify/pi-native-verify.mjs`.
That section is run by hand and is not part of the vitest suite. The process-exit
hook of the provider can only call `close()`, because it cannot await an interrupt,
so it accepts this one request.

The flattened path (`residentSession` unset or `"off"`) ends a `tool_use` call in
the same order (wait for the handler call, `interrupt()`, the `result`, `close()`).
Pinned there by the "flattened tool turn" tests of
`packages/claude-agent-sdk/test/resident-session.test.ts` (SDK mocked; call order
only) and by the "step 10 / U14" check of section I, whose control arm runs the
same script with `PI_CLAUDE_AGENT_SDK_FLAT_WAIT=off` (the earlier break and
`close()`) and must show one extra request per `tool_use` call. On the fake server
(2026-10-08, one run) the shipped ending sent 8 requests for 8 calls and the
control 10. The `off-fixed` arm of the billed section J records the same count on
the real API without a verdict (4 requests for 4 calls, 2 of them `tool_use`, one
run on 2026-10-08).

### A pushed user message whose text starts with `/` runs as a slash command unless it carries `client_composed: true`

A user message pushed to the streaming input with the text `/compact` was run by the
CLI as the slash command: a `compact_boundary` message came out, and in place of the
turn a summarizing request (system text beginning "CRITICAL: Respond with TEXT
ONLY…", 3 `cache_control` entries) was sent. The same text with
`client_composed: true` arrived as ordinary text (4 `cache_control` entries, the
usual shape). `/path/to/file.ts explain this` arrived as text with and without the
flag. An ordinary sentence gave the same `messages` (equal hash) with and without
the flag.

Observed in the design probe, one request per variant. Observed again in section I
(2026-10-07, 21:01 to 21:09 UTC): the SDK used directly, `/compact` without the flag,
gave `compact_boundary` 1 and 1 summary request; with the flag, 0 and 0. The
provider puts the label `USER:\n` before the text of a delta, and in that run the
label alone also kept `/compact` from running (`compact_boundary` 0); the effect of
the flag by itself is therefore shown only by the two SDK-direct arms.

Not observed: other slash commands, and OAuth.

Pinned by the AC4-11 checks of section I (the provider arm, the SDK-direct arm
without the flag as control, and the SDK-direct arm with it) and by "pushes exactly
one client_composed message per later call, labelled like the flattened prompt" in
`test/resident-session.test.ts`.

### A user message pushed while a tool handler waits is folded into the one request that releasing the handler sets off, as a trailing system message

With a handler waiting, pushing a user message sent no request until the handler was
released. After the release exactly one request went out, ending
`assistant(text, tool_use)`, `user(tool_result)`, `system(text)`. The `system`
message reads "The user sent a new message while you were working:\n<text>\n\nThis
is how Claude Code surfaces messages …" and carried `cache_control`.
`shouldQuery: false` on the pushed message gave the same result. On the next turn
that system message kept its position and its text and changed from a block to a
plain string (the change the Environment text undergoes too), and every earlier
message was identical.

Observed in the design probe, one run. Observed again in section I on the shipped
path (2026-10-07, 21:01 to 21:09 UTC): one request, and the pushed text was the 4th of
5 messages, with role `system`.

Not observed: how much of the conversation the next turn writes again once the
system message has become a string, and OAuth.

Pinned by the steering checks of section I and by "pushes a user message that
follows the tool results before it releases the handler" in
`test/resident-session.test.ts`.

### Without `_meta["anthropic/maxResultSizeChars"]` the CLI replaces an MCP tool result of about 50,000 characters or more, and writes it to a file even with `persistSession: false`

A result of 41,000 characters of text arrived unchanged; 51,200 characters and more
were replaced by a `<persisted-output>` block (an excerpt of about 2,300 characters
and a file path). The full result was written to
`<CLAUDE_CONFIG_DIR>/projects/<cwd>/<session>/tool-results/<id>.json` although
`persistSession` was `false`. `MAX_MCP_OUTPUT_TOKENS=1000000` changed nothing (a
310 KB result). Two parallel results of 35,800 characters each, without `_meta`,
arrived unchanged. With `_meta: {"anthropic/maxResultSizeChars": 10000000}` on the
tool definition, 153,600 characters, and two parallel results of 307,200 characters
each, arrived unchanged; 614,400 characters were replaced.

The ceiling was then found by bisection on the same day (16:02 to 16:29 UTC): with
`_meta`, 500,000 characters arrived unchanged and 500,001 were replaced (a
`<persisted-output>` of about 2,270 characters and one file in the config
directory), for ASCII content (11 + 2 tries) and for mixed content (English words,
digits, JSON fragments, hiragana; 4 tries). What is counted is characters, not
tokens. Strings in the CLI binary suggest that it reads the key only for a finite
positive number and takes the smaller of that value and a ceiling; that was read
from minified code and not observed beyond the values above.

Not observed: whether several parallel results are added up against the ceiling
(2 × 307,200 passed with `_meta`), and images.

Pinned in section I by the AC4-12 control (the SDK used directly, no `_meta`, a
60,000-character result: replaced by a `<persisted-output>` of 2,322 characters) and
the AC4-14 control (the SDK used directly, 614,400 characters with `_meta`: a file
appears in `tool-results/`). The shipped path is checked there too: 60,000 and
exactly 300,000 characters (`RESULT_INLINE_LIMIT`) pass, 300,001 falls back, and
nothing is written to the config directory. "keeps the inline limit below the size
at which the CLI replaces a result" in `test/resident-session.test.ts` keeps the
limit under 500,000.

### Text and image tool results reach the model as `text`, `image`; `isError: true` turns the content into a string and drops the image; handlers without `readOnlyHint` run one at a time

A tool result of a text block and an image block arrived in `tool_result.content` as
`text`, `image`. With `isError: true` the content became a string and the image was
dropped. Two tools called in one response, without `readOnlyHint`, had their
handlers called one after the other (13 ms apart), and the `tool_result` blocks came
back in `tool_use` order. With `readOnlyHint` the handlers ran concurrently (started
1 ms apart) and the results came back in completion order; that was seen in an
earlier probe of the same day, one run.

Observed in the design probe, one run per variant. Observed again in section I on the
shipped path (2026-10-07, 21:01 to 21:09 UTC): the image arrived with the same data;
an error result kept its text, with content a string and the image dropped; an empty
result arrived as the string `(mcp__cc__read completed with no output)` without
`is_error`; results that pi delivered in reverse order came back in `tool_use` order,
each id with its own result.

Not observed: results with several images, and OAuth.

Pinned by the K11, Q5 and K3 checks of section I and by the "converts %s" cases in
`test/resident-session.test.ts`, which fix what the provider hands over (an image
stays on an error result; dropping it is done by the CLI).

## Measured model specs

The three entries below were all measured on 2026-08-02 against a live
`pi --list-models` run.

### `modelUsage` cache keys are wire ids, except when the alias carries a suffix

A plain alias resolves to a wire id (`haiku` → `claude-haiku-4-5-20251001`) and
the cache is keyed by that wire id. An alias carrying a bracketed variant suffix
keeps the suffix verbatim in the key (`claude-opus-5[1m]`). Spec lookup has to
try both.

Not pinned by a test: the spec-resolution logic is module-local and the test that
covered it was a replica, since deleted.

### `getContextUsage` and `modelUsage` genuinely disagree on the context window

`getContextUsage` reports the **effective** window; `modelUsage` reports the
spec-level one. For sonnet they differ: 967,000 against a nominal 1,000,000.
Compaction must budget against the effective figure, so the alias-keyed
(`getContextUsage`) entry wins for `contextWindow`.

Not pinned by a test: the spec-resolution logic is module-local and the test that
covered it was a replica, since deleted.

### `maxOutputTokens` never appears under an alias key naturally

The piggyback probe writes `maxOutputTokens` only under the wire id. An alias
value for that field can therefore only come from tampering or a legacy cache;
it was reproduced by hand-seeding a sentinel into a live `pi --list-models`
check. The wire-id entry is the field's only real source and must win.

Not pinned by a test: the spec-resolution logic is module-local and the test that
covered it was a replica, since deleted.
