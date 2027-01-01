# llm-wiki pi extension

This README is for developers of the package. To learn how to use llm-wiki, read
[the llm-wiki page of the pi-studio manual](https://github.com/gigamori/pi-studio/blob/main/docs/manual/en/llm-wiki.md)
([Japanese](https://github.com/gigamori/pi-studio/blob/main/docs/manual/ja/llm-wiki.md)).

## Common layer provenance

- Source: `ai-agent-toolkit/plugins/llm-wiki/`, the Claude Code plugin ("CC" in this README).
- Pin: CC commit `1057062`, set as `_SYNC_REF` in `scripts/check_copy_rule.py`.
- Copied from CC: the Python layer (`llmwiki/`, `bin/`, `templates/`, `tests/`, `pyproject.toml`,
  `uv.lock`). "Copy rule" below says how, and lists the files that differ.
- Written for pi: everything in `src/`. CC's `skills/`, `agents/` and `hooks/` are not copied; what
  pi needs from them is ported by hand. If a re-copy changes the arguments, output or exit codes of
  a verb that `src/` calls, change `src/` in the same commit. Otherwise the shipped prompts and
  tools call the new driver the old way.
- `/wiki-init` copies `templates/` into a new wiki once. A re-copy does not change existing wikis.

Record what a re-copy changed and what was measured in its commit message, not here. The entries
this section used to hold for past re-copies are in
`git log -p -- packages/llm-wiki/README.md` (run from the repository root).

### CC features pi does not use

| CC feature | What pi does instead, and why |
|---|---|
| `apply-finish` verb | The Stage2 worker's `wiki_write` tool runs `ingest-apply`, and the orchestrator runs `finish`. `apply-finish` reads the page manifests from files; `wiki_write` sends its manifest on STDIN, so pi has no manifest file to pass. |
| `manifest_paths` in the output of `plan-fanout` | Ignored, for the same reason. |
| `sweep-start` and `sweep-next` verbs | The orchestrator runs the loop over files or sessions itself, one verb per call. The sweep verbs read Stage replies that a CC hook (`hooks/wiki_sweep_capture.py`) saves to files, and pi has no such hook. |
| `floor-check --new-candidates-file` and `--candidates-file` | `/wiki-lint` pipes the candidates to `floor-check` on STDIN. The file form would add a write outside the wiki to a command that is meant to be read-only. |
| `hooks/wiki_marker_inject.py` | `src/index.ts` handles the markers and injects `[wiki-active]`. |
| Read guard, note offer, `reads` verb | See "Searching, articles and the filing range" below. |

## Copy rule

The directories `llmwiki/`, `bin/`, `templates/`, `tests/` and the files `pyproject.toml`, `uv.lock`
are a bit-for-bit copy of the CC upstream (`ai-agent-toolkit/plugins/llm-wiki/`) — **after normalizing
line endings** (the CC repo stores several of these files CRLF, pi's LF; content is otherwise
identical) — **except for the paths listed in the two tables below**: files excluded outright
(never copied), files whose *comments/docstrings only* are adapted to pi, and files whose *code* is
intentionally different.

Do not modify tier-A (bit-for-bit) or tier-B (adapted) files directly — apply changes upstream first
(DEC-D/DEC-F), then re-copy and re-apply the adaptations. Tier-C files are pi's own content going
forward and may be edited directly.

**This is enforced, not just documented.** `scripts/check_copy_rule.py` (run with
`pnpm run check:copy-rule`) is the single
source of truth for which files are tier B (`ADAPTED_FILES`) or tier C (`EXCLUDED_CODE_FILES`);
the tables below are a human-readable mirror of that manifest, not the other way around —
if they ever disagree, the test wins and the tables are stale. The test compares against a
**pinned commit** (`_SYNC_REF`, currently `1057062`) rather than upstream's live `main`, so it
stays green between deliberate re-copies instead of failing on every unrelated upstream commit;
running it requires `LLMWIKI_CC_UPSTREAM_DIR` pointed at the **plugin directory** inside a local
clone of `ai-agent-toolkit` — i.e. `<clone>/plugins/llm-wiki`, not the clone root (unset, not a
directory, or not inside a git work tree → the whole module skips, so no absolute path is baked into
this repo). The plugin directory, not the root, is what the test's `git -C <dir>` calls resolve
`./llmwiki`, `./tests`, … against; pointing at the clone root does **not** skip and does **not**
error — every upstream lookup just comes back empty, so per-file comparisons all skip and the two
completeness checks fail with every path listed. A green or red run from that state means nothing
(measured 2026-08-11). It does not currently check for CC-only files absent from the pi tree (see
the CC-only census note below).

### Check the upstream user docs whenever `_SYNC_REF` changes

The upstream user docs are not copied. They are what the pi-studio manual
(`docs/manual/en/llm-wiki.md` and its `ja/` counterpart) is checked against, so diff them whenever
`_SYNC_REF` changes. `<old>` is its value before the re-copy, `<new>` its value after it:

```
git -C <path-to-ai-agent-toolkit> diff <old>..<new> -- plugins/llm-wiki/README.md plugins/llm-wiki/USER_GUIDE.md plugins/llm-wiki/REFERENCE.md
```

Decide for each change in the diff which of these it is:

- to be reflected in the manual
- not needed, because pi does not have the feature
- nothing to add, because the manual already says it or only the wording changed

The upstream docs describe the Claude Code plugin. Before you put a change in the manual, confirm
what pi does in the copied Python code or in `src/` (the commands and skills there are pi's own).

Record the decisions in the commit message of the re-copy, including when the diff is empty.

### Copy-rule exclusions (CC-environment-specific — never copied)

A small, file-level exclusion list. These upstream paths are CC-environment-specific and are **NOT**
copied into the pi tree. A re-copy operation MUST skip them (do not let a dumb overwrite resurrect
them).

| Excluded path | Why excluded | pi-side replacement |
|---|---|---|
| `tests/test_agents_tool_contract.py` | Encodes CC's environment-specific security contract (`tools == ["Read"]` — capitalized, single-tool) and reads defs from `packages/llm-wiki/agents/`. Incompatible with pi's contract (`read,grep` for extract / `read,wiki_write` for apply / `read` for lint — lowercase, multi-tool, apply keeps the typed `wiki_write` channel) and with pi's `src/agents/` layout. | `src/agents-tool-contract.test.ts` (vitest) — encodes pi's native agent contract. |
| `tests/test_skill_command_surface.py` | Walks CC's `skills/<dir>/SKILL.md` layout to pin the aliasless `/wiki-ingest-docs` rename. pi has no such layout: its write-bearing command surface lives in `src/prompts/*.md`, registered by `src/index.ts` via `resources_discover` — outside the copy-rule dirs entirely. | `src/command-surface.test.ts` (vitest) — pins pi's command surface and the absence of the pre-rename name. |
| `tests/test_sweep_skill_text.py` | Imports its helpers from `tests/test_skill_command_surface.py` (excluded above) and pins the sweep wording of CC's `skills/*/SKILL.md`. | none — pi adopts no sweep verb in its prompts. |
| `tests/test_sweep_capture_hook.py` | Reads CC's `hooks/hooks.json` and `hooks/wiki_sweep_capture.py`, a PostToolUse hook that saves each Stage reply. | none — pi has no `hooks/`; its Stage2 writes through `wiki_write`. |
| `tests/test_sweep_docs.py`, `tests/test_sweep_sessions.py`, `tests/sweep_support.py` | Every sweep the two test files play calls `capture` in the helper, which runs CC's `hooks/wiki_sweep_capture.py` as a subprocess; they fail here without it (38 failures measured 2026-12-04). | none — `sweep.py` is vendored but no pi test drives it. |

**b3-followup (2026-07-30) classified the remaining CC-only files.** Four were genuinely unported
(no pi test exercised the behavior at all, confirmed by grepping pi's whole test suite for the
symbols each CC test used) and are now ported verbatim as new bit-for-bit files:
`tests/test_ingest_driver_exit_codes.py`, `tests/test_ingest_shim_hint.py`, `tests/test_ledger.py`
(exit-code contracts for `ingest_driver`/`apply_finish`, the `bin/llmwiki-ingest` shim's verb-hint
guard, and the ledger module's pure data-layer unit tests — none of these overlapped with pi's
existing `test_cli_exit_codes.py` or `test_ledger_lifecycle.py`, which cover different entrypoints/
layers). The fifth, `tests/test_view_exit_codes.py`, was a **partial** overlap: 1 of its 5 scenarios
(no-marker → rc2) already existed as `test_marker_absent_errors`; the other 4 were merged into
`test_generate_wiki_view.py` (see the tier C table below) rather than kept as a separate file.
`check_copy_rule.py`'s CC-only completeness check enforces that
this classification stays exhaustive against future upstream additions.

### Adapted paths (tier B — comment/docstring only)

These files' **code is bit-for-bit identical** to upstream; only comments or docstrings were
reworded. Two rationales appear here: pointing at pi's own spec doc instead of CC's, and — added
in the 2026-08-08 `fa698e5` census — dropping sentences CC wrote *about* pi when it absorbed pi's
shared-core changes in `0a0e33a`. Those sentences ("CC has no shellReview", "Synced into this repo
as shared-core parity", a `pi-side` qualifier) describe pi from the outside and carry no
information for a pi reader, so pi keeps its original wording.
`scripts/check_copy_rule.py` enforces the boundary via `tokenize` (comments and
docstring-position strings stripped before comparison) — if a change here ever touches executable
code, that check fails.

| Adapted path | What changed |
|---|---|
| `llmwiki/cli.py` | Four comment hunks. CC's copy names pi's sandbox explicitly (`pi-studio Workspace Sandbox`) and adds "CC has no shellReview, so this is a shared-core sync, not a CC fix." — both are CC-vantage notes; pi keeps the shorter in-context wording. |
| `llmwiki/core/wiki_root_resolver.py` | One docstring: CC qualifies the E2E as `pi-side`, which is redundant inside pi's own tree. |
| `llmwiki/ingest/cc_log_project.py` | One comment: design-doc reference path (`_projects/llm-wiki/...` → `_projects/pi-extensions-dev/...`). |
| `llmwiki/ingest/ingest_driver.py` | `SYNC CONTRACT` comment block: dropped two CC-only sync points (`skills/inspect-cc-log`, `skills/revert` — pi has neither), reworded the canonical-copy note, updated the design-doc reference path. |
| `tests/test_cc_paths.py` | Module docstring: design-doc reference path. |
| `tests/test_cli_exit_codes.py` | One comment sentence CC appended when syncing this test in from pi: "Synced into this repo as shared-core parity (CC itself has no bashReview)." — true of CC's copy, not of pi's. |
| `tests/test_session_plan.py` | One comment block: design-doc reference path (also reorders a docstring bullet list back to upstream's order — that reorder was migration noise, not a deliberate adaptation, and was reverted). |

### Intentionally divergent code (tier C — excluded from bit-for-bit comparison)

Unlike the exclusion table above (files never copied at all), these ARE copy-rule files with a real
upstream counterpart, but the **code itself** is deliberately different — not just comments.

| Path | Why the code differs |
|---|---|
| `tests/test_ingest_driver.py` | Carries pi's own versions of the four `.jsonl` auto-kind gate cases, which put the source file outside the wiki root. The rest differs in assertion messages and `mkdir(exist_ok=True)`. |
| `tests/test_file_verb.py` | Assertion messages and one test name differ. Two CC cases are missing, with no reason recorded: `test_file_outside_wiki_derived_is_rejected` and `test_file_usage_discloses_wiki_derived_constraint`. |
| `tests/test_marker_hook.py` | Carries pi-specific marker-hook test content. Found undocumented during the 2026-07-30 WP-B″ census; this is its first recorded entry anywhere. |
| `tests/test_generate_wiki_view.py` | b3-followup (2026-07-30): gained 4 exit-code test functions merged in from CC's `tests/test_view_exit_codes.py` (`--serve` omitted / bad argv / `--help` / port-in-use). Was bit-for-bit before this merge — CC's 5th scenario (no-marker → rc2) was already covered here as `test_marker_absent_errors`, so this file absorbed the rest instead of a separate file being added. |

## Prerequisite

`uv` must be installed and on PATH.

The pi-ai and pi-coding-agent peers are `^1.5.0`. Standalone `typebox` is exact
`1.3.27` as both peer and development dependency, matching the exact `typebox` runtime
dependency of pi v1.5.2's coding-agent package (pi-ai and pi-schema pin it only as a
development dependency, pi-agent-core not at all); a caret range does not by itself keep
the installed copies aligned. Check actual per-consumer resolution and lock consistency;
declarations alone do not ensure one shared TypeBox version. `@sinclair/typebox` is a
separate dependency.

## Injection is skipped when `bash` is unavailable

`before_agent_start` injects `[wiki-active]` only into a session that can call `bash`.
A session whose selected tools lack `bash` (for example the `wiki-ingest-extract` /
`wiki-ingest-apply` subagents) gets no injection and no `resolve-root` / toggle
subprocess. A selected `bash` that the host hides from the model also counts as
unavailable: `systemPromptOptions.hiddenTools` lists it, as pi v1.1.0 does for every
active built-in and extension tool when `codemode.mode` is `"only"`. A host that does not
report `hiddenTools` is treated as hiding nothing.

A run started by an idle `pi.sendMessage(..., { triggerTurn: true })`, which pi 1.2 and later
also pass to `before_agent_start`, gets nothing either: the handler returns before any
`resolve-root` / toggle subprocess or injection, and does not consume a pending filing
marker, which stays for the next user run.

## Command surface: `/wiki-ingest` → `/wiki-ingest-docs` (renamed 2026-08-12)

**BREAKING, no alias.** `/wiki-ingest` is gone; the command is `/wiki-ingest-docs`. Synced
from the CC canonical (`ai-agent-toolkit` `7457805`), which organizes the command surface by
the OBJECT being filed rather than by pipeline weight: an external object → `ingest`, the
conversation's own product → `file`. `/wiki-ingest-sessions` keeps its name. The prompt file
moved with the command (`src/prompts/wiki-ingest-docs.md`), so `src/index.ts`'s
`resources_discover` registration moved too — `src/command-surface.test.ts` pins both, since
a registration pointing at a missing file fails silently at discovery time.

**`/wiki-file` and D11 (completed 2026-08-12, same day).** The rename initially left the
single-session Path A (`kind=fe_pi_log` with a bare sid) inside `/wiki-ingest-docs` as a
documented provisional exception, because this extension had no `/wiki-file` yet. It now
does, so that exception is gone and D11 is in force: **`/wiki-ingest-docs` never passes
`--kind`.** That is load-bearing, not tidiness — omitting the flag leaves `--kind=auto`,
which keeps the driver's fail-closed `.jsonl` gate REACHABLE on a docs sweep (the text
extension allowlist includes `.jsonl`, so `/wiki-ingest-docs ./docs/` can enumerate a
session log, and the gate refuses it per-file). An explicit `--kind=fe_b` resolves to the
same origin as auto, so its only effect would be to disarm that gate.

The escape hatches remain available to an OPERATOR on a direct CLI call — `--kind=fe_b` for
a genuine `.jsonl` DATA file, `--kind=fe_pi_log "<bare sid>"` for a one-off single-session
ingest — but neither is reachable through the command.

`/wiki-file` (`src/prompts/wiki-file.md`) files the RUNNING session. It runs
the same extract→apply core as `/wiki-ingest-docs`, through the same driver verbs, ledger
and transaction, with the source fixed to the running session. It is not `/wiki-ingest-docs`
with arguments fixed: it has its own range flags, `--refile`, a narrowing flow and a
pre-apply confirmation (Step 0c). It adds no new driver verb, ledger, or transaction
behavior. Three values are fixed:

| fixed | value | why |
|---|---|---|
| source | `session_id` from the injected `[wiki-active]` block | the user should not have to know their session id |
| `--kind` | `fe_pi_log` | the running session is a pi log; the `.jsonl` auto-kind gate is never reached |
| `--cutoff` | `last-user` | the invocation turn is an instruction about the wiki, not conversation content (D6/D13) |

Free text after the command NARROWS which turns are filed (FLOW B: `project-batch` for the
one sid → delete entries → `--turns`); it never switches pipeline. Deletions only — `begin`
re-hashes every surviving entry and refuses the whole ingest on a mismatch (D14), so the
channel is drop-only by construction. Filing is incremental: the turn ledger drops what a
prior run already owns, so re-running files only what is new.

**D7-pi — why the projector blanks invocation turns.** pi persists the EXPANDED prompt
template as the user's turn: `agent-session.ts` expands before the message is sent or
persisted, and `prompt-templates.ts` returns the `.md` body with frontmatter stripped and
trimmed. So typing `/wiki-file` writes this package's whole prompt body into the session log
as one user message whose first line is its H1. The D13 cutoff drops that turn for the run
that made it, but a cutoff is a projection-time cut, not a ledger entry — nothing marks the
turn as owned, so the NEXT run would file hundreds of lines of prompt text as conversation
content. Since re-running is the normal mode of use, it would compound.

`llmwiki/ingest/pi_log_project.py` therefore BLANKS such turns at extraction
(`_blank_command_invocations`, both channels, before hash assignment). Blank rather than
drop: the cutoff anchors on the last USER-role turn, so removing the turn would move the
anchor onto the user's last real question and delete the exchange the run exists to file.
A blanked turn is skipped by `project_from_turns` before the hash lookup — never rendered,
never in the ledger, never counted as `ledger_skipped`. Detection is a literal first-line
denylist ANDed with `role == "user"`; a third-party template's expansion is NOT detectable
and that residue is accepted. Fixed upstream first (`ai-agent-toolkit` `e6be64b`) and
re-vendored, per the copy rule. `src/command-surface.test.ts` pins the denylist against the
shipped prompts' H1s, so renaming a command cannot silently disarm the filter.

**D5 pre-apply confirmation (new).** Five contract sites already assumed this gate existed;
none of them did. Both sweep commands now ask ONCE at the batch head — before the first
`begin`, so a cancel needs no rollback — and state it applies to the whole input set:
`/wiki-ingest-docs` at Step 0b, `/wiki-ingest-sessions` at Step 3. `/wiki-file` asks the same
question before its single `begin` (Step 0c). The corresponding `finish`
steps say not to ask again. The gate is skipped when `write_mode` resolved to `implicit` —
except `/wiki-file --whole-session`, which always asks. `wiki-query`'s natural-language filing
path does not read `write_mode` at all: an answer the user already read is filed without a
question (its content is pre-approved; only the page name is generated), while content the
request also asks the model to produce is shown and filed only after explicit approval
(pin `6147672`).

Note where pi's gate sits relative to CC's: CC asks AFTER Stage2, showing the page list it is
about to write. pi cannot — its Stage2 worker stages through `wiki_write` inside the open
transaction, so there is no "manifest exists but nothing written" moment, and asking there
would hold `.llmwiki.lock` across the wait for the answer (a turn boundary, or a blocking question tool). pi buys transaction safety at the cost of
the page-list preview: the gate is over the INPUT (a conversation the user just had and can
see), while the write allowlist and the single transaction remain the gates over the OUTPUT.

pi itself has no question tool. When the host provides one (pi-studio's `ask_user`), the
commands ask with it; otherwise (the bare pi CLI) they ask by ending the turn with the
question, and the user's next message is the answer. Either way they proceed only on
explicit approval; an answer that adds conditions, a closed question or a failed question
tool cancels (updated 2026-11-15). A non-interactive caller therefore cannot
answer, which is why the question precedes any lock: such a run stops with nothing written.
It must never guess, never write, never self-promote to `write_mode=implicit`, and never
stall with a transaction open.

**F-6 (superseded 2026-11-12, pin `2ba6d5b`).** The `enumerate` loop passes each `files`
entry to `begin` unchanged. `enumerate` resolves a relative glob against the process CWD —
the session's working directory, not the wiki root — and reports that directory as `base`;
`begin` reads its source against the same CWD, so an entry is already the path it needs as
long as both run from the same working directory (the prompt forbids a `cd` in front of
either). The earlier fix prefixed `<wiki root>/` because `enumerate` used to emit
wiki-root-relative paths; with the new driver that prefix makes `begin` fail with
`source not readable`, which is why the prompt change and the re-vendored driver land in one
commit.

## Searching, articles and the filing range (pin `6147672`, 2026-12-03)

What a pi user meets after the `2ba6d5b` → `6147672` re-vendor. The Python verbs are the
vendored ones; the text and the one TS change that follow them are pi's own.

**The wiki is your project's memory, not the project itself.** Create the wiki in a directory
of its own (the pj `_projects/<project>/wiki/` or workspace `_llm-wiki/` scope, or another
folder; pass `--root <path>` for one elsewhere) and keep working from your project directory.
Do not make the root of the project you work in a wiki root (do not run `/wiki-init` there):
the wiki's own files (`SCHEMA.md`, `index.md`, `log.md`, `raw/`, `wiki/`) would mix with the
project's files, and the wiki overwrites `index.md` and appends to `log.md` there.

**Search is a content search.** `search "<root>" --q "<words>"` reads page bodies and prints
the best matches first, at most 10 (`--k N`): per page a `<tier> <rel_path>` line, a
`matched <m>/<n>: <term>, ...` line and `L<line> [<section heading>]: <matching line>` rows. No
match prints `[search] no page matched` on stderr (rc 0); a `--q` with no searchable word exits
64. `search_backend=qmd` keeps its own ranking in the same block shape and falls back to the
content search. `src/skills/wiki-query/SKILL.md` Step 1 describes exactly this, and the
`[wiki-active]` block now carries the one-line look-up command for the resolved root
(`composeLookupLine` in `src/activation-logic.ts`). Kana spelling variants and English
inflection do not match.

**No read guard on pi (not adopted).** CC denies a Grep, or a grep family command through
Bash/PowerShell, on a wiki's pages (`hooks/wiki_read_guard.py`, a PreToolUse hook over
`llmwiki/core/read_guard.py`). pi has no equivalent: the guard is an 891-line shell-command
parser reachable only through that CC hook file, so pi would need either a second TypeScript
implementation that must track it or a new pi-only Python entry point outside the vendored
directories (which pi-studio's package copy does not ship). The Stage1 extractor (`tools:
read,grep`) declares no `extensions:` line, and whether an extension handler reaches a child
session created that way is UNVERIFIED here. No measurement of a pi model grepping a wiki
instead of searching it was taken for this change. The text tells the model not to grep
(`wiki-query` Step 1, the `[wiki-active]` look-up paragraph); nothing enforces it. A guard
would be a separate change, decided with a measurement.

**Articles, not meeting notes.** The Stage1 extractor writes a `transcript` as the wiki's articles
(`src/agents/wiki-ingest-extract.md`, "Transcript: write the wiki's articles" — the section the
re-vendored `templates/SCHEMA.md` points at): present tense with the date a statement rests on,
events as `- YYYY-MM-DD:` bullets, an alternative not adopted said so next to the decision,
nothing that stops being true as the work moves on. It reads `catalog_path` (the existing pages
of the layer the origin writes, each with title and summary, that `begin` writes) and proposes
`op: update` for a subject the wiki already covers; every `edits[]` entry carries `title` and
`summary`. The Stage2 worker reads the existing page of its own cluster and updates it whatever
`op` says, copies dated lines exactly, and the engine adds back, under `## Earlier dated lines`,
any dated line of the overwritten page that the new content lacks (never a rejection).
`wiki_write` returns the engine's stderr notes `CARRIED history <page> <n> of <m>` with
`written:`; the worker hands them back and the orchestrator reports them. A new page gets code-set
root header keys (`provenance: derived`, `derived_origin: pi-log`, `doc_type: transcript`), and a
header the engine cannot read is rejected as `page_frontmatter` / `transaction_metadata`.
`index.md` becomes a page catalog (`| Page | Tier | Title | Summary |`) at the next write of an
existing wiki.

**Pi speaker headings.** A pi session log records no origin for a user message, so every user
message renders `**Human**:`, including the first message of a session started from a handoff and
text another agent session or the harness injected. The Stage1 text therefore tells the extractor
to judge from the content whether a `**Human**:` turn is the person's own words; only those can
approve a decision. (CC marks ten kinds of speaker for its own logs; pi's projector is unchanged.)

**`/wiki-file` range.** By default the last 1 exchange is filed (`begin --exchanges=1`),
`--last=<N>` files the last N (an exchange starts at a non-empty user turn),
`--whole-session` files every turn not filed yet, and `--refile` shows Stage1 again the turns this
session already owns in the ledger (a bare flag; the ledger records that a turn was shown to Stage1
once, not that a page came out of it). `--last` with `--whole-session` is a usage error before any
lock. `write_mode=...` and `apply_fanout_k=...` are taken out of the arguments before what is left
becomes the narrowing text, and `begin` receives `--write_mode` / `--apply_fanout_k` only for an
override the user gave. `--whole-session` always asks first, even under `write_mode=implicit`, and
the question is asked before `begin` like every pi confirmation. The vendored `templates/SCHEMA.md` says
`/wiki-file --whole-session` "always asks for approval before any page is written", which holds on
pi too, but the question differs from CC's: the proposed page list exists only after `begin` has
taken the lock and asking then would hold `.llmwiki.lock` across the wait, so pi asks over the
RANGE (and says that the list cannot be shown first). `/wiki-ingest-docs` for the same reason shows no per-file page
preview and takes the `write_mode` for its batch-head question from the arguments, else the
read-only `declare` verb; `/wiki-ingest-sessions` takes it from `session-plan`'s `write_mode`
(an explicit `write_mode=` override wins) and accepts `--refile` with one confirmation before any
lock. A filing that Stage1 turns into no page commits with 0 pages and records the turns as filed.

**`wiki-query` filing.** `file` refuses a page that already exists (`REJECTED exists`, rc 1,
nothing written) and a body that starts with a header it cannot read (`REJECTED page_frontmatter`);
neither is retried before the user chose — another page name, or `/wiki-file --last=<N>`. A new
conversation-filed page carries the three-key header. Content the request asks the model to produce
is shown and filed only on explicit approval, whatever `write_mode` says.

**Not adopted on pi.**

- The `reads` verb and `/wiki-reads`: `llmwiki reads <root> --sid <S>` reads Claude Code session
  logs only, so for a pi session id it ends at `NO-SESSION-LOG` (source inference, not run on pi);
  pi's extension emits no `[wiki:on]` directive either (only the `[wiki:off]` notice).
- The one-line `/wiki-file` offer after a project note is saved (CC's PostToolUse hook over
  `llmwiki/core/note_offer.py`): adopting it needs a `tool_result` handler that decides, in
  TypeScript, the pj scope, the toggle, the note path and a once-per-note memory, and pi has no
  main-thread signal in that event (CC checks `agent_id`), so a subagent's note save would raise
  the offer in the wrong session. `llmwiki/core/note_offer.py` stays in the vendored copy unused.

## `resolve-root` output format (changed 2026-08-07)

`llmwiki resolve-root` prints **one value per line** — the wiki root on line 1, the scope
on line 2:

```
C:/path/to/wiki
cwd
```

It previously printed a single tab-separated `<root>\t<scope>` line. **The tab form is
gone, not deprecated-but-accepted**; any reader must take line 1 as the root.

Line endings are **LF on every platform**. Each entrypoint's `main()` reconfigures
stdout/stderr with `newline="\n"`, so Windows text mode does not turn them into CRLF:
`llmwiki` (`cli.py`), `llmwiki-ingest` (`ingest/ingest_driver.py`), `llmwiki-view`
(`view/generate_wiki_view.py`), and the two project helpers
(`ingest/cc_log_project.py`, `ingest/pi_log_project.py`).

That is load-bearing rather than cosmetic — a reader that takes a line without stripping
(the shell's `read`, or the model transcribing a path out of stdout into a later command)
would otherwise get a value with an invisible trailing CR. For the two project helpers it
reaches further than framing: without `--output` they print the projected transcript
markdown to stdout, so CRLF would have rewritten line endings *inside the content*.

Two measured gaps this does **not** cover:

- The `bin/llmwiki-ingest` and `bin/llmwiki-view` shims print their own usage banner
  *before* delegating to the module `main()`, so that one banner is still CRLF on Windows.
  It is a stderr usage error carrying no value anyone reads back — left as is.
- The `--output` arm of the project helpers writes through `Path.write_text`, which also
  translates `\n` to `\r\n` on Windows (measured). Only the stdout arm was normalised.

The change exists to serve the shellReview exemption (below). The tab form only made sense
for a shell splitting the pair with `IFS=$'\t' read`, and that construct's `$` puts the
whole command outside the exemption's character allow-list. One value per line is read
back from stdout directly, with no separator to mis-split.

In-repo consumers, all updated together: `src/exec-bridge.ts` (`resolveRoot`),
`src/index.ts` (a second, inline parse in the `before_agent_start` handler — its failure
mode is silent dormancy, so it must never be missed), `src/cli-contract.test.ts`,
`src/resolve-root-sid.test.ts`, `tests/test_cli_exit_codes.py`, `tests/test_stdio_utf8.py`.
The shipped prompts/skills no longer carry those `read` blocks: the rewrite landed in the
same change as this section, which literalized every bundled-CLI call into the exemption's
`uv run --script "<path>" …` shape. While they still had them the degradation was harmless,
and measured: `read` took line 1, so `$WIKI_ROOT` got the correct root and only
`$WIKI_SCOPE` (display-only) went empty. That is exactly what the LF pin above bought —
with CRLF the same block put `<root>\r` into `$WIKI_ROOT` and every downstream call failed
to resolve. The pin outlives the `read` blocks because the model now transcribes those
paths itself (see above).

## `file --content-file` (added 2026-08-07)

The `file` verb takes the page body on STDIN by default. `--content-file <path>`
reads it from a file instead:

```
uv run --script <bin>/llmwiki file <root> <page> <title> --content-file <path>
```

STDIN remains the default and is unchanged — this is an additive flag. When
`--content-file` is given, STDIN is not read at all.

Three behaviours are deliberate and callers depend on them:

- **The temp file is deleted after it is read, but only when its basename starts
  with `llmwiki-body-`.** The body is *pre*-redaction text (`fe_a` redacts
  downstream of the read), so leaving it on disk would defeat redaction; and the
  agent callers this flag exists for have no delete tool, so telling them to clean
  up with `rm` would only move the sandbox confirmation prompt one command earlier.
  The name guard mirrors `project-batch-cleanup`'s — an unguarded unlink of a
  caller-supplied path would delete whatever was handed to it by mistake.
- **A missing path fails closed** (`NO-CONTENT-FILE`, exit 2) instead of falling
  back to STDIN. A silent fallback would file an empty page when the temp file went
  missing.
- **Every malformed use of the flag is `EX_USAGE`, never a fall-through to STDIN.**
  A trailing `--content-file` with no value, an empty `--content-file=`, and a
  misspelt flag (which lands in the positionals, and is caught by the exact-arity
  check on `<root> <page> <title>`) all fail before any write. The fall-through is
  the dangerous branch — with STDIN closed it reads `""` and files an *empty* page
  at exit 0. Note the arity check is what rejects an unknown option: `<title>` is
  free text and may itself begin with `--`, so a leading-`--` scan is not usable.

The delete happens **as soon as the body is read — before the filing can fail**, so a
caller retrying after *any* error (`NOT-A-WIKI`, `REJECTED`, a transaction failure)
must write the body out again first. That ordering is deliberate: a failure is exactly
the case where pre-redaction text would otherwise linger.

Why it exists: the STDIN form obliges the caller to write
`printf '%s' "<body>" | llmwiki file ...`, and a pipe puts the command outside
pi-studio's bundled-tooling shellReview exemption (below), so the FE-A filing path
raised a confirmation prompt every time.

## Checking shellReview exemption eligibility

```
pnpm --filter @gigamori/pi-llm-wiki run check-exemption            # report
pnpm --filter @gigamori/pi-llm-wiki run check-exemption --strict   # gate: exit 1 on an UNDECLARED failure
```

**`--strict` runs as part of this package's `pnpm test`**, so a newly-added command that
would raise a confirmation modal fails the suite instead of shipping unnoticed.

Some commands cannot be exempt and should not be — `floor-check` reads its candidates on
STDIN, and `wiki-view --serve` has to background itself. Declare those in place, on a line
above the command:

```
<!-- not-exempt: floor-check reads STDIN, so the pipe is unavoidable -->
```

A declared command is still evaluated and still appears in the report under
"Non-exempt, declared"; the marker only stops it from failing the gate. The reason is
required, so declaring leaves its own justification in the file. Without this, `--strict`
could never pass — which is why it sat unwired until 2026-08-08.

`scripts/check-exemption-charset.ts` scans every `uv run --script` invocation shipped in
`src/prompts/`, `src/agents/` **and** `src/skills/` and reports whether its command text
would qualify for pi-studio's Workspace Sandbox bundled-tooling exemption — the gate that
decides whether running the bundled CLI raises a confirmation modal.

The exemption is an AST predicate over the tree-sitter-bash parse of the command: one
top-level command with no redirect, assignment, operator (a trailing `&` included),
substitution or comment; literal `uv run --script`; `<P>` a single double-quoted string;
every later argument literal (a quoted glob such as `"*.md"` is literal, an unquoted
glob, brace, `~` or variable is not); and no Unicode space or control character other
than U+0020 anywhere in the command, newlines included.

Two caveats are load-bearing:

- The checker is a **hand-kept port of that AST predicate** —
  `isBundledToolingExemptPrepass` in pi-studio's `src/extensions/bash-prepass.ts`, together
  with the parts of that file's parse it reads. It parses with the same
  `web-tree-sitter` and `tree-sitter-bash` versions, pinned as devDependencies of this
  package. Nothing imports or links the two; **update this checker in the same changeset
  as the predicate in pi-studio's `bash-prepass.ts`.**
- It checks command **text** only. The real predicate additionally requires `<P>` to
  resolve under a host bundled-tooling root, which depends on the install location at run
  time — a line reported as exempt here is "exempt as far as the text goes".

Each `<...>` placeholder is replaced with a representative value for its kind before the
predicate runs — a bundled-style absolute Windows path for paths, `*.md` for `<glob>`,
`設計・実装「第2版」` for titles and queries, an alphanumeric id for session ids — so the
question answered is "once the model substitutes values of the expected kind, is this
command exempt?". The values stand for each kind's character range: the old checker
replaced every placeholder with the same plain word, so it counted the `enumerate` line
with a glob as exempt while pi-studio's character allow-list rejected it. A placeholder
the checker has no kind for makes its command non-exempt until it is added to
`PLACEHOLDER_KINDS`. A runtime value that itself carries a disallowed character — a title
containing U+3000, say — cannot be caught statically.

**An unreplaced placeholder no longer fails closed.** Under the old character allow-list,
a `<placeholder>` the model forgot to replace failed on `<` / `>` and raised the
confirmation modal. Under the AST predicate a quoted `"<title>"` is a literal string, so
the command stays exempt and the bundled CLI runs with an argument named `<title>` —
low harm, but silent. An unquoted `<x>` parses as a redirect and is not exempt. The
shipped exempt commands keep every placeholder inside double quotes, so each of them
stays exempt with its placeholders unreplaced.

## Read-only form: `createLlmWiki({ readOnly })`

A host that must let a user look up a wiki but never change it passes `readOnly`:

```ts
createLlmWiki({
  execTimeoutMs,
  agentDir,
  readOnly: {
    isReadableRoot: (absolutePath: string) => boolean,
    taskflowStateDir?: string,
  },
});
```

- `isReadableRoot` is the host's decision on whether a path is inside the folders the user may
  read. The extension has no notion of those folders; every wiki root it is about to search is
  given to this function as an absolute path. When the root's real path (symlink, junction)
  differs from the path as given, both are checked. A function that returns `false` for
  everything makes every search refuse.
- `taskflowStateDir` is the directory holding the session's taskflow state
  (`<dir>/<sessionId>.json`), the same value the host gives taskflow as `TASKFLOW_STATE_DIR`.
  When it is omitted the `TASKFLOW_STATE_DIR` environment variable of the process is used.
  A path with a `_projects` component or a blank value counts as no state directory.

The zero-arg default export (the pi CLI path) has no read-only form. Without `readOnly`
`createLlmWiki` behaves as before: the option is the only difference.

### Checking that a module has the read-only form: `LLM_WIKI_READ_ONLY_FORM`

The module exports `LLM_WIKI_READ_ONLY_FORM`, the version of the read-only form it implements
(a number; `1` now). A version of llm-wiki older than the read-only form does not know the
`readOnly` option: it ignores it and registers `wiki_init` and `wiki_write`. A host that must
never load the writing tools therefore passes `readOnly` only when the loaded module exports
`LLM_WIKI_READ_ONLY_FORM` with a version the host knows, and otherwise does not load the
extension at all. The number changes only when the meaning of the read-only form changes.

### What the read-only form registers

| Part | Default form | Read-only form |
|---|---|---|
| `wiki_init`, `wiki_write` tools | registered | not registered |
| `wiki_search` tool | not registered | registered: runs the `search` verb on a root the host accepts |
| `wiki_resolve_root` tool | not registered | registered: reports the session's wiki root, scope and `wiki:on\|off` state |
| `wiki:on\|off` | `llmwiki toggle` writes `<root>/.llmwiki.toggle.d/<sid>.off` | held in the memory of the session; no file, no `toggle` subprocess |
| `llm-wiki:file` marker | arms a filing directive | ignored |
| `session_start` | installs agent definitions into `<agentDir>/agents/` | does nothing: no handler |
| skills | `wiki-init`, `wiki-query`, `wiki-view`, `wiki-view-stop` | one `wiki-query` that searches with `wiki_search` and cannot file (`dist/skills/wiki-query-readonly/`) |
| prompts | lint, promote, reindex, ingest docs, ingest sessions, file | none |
| `[wiki-active]` injection | carries `llmwiki_bin_dir` and a `uv run` search command | names the `wiki_search` tool; no bin directory, no shell command; given to sessions without `bash` too |

The `search` verb runs inside the extension (a `uv run --script` subprocess started by the
tool), not through the model's `bash`. A host whose shell rules deny running scripts of the
extension's install directory therefore does not have to except that path.

### Root resolution

Precedence is the Python resolver's, without reading any `_projects/_state` of the working
folder:

1. an explicit `root` argument of a tool (scope `prompt`);
2. the project (`pj`) scope: the `project` of `<state dir>/<sessionId>.json`, then the first
   `<container>/<project>/wiki` that holds a `.llmwiki` marker, containers being
   `$TASKFLOW_PROJECT_ROOTS` split on `;` or `<cwd>/_projects`. With no state directory, no
   state file or no such wiki, the scope is skipped: the session does not fall back to the
   owner's state;
3. workspace, cwd and child scopes, through `llmwiki resolve-root` called without `--sid`.

A resolved root the host does not accept is treated as no wiki: `before_agent_start` injects
nothing and the tools refuse. The pj lookup is done in TypeScript because the vendored resolver
reads only `<cwd>/_projects/_state`; the vendored Python is not changed by this form.

### What it enforces, and what it does not

Enforced by the extension: no writing tool, hook or skill of this package is available;
`wiki:on|off` and the toggle bookkeeping stay in memory; a search whose root is rejected by
`isReadableRoot` is refused before any subprocess starts; a wiki whose `SCHEMA.md` config
selects `search_backend: qmd` is refused, because that backend builds and refreshes an index
inside the wiki (the check reads the marker's schema file for that line; it is a text match,
not the Python config parser).

Not enforced here:

- Reading the wiki's page files. After a search the model reads pages with the host's file
  tools, so what it can open is the host's readable-roots rule, not this package.
- Other tools and extensions the host loads, and `bash`. A model that can run commands can
  still run `llmwiki` verbs by hand; closing that is the host's shell rules.
- `uv`'s own cache and environment, which live outside the wiki.

## Configuration: `extensions/llm-wiki/config.json`

The pi CLI (the default export, or `createLlmWiki()` without `execTimeoutMs`) reads its
settings from a flat JSON object in two layers:

| Layer | Path | Read when |
|---|---|---|
| global | `<agentDir>/extensions/llm-wiki/config.json` | always |
| workspace | `<cwd>/.pi/extensions/llm-wiki/config.json` (pi's `CONFIG_DIR_NAME`) | only when pi trusts the project (`ctx.isProjectTrusted()`; headless runs need `--approve`) |

| Key | Value | Default | Workspace layer |
|---|---|---|---|
| `execTimeoutMs` | timeout of one llmwiki subprocess, in milliseconds; a positive finite number | `15000` | allowed |

A valid workspace value replaces the global one. A missing file is skipped silently. An
invalid value is reported with a warning and the layer below it is used; an unreadable
file or malformed JSON is reported and that whole file is ignored. Each distinct warning is
printed once per extension instance. No environment variable sets this key.

The files are read again on every call: when the session state is created, on every
`wiki_init` / `wiki_write` call, and in every `input` / `before_agent_start` handler. An
edit therefore applies to the next call without `/reload`. The `toggleBridge` that runs
`resolve-root` in `before_agent_start` keeps the value it was created with for the rest of
the session.

A host that passes `createLlmWiki({ execTimeoutMs })` fixes the value and the files are not
read; an invalid host value falls back to `15000`. pi-studio does this with its
`pi.llmWiki.execTimeoutMs` setting.

## Agent definitions are installed into the agent dir

On the first `session_start` of each session the extension copies its bundled agent
definitions (`wiki-ingest-extract`, `wiki-ingest-apply`, `wiki-lint`) from `dist/agents/`
into `<agentDir>/agents/`. The copy is idempotent (identical content is never rewritten)
and definitions are not removed on uninstall.

`<agentDir>` comes from the host when it passes `createLlmWiki({ agentDir })`. Otherwise
(the zero-arg default export / `createLlmWiki()` path used by the pi CLI) it is resolved
lazily through pi's own `getAgentDir()`, so it defaults to `~/.pi/agent` and **follows
`PI_CODING_AGENT_DIR`** when that variable is set. Relocating the agent dir therefore
relocates the installed agent defs as well; copies left in a previous agent dir are not
cleaned up and stay visible to any pi run still pointing at it.

Hosts that vendor this package physically rather than installing it — pi-studio copies it
into the VSIX at `dist/node_modules/@gigamori/pi-llm-wiki/` — **must** pass `agentDir` and
`execTimeoutMs`. There is no ancestor `node_modules` at that location, so the lazy
`import("@earendil-works/pi-coding-agent")` in the fallbacks (`getAgentDir()`, and
`CONFIG_DIR_NAME` for the config files) cannot resolve. For the same
reason this package must never gain a *static* runtime import of that peer dependency: it
would break the vendored copy at module load, disabling the extension entirely.

## Two-stage ingest: subagent dispatch requirements

The ingest core (`/wiki-ingest-docs`, `/wiki-ingest-sessions`) dispatches two subagents —
`wiki-ingest-extract` (Stage1) and `wiki-ingest-apply` (Stage2) — through the
`@gigamori/pi-subagent` extension. For the Stage2 apply worker to receive its typed
`wiki_write` gate tool in its isolated child session, a deployer MUST ensure all of:

1. `@gigamori/pi-subagent` is loaded (it provides the dispatch tool).
2. **This package is installed as a settings package** (`pi install <path-to-this-package>`),
   not merely loaded ad-hoc with `-e`. The subagent builds its child-extension catalog from
   settings `packages` only; `-e` ad-hoc extensions are excluded, so an apply worker
   dispatched while llm-wiki is only `-e`-loaded cannot load llm-wiki and `wiki_write` is
   dropped (Stage2 fails with "could not find `wiki_write` tool"). See the subagent package's
   README ("Frontmatter `extensions:`") for the mechanism.
3. The apply agent def declares `extensions: "@gigamori/pi-llm-wiki"` (already set in
   `src/agents/wiki-ingest-apply.md`). This is what makes the dispatched child load llm-wiki
   and register `wiki_write`. Keep the value **quoted** — YAML forbids an unquoted plain
   scalar starting with `@`, and unquoted the whole agent def fails to parse.

Verification caveat: under headless `pi -p`, if any of the above is missing, a capable
orchestrator model may silently do both stages inline and still print `committed`, masking
the dispatch failure. Confirm real dispatch (e.g. dispatch `wiki-ingest-apply` directly and
check its toolset includes `wiki_write`), not just the commit.
