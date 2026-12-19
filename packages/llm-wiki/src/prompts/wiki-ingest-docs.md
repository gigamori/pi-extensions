---
description: Ingest a 3rd-party DOCUMENT into the active wiki via the 2-stage extract→apply core. Accepts a single file OR a glob / directory (expanded by the driver against the working directory, ingested one file per transaction). To file the conversation you are having, use `/wiki-file`; to ingest EVERY session of the project, use `/wiki-ingest-sessions`. Explicit write-bearing command (hook-independent). Usage `/wiki-ingest-docs <path-or-glob> [doc_type=...] [external=...]`.
---

# /wiki-ingest-docs

Arguments: `$ARGUMENTS`

You are the ingest **orchestrator**. You do NOT run the deterministic envelope
step-by-step yourself — the `ingest_driver.py` CLI owns it (config resolution, the
single file-journal transaction, the normalization front-end, redaction, dedup, the
central join, index/log). Your job is to call the driver's verbs in order and to
dispatch the two LLM stages to subagents in between. You NEVER write wiki pages
yourself — all page writes happen inside the Stage2 apply-worker through the
allowlist write tool.

The source argument may be **one file** or a **glob / directory**. A glob / directory
is expanded by the driver into a list of files, and **each file is ingested in its own
independent transaction** — there is NO batch-spanning transaction (see Step 0).

> **This command's object is a DOCUMENT** — a 3rd-party source you are dropping into the
> raw collection. That is what the name says, and it is the axis the command surface is
> organized on: an external object → `ingest`, the conversation's own product → `file`.
> Conversations are a different object with their own commands: use `/wiki-file` to file
> the session you are having, and `/wiki-ingest-sessions` to ingest EVERY session of the
> project. All three converge on this same 2-stage core, so the procedure below is
> shared; they differ only in what they point it at.

> **How to write every command in this file.** Send it as ONE line starting at the
> very beginning of the line, with each `<...>` replaced by its literal value —
> never a shell variable, never a line continuation. Before sending, check that no
> `<` or `>` is left in it, and that `<wiki root>` matches `active wiki:` exactly.
> Most of these are write paths; a root that happens to name a *different* real
> wiki is written to without any error.

## Step 0 — Dispatch: single file vs glob / directory (deterministic, do NOT guess)

Parse `$ARGUMENTS` into the source token (the path-or-glob) plus any axis overrides
(`write_mode=...`, `apply_fanout_k=...`, `doc_type=...`, `external=...`). There is no
`kind=` axis here — see the D11 note at Step 1 for why that is load-bearing rather than an
omission.
Apply this **exact, deterministic rule** to the source token — do not infer intent:

