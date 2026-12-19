---
description: Ingest EVERY pi-log session of the current project (Path B) into the active wiki via the same 2-stage extract→apply core as /wiki-ingest-docs. Resolves the session-id SET with the driver's read-only `session-plan` verb (ts-ascending), then ingests each session in its OWN independent transaction (one sid = one begin→finish, `--kind=fe_pi_log`). With `--refile` each session's own turns that the ledger already holds are shown to Stage1 again, after one confirmation. Explicit write-bearing command (hook-independent). Usage `/wiki-ingest-sessions [--pj <name>] [--sid <sid>] [--root <path>] [--refile] [doc_type=...] [write_mode=...] [apply_fanout_k=...]`.
---

# /wiki-ingest-sessions

Arguments: `$ARGUMENTS`

You are the Path B ingest **orchestrator**. This is the project-wide sibling of
`/wiki-ingest-docs`: instead of one source token, you ingest **every pi-log session of the
current project** (DEC-B: this pi extension ingests pi session logs, not cc-log — CC
log reading is not brought into the pi version). You do NOT run the deterministic
envelope yourself — the `ingest_driver.py` CLI owns it (config resolution, the single
file-journal transaction per session, the `fe_pi_log` projector front-end, redaction,
the turn-content-hash ledger dedup, the central join, index/log). Your job is to (1)
resolve the wiki root, (2) call
the driver's read-only `session-plan` verb to get the ts-ascending session-id set, and
(3) loop the SAME per-session `begin → Stage1 → Stage2 → finish` cycle that
`/wiki-ingest-docs` runs — **once per sid, each in its own independent transaction** — with
failure-continue and a final summary. You NEVER write wiki pages yourself — all page
writes happen inside the Stage2 apply-worker through the allowlist write tool.

Each session is a **complete, independent transaction**: there is NO batch-spanning
transaction across sessions (mirrors `/wiki-ingest-docs`'s glob/dir loop, keyed per-sid here
instead of per-file).

## THE ONE UN-DROPPABLE INVARIANT (read first, never bypass)

> The whole ingest of ONE session is ONE file-journal transaction (git-independent;
> supersedes D21), and that transaction is owned **entirely by `ingest_driver.py`**, not
> by you. `begin` `acquire_lock`s `.llmwiki.lock` THEN checkpoints (opens the
> write-ahead undo journal `.llmwiki.txn.d/`) BEFORE the front-end; `finish` performs
> exactly ONE `commit` (discard the journal, success) or `rollback` (replay it, fail)
> and always `release_lock`s. Between them the transaction state lives on disk in the
> `.llmwiki.txn` sidecar — you NEVER thread the journal dir, budget, lock handle, or
> fe-hash yourself; you pass the driver only the opaque `<root>` (plus `<sid>` to
> `begin`, the `txn` token that THAT session's `begin` printed as `--txn` to its later
> `plan-fanout` and `finish`, and the `success|fail` outcome to `finish`). Every byte still passes through
> `write_tool.WriteSession` inside the Stage2 apply-worker (which journals each write),
> and Stage1 — which alone reads the untrusted projected transcript — has **no write
> tool at all** (`tools: read,grep`). Trust is decided by *location* (`wiki/` vs
> `wiki/derived/`), not by the LLM. No git is invoked anywhere. (driver-plan §2/§3;
> design D17/D19/D20/D23; gitless-journal-transaction.md.)

If any step would write a wiki page outside the Stage2 allowlist tool, or would have you
thread transaction state by hand (other than that `txn` token), STOP and report
`[BLOCKED: write outside transaction/allowlist]`.

The turn ledger makes Path B **idempotent and incremental**: a turn already owned by a
prior ingest (Path A or a previous Path B run) is dropped at projection time by the
projector's ledger diff, so a re-run files only the novel turns. The ledger records that a
turn was shown to Stage1 once, not that a page came out of it. Because that dedup is
silent per-turn, this command MUST surface the **ledger-skipped turn count** in the
summary (see Step 3) so an incremental re-run is never a silent no-op. `--refile` is the
way to show Stage1 again the turns a session already owns in the ledger: each `begin`
ignores only the ledger rows whose first owner is that very session, so a turn another
session owns is still skipped and counted in `ledger_skipped`, and a shared prefix is not
shown once per session. A refile costs Stage1 and Stage2 runs for every turn it shows
again, which is why it is confirmed once before anything is locked (Step 3).

## Execution discipline (subordinate to the invariant; never bypass)

These 4 rules do NOT replace THE ONE UN-DROPPABLE INVARIANT above — they sit under it.
Each one prevents a concrete token-waste / stuck-transaction failure this flow exists to
avoid:

- **NEVER delegate the per-sid loop (Step 3) to a general-purpose subagent.** The only
  Agent dispatches in this flow are the two declared stage workers — `wiki-ingest-extract`
  (Stage1, Step 5) and `wiki-ingest-apply` (Stage2, Step 7). You run the loop and every
  driver verb yourself.
- **NEVER script or batch the driver verbs.** One verb = one shell call, and the sids run
  strictly sequentially (Step 3). A batched or backgrounded `begin` deadlocks on
  `.llmwiki.lock` — a second `begin` blocks forever on the lock the first still holds.
- **NEVER parse driver stdout with `jq`, `ConvertFrom-Json`, or an improvised parser.**
  Extraction is code-owned and the stdout is deliberately small — read the JSON fields
  directly. The `touched` set is consumed by the driver's `plan-fanout`, not re-parsed by you.
- **NEVER hand-clear a stuck transaction.** Never delete or move a residual
  `.llmwiki.lock` / `.llmwiki.txn` / `.llmwiki.txn.d/`, and never `rm -f` it. A lock-held
  `begin` error and every other transaction-residue signal are handled only as the section
  "Transaction-residue rule — stop and report" (at the end) says.

## Step 0 — Parse arguments (deterministic, do NOT guess)

Parse `$ARGUMENTS` into:

- `--pj <name>` — OPTIONAL project selector (space form `--pj <name>` or `--pj=<name>`).
  When present, only the sessions assigned to `<name>` are planned; when ABSENT, the
  driver resolves the current project's pi session directory itself (do NOT pass a
  project name from the CWD — the driver's ground-truth resolution owns that).
