# @gigamori/pi-btw

A pi coding agent extension that adds `/btw` — an **ephemeral side question**, the analogue of Claude Code's `/btw`, answered by a one-message fork.

`/btw <question>` answers a quick aside that:

- inherits the **current conversation context**,
- can use **read-only tools** (`read`, `grep`, `find`, `ls`) to check what the conversation does not hold; no `bash`, no web tools,
- keeps the **question and answer out of the session** unless you choose to keep them: by default they leave no message, and the fork it runs in leaves no file. `a` (Append) writes the question and the answer into the current session; `f` (Fork) writes them into a new one. What the side question consumed is recorded in the current session however it ends, as usage entries (see How it works),
- takes **one message** (no follow-up),
- shows only the **final answer** in a **dismissible overlay**, and
- runs on its **own AbortController** — dismissing (Esc) stops only the side question, never anything else.

> **Note:** `/btw` also works while the agent is still streaming a response. pi runs a registered extension command as soon as it is submitted instead of queueing it, so the side question runs alongside the main turn without interrupting it. A host that hands the text to the steer/follow-up queue instead (the `steer()` / `followUp()` API) gets `Extension command "/btw" cannot be queued …`; there, run `/btw` after the main turn finishes.

## Usage

```
/btw why did that test start failing?
```

While the question runs, the overlay shows the tool in use on one line. Tool results are not shown. An ending without a plain answer says why: no text from the model, the output limit, the limits below, an abort, or an error.

Overlay keys:

- `c` — copy the final answer to the clipboard (via OSC 52; works in the local terminal even over SSH). The overlay stays open.
- `a` — append: write the question and the answer into the CURRENT session, as a user message and an assistant message, and keep going from there. Only the text of the answer is written (no thinking, tool calls or tool results). The assistant message names the main session's model and carries no usage of its own: the side question's consumption is recorded as usage entries just before the two messages, so it counts once. Because it is an ordinary assistant message, the model, compaction and `/tree` summaries all see it as one, and so does a resume. Requires a persisted session (not `--no-session`) that has at least one user or assistant message (the session file exists on disk), and a finished answer: while the answer is still generating, or after a run that ended without one, `a` writes nothing and the overlay stays open. The write waits for the main turn to finish; if the session is not idle by then (a queued message has started a turn), nothing is written and `/btw` says `session busy, not appended`. The session is then re-opened from its own file (see Limitations).
- `Enter` / `Esc` — dismiss: no message is written to the session; what the side question consumed is recorded as usage entries
- `f` — fork: write the question, the tool exchanges and the answer as a real turn into a NEW session that inherits the parent conversation, writing no message to the parent (what the side question consumed is recorded there as usage entries), then switch the live UI to that fork so you land in it. Requires a persisted session (not `--no-session`) and an answer: if the answer is still generating, or the run ended without one, `f` writes nothing and notifies `/btw: no finished answer to fork`. As a safeguard, if the session is not idle by the time you fork (a queued message has started a turn), it does not switch and points you at `pi --resume` instead (see Limitations).

### Explicit mode / role (opt-in)

By default `/btw` applies no role-mode framing. A mode/role is applied to the side question **only** when the `/btw` arguments themselves carry an explicit slug (colon form, via [`@gigamori/pi-role-mode`](../role-mode)):

```
/btw mode:debug why does X crash
/btw role:"senior engineer" review this approach
```

The slug is stripped from the question, and the corresponding text is appended to the side session's system prompt, for this one question only. Nothing is appended to the parent session, and a fork does not keep it.

The modes come from role-mode's files, read again at each `/btw` (so an edit applies to the next side question): the bundled defaults, `<agentDir>/extensions/role-mode/modes.yaml`, and `<cwd>/.pi/extensions/role-mode/modes.yaml` only when pi trusts the project (`ctx.isProjectTrusted()`; see the role-mode README). In an untrusted project a mode defined only in the project-local file is unknown to `/btw`, and the question gets no mode text; `/btw` itself shows no warning (the role-mode extension, when loaded, warns at `session_start` that the file was not read).

## How it works