> The source token is a **glob / directory** if ANY of the following holds:
> (a) it contains a glob metacharacter — one of `*`, `?`, or `[`; OR
> (b) it ends with a path separator (`/` or `\`); OR
> (c) it has no glob metacharacter and is an existing directory.
> Otherwise it is a **single file**.

(Rule (c) requires checking whether the token is a directory; if you cannot determine
that, treat a metacharacter-free, separator-free token as a single file — the default.
The driver applies the same trailing-separator / directory-only sugar internally, so a
bare `docs` directory token is also handled there, and it resolves a relative token
against the same base — the process CWD — so rule (c) and the driver agree.)

- **Single file** → run the per-file ingest cycle in Steps 1–5 **once** on that token,
  then report. (This is the unchanged classic flow.)
- **Glob / directory** → go to Step 0a: call `enumerate`, then loop Steps 1–5 once per
  returned file (G-c: one transaction per file), with failure-continue and a final
  summary (Step 0b).

### Step 0a — `enumerate`: expand the glob in the driver (NOT the shell)

Call the driver's read-only `enumerate` verb. The driver expands the glob in Python
(`pathlib.Path.glob`) — it is **never** the shell that expands it (G-a / R-1). You MUST
pass the glob/dir token **double-quoted** (as in the code block below) so the shell does
not glob-expand or word-split it; the literal pattern reaches the driver intact. A
relative token is resolved against the process CWD — the session's working directory,
where every shell call starts — not against the wiki root; an absolute token is used as
it is. On Windows, write an absolute token in drive form (`C:/...`, as in `active wiki:`):
Git Bash does not convert a `/c/...` argument that contains `*`, `?` or `[`, so the driver
would receive it unconverted and match nothing.

The injected `[wiki-active]` context carries `llmwiki_bin_dir: <path>` and
`active wiki: <root> ...` — write both into the command literally, per the rule in
"Resolve the wiki root" below.

```bash
uv run --script "<llmwiki_bin_dir>/llmwiki-ingest" ingest enumerate "<wiki root>" "<glob>"
```

Here `<glob>` is the source token from Step 0, kept **quoted** (the double-quotes above
keep the shell from expanding `*`/`?`/`[` and the driver does the expansion). The driver
prints JSON `{"files": [<path>...], "excluded": <count>, "pattern": <effective glob>, "base": <directory>}`:

- `files` — sorted/deterministic POSIX paths that `begin` accepts as they are when run
  from the same working directory: relative to `base` for a relative token, absolute for
  an absolute token. These are the per-file sources for the loop. Force-excluded paths
  are already dropped (G-b): llm-wiki state names (`.git`, `.qmd`, `.llmwiki[.lock/.txn]`,
  the ledger files) at any depth, and the wiki-internal `raw/`, `wiki/`, `SCHEMA.md`,
  `log.md`, `index.md` only directly under a wiki root (`<wiki root>`, or any directory
  holding a `.llmwiki` marker). A folder or file with one of those generic names elsewhere
  is listed. A directory-only token is already restricted to the text-type extension
  allowlist.
- `excluded` — count of dropped candidates (internal + non-text); carry it for the summary.
- `pattern` — the effective glob actually expanded (directory-only sugar surfaces
  `<dir>/**/*`); echo it to the user so the expansion is visible.
- `base` — the directory a relative token was resolved against: the process CWD. Show it
  to the user with `pattern`. Run `enumerate` and every `begin` of the loop from this same
  working directory: never put `cd` in front of either command. Each shell call starts in
  the session's working directory, so a `cd` would move only the call it prefixes and the
  `files` entries would no longer resolve for `begin`.

A broad relative pattern reaches everything under `base`. From a repository root,
`"**/*.md"` or `.` also lists trees such as `.venv/`, `node_modules/` or `tmp/` — only the
state names above are excluded at any depth. Unless `write_mode` is `implicit`, the
batch-head confirmation (Step 0b) shows `base` and the full list before anything is ingested.

If `enumerate` exits non-zero it means **zero files matched** (incl. "all matches
excluded") or **the pattern could not be expanded** (e.g. a malformed `docs/a**b`) — the
driver raises this as an explicit error naming the pattern and `base` (G-d). Report its
stderr and stop; nothing was locked or written (`enumerate` is read-only: no lock, no
checkpoint, no sidecar).

### Step 0b — loop per file (one independent transaction each) + summary

**Get `write_mode` before the first `begin`.** Whether this run asks is decided by
`write_mode`, and the question comes before any `begin` has declared it. If `$ARGUMENTS`
carries `write_mode=...`, use that value. Otherwise run the driver's read-only `declare`
verb and read the value from its one line, `[wiki] write_mode = <value> (<source>)`:

```bash
uv run --script "<llmwiki_bin_dir>/llmwiki" declare "<wiki root>"
```

If it prints `NOT-A-WIKI` (exit 2), stop; nothing was locked. Only `implicit` skips the
question below; `explicit`, or a value you do not recognise, asks. Pass `begin` only the
`write_mode=` that `$ARGUMENTS` carried; a value read here is not an override. A
single-file run reads `write_mode` the same way, before its one `begin`.

**Before the first `begin`, take the batch-head confirmation (D5).** When `write_mode` is
not `implicit`, a glob/dir run must NOT ask N times — ONE question covers the whole
sweep. Ask it here, before anything is locked — one multiple-choice question with the
choices `Yes, run the sweep` and `No, cancel`: show `base` and `pattern`, list the
enumerated `files` and the `excluded` count, and state that the run will write to the wiki.
Do not open a transaction while you wait.

If your environment gives you a tool for asking the user multiple-choice questions, ask
with that tool. If it does not, ask in the chat: print the question and the choices, then
end your turn.

Proceed only on explicit approval: the user picks `Yes, run the sweep`, or a free-text
answer to the question (or, when you asked in the chat, the user's next message) plainly
approves this. Anything else cancels: `No, cancel`, an answer that does not plainly
approve, an answer that adds conditions, the question closed without an answer, or the
question tool failing. The answer applies to every file in the loop:

- **Approved** → run the loop; do NOT ask again per file.
- **Cancelled** → nothing was locked or written yet (`enumerate` is read-only), so simply
  report and stop. There is no transaction to roll back at this point.

Per-file confirmation is deliberately NOT offered. A file's proposed pages are known only
once its own transaction is open: `plan-fanout` returns them as `preview` after that file's
`begin` has taken the lock, so showing them before Stage2 writes would hold `.llmwiki.lock`
across the wait for an answer, which this command never does. The gate here is over the
INPUT SET; the write allowlist and the per-file transaction remain the gates over the
output. Skip the question entirely when `write_mode` is `implicit` (Step 1 announces that
per-apply confirmation is skipped).

**A non-interactive run cannot answer this.** An automated caller has no way to reply.
Because the question is asked before anything is locked, such a caller simply stops with
nothing written — which is the intended outcome. Do NOT guess an answer, do NOT proceed to
write, do NOT promote yourself to `write_mode=implicit`, and do NOT stall with a
transaction open. Report that the run needs an interactive session or a deliberate
`write_mode=implicit` override.

**A single-file run (Step 0's single-file branch) takes the same confirmation**, asked
once before its one `begin`.

For **each** entry of `files`, run the full per-file cycle Steps 1–5 with that entry,
unchanged, as `<source>` — do not prefix the wiki root. `enumerate` resolved the pattern
against the process CWD (`base`), and `begin` reads its source with
`Path(source).read_text()` against the same CWD, so the entry is already the path `begin`
needs, provided both run from the same working directory (no `cd` in front of either).

Each iteration is a **complete, independent transaction**:
`begin` acquires `.llmwiki.lock` and checkpoints (opens the journal), the stages run,
and `finish` commits (discards the journal) or rolls back (replays it) and releases the
lock for **that one file**. The transaction is owned
entirely by the driver via the `.llmwiki.txn` sidecar (the ONE INVARIANT below) — you
thread NO transaction state across files (each file's `begin` returns its own `txn` token,
used only for that file's `plan-fanout`, workers and `finish`, then dropped), and you do NOT
wrap the loop in a single spanning transaction. The loop is N independent driver transactions, one per file (G-c).

Maintain four counters across the loop: `total` (= len(files)), `succeeded`, `failed`,
`dedup_skipped`. A `success` `finish` with 0 pages (Stage1 proposed none, Step 3) counts as
`succeeded`; there is no new counter, and that file's report says `0 pages (raw kept;
re-ingesting identical content is a dedup no-op)`.

- A file whose `begin` reports `dedup_noop: true` (it also returns `auto_closed: true`)
  → the driver already closed that file's transaction (rolled back + released the lock,
  C1); report the no-op only, do NOT call `finish` (there is no sidecar to finish). Count
  it as `dedup_skipped` and continue to the next file (Step 1's dedup branch).
- A file that completes Steps 1–5 with a `success` `finish` → count `succeeded` (a 0-page
  commit included).
- **Failure-continue (G-f):** if ANY step for a file fails, roll back **just that file**
  — never abort the other files — count it as `failed`, and **continue the loop**. One
  file's failure must not stop the batch (partial success is allowed). A
  transaction-residue signal (see the section "Transaction-residue rule — stop and report"
  at the end) is NOT a failure of one file: it is not counted as `failed`, it gets no
  `finish fail`, the loop does not continue, and that section governs. Otherwise route by
  where it failed:
  - a `begin` error → `begin` already rolled back its checkpoint and released the lock
    itself, so do NOT call `finish` — report its stderr only;
  - a Stage1/Stage2 error, a budget gate, or another unresolved worker gate signal → call
    this file's own `finish fail` (Step 5);
  - a `finish` that exits non-zero → report its stderr and do NOT call `finish` again:
    past its argument check, `finish` rolls back on failure and always releases the lock
    and deletes the sidecar (a usage error, exit 64, touches nothing — correct the call
    and run it once).

After the loop, **always** report the summary line verbatim:

> `N total / M succeeded / K failed / S dedup-skipped`

with `N=total`, `M=succeeded`, `K=failed`, `S=dedup_skipped` (and optionally the
`excluded` count from `enumerate`). This summary is mandatory even if every file failed.

If any file's success report carried `CARRIED history` lines (Step 5), list them again
after the summary line, each with the file it came from.

The Steps 1–5 below define ONE per-file cycle. In the single-file case you run them once;
in the glob/dir case you run them once per enumerated file. They are identical either way
— the per-file transaction invariant is the same.

## THE ONE UN-DROPPABLE INVARIANT (read first, never bypass)

> The whole ingest is ONE file-journal transaction (git-independent; supersedes
> D21), and that transaction is owned **entirely by `ingest_driver.py`**, not by
> you. `begin` `acquire_lock`s `.llmwiki.lock` THEN checkpoints (opens the
> write-ahead undo journal `.llmwiki.txn.d/`) BEFORE the front-end; `finish`
> performs exactly ONE `commit` (discard the journal, success) or `rollback`
> (replay it, fail) and always `release_lock`s. Between them the transaction state
> lives on disk in the `.llmwiki.txn` sidecar — you NEVER thread the journal dir,
> budget, lock handle, or fe-hash yourself; you pass the driver only the opaque
> `<root>` (plus `<source>` to `begin`, the `txn` token that THAT file's `begin` printed as
> `--txn` to its later `plan-fanout` and `finish`, and the `success|fail` outcome to `finish`).
> Every byte still passes through `write_tool.WriteSession` inside the Stage2
> apply-worker (which journals each write), and Stage1 — which alone reads the
> untrusted raw source — has **no write tool at all** (`tools: read,grep`). Trust is
> decided by *location* (`wiki/` vs `wiki/derived/`), not by the LLM. No git is
> invoked anywhere. (driver-plan §2/§3; design D17/D19/D20/D23; gitless-journal-transaction.md.)

If any step would write a wiki page outside the Stage2 allowlist tool, or would have
you thread transaction state by hand (other than that `txn` token), STOP and report
`[BLOCKED: write outside transaction/allowlist]`.

### Resolve the wiki root (multi-scope; do NOT hardcode the CWD)

The wiki root is **resolved**, not assumed to be the CWD. Resolve it via
`wiki_root_resolver` (scopes: prompt>pj>workspace>cwd>child), honoring an explicit
`--root <path>` from `$ARGUMENTS` as the top override (Q4). Parse `--root <path>`
out of `$ARGUMENTS` first (it is NOT a `key=value` axis — strip it before the
Step 0 source/axis parse); pass it as `prompt_root`, else pass nothing.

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
each resolve their own wiki. Re-resolving here
would at best repeat it and at worst lose that session binding.

### With a `--root <path>` override — resolve, then read the two lines

Thread the session id from the same block so the override still resolves against
this session:

```bash
uv run --script "<llmwiki_bin_dir>/llmwiki" resolve-root --root "<the --root value>" --sid "<session_id>"
```

Success prints **one value per line**: the root on line 1, the scope on line 2.
A non-zero exit (`NO-WIKI`) means nothing resolved — report that this command
requires an active wiki (pass `--root <path>` or run from a wiki root) and STOP.

**Before acting, show the user the resolved root and scope** (e.g. `active wiki:
<root> (scope: pj|workspace|cwd|prompt|child)`). The driver still enforces the marker and
errors with "not a wiki root" if absent.

## Execution discipline (subordinate to the invariant; never bypass)

These 4 rules do NOT replace THE ONE UN-DROPPABLE INVARIANT above — they sit under it.
Each one prevents a concrete token-waste / stuck-transaction failure this flow exists to
avoid:

- **NEVER delegate the per-file loop (Step 0b) to a general-purpose subagent.** The only
  Agent dispatches in this flow are the two declared stage workers — `wiki-ingest-extract`
  (Stage1, Step 2) and `wiki-ingest-apply` (Stage2, Step 4). You run the loop and every
  driver verb yourself.
- **NEVER script or batch the driver verbs.** One verb = one shell call, and the files run
  strictly sequentially (Step 0b). A batched or backgrounded `begin` deadlocks on
  `.llmwiki.lock` — a second `begin` blocks forever on the lock the first still holds.
- **NEVER parse driver stdout with `jq`, `ConvertFrom-Json`, or an improvised parser.**
  Extraction is code-owned and the stdout is deliberately small — read the JSON fields
  directly. The `touched` set is consumed by the driver's `plan-fanout`, not re-parsed by you.
- **NEVER hand-clear a stuck transaction.** Never delete or move a residual
  `.llmwiki.lock` / `.llmwiki.txn` / `.llmwiki.txn.d/`, and never `rm -f` it. A lock-held
  `begin` error and every other transaction-residue signal are handled only as the section
  "Transaction-residue rule — stop and report" (at the end) says.

## Step 1 — `begin`: open the transaction, normalize, declare (one driver call)

Call the driver's `begin` verb once for THIS file. It detects the marker,
resolves+declares every config axis (D5), validates the consistency invariant,
acquires the lock then checkpoints (opens the journal) BEFORE the front-end, runs the
FE-B front-end over the document, runs redaction + content-hash dedup, writes
the raw artifact (unless a dedup no-op), writes the `.llmwiki.txn` sidecar, and prints
the contract JSON on stdout. `<source>` is this cycle's source — the single-file token in
the single-file case, or the `enumerate` `files` entry, unchanged, in the glob/dir loop
(Step 0b). The axis overrides
(`write_mode=...`, `apply_fanout_k=...`, `doc_type=...`, `external=...`) were parsed from
`$ARGUMENTS` in Step 0 and apply identically to every file in the loop.

```bash
uv run --script "<llmwiki_bin_dir>/llmwiki-ingest" ingest begin "<wiki root>" "<source>" --doc_type="<doc_type>" --external="<external>" --write_mode="<write_mode>" --apply_fanout_k="<apply_fanout_k>"
```

**Write only the flags that have a value.** The four trailing flags are each
optional and independent: if Step 0 did not produce a value for one, leave that
flag out of the line entirely. Do NOT pass it with an empty value — `--doc_type=""` is
not the same as omitting `--doc_type`, and the same holds for the rest.

> **NEVER pass `--kind` from this command (D11).** Omitting it leaves `--kind=auto`, which
> is what keeps the driver's fail-closed `.jsonl` gate REACHABLE. That gate is not a guard
> against a command forgetting a flag — it protects THIS command's own sweep: the driver's
> text-extension allowlist includes `.jsonl`, so `/wiki-ingest-docs ./docs/` can enumerate
> a session log sitting in the tree, and the gate refuses it per-file (the sweep continues
> under G-f). The gate looks only at the extension: it refuses every `.jsonl` file, a
> genuine data file too, and this command never retries one as plain text, even though the
> driver's refusal message suggests `--kind=fe_b`. An explicit `--kind=fe_b` resolves to the
> SAME origin as auto, so it buys
> nothing functionally — its only effect is to disarm the gate, silently landing a session
> log in the SOURCE tier.
>
> Session logs are not this command's object at all: use `/wiki-file` for the conversation
> you are having, `/wiki-ingest-sessions` for every session of the project. Both pass their
> own fixed `--kind`. The escape hatches stay available to an OPERATOR on a direct CLI call
> — `--kind=fe_b` to force plain-text treatment of a genuine `.jsonl` DATA file, or
> `--kind=fe_pi_log "<bare sid>"` for a one-off single-session ingest (F-14: the source
> MUST be the bare sid, never a path — pi session filenames are `<ts>_<sid>.jsonl`, so the
> driver's `Path(source).stem` derivation would extract the wrong value from a path; a path
> passed by mistake fails closed as a `ProjectionError`, exit 3, not a silent
> wrong-session ingest). Neither is reachable through this command.
>
> (The driver also echoes the resolved-value declaration to stderr.)

From the printed JSON capture: `declaration` (list of `[wiki] <axis> = <value>
(<source>)` lines), **`raw_rel_path`** (the wiki-root-relative path to the redacted raw
artifact — Stage1 Reads it at `<wiki root>/<raw_rel_path>`; the old inline-body field
is gone, E1/§8), **`declaration_hash`** (short hash for the declaration-unchanged check),
`origin` (always `fe_b` here — this command never passes `--kind`, D11), `doc_type`,
`max_count`, `max_bytes`, `apply_fanout_k`,
`dedup_noop`, `redaction_flags`, **`txn`** (this file's transaction token), and **`stage1_blob_path`** — the ABSOLUTE, code-authored
path where you MUST write the Stage1 JSON blob in Step 2 (do NOT reconstruct or recompute
a temp path; copy this value verbatim). Path A does NOT pass `--out_dir`, so `begin`
authors this path under the system temp dir. Capture **`catalog_path`** too — the absolute
path of a file listing the pages that already exist under `wiki/` outside `wiki/derived/`,
each with its title and summary; `begin` writes it next to the Stage1 blob (no file on a
dedup no-op), and Stage1 reads it (Step 2).

**Keep `txn` and pass it as `--txn=<txn>` to this file's later `plan-fanout` and `finish`
calls, and into every Stage2 apply-worker dispatch (Step 4).** Take the value from THAT
file's `begin` JSON: never reuse the `txn` of an earlier file in the loop, and never read it
from `.llmwiki.txn` or `.llmwiki.lock` — a value read from disk is not proof that this run
opened the transaction. A driver verb that exits 64 and names `--txn` was called without it:
repeat that same call with `--txn=<txn>`. `txn` is `null` only when `dedup_noop` is `true`,
which opens no transaction. A `begin` that exits non-zero returns no `txn`, so that file has
none to pass (see the lock-held case in the residue rule at the end).

Then:

- **Echo every `declaration` line to the user verbatim** before doing anything else
  (D5 — the resolved-value announcement precedes all stages). If `write_mode`
  resolved to `implicit`, announce loudly that per-apply confirmation is skipped.
- **Surface `redaction_flags`** to the user so the human gate sees what the FE
  redacted.
- **If `dedup_noop` is `true`:** report "already ingested (content-hash dedup
  no-op)" and STOP. `begin` also returned `auto_closed: true` — it already rolled
  back the just-written raw and released the lock itself (C1), so do NOT call
  `finish` (no sidecar was written; a `finish` would error). Do NOT dispatch the stages.

If `begin` exits non-zero, report its stderr and stop:
- "not a wiki root" → this command requires an active wiki.
- `config-inconsistency:` → the consistency invariant (`apply_fanout_k ≤ max_count`)
  was violated; nothing was locked or written. Report and stop.
- a lock-held error (`.llmwiki.lock already held`) or `stale-journal:` → transaction
  residue; follow the section "Transaction-residue rule — stop and report" (do not retry
  `begin`, do not call `finish`).

## Step 2 — Stage1 EXTRACT (no write tool; untrusted read)

Dispatch the `wiki-ingest-extract` subagent (declared in `agents/`) via the Agent
tool with `subagent_type: wiki-ingest-extract` (bare name — pi resolves agents by exact
frontmatter `name`; a `llm-wiki:`-prefixed name is UNRESOLVED (exit 1), unlike CC's namespaced
dispatch — do NOT re-introduce the prefix on a re-sync). It is the ONLY place the untrusted
raw body is read, and it has **no write tool** (`tools: read,grep`) — it emits proposed
edits as text only.

Pass it the `raw_rel_path` and the wiki root (so Stage1 Reads the redacted raw itself
at `<wiki root>/<raw_rel_path>` — you do NOT paste the body inline, E1/§8), plus the
`origin` and the `doc_type` from `begin`'s JSON:

Pass `raw_rel_path` + the wiki root + `origin: fe_b`, the `doc_type` hint and the
`catalog_path` from `begin`'s JSON; the subagent classifies `doc_type` (unmatched →
`default`) and reads the catalog, so that a document adding to a subject the wiki already
covers becomes an `op: update` of that page. **Tier:** `fe_b` is a non-projection origin,
so instruct Stage1 to propose page `rel_path`s under `wiki/` (the base tier). This command
always resolves `origin: fe_b` (it never passes `--kind`, D11), so there is no transcript
branch to take here — `/wiki-file` and `/wiki-ingest-sessions` own that one. Read `origin`
from `begin`'s JSON rather than assuming it: the driver enforces the tier in code, so a
mismatch between what you propose and what the driver resolved is a REJECT, not a silent
correction.

Stage1 must emit those tier-correct `rel_path`s inside the single Stage1
JSON blob (§6): its ENTIRE reply is one bare JSON object `{"touched":[...], "edits":[...],
"contradictions":[...], "doc_type":...}`, with `touched` equal to the set of
`edits[].rel_path` and each `edits[]` entry carrying `rel_path`, `op`, `title`, `summary`
and `proposal`. **Write that JSON blob VERBATIM to the `stage1_blob_path` value from
`begin`'s JSON** (the code-authored absolute path — copy it exactly; do NOT reconstruct or
recompute a temp path). That written file is the only artifact that crosses into
`plan-fanout` (Step 3) and Stage2 (Step 4) — both receive its PATH, never the inlined blob.

## Step 3 — Decide fan-out (touch-count vs K; D23)

Count the affected pages in the Stage1 proposal and compare to `apply_fanout_k` from
`begin`'s JSON. ALWAYS get the clusters from the driver rather than splitting by hand
(F6 — clustering is code, not LLM) — call this even when the touched count is ≤ K (D-COV:
a single-cluster run still needs its ordinal for the C2 dispatch check):

```bash
uv run --script "<llmwiki_bin_dir>/llmwiki-ingest" ingest plan-fanout "<wiki root>" "<stage1 blob path>" --txn="<txn>"
```

`<stage1 blob path>` is the `stage1_blob_path` from `begin` — the file you wrote the Stage1
JSON blob to in Step 2. Pass the PATH (not the inlined blob); the driver reads the file,
takes its `touched` set (`{"touched": [rel_path, ...]}`), and — after gating each proposed
`rel_path` against the origin's tier in code — prints `{"clusters": [[rel_path, ...], ...], "manifest_paths": [...], "preview": [{rel_path, exists, title, summary}, ...]}`,
each cluster ≤ K (a ≤ K touched set yields a single cluster). `manifest_paths` is unused on
this side (pi's Stage2 pipes the manifest via STDIN, not by path) — ignore it. `preview`
lists each page that can be written, in plan order: `exists` is read from the file system
(never from Stage1's `op`), the title and summary come from the blob's `edits[]`. It is not
shown for approval (Step 0b says why); Step 5 uses `exists` to say which written pages are
new. Always call
it: the 0-based INDEX of each cluster in the returned list is that cluster's ORDINAL, which
you pass to the apply-worker (Step 4) so `finish` can prove every cluster was dispatched (C2
cluster-drop guard).

**An empty plan.** If `plan-fanout` returns `"clusters": []`, Stage1 proposed no page for
this file. Dispatch no Stage2 worker (skip Step 4) and go to Step 5 with outcome `success`:
no cluster was planned, so `finish` has no dispatch receipt to check, and it commits with 0
pages. The raw is kept, so re-ingesting identical content is a dedup no-op.

## Step 4 — Stage2 APPLY (typed write gate only; untrusted NOT re-exposed)

Dispatch the `wiki-ingest-apply` subagent (one per cluster on fan-out, else one; none
when `clusters` is `[]`, Step 3).
This is **pure dispatch — there is NO write code in this prompt.** The worker
authors each page's content and stages it ONLY through the `wiki_write` tool
(the typed gate over `write_tool.WriteSession`; the verb behind it reads the
budget from the `.llmwiki.txn` sidecar). Its ONLY input is the Stage1
proposed-edits JSON blob (delivered as the `<stage1 blob path>` from Step 2) — **never the
raw untrusted source** (the quarantine seam, D17).

Pass each apply-worker: the Stage1 blob PATH (`<stage1 blob path>`, NOT the inlined blob),
**this cluster's `rel_path` list** (the cluster's entry from Step 3's `clusters` — the
worker needs it to select its own `edits[]` entries inside the blob), the `origin`
from `begin`'s JSON verbatim (`fe_b` | `fe_b_prime` | `fe_pi_log` — the gate
maps projection origins to the derived tier), the wiki root (under it the worker Reads
the existing page of each `rel_path` of its cluster — only the pages of its own cluster,
nothing else under the wiki root — and updates a page that exists whatever its `op` says), **this cluster's 0-based ordinal** — its index in the Step 3 `clusters` list (`0` for
the single-cluster case), and **`txn`** (the value from THIS file's `begin`; the worker passes
it to `wiki_write`, which the driver refuses without it). The worker passes that ordinal straight to its
`wiki_write` call so the driver appends a per-cluster dispatch receipt to the
sidecar; `finish` (Step 5) proves every planned cluster ran from those receipts
(C2). The worker returns ONLY the list of written `rel_path` strings, any
`CARRIED history <rel_path> <n> of <m>` lines `wiki_write` returned (verbatim; keep them for
Step 5's report), and any budget/gate signal. If a worker returns a `budget` gate signal, route it to a
human gate and call `finish fail` — do NOT retry around it. Any other unresolved
gate signal from a worker → `finish fail` and report it. A worker reporting
`REFUSED no-journal` from `wiki_write` is not a gate signal but transaction residue —
follow the section "Transaction-residue rule — stop and report".

A cluster whose worker printed `written:` was applied and its dispatch receipt
recorded in the sidecar — that is the per-cluster dispatch signal, not proof that every
planned page was written. You do NOT collect or thread `expected_pages`: `finish` verifies
completeness itself — from the C2 receipts that every planned cluster ran, and from the
pages written that every planned `rel_path` of each cluster was written — not from a
caller-supplied page list. A worker must therefore return every `rel_path` of its cluster
that has an `edits` entry; one it leaves out makes `finish` fail (Step 5).

## Step 5 — `finish`: central join, single commit OR rollback, always release

**The pre-apply confirmation for this run was already taken at Step 0b (batch head).** Do
NOT ask again here — that is the whole point of hoisting it: one question governs the
sweep. If it was cancelled, the loop never started.

Call the driver's `finish` verb once. The driver reconstructs the lock handle and
checkpoint from the sidecar (you thread no state beyond `txn`), confirms every planned cluster was
dispatched (via the sidecar dispatch receipts, C2) and every planned page of it was written,
regenerates the index, appends the
log (FE-dispatched prefix), and then performs exactly ONE `commit` (success) or
`rollback` (fail), releasing the lock and deleting the sidecar on every path.

```bash
uv run --script "<llmwiki_bin_dir>/llmwiki-ingest" ingest finish "<wiki root>" "<outcome>" --txn="<txn>" --title="<title>"
```

**`--title` is optional — leave the whole flag out when there is no title.** Do not
pass it with an empty value. `--txn=<txn>` is required on both outcomes.

- `<outcome>` is `success` when the Stage2 worker(s) wrote their pages cleanly (each
  cluster's `wiki_write` printed `written:`, recording its dispatch receipt), or when
  `clusters` was `[]` and no worker ran (Step 3); `fail`
  on any failure after a successful `begin` (Stage1/Stage2 error, budget gate, or another
  unresolved worker gate signal) — except a transaction-residue signal, which gets no
  `finish` (see the section "Transaction-residue rule — stop and report"). A `dedup_noop`
  `begin` gets no `finish` either (Step 1). Do NOT pass `expected_pages`: `finish` verifies
  every planned cluster ran from the receipts (C2) and that every planned page of it was
  written. (`finish` rejects an `--expected_pages` flag with exit 64.)
- `success` → the driver prints `{"committed": true}` (the journal was discarded).
  Report success to the user. With an empty plan, report `0 pages (raw kept;
  re-ingesting identical content is a dedup no-op)`. Otherwise list the pages written: for
  each `rel_path` the workers returned, NEW page or overwrites an existing page, as the
  `exists` value of its `preview` entry (Step 3) says. If a worker handed back
  `CARRIED history <rel_path> <n> of <m>` lines (Step 4), add them to the report: the update
  left out <n> of that page's <m> dated lines and the engine put them back under
  `## Earlier dated lines`. When <n> equals <m>, say that the update kept none of that
  page's dated lines.
- `fail` → the driver prints `{"rolled_back": true}` (journal replayed: created
  files incl. orphan raw removed, modified files restored). Report the rollback.
- A `success` that `finish` rejects exits 3 and prints on stderr
  `ingest-apply omits planned rel_path(s) (none written for them): {<ordinal>: [<rel_path>, ...]}`:
  a Stage2 worker did not write every page planned for its cluster. Each key is a cluster
  ordinal from Step 3's `clusters`, each list the planned `rel_path`s that no `wiki_write`
  wrote. `finish` has already rolled back, as `finish fail` does (created files incl. orphan
  raw removed, modified files restored, lock released, sidecar deleted), so nothing was
  committed. Count this file as `failed` and report: nothing was written; name the ordinals
  and `rel_path`s from the message; the Stage2 worker left them out. Do NOT call `finish`
  again and do NOT write the missing page yourself (the Stage2 worker is the only author of
  page content): this is exit 3 and the transaction is closed, not the residue of the
  section "Transaction-residue rule — stop and report". Then
  continue the loop. Running the command again starts a fresh run for that file; the next
  worker is not guaranteed to return every page.

This is the single file-journal transaction the invariant promises **for this one file**:
`begin` opened it before the front-end, the lock was held across both LLM stages and the
page writes, and `finish` performs exactly one of `commit` / `rollback` before
`release_lock` — all inside the driver, with no transaction state threaded by you other than
the `txn` token.
In the glob/dir case the loop (Step 0b) repeats this whole `begin → … → finish` cycle
once per enumerated file, yielding N independent per-file transactions — NOT one
transaction spanning the batch — after which you return to Step 0b for the next file or
emit the final summary.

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