- `--sid <sid>` — OPTIONAL current-session override for the `--pj`-omitted (cwd) path's
  primary resolution (F-13; pi has no env fallback, arg-only). If omitted, the cwd path
  resolves straight to the fallback (`session_dir_for_cwd`), which is the normal case
  for this command.
- `--root <path>` — OPTIONAL top-override for the wiki root (Q4). It is NOT a `key=value`
  axis — strip it out first, before the axis parse.
- `--refile` — OPTIONAL bare flag (no value; not an axis) — strip it out before the axis
  parse too. When present, it is passed to every `begin` in the loop (Step 4) and
  triggers the single refile confirmation of Step 3 whatever `write_mode` says. Pass it
  only bare: `begin` rejects `--refile=<anything>` as a usage error (exit 64).
- axis overrides (`doc_type=...`, `write_mode=...`, `apply_fanout_k=...`)
  — these apply identically to every session in the loop. A `write_mode=...` override
  also decides the batch-head confirmation (Step 3), ahead of the value `session-plan`
  reports.

Do NOT auto-sniff or invent a project name. If neither `--pj` nor a resolvable current
project is available, the driver's `session-plan` verb fails closed (Step 2) — surface
that error, do not guess a fallback.

## Step 1 — Resolve the wiki root (multi-scope; do NOT hardcode the CWD)

The wiki root is **resolved**, not assumed to be the CWD. Resolve it via
`wiki_root_resolver` (scopes: prompt>pj>workspace>cwd>child), honoring an explicit
`--root <path>` from Step 0 as the top override (Q4). Pass it as `prompt_root`, else pass
nothing (identical mechanism/wording to `/wiki-ingest-docs`).

> **How to write every command in this file.** Send it as ONE line starting at the
> very beginning of the line, with each `<...>` replaced by its literal value —
> never a shell variable, never a line continuation. Before sending, check that no
> `<` or `>` is left in it, and that `<wiki root>` matches `active wiki:` exactly.
> Most of these are write paths; a root that happens to name a *different* real
> wiki is written to without any error.

### If there is no `[wiki-active]` block — STOP

Your context carries no `[wiki-active]` block. That means the wiki is NOT active
in this session: the extension resolved no wiki for this working folder, or the
wiki is toggled off. Do not improvise. Report that this command requires an
active wiki — open the wiki root folder itself and retry (`wiki:on` first if it
was toggled off) — and STOP. Do NOT search for the `llmwiki` binary or guess a
root: a path you find yourself is not the one the extension resolved and can
belong to a DIFFERENT wiki. This applies to the `--root` override below too —
its command needs `<llmwiki_bin_dir>` from that same block, so it cannot run
without it either.

### No `--root` override (the normal case) — run nothing

The injected `[wiki-active]` context already carries everything you need:

```
active wiki: <root> (scope: <scope>)
llmwiki_bin_dir: <path>
session_id: <sid>
```

That root is the authoritative one for this turn — the extension resolved it with
this session's own id, hitting the resolver's session-aware pj fast-path
(`_projects/_state/<sid>.json`, D6), so concurrent sessions on different projects
each resolve their own wiki.

Note the two different session ids in this file: the `session_id` above is the
**running** session, used only for wiki-root resolution. It is distinct from the
optional `--sid <sid>` argument parsed in Step 0, which overrides the
**session-set** resolution passed to `session-plan` in Step 2.

### With a `--root <path>` override — resolve, then read the two lines

Thread the running session's id so the override still resolves against this session:

```bash
uv run --script "<llmwiki_bin_dir>/llmwiki" resolve-root --root "<the --root value>" --sid "<session_id>"
```

Success prints **one value per line**: the root on line 1, the scope on line 2.
A non-zero exit (`NO-WIKI`) means nothing resolved — report that this command
requires an active wiki (pass `--root <path>` or run from a wiki root) and STOP.

**Before acting, show the user the resolved root and scope** (e.g. `active wiki:
<root> (scope: pj|workspace|cwd|prompt|child)`). The driver still enforces the marker and
errors with "not a wiki root" if absent.

## Step 2 — `session-plan`: resolve the session-id set (read-only, ts-ascending)

Call the driver's read-only `session-plan` verb to get the set of sessions to ingest,
already ordered by session-start timestamp **ascending** (the ts-asc order is required so
that, under the first-ingested-owns ledger, the earliest session normally owns a shared
prefix). This verb opens NO transaction (no lock, no checkpoint, no sidecar) — it only
reads.

```bash
uv run --script "<llmwiki_bin_dir>/llmwiki-ingest" ingest session-plan "<wiki root>" --kind=fe_pi_log --pj="<pj name>" --sid="<session-set sid>"
```

**Write only the flags that have a value.** `--pj="<pj name>"` takes the `--pj <name>` value from
Step 0 — leave the flag out entirely when absent. `--sid="<session-set sid>"` takes the optional
`--sid <sid>` value from Step 0 — leave it out when absent (the cwd path falls back to
`session_dir_for_cwd` on its own, which is the normal case). Do not pass either with an
empty value. `--kind`
is ALWAYS `fe_pi_log` here — Path B on pi ingests pi-log sessions only (DEC-B); never omit
it (the driver's own `auto` default for this projection-only verb resolves the CC-log set
instead, which is not what this command wants). The driver prints JSON
`{"sids": [<sid>...], "scope": "pj"|"cwd", "pattern": <str>, "filtered_out": <n>, "write_mode": <str>}`:

- `sids` — the session ids to ingest, **ts-ascending** (by the session filename's
  `<ts>_<sid>.jsonl` prefix for `fe_pi_log` — novel-turn ownership is NOT decided here —
  each `begin`'s ledger diff decides it). These are the per-session sources for the loop.
  Capture `len(sids)` as the **resolved sid count** for the summary.
- `scope` — `"pj"` (resolved from `--pj <name>`) or `"cwd"` (resolved from the current
  project's pi session directory); echo it so the user sees which resolution fired.
- `pattern` — the provenance of the resolve (the `_projects/_state` glob for `pj`, or the
  pi session dir for `cwd`); echo it to the user so the expansion is visible.
- `filtered_out` — count of sids taskflow's `_state` registered for this `--pj` that have
  NO pi session file on disk (e.g. a foreign harness's sid; F-2 locality filter). Always
  `0` on the `cwd` path. Echo it if non-zero so an excluded sid is never a silent drop.
- `write_mode` — the wiki's own setting (from the schema the marker names), or the default
  `explicit` when it is missing or empty, resolved without a prompt override. Step 3 uses
  it for the batch-head confirmation unless Step 0 parsed a `write_mode=...` override,
  which takes priority. Do not look up or parse the wiki config yourself. It is a
  read-time value, not a reservation: each `begin` resolves the config again. An unknown
  non-empty value is returned unchanged, as `begin` would return it.

If `session-plan` exits non-zero it means the set or the config could not be resolved —
zero matches (no `--pj` project, or an unresolvable current pi session dir), a
non-wiki-root, or an unreadable or non-UTF-8 schema (exit 3) — and the driver raises this
as an explicit fail-closed error. Report its stderr and stop; do not guess `explicit` or
decide the confirmation from missing output. Nothing was locked or written
(`session-plan` is read-only), even when Step 0 supplied a `write_mode=...` override.

**Scope note (`--pj` coverage limit):** the `--pj <name>` scope resolves the session set
from taskflow's `_projects/_state/*.json` entries whose `project == <name>` — i.e. ONLY
sessions that taskflow registered for that project. It is NOT the whole pi session
directory: a session with no `_state` file (or one created by another tool) is not in the
`--pj` set. To ingest EVERY pi session of the current project, omit `--pj` and let the
driver resolve the current project's pi session directory as ground truth (`scope: "cwd"`).

## Step 2b — `project-batch`: extract all sessions' turns in ONE scan (read-only, F-H1)

Before the loop, call the read-only `project-batch` verb ONCE for the whole `sids` set.
This runs the expensive projection (a single filesystem walk of the pi session directory,
`~/.pi/agent/sessions/**/*.jsonl` — or its `PI_CODING_AGENT_DIR` override — for ALL sids at
once) and writes each session's extracted turns to a per-sid JSON file under a fresh temp
dir. Without this, each `begin` would re-walk the entire session tree (N sessions → N full
walks); with it, the tree is walked exactly once. This verb opens NO transaction (no lock,
no checkpoint, no sidecar) and writes only OUTSIDE the wiki root (the temp dir is never
journaled, never enumerated).

```bash
uv run --script "<llmwiki_bin_dir>/llmwiki-ingest" ingest project-batch "<wiki root>" "<sid 1>" "<sid 2>" "<...one quoted sid per session, in order...>" --kind=fe_pi_log
```

Write each sid as its **own double-quoted argument**, space-separated, in the
ts-ascending order from Step 2. (This used to be one unquoted shell variable that the
shell word-split into the list; you now write the list out yourself.)

Here `<sid ...>` list is the ts-ascending session-id list from Step 2 (all of them, space-separated,
in order). `--kind` is ALWAYS `fe_pi_log` here, matching Step 2's `session-plan` call (the
paired `begin --turns` in Step 4 verifies the turns file's stamped `"origin"` against its
own `--kind` and fails closed on a mismatch, F-1 — so the kind passed here MUST agree with
Step 4's). The driver prints JSON `{"out_dir": <temp dir>, "turns": {<sid>: <path>, ...},
"scanned": <count>, "turns_total": <count>}`:

- `turns` — a map from each `sid` to the path of its pre-extracted turn-JSON. Capture this
  map; in Step 4 you pass `begin` the `--turns=<path>` for the current sid so it does NOT
  re-scan. The turns are boilerplate-stripped and carry their content hash (the dedup /
  ledger key), so `begin`'s per-sid projection (dedup + ledger diff) stays byte-consistent.
- `out_dir` — the temp dir holding all the per-sid files. **Remember it; you MUST delete it
  after the loop (Step 3's cleanup).**
- `scanned` — the sid count (sanity: equals `len(sids)`).
- `turns_total` — the number of turns extracted for all sids together, before any dedup or
  ledger diff. The refile confirmation (Step 3) shows it as the size of what a `--refile`
  run may show Stage1 again; a turn another session owns is still skipped.

If `project-batch` exits non-zero (not a wiki root, or an empty sid set), report its stderr
and stop; nothing was locked or written.

## Step 3 — Loop per sid (one independent transaction each) + summary

Wherever this step says `write_mode`, use Step 0's `write_mode=...` override when one was
given, else the `write_mode` that `session-plan` returned in Step 2. Only `implicit` skips
the batch-head confirmation; every other value, an unknown one included, takes the
`explicit` branch.

**Before the first `begin`, take the batch-head confirmation (D5).** When `write_mode`
resolved to `explicit`, this sweep must NOT ask once per sid — a project-scope run can
resolve dozens, and N prompts would make the gate unusable. Ask it here, before anything is
locked — one multiple-choice question with the choices `Yes, run the sweep` and
`No, cancel`: show the resolved scope, the `pattern`, and the number of sids Step 2
resolved, and state that the run will write to the wiki. Do not open a transaction while
you wait. When `--refile` was given, the refile confirmation below takes the place of this
question.

If your environment gives you a tool for asking the user multiple-choice questions, ask
with that tool. If it does not, ask in the chat: print the question and the choices, then
end your turn.

Proceed only on explicit approval: the user picks `Yes, run the sweep`, or a free-text
answer to the question (or, when you asked in the chat, the user's next message) plainly
approves this. Anything else cancels: `No, cancel`, an answer that does not plainly
approve, an answer that adds conditions, the question closed without an answer, or the
question tool failing. The answer applies to every sid in the loop:

- **Approved** → run the loop; do NOT ask again per sid.
- **Cancelled** → `session-plan` and `project-batch` are read-only, so nothing was locked or
  written; report and stop. Delete the Step 2b temp dir with `project-batch-cleanup` before
  stopping (Step 3's cleanup line applies to every exit path, including this one).

Per-sid confirmation is deliberately NOT offered: a sid's pages are unknown until its own
Stage2 runs, so per-sid prompts would interrupt the sweep N times without previewing more
than the batch-head question already does. The gate here is over the INPUT SET (which
sessions get filed — the disclosure decision); the write allowlist and the per-sid
transaction remain the gates over the output. Skip the question entirely when `write_mode`
resolved to `implicit` (Step 4 already announces that per-apply confirmation is skipped);
this does not skip the refile confirmation below.

**A non-interactive run cannot answer this.** An automated caller has no way to reply.
Because the question is asked before anything is locked, such a caller simply stops with
nothing written — which is the intended outcome. Do NOT guess an answer, do NOT proceed to
write, do NOT promote yourself to `write_mode=implicit`, and do NOT stall with a
transaction open. Report that the run needs an interactive session or a deliberate
`write_mode=implicit` override — or, when `--refile` was given, an interactive session (no
override skips the refile confirmation).

**With `--refile`, take the refile confirmation instead — once, before the first `begin`,
whatever `write_mode` is.** A refile shows Stage1 again the turns each session already owns
in the ledger, so it costs Stage1 and Stage2 runs for the whole scope, not only for what is
new. Ask one multiple-choice question with the choices `Yes, show them again` and
`No, cancel`, and say in it: the turns of the sessions in the scope that are already filed
are shown to Stage1 again; the number of sessions (`len(sids)`); the number of projected
turns (`turns_total` from Step 2b — the turns before the ledger diff, of which a turn
another session owns is still skipped); that the run costs one Stage1 and one Stage2 run
per session that has anything to show; and that the run will write to the wiki. When
`write_mode` resolved to `explicit`, this question is also the batch-head confirmation:
show the resolved scope and the `pattern` with it, and do not ask the batch-head question.
Do not open a transaction while you wait.

If your environment gives you a tool for asking the user multiple-choice questions, ask
with that tool. If it does not, ask in the chat: print the question and the choices, then
end your turn.

Proceed only on `Yes, show them again`, or a free-text answer to the question (or, when you
asked in the chat, the user's next message) that plainly approves. Anything else cancels:
`No, cancel`, an answer that does not plainly approve, an answer that adds conditions, the
question closed without an answer, or the question tool failing. The answer applies to
every sid in the loop. On a cancel nothing was locked or written: delete the Step 2b temp
dir with `project-batch-cleanup`, report and stop. A non-interactive run cannot answer it
either and stops with nothing written, as the paragraph above says.

For **each** `sid` in `sids` (in the returned ts-ascending order), run the full per-sid
cycle Steps 4–8 with that `sid` as `<source>` and its pre-extracted turn file
the `turns` map entry for that sid (from Step 2b's map) as `<turns path>`. Each iteration is a **complete,
independent transaction**: `begin` acquires `.llmwiki.lock` and checkpoints (opens the
journal), the stages run, and `finish` commits (discards the journal) or rolls back
(replays it) and releases the lock for **that one session**. The transaction is owned entirely by the
driver via the `.llmwiki.txn` sidecar (the ONE INVARIANT above) — you thread NO
transaction state across sessions (each session's `begin` returns its own `txn` token, used
only for that session's `plan-fanout`, workers and `finish`, then dropped), and you do NOT
wrap the loop in a single spanning transaction. The loop is N independent driver transactions, one per sid.

Because the loop is **sequential**, each `begin` reads the ledger AFTER the previous
session's `finish` appended its novel turns (read-after-write). This is what makes a
shared prefix file exactly once (ledger idempotent, first-ingested-owns) and what absorbs
partial failure: a session that FAILS never appended to the ledger, so the next session's
`begin` still sees that shared prefix as novel and files it (F3 — no prefix loss).

Maintain six counters across the loop: `total` (= len(sids)), `succeeded`, `failed`,
`dedup_skipped`, `ledger_skipped_turns` (sum of the `ledger_skipped` value from each
`begin`'s JSON — Step 4) and `refiled_turns` (sum of the `refiled` value from each
`begin`'s JSON; always 0 without `--refile`). Also keep every `CARRIED history` line
Step 8 reports, with its sid, for the summary.

- A sid whose `begin` reports `dedup_noop: true` (it also returns `auto_closed: true`)
  → the driver already closed that sid's transaction (rolled back + released the lock,
  C1); report the no-op only, do NOT call `finish` (there is no sidecar to finish).
  Count it as `dedup_skipped` and continue to the next sid (Step 4's dedup branch).
  (Still add that `begin`'s `ledger_skipped` to `ledger_skipped_turns` — an all-owned
  session is exactly the incremental case F6 must not hide.) Under `--refile` a `begin`
  reports `dedup_noop: true` only when the projected raw already exists and it shows no
  turn again (`refiled` 0); when the raw already exists and a turn is shown again, it
  keeps the transaction open on that raw (`reused_raw: true`) and the sid runs the whole
  cycle.
- A sid that completes Steps 4–8 with a `success` `finish` → count `succeeded`. A commit
  of 0 pages (Stage1 proposed none, Step 6) counts as `succeeded` too; no new counter. Its
  status line says `0 pages (turns recorded as filed)`; a plain run does not offer those
  turns again, a `--refile` run does.
- **Failure-continue:** if ANY step for a sid fails, roll back **just that sid** — never
  abort the other sessions — count it as `failed`, and **continue the loop**. One
  session's failure must not stop the batch (partial success is allowed; F3 makes the
  shared prefix survive on the next sid). A transaction-residue signal (see the section
  "Transaction-residue rule — stop and report" at the end) is NOT a failure of one sid: it
  is not counted as `failed`, it gets no `finish fail`, the loop does not continue, and
  that section governs. Otherwise route by where it failed:
  - a `begin` error → `begin` already rolled back its checkpoint and released the lock
    itself, so do NOT call `finish` (Step 4);
  - a Stage error, a budget gate, or another unresolved worker gate signal → call this
    sid's own `finish fail` (Step 8);
  - a `finish` that exits non-zero → report its stderr and do NOT call `finish` again:
    past its argument check, `finish` rolls back on failure and always releases the lock
    and deletes the sidecar (a usage error, exit 64, touches nothing — correct the call
    and run it once).

**Per-sid narration (E4):** collapse each sid's routine progress to ONE status line
(e.g. `sid <sid>: committed` / `dedup no-op` / `failed <reason>`); do NOT re-narrate the
begin→Stage1→Stage2→finish sub-steps per sid. The explicitly mandated surfacings still
apply as specified: the sid-indexed declaration echo above, `redaction_flags`, the
`CARRIED history` lines of Step 8, and the final summary.

After the loop, **always** report the summary. First the verbatim per-transaction line:

> `N total / M succeeded / K failed / S dedup-skipped`

with `N=total`, `M=succeeded`, `K=failed`, `S=dedup_skipped`. Then, on their own lines,
the Path B additions (mandatory — do NOT omit them; an incremental re-run must not
look silent, RS-d):

> `resolved sessions: <len(sids)> (scope: <scope>)`
> `ledger-skipped turns: <ledger_skipped_turns>`
> `refiled turns: <refiled_turns>` (only when `--refile` was given)

Then, when any sid reported `CARRIED history` lines (Step 8), list each of them again on
its own line, prefixed with its sid (`sid <sid>: CARRIED history <page> <n> of <m>`).

This full summary is mandatory even if every session failed, and even if
`ledger_skipped_turns` is 0 (0 is a real, informative answer — it means nothing was
already owned). Report the whole `sids` set as planned; NEVER truncate the loop early or
silently cut it off (RS-d) — the one exception is the Transaction-residue rule, which
stops the loop and says so in the summary.

**After the summary, clean up the Step 2b temp dir.** Delete `out_dir` (the temp directory
`project-batch` returned) — it holds the pre-extracted per-sid turn files, which are no
longer needed once the loop is done. Do this on EVERY exit path (all-success, partial, or
all-failed), and report the deletion in one line (do not delete silently, and do not leave
it behind). It lives outside the wiki root, so removing it touches no wiki state.

```bash
uv run --script "<llmwiki_bin_dir>/llmwiki-ingest" ingest project-batch-cleanup "<out dir>"
```

`<out dir>` is the `project-batch` temp dir. After it succeeds, report
`cleaned up <out dir>` with the real path.

The driver-owned `project-batch-cleanup` verb (NOT a bare `rm -rf`) deletes the dir:
it REFUSES unless `<out dir>`'s basename is a `llmwiki-turns-*` temp dir directly under
the system temp dir (the two properties `project-batch`'s mkdtemp guarantees), so a
mistyped or drifted `<out dir>` can never delete an unrelated path. A crashed loop that
never reaches this line is caught by the driver's backstop prune (stale `llmwiki-turns-*`
dirs are removed at the next `project-batch`).

The Steps 4–8 below define ONE per-sid cycle — identical to `/wiki-ingest-docs`'s per-file
cycle, keyed on a sid rather than a file path.

## Step 4 — `begin`: open the transaction, project + normalize, declare (one driver call)

Call the driver's `begin` verb once for THIS sid, with `--kind=fe_pi_log` (Path B on pi is
always `fe_pi_log` — a pi-log session, DEC-B) and `--turns="<turns path>"` (this sid's
pre-extracted turns from Step 2b). `<source>` MUST be the bare sid, never a path (F-14: pi
session filenames are `<ts>_<sid>.jsonl`, not `<sid>.jsonl`, so `Path(source).stem` on a
path would derive the wrong sid) — `sids` from Step 2 are already bare sids, so passing
`$sid` straight through satisfies this. It detects the marker, resolves+declares every
config axis (D5), validates the consistency invariant, acquires the lock then checkpoints
(opens the journal) BEFORE the front-end, runs the `fe_pi_log` front-end. With `--turns`,
the front-end does NOT re-walk the session tree (F-H1) — it consumes the pre-extracted
turns (the session plus its fork children, boilerplate stripped, each carrying its content
hash) and runs only the cheap per-sid half: length-independent exact-dedup within the
session, ledger diff to drop already-owned turns (with `--refile`, only the turns another
session owns), and `doc_type:transcript` pinned. Then
redaction + content-hash dedup, writes the raw artifact (unless it already exists — a dedup
no-op, or a `--refile` run that reuses it), writes the `.llmwiki.txn` sidecar and the
catalog of existing pages, and prints the contract JSON on stdout.

```bash
uv run --script "<llmwiki_bin_dir>/llmwiki-ingest" ingest begin "<wiki root>" "<source>" --kind=fe_pi_log --turns="<turns path>" --out_dir="<out dir>" --doc_type="<doc_type>" --write_mode="<write_mode>" --apply_fanout_k="<apply_fanout_k>"
```

**Write only the flags that have a value.** `--kind`, `--turns` and `--out_dir` are
always present here; the three after them are optional and independent — if Step 0 did
not produce a value for one, leave that flag out of the line entirely. Do NOT pass it
with an empty value (`--doc_type=""` is not the same as omitting `--doc_type`).

`--write_mode` carries only Step 0's own `write_mode=...` override, unchanged; leave it
out when no override was given, and never copy the `write_mode` that `session-plan`
returned into it — `begin` resolves and declares its own config at each call, so a change
since Step 2 can affect it. When Step 0 found `--refile`, also write the bare flag
`--refile` (no `=`, no value) into the line, right after `--out_dir="<out dir>"`, on every
sid's `begin`; leave it out otherwise.

`--out_dir` is Step 2b's `project-batch` temp dir (the same one you
clean up in Step 3). Passing it makes `begin` author `stage1_blob_path` UNDER that dir,
so the Stage1 blob you write in Step 5 rides the project-batch cleanup and never lingers.

(`--kind=fe_pi_log` is fixed for Path B on pi — every session is a pi-log transcript, and
`<source>` is the bare sid, F-14; the axis overrides parsed in Step 0 apply identically to
every sid. The driver also echoes the resolved-value declaration to stderr.) `<turns path>`
is the `turns` map entry for `<source>` from Step 2b's map — the pre-extracted turn-JSON for THIS sid, so
`begin` does NOT re-walk the session tree (F-H1); it runs only the cheap per-sid projection
(dedup + ledger diff + markdown). The driver fails closed if the `--turns` file's sid does
not match `<source>`, and separately fails closed if the `--turns` file's stamped `"origin"`
does not match the resolved `--kind` (F-1 — keeps Step 2b's `--kind=fe_pi_log` and this
step's `--kind=fe_pi_log` from silently drifting apart).

From the printed JSON capture: `declaration`, **`raw_rel_path`** (the wiki-root-relative
path to the redacted raw artifact — Stage1 Reads it at `<wiki root>/<raw_rel_path>`; the
old inline-body field is gone, E1/§8), **`declaration_hash`** (short hash for the
sid-to-sid declaration-unchanged check), `origin` (always `fe_pi_log` here), `doc_type`
(`transcript`), `max_count`, `max_bytes`, `apply_fanout_k`, `dedup_noop`,
`redaction_flags`, **`txn`** (this session's transaction token), **`ledger_skipped`** (the count of
turns this session dropped because a prior ingest already owns them — add it to the loop's
`ledger_skipped_turns` counter, Step 3 / F6), `refiled` (under `--refile`, the count of
turns this session already had in the ledger that are shown to Stage1 again — add it to the
loop's `refiled_turns` counter; 0 without the flag) and `reused_raw` (`true` when the
transaction was opened on a raw that already existed). Also capture **`stage1_blob_path`** — the
ABSOLUTE, code-authored path where you MUST write the Stage1 JSON blob in Step 5 (do NOT
reconstruct or recompute a temp path; copy this value verbatim). Because you passed
`--out_dir="<out dir>"`, it sits under the project-batch temp dir. Capture
**`catalog_path`** too — the ABSOLUTE path of the list of the pages that already exist in
the derived tier, each with its title and summary, that Stage1 can update. `begin` writes
it next to the Stage1 blob, inside this sid's lock, so it also lists the pages an earlier
sid of this run committed; it is this sid's own file, so never reuse an earlier sid's
path. Step 5 passes it to Stage1.

**Keep `txn` and pass it as `--txn=<txn>` to this sid's later `plan-fanout` and `finish`
calls, and into every Stage2 apply-worker dispatch (Step 7).** Take the value from THAT
sid's `begin` JSON: never reuse the `txn` of an earlier sid in the loop, and never read it
from `.llmwiki.txn` or `.llmwiki.lock` — a value read from disk is not proof that this run
opened the transaction. A driver verb that exits 64 and names `--txn` was called without it:
repeat that same call with `--txn=<txn>`. `txn` is `null` only when `dedup_noop` is `true`,
which opens no transaction. A `begin` that exits non-zero returns no `txn`, so that sid has
none to pass (see the lock-held case in the residue rule at the end).

Then:

- **Declaration echo (D5; E4 — sid-indexed to cut per-sid repetition):**
  - For the **first sid** of the loop, echo every `declaration` line to the user
    verbatim, and remember this sid's `declaration_hash`.
  - For **every later sid**, compare its `declaration_hash` to the remembered one by
    EQUALITY ONLY — never re-derive or diff the declaration text yourself:
    - equal → emit exactly one line: `declaration unchanged`.
    - not equal → echo the full `declaration`, flag with a warning that the resolved
      config changed mid-batch, then update the remembered hash.
  If `write_mode` resolved to `implicit`, announce loudly (on every sid) that per-apply
  confirmation is skipped.
- **Surface `redaction_flags`** so the human gate sees what the FE redacted.
- **Accumulate `ledger_skipped`** into `ledger_skipped_turns` (the summary must reflect
  every session's ledger skips, including dedup-no-op sessions).
- **If `reused_raw` is `true`** (only under `--refile`): the transaction is open on the raw
  of an earlier ingest; run Steps 5–8 as for any sid and make the sid's status line say
  `refiled <refiled> turns on the existing raw`.
- **If `dedup_noop` is `true`** (under `--refile`, only when the session shows no turn
  again): report "already ingested (content-hash dedup no-op)"
  and STOP this sid. `begin` also returned `auto_closed: true` — it already rolled back
  the just-written raw and released the lock itself (C1), so do NOT call `finish` (no
  sidecar was written; a `finish` would error). Count the sid as `dedup_skipped` and
  continue to the next sid. Do NOT dispatch the stages.

If `begin` exits non-zero and prints `.llmwiki.lock already held` or `stale-journal:`, that
is transaction residue, not a failure of this sid: it is NOT failure-continue. Follow the
section "Transaction-residue rule — stop and report": stop the whole run and do not retry
`begin` (do not race the loop against a foreign lock).

For any other `begin` error, roll back this sid (Step 8 `finish fail` is not needed —
`begin` already released its own checkpoint on failure), count it as `failed`, report its
stderr, and **continue the loop** (failure-continue):
- "not a wiki root" → the resolved root lost its marker; report and stop the whole run.
- `config-inconsistency:` → the consistency invariant (`apply_fanout_k ≤ max_count`) was
  violated; nothing was locked or written for this sid.

## Step 5 — Stage1 EXTRACT (no write tool; untrusted read)

Dispatch the `wiki-ingest-extract` subagent (declared in `agents/`) via the Agent tool
with `subagent_type: wiki-ingest-extract` (bare name — pi resolves agents by exact frontmatter
`name`; a `llm-wiki:`-prefixed name is UNRESOLVED (exit 1), unlike CC's namespaced dispatch — do
NOT re-introduce the prefix on a re-sync). It is the ONLY place the projected transcript
is read, and it has **no write tool** (`tools: read,grep`) — it emits proposed edits as text
only.

Pass it the `raw_rel_path` and the wiki root (so Stage1 Reads the redacted raw itself
at `<wiki root>/<raw_rel_path>` — you do NOT paste the body inline, E1/§8), plus the
`origin` (`fe_pi_log`), the `doc_type` and this sid's `catalog_path` from `begin`'s JSON
(Stage1 Reads the catalog so that a session adding to a subject the wiki already covers
becomes `op: update` of that page). Path B input is
always `origin: fe_pi_log`, so `begin` already pinned `doc_type: transcript` (the
`fe_pi_log` code floor). Pass `doc_type=transcript` and instruct the subagent to honor
the pinned type and skip classification. **Tier:** Path B is always the projection origin
`fe_pi_log`, so instruct Stage1 to propose every page `rel_path` under `wiki/derived/`
(the derived tier) AND to emit them inside the single Stage1 JSON blob (§6) — as
`touched` plus one `edits[]` entry per page — each carrying `rel_path`, `op`, `title`,
`summary` and `proposal` — with `touched` equal to the set of `edits[].rel_path`.

End the instruction to Stage1 with this sentence: "Before returning, reread each proposed
line as a reader who has not seen this conversation."

Stage1's ENTIRE reply is one bare JSON object (§6): `{"touched":[...], "edits":[...],
"contradictions":[...], "doc_type":...}`. **Write that JSON blob VERBATIM to the
`stage1_blob_path` value from `begin`'s JSON** (the code-authored absolute path — copy it
exactly; do NOT reconstruct or recompute a temp path). That written file is the only
artifact that crosses into `plan-fanout` (Step 6) and Stage2 (Step 7) — both receive its
PATH, never the inlined blob.

## Step 6 — Decide fan-out (touch-count vs K; D23)

Count the affected pages in the Stage1 proposal and compare to `apply_fanout_k` from
`begin`'s JSON. ALWAYS get the clusters from the driver rather than splitting by hand
(clustering is code, not LLM) — call this even when the touched count is ≤ K (D-COV: a
single-cluster run still needs its ordinal for the C2 dispatch check):

```bash
uv run --script "<llmwiki_bin_dir>/llmwiki-ingest" ingest plan-fanout "<wiki root>" "<stage1 blob path>" --txn="<txn>"
```

`<stage1 blob path>` is the `stage1_blob_path` from `begin` — the file you wrote the Stage1
JSON blob to in Step 5. Pass the PATH (not the inlined blob); the driver reads the file,
takes its `touched` set (`{"touched": [rel_path, ...]}`), and — after gating each proposed
`rel_path` against the origin's tier in code — prints `{"clusters": [[rel_path, ...], ...], "manifest_paths": [...], "preview": [...]}`,
each cluster ≤ K (a ≤ K touched set yields a single cluster). `manifest_paths` is unused on
this side (pi's Stage2 pipes the manifest via STDIN, not by path) — ignore it; `preview`
(a page list for a human approval this command does not take) — ignore it too. Always call
it: the 0-based INDEX of each cluster in the returned list is that cluster's ORDINAL, which
you pass to the apply-worker (Step 7) so `finish` can prove every cluster was dispatched (C2
cluster-drop guard).

**An empty plan.** If `plan-fanout` returns `"clusters": []`, Stage1 proposed no page for
this sid. Dispatch no Stage2 worker (skip Step 7) and go to Step 8 with `success`: the call
recorded the empty plan in the sidecar, so `finish` has no cluster receipt to check, and it
still regenerates the index, appends the log line and records this sid's turns in the
ledger before its commit.

## Step 7 — Stage2 APPLY (typed write gate only; untrusted NOT re-exposed)

Dispatch the `wiki-ingest-apply` subagent (one per cluster on fan-out, else one; none
when `clusters` is `[]`, Step 6).
This is **pure dispatch — there is NO write code in this prompt.** The worker
authors each page's content and stages it ONLY through the `wiki_write` tool
(the typed gate over `write_tool.WriteSession`; the verb behind it reads the
budget from the `.llmwiki.txn` sidecar). Its ONLY input about the source is the Stage1
proposed-edits JSON blob (delivered as the `<stage1 blob path>` from Step 5) — **never the
raw projected source** (the quarantine seam, D17); besides it, it reads only the existing
wiki pages of its own cluster.

Pass each apply-worker: the Stage1 blob PATH (`<stage1 blob path>`, NOT the inlined blob),
**this cluster's `rel_path` list** (the cluster's entry from Step 6's `clusters` — the
worker needs it to select its own `edits[]` entries inside the blob), the `origin`
from `begin`'s JSON verbatim (`fe_pi_log` here — the gate maps it to the derived
tier), the wiki root, **this cluster's 0-based ordinal** — its index in
the Step 6 `clusters` list (`0` for the single-cluster case), and **`txn`** (the value from
THIS sid's `begin`; the worker passes it to `wiki_write`, which the driver refuses without
it). The worker passes
that ordinal straight to its `wiki_write` call so the driver appends a
per-cluster dispatch receipt to the sidecar; `finish` (Step 8) proves every
planned cluster ran from those receipts (C2). Instruct it to Read the existing page at
`<wiki root>/<rel_path>` for each `rel_path` of its cluster — only the pages of its own
cluster, nothing else under the wiki root — and, when a page is there, to write that
entry as an update of the page whatever its `op` says. The worker returns ONLY the list of
written `rel_path` strings, any `CARRIED history <page> <n> of <m>` lines its `wiki_write`
call returned (verbatim, one per line — keep them for Step 8's report), and any
budget/gate signal. If a worker returns a
`budget` gate signal, route it to a human gate and call `finish fail` — do NOT
retry around it. Any other unresolved gate signal from a worker → `finish fail`
and report it; this includes `page_frontmatter` (a page header the engine cannot read)
and `transaction_metadata` (transaction metadata missing or not matching the origin). A worker reporting `REFUSED no-journal` from `wiki_write` is not a gate
signal but transaction residue — follow the section "Transaction-residue rule — stop and
report".

A cluster whose worker printed `written:` was applied and its dispatch receipt
recorded in the sidecar — that is the per-cluster dispatch signal, not proof that every
planned page was written. You do NOT collect or thread `expected_pages`: `finish` verifies
completeness itself — from the C2 receipts that every planned cluster ran, and from the
pages written that every planned `rel_path` of each cluster was written — not from a
caller-supplied page list. A worker must therefore return every `rel_path` of its cluster
that has an `edits` entry; one it leaves out makes `finish` fail (Step 8).

## Step 8 — `finish`: central join, single commit OR rollback, always release

**The pre-apply confirmation for this run was already taken at Step 3 (batch head).** Do
NOT ask again here — that is the point of hoisting it: one question governs the sweep. If
it was cancelled, the loop never started.

Call the driver's `finish` verb once for THIS sid. The driver reconstructs the lock handle
and checkpoint from the sidecar (you thread no state beyond `txn`), confirms every planned cluster was
dispatched (via the sidecar dispatch receipts, C2) and every planned page of it was written,
regenerates the index, appends the log
(`fe_pi_log` prefix), appends the novel turn-content-hash entries to the ledger LAST inside
the same transaction, and then performs exactly ONE `commit` (success) or `rollback`
(fail), releasing the lock and deleting the sidecar on every path.

```bash
uv run --script "<llmwiki_bin_dir>/llmwiki-ingest" ingest finish "<wiki root>" "<outcome>" --txn="<txn>" --title="<title>"
```

**`--title` is optional — leave the whole flag out when there is no title.** Do not
pass it with an empty value. `--txn=<txn>` is required on both outcomes.

- `<outcome>` is `success` when the Stage2 worker(s) wrote their pages cleanly (each
  cluster's `wiki_write` printed `written:`, recording its dispatch receipt), or when
  Step 6 returned `"clusters": []` and no worker ran; `fail` on
  any failure after a successful `begin` (Stage error, budget gate, or another unresolved
  worker gate signal) — except a transaction-residue signal, which gets no `finish` (see
  the section "Transaction-residue rule — stop and report"). A `dedup_noop` `begin` gets no
  `finish` either (Step 4). Do NOT pass `expected_pages`: `finish` verifies every
  planned cluster ran from the receipts (C2) and that every planned page of it was written.
  (`finish` rejects an `--expected_pages` flag with exit 64.)
- `success` → the driver prints `{"committed": true}` (the journal was discarded, and the
  session's novel turns are now owned in the ledger). Count `succeeded`, report success.
  With an empty plan, report `0 pages (turns recorded as filed)` (a plain run does not
  offer those turns again, a `--refile` run does). If a worker handed back
  `CARRIED history <page> <n> of <m>` lines, add them to this sid's report under its
  status line: the update left out <n> of that page's <m> dated lines and the engine put
  them back under `## Earlier dated lines`. When <n> equals <m>, say that the update kept
  none of that page's dated lines.
- `fail` → the driver prints `{"rolled_back": true}` (journal replayed: created files incl.
  orphan raw removed, modified files restored, ledger append reverted; a raw reused under
  `--refile`, Step 4, was not created by this transaction and stays). Count `failed`,
  report the rollback, and continue the loop.
- A `success` that `finish` rejects exits 3 and prints on stderr
  `ingest-apply omits planned rel_path(s) (none written for them): {<ordinal>: [<rel_path>, ...]}`:
  a Stage2 worker did not write every page planned for its cluster. Each key is a cluster
  ordinal from Step 6's `clusters`, each list the planned `rel_path`s that no `wiki_write`
  wrote. `finish` has already rolled back, as `finish fail` does (created files incl. orphan
  raw removed, modified files restored, ledger append reverted, lock released, sidecar
  deleted; a raw reused under `--refile` stays), so nothing was committed and this sid's
  turns are not recorded as filed. Count `failed` and report: nothing was written; name the
  ordinals and `rel_path`s from the message; the Stage2 worker left them out. Do NOT call
  `finish` again and do NOT write the missing page yourself (the Stage2 worker is the only
  author of page content): this is exit 3 and the transaction is closed, not the residue of
  the section "Transaction-residue rule — stop and
  report". Then continue the loop. Running the command again starts a fresh run for that
  sid; the next worker is not guaranteed to return every page.

This is the single file-journal transaction the invariant promises **for this one
session**: `begin` opened it before the front-end, the lock was held across both LLM
stages and the page writes, and `finish` performs exactly one of `commit` / `rollback`
before `release_lock` — all inside the driver, with no transaction state threaded by
you other than the `txn` token. The loop (Step 3) repeats this whole `begin → … → finish` cycle once per sid,
yielding N independent per-session transactions — NOT one transaction spanning the
batch — after which you return to Step 3 for the next sid or emit the final summary.

## Transaction-residue rule — stop and report

This rule outranks everything else in this command: the failure-continue handling, the
`finish fail` path and the handling of worker gate signals. It also outranks any recovery
the driver's own message suggests, such as running `abort` or running `begin` again.
"Item" below means whatever one transaction covers in this run: a file, a session, or the
whole run.

**Signals.** Any one of these is transaction residue, not the failure of one item:

- (a) `begin` exits 2 and prints `.llmwiki.lock already held` or `stale-journal:` on
  stderr.
- (b) A later step for the same item fails with `no .llmwiki.txn sidecar`,
  `REFUSED no-journal` or `lock ownership mismatch` (the `--txn` given is not the token of
  the open transaction): a driver verb (`plan-fanout` or
  `finish`) exits 2 and prints it on stderr, or a Stage2 worker reports it as the failure
  of its `wiki_write` call.
- (c) `.llmwiki.lock`, `.llmwiki.txn` or `.llmwiki.txn.d/` remains in the wiki root while
  no new page was written, seen before this run's first `begin` or after an item's closing
  verb has returned.

**What a signal means.** (a) Another ingest is running against this wiki root, or an
earlier run was interrupted. (b) This item's transaction was closed outside this run, or
another ingest holds the lock. (c) An interrupted run left residue, or an ingest is
running. In every case you cannot tell whether the residue is yours.

**What you do.**

- Do NOT run `ingest abort`, do NOT call `finish fail`, and do NOT retry `begin`. After a
  lock-held `begin` this item has no `txn` of its own: the lock, the `.llmwiki.txn` sidecar and
  the token in them belong to the other ingest. Do NOT use that token, and do NOT take any
  `txn` from disk to make a call pass: it would act on that other ingest's transaction.
- Do NOT delete or move `.llmwiki.lock`, `.llmwiki.txn` or `.llmwiki.txn.d/`.
- Stop the whole run. If you are processing several items, do not start the next one.
- Report the wiki root, the stderr line(s) that triggered the stop, and the results so far.
- Before stopping, do only the exit handling that leaves the wiki root untouched, and only
  if this command has it: write the run summary (the counts so far, the number of items
  left untouched, and this signal as the reason for stopping) and remove temporary
  directories (`project-batch-cleanup`).

**Operator recovery.** The operator, not the orchestrator, recovers. First confirm that no
other session or process is ingesting into this wiki root, and that the session that opened
the transaction is not waiting between verbs or for an answer. Then run `abort` without a
token:

```bash
uv run --script "<llmwiki_bin_dir>/llmwiki-ingest" ingest abort "<wiki root>"
```

When the root holds an open transaction this changes nothing: it exits 2 and prints the
transaction's token, origin, source, start time and the time of its last recorded stage. If
those facts describe a transaction that is really abandoned, name it:

```bash
uv run --script "<llmwiki_bin_dir>/llmwiki-ingest" ingest abort "<wiki root>" --txn="<token printed by the first call>"
```

`abort` also exits 2, changing nothing, while one of the verbs that mark their work
(`plan-fanout`, `finish`, `apply-finish`, `ingest-apply`) is running on the transaction (or,
with no sidecar, while the process that owns the lock is running); `sweep-start` and
`sweep-next` leave no such mark. A pid that is not running but still blocks it is released
with `--not-running=<pid>`. `abort` cannot tell whether a session that is between verbs or
waiting for an answer will come back; naming `--txn` is the operator's statement that it will
not. Residue with no sidecar (an interrupted `begin`) needs no token once its process is
gone. Then run this command again. Never clear residue by hand (`rm -f` and the like);
`abort` is the only recovery.