- `pi.registerCommand("btw", …)` — a slash command. pi runs it as soon as it is submitted, even while the agent is streaming (`AgentSession.prompt()` handles extension commands before its streaming check), so `/btw` can be asked mid-turn without interrupting the main turn.
- Session: an in-memory `SessionManager` holding a copy of the parent branch, with a session id of its own, run through the real agent loop by one `prompt`. So the model sees the parent's conversation and prompt, as on a normal turn, with the tool set narrowed.
- Tools: an allowlist, applied to the child session's active tools. A call to any other tool is not executed; the model gets an error result.
- Extensions: the child loads only the entries the host marks mandatory (its guards), through `CreateBtwOptions.childExtensions`. Without that option it loads none. The model's provider is synced from the host's registry either way.
- Compaction: off in the child, in memory only. The user's settings file is not written. A context too large for the model comes back as an error in the overlay.
- Limits: 12 model calls and 300 seconds.
- Usage: when the side question ends, however it ends (dismissed before or after the answer, including the host's Close, `a`, or `f`), what the child consumed after the copied parent branch is recorded in the session that asked with `pi.appendUsage`: one usage entry per provider/model, with `kind: "btw"` and no `note`. The session's totals then include it, and its tree shows the entry. On a dismiss the record is made once the run has stopped; if the session was replaced in the meantime (a stale `pi`), that record is dropped with a warning. On `a` it is made before the append, so the usage entry is an ancestor of the two messages. On `f` it is made after the fork file is written and before the switch, so the fork holds no copy of it (the fork's own copy of the run carries the usage); it is also made when no fork file could be written.
- Parent session messages: the handler never calls `appendMessage` / `sendMessage` on the live parent session. Append is the one message write to the parent, made only on `a`: a separate `SessionManager` opens the parent file, positions on the live leaf, appends the two messages, and `ctx.switchSession(<the same file>)` re-opens it so the live session reads them back. btw puts no wait of its own between the append and the switch; the host reads the file again only after its own wait, and a write the live session makes in that gap (for example a cache-warm usage entry) becomes the leaf, which leaves the two messages off the active branch (not handled).

## Peer dependencies

`@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`, `@earendil-works/pi-tui` and `@gigamori/pi-role-mode` are **peerDependencies** — provided by the host. The extension runs inside the host pi process and uses the runtime exports of pi-coding-agent (session services, `SessionManager`, agent-dir lookup, overlay border and markdown theme), pi-tui (overlay components, key matching) and role-mode (slug handling), and only the types of pi-ai. `@gigamori/pi-child-session-core` is a regular dependency, as for the subagent and skill-fork packages. The published package ships `dist/` + `README.md` only. Deploy it as an installed package so the peers resolve to the host. (This mirrors how `@gigamori/pi-role-mode` is shipped.)

## Limitations

- Requires an interactive overlay surface; in headless / SDK-only **and RPC** modes `ctx.ui.custom()` is a no-op, so `/btw` notifies that the overlay is unavailable and returns without recording.
- Not low-cost on long conversations: each `/btw` sends the full context, and the system prompt differs from the main session's (narrowed tools, no skills), so the first one does not expect to read the parent's prompt cache. Later ones can read what earlier ones cached, where the provider caches across sessions.
- Read-only limits what the tools do, not where they read: they are not confined to the working directory unless a host guard does that.
- Extension tools (for example `lsp_*`) are not available in the side session.
- Direct `anthropic-messages` and Bedrock have not been run with this path.
- `a` append re-opens the current session file with `ctx.switchSession`, like a switch to another session. The host must support a switch to the session's own file by reading it again: pi's own TUI does. A host that only re-selects the open session, or refuses the switch, leaves the entries in the file but not in the live session; `/btw` then reports a cancelled switch, or shows nothing, and the entries stay in the file only. If the live session writes anything afterwards (the next prompt, for example), the new entry follows the old leaf, so when the session is opened again the two messages sit on a side branch that `/tree` shows. Because the session is re-opened, whatever the host does on a session switch happens (extensions are reloaded and their in-memory state starts over; for example, MCP servers restart, and the first prompt after an append may wait for them to connect). If a `session_before_switch` handler cancels the switch, `/btw` says so, and the file already holds the entries. `ctx` is stale after the switch, so btw itself shows no confirmation (pi's TUI shows its usual "Resumed session" message): the new messages appearing is the confirmation.
- `a` append keeps only the text of the answer, so the tool calls the side question made are not in the session (`f` fork keeps them). The message carries the main session's current model (`ctx.model`), which is normally the model that answered.
- `f` fork requires a persisted session (not `--no-session`). The fork file is created at the SessionManager layer (`createBranchedSession` + `appendMessage`, file-write only) so the parent file on disk is never touched; the auto-switch to it is best-effort on top of that durable file. It is **not** created via `ctx.fork()`: verified on-device, `ctx.fork(leaf)` deadlocks (never resolves) when invoked from within the extension's own command handler, and requires a *user*-message entry. The switch itself uses `ctx.switchSession(forkPath)`, which — unlike `ctx.fork` — does **not** deadlock here. Caveats: (1) if the session is busy (not idle, or messages queued) when you fork, it does not switch — the fork file still exists and you resume it with `pi --resume`; (2) the switch reports as a `resume` (not a `fork`) to other extensions, so fork-aware extensions (e.g. project inheritance) do not treat it as a fork.

## Build / test

```
pnpm run build
pnpm run test
```

Peer dependencies (provided by the host pi): `@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`, `@earendil-works/pi-tui`, `@gigamori/pi-role-mode`.
