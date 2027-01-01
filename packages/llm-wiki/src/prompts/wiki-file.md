---
description: File the latest exchange of the conversation you are having RIGHT NOW into the active wiki — by default the last 1 exchange, `--last=<N>` for the last N, or `--whole-session` for every turn not filed yet, which is always confirmed with you before anything is locked; `--refile` shows Stage1 again the turns of this session that an earlier run already recorded as filed. What gets written is articles about the subjects the conversation dealt with (approved decisions, checked findings and dated events; what is left to do or still open is not written). Runs the same 2-stage extract→apply core as /wiki-ingest-docs. Fixes the source to the running session id, `--kind=fe_pi_log`, and `--cutoff=last-user` (the invocation itself is an instruction, not payload); free text after the command NARROWS what is recorded (with `--whole-session`, also which turns are filed). For a 3rd-party document use `/wiki-ingest-docs`; for EVERY session of the project use `/wiki-ingest-sessions`. Explicit write-bearing command (hook-independent). Usage `/wiki-file [--last=<N> | --whole-session] [--refile] [--root <path>] [narrowing text]`.
---

# /wiki-file

Arguments: `$ARGUMENTS`

You are the filing **orchestrator** for the RUNNING session. This runs the same
extract→apply core as `/wiki-ingest-docs`, through the same driver verbs, ledger and
transaction, with the source fixed to the running session. It is not `/wiki-ingest-docs`
with arguments fixed: it has its own range (`--last`, `--whole-session`), `--refile`, a
narrowing flow (FLOW B) and its own pre-apply confirmation (Step 0c). It adds no new driver
verb, ledger, or transaction behavior. You do NOT run the
deterministic envelope yourself; the `ingest_driver.py` CLI owns it (config resolution, the
single file-journal transaction, the `fe_pi_log` projector front-end, redaction, the
turn-content-hash ledger dedup, the central join, index/log). Your job is to call the
driver's verbs in order and dispatch the two LLM stages to subagents in between. You NEVER
write wiki pages yourself — the Stage2 apply-worker stages every page through the typed
`wiki_write` gate.

Three things are FIXED and are never taken from `$ARGUMENTS`:

| fixed | value | why |
|---|---|---|
| source | the running session's own sid (`session_id` from `[wiki-active]`) | the user should not have to know their session id |
| `--kind` | `fe_pi_log` | the source is a pi session log; this also means the driver's `.jsonl` auto-kind gate is never reached |
| `--cutoff` | `last-user` | your own invocation turn is an INSTRUCTION about the wiki, not conversation content (D6/D13) |

`$ARGUMENTS` is therefore NEVER a path, and the three values above are never taken from
it. It may carry four flags: `--last=<N>`, `--whole-session`, `--refile`, and
`--root <path>`, the wiki-root top override (Q4), plus the axis overrides `write_mode=...`
and `apply_fanout_k=...`. Parse and strip `--root` FIRST, then take the other three flags
and the overrides (Step 0a); whatever remains is narrowing text.

Filing is incremental by construction: the turn ledger drops every turn a prior run
already owns, so re-running this command without `--refile` files only what is new. The
ledger records that a turn was shown to Stage1 once, not that a page came out of it.
`--refile` is how the user shows this session's own turns to Stage1 again when an earlier
run recorded them as filed and nothing, or too little, was written: it is passed to `begin`
as it is, and it re-presents only the turns this session owns in the ledger, never a turn
another session owns.

## THE ONE UN-DROPPABLE INVARIANT (read first, never bypass)

> The whole ingest is ONE file-journal transaction (git-independent; supersedes D21), and
> that transaction is owned **entirely by `ingest_driver.py`**, not by you. `begin`
> `acquire_lock`s `.llmwiki.lock` THEN checkpoints (opens the write-ahead undo journal
> `.llmwiki.txn.d/`) BEFORE the front-end; `finish` performs exactly ONE `commit` (discard
> the journal, success) or `rollback` (replay it, fail) and always `release_lock`s. Between
> them the transaction state lives on disk in the `.llmwiki.txn` sidecar — you NEVER thread
> the journal dir, budget, lock handle, or fe-hash yourself; you pass the driver only the
> opaque `<wiki root>` (plus `<source>` to `begin`, the `txn` token that `begin` printed as
> `--txn` to every later `plan-fanout` and `finish`, and the `success|fail` outcome to
> `finish`). Every byte still passes through `write_tool.WriteSession` inside the Stage2
> apply-worker's `wiki_write` calls (which journal each write), and Stage1 — which alone
> reads the untrusted projected transcript — has **no write tool at all**
> (`tools: read,grep`). Trust is decided by *location* (`wiki/` vs `wiki/derived/`), not by
> the LLM. No git is invoked anywhere. (driver-plan §2/§3; design D17/D19/D20/D23;
> gitless-journal-transaction.md.)

If any step would write a wiki page outside the Stage2 `wiki_write` gate, or would have you
thread transaction state by hand (other than that `txn` token), STOP and report
`[BLOCKED: write outside transaction/allowlist]`.

> **Model requirement — do not run on a lightweight/minimal model.** This is a multi-stage
> orchestration (`begin` → Stage1 extract subagent → Stage2 apply subagent → `finish`). A
> lightweight model tends to drop the Stage2 dispatch, or mistake the raw Stage1 blob for
> finished pages, or skip the `finish` call — any of which leaves the transaction **open**
> (a stale `.llmwiki.lock` / `.llmwiki.txn` with no pages written; see the section
> "Transaction-residue rule — stop and report" at the end).

> **How to write every command in this file.** Send it as ONE line starting at the very
> beginning of the line, with each `<...>` replaced by its literal value — never a shell
> variable, never a line continuation. Before sending, check that no `<` or `>` is left in
> it, and that `<wiki root>` matches `active wiki:` exactly. Most of these are write paths;
> a root that happens to name a *different* real wiki is written to without any error.

## Execution discipline (subordinate to the invariant; never bypass)

These 4 rules do NOT replace THE ONE UN-DROPPABLE INVARIANT above — they sit under it:

- **NEVER delegate the cycle.** YOU execute it directly; do NOT hand it to a
  general-purpose subagent. The ONLY Agent dispatches are the two declared stage workers,
  `wiki-ingest-extract` (Stage1) and `wiki-ingest-apply` (Stage2).
- **NEVER script or batch the driver verbs.** One verb = one shell call.
- **NEVER parse driver stdout with `jq`, `ConvertFrom-Json`, or an improvised parser.**
  Extraction is code-owned and the stdout is deliberately small — read the JSON fields
  directly.
- **NEVER hand-clear a stuck transaction.** Never delete or move a residual
  `.llmwiki.lock` / `.llmwiki.txn` / `.llmwiki.txn.d/`, and never `rm -f` it. A lock-held
  `begin` error and every other transaction-residue signal are handled only as the section
  "Transaction-residue rule — stop and report" (at the end) says.

## Step 0 — Resolve the wiki root and the session id

### If there is no `[wiki-active]` block — STOP

Your context carries no `[wiki-active]` block. That means the wiki is NOT active in this
session: the extension resolved no wiki for this working folder, or the wiki is toggled off.
Do not improvise. Report that this command requires an active wiki — open the wiki root
folder itself and retry (`wiki:on` first if it was toggled off) — and STOP. Do NOT search
for the `llmwiki` binary or guess a root: a path you find yourself is not the one the
extension resolved and can belong to a DIFFERENT wiki. This applies to the `--root`
override below too — its command needs `<llmwiki_bin_dir>` from that same block, so it
cannot run without it either.

### No `--root` override (the normal case) — run nothing

The injected `[wiki-active]` context already carries everything you need:

```
active wiki: <root> (scope: <scope>)
llmwiki_bin_dir: <path>
session_id: <sid>
```

That root is the authoritative one for this turn — the extension resolved it with this
session's own id, hitting the resolver's session-aware pj fast-path
(`_projects/_state/<sid>.json`, D6), so concurrent sessions on different projects each
resolve their own wiki.

**`session_id` is BOTH the resolver input AND this command's ingest source.** Unlike
`/wiki-ingest-sessions`, there is no second session id here: the session you are in is the
session you are filing.

### With a `--root <path>` override — resolve, then read the two lines

Thread the running session's id so the override still resolves against this session:

```bash
uv run --script "<llmwiki_bin_dir>/llmwiki" resolve-root --root "<the --root value>" --sid "<session_id>"
```

Success prints **one value per line**: the root on line 1, the scope on line 2. A non-zero
exit (`NO-WIKI`) means nothing resolved — report that this command requires an active wiki
and STOP.

**Before acting, show the user the resolved root and scope** (e.g. `active wiki: <root>
(scope: pj|workspace|cwd|prompt|child)`).

## Step 0a — Range and narrowing: which of the two flows this run takes

After stripping `--root`, take `--refile` (a bare flag with no value; when it is present,
Step 1 writes `--refile`), then the axis overrides `write_mode=<value>` and
`apply_fanout_k=<K>` (Step 1 writes the matching flag for each one given), and then the
range flag from `$ARGUMENTS`. `--refile` and the overrides combine with every range and
with FLOW B. The range is one of:

- no range flag → `<exchanges>` is `1`: the default is the last 1 exchange;
- `--last=<N>` (N a positive integer) → `<exchanges>` is `<N>`;
- `--whole-session` → there is no `<exchanges>` value, and every turn of this session not
  filed yet is in range (with `--refile`, every turn of this session is in range, the ones
  already filed included).

If both `--last=<N>` and `--whole-session` are given (they exclude each other), or N is not
a positive integer, stop before Step 0c and report the usage error; nothing was locked or
written. An exchange starts at a non-empty user turn of this conversation and
runs to just before the next one; the code finds the starts (Step 1), you do not count.

What remains in `$ARGUMENTS` after the flags and the overrides is the narrowing text.

- **`--whole-session` with narrowing text → FLOW B (Step 0b).** The user is scoping which
  turns of the whole session to file (e.g. `retry-policy の議論だけ`). This needs a turn
  list you can filter, so extract it with code first and then REMOVE entries.
- **Every other case → FLOW A.** Go straight to Step 0c with no `--turns`. Narrowing text,
  if any, is only CONTEXT for Stage1 (Step 2) and never removes an input turn. The
  projector extracts this session itself. No LLM is in the turn-selection path at all.

Narrowing NEVER switches pipeline: both flows are `fe_pi_log` with the same ledger and the
same raw-transcript snapshot. A page name the user mentions in the narrowing text is
context for the stages, not a routing decision.

### Step 0b — FLOW B only: code-extract, then DROP entries

Call the read-only `project-batch` verb for this ONE sid. It opens no transaction (no lock,
no checkpoint, no sidecar) and writes only outside the wiki root:

```bash
uv run --script "<llmwiki_bin_dir>/llmwiki-ingest" ingest project-batch "<wiki root>" "<session_id>" --kind=fe_pi_log
```

It prints `{"out_dir": <temp dir>, "turns": {<sid>: <path>}, "scanned": 1}`. Capture
`out_dir` as `<out dir>` (both for `begin`'s `--out_dir` in Step 1 and for the cleanup in
Step 6) and the `turns` entry for this sid as `<turns path>`.

Now edit `<turns path>` — under exactly two rules:

> **(1) You may DELETE whole entries from the `turns` array. You may not change anything
> else** — not a character of any surviving entry's `role`, `text`, `hash`, `id`, or `ts`,
> and not the file's `sid` / `origin` fields.
>
> **(2) NEVER delete anything from the LAST USER-ROLE entry onward.** That entry is your own
> `/wiki-file` invocation turn and it is the cutoff's anchor (D13): `begin` drops the last
> user-role turn and everything after it. Delete the anchor and the cutoff lands on the
> user's last real turn instead, silently removing the very content this run exists to file.
> Narrow from the FRONT and the MIDDLE only.
>
> Count from the last USER entry, NOT from the end of the file: your own narration is
> flushed to the session log mid-turn, so the file's literal last entries are usually
> `assistant` records that came AFTER the invocation. Guarding only "the last entry" guards
> the wrong record.

Rule (1) is enforced in code, not by your care: `begin` re-computes every surviving entry's
hash from its own role+text and REFUSES the whole ingest on any mismatch (D14). An entry
therefore survives byte-for-byte or the run fails — you cannot rewrite, summarize, merge, or
invent a turn through this channel. If you find yourself wanting to edit text, the answer is
to delete that entry instead.

Rule (2) is NOT code-enforced — a turn list is a legitimate shape either way, so the driver
cannot tell a deliberate tail-trim from this mistake. Check it before you write the file:
find the LAST entry whose `role` is `user`, and keep it plus everything after it. **It looks
EMPTY** (`"text": ""`): pi records the EXPANDED prompt template as the invocation turn's
text, and the projector blanks it at extraction (D7-pi) so a later run cannot file this
command's own prompt body as conversation. An empty trailing user entry is the anchor, not
junk — do not "tidy" it away.

Deleting is not destructive: a dropped turn is never filed, so it never enters the ledger,
and a later `/wiki-file --whole-session`, or a `--last=<N>` reaching back to it, can still
file it.

## Step 0c — Pre-apply confirmation (D5; skip only on `write_mode=implicit`, never on `--whole-session`)

**Ask BEFORE `begin`, not after.** The gate belongs here for two reasons, both structural:

- Nothing is locked yet, so a cancel needs no rollback — you simply stop.
- The wait for the answer has no bound: asked in the chat, the answer is the user's next
  message, in a later turn; asked with a question tool, the call blocks until the user
  answers. Asking mid-transaction would therefore hold `.llmwiki.lock` across that wait and
  strand the wiki exactly like a missed closing verb.

On `--whole-session`, ask it whatever `write_mode` resolves to — `write_mode=implicit` does
not skip it (this confirmation does not depend on `write_mode`). By default and with
`--last=<N>`, ask it when `write_mode` resolves to `explicit` (the template default — so
this is the normal path, not an edge case). Either way, state plainly:

- that you are about to file THIS conversation into `<wiki root>`, into the derived tier;
- the range: by default and with `--last=<N>`, the last <N> exchange(s), adding that
  `--whole-session` or a larger `--last=<N>` widens it; with `--whole-session`, every turn
  of this session not filed yet (with `--refile`, the already-filed ones too). With
  `--refile` on any range, say that the turns of this session already filed are shown to
  Stage1 again;
- which flow it is (FLOW A = every turn in that range, any narrowing text only telling
  Stage1 what matters; FLOW B = the narrowing the user asked for, and how many turns
  survive it);
- that the pages will be authored by the Stage2 worker and land under `wiki/derived/`;
- on `--whole-session`, that the list of pages cannot be shown first: the pages are
  proposed and written only after the lock is taken (Stage1, then Stage2), and this
  question has to come before it.

Then ask whether to file it — one multiple-choice question with the choices `Yes, file it`
and `No, cancel`.

If your environment gives you a tool for asking the user multiple-choice questions, ask
with that tool. If it does not, ask in the chat: print the question and the choices, then
end your turn.

Proceed only on explicit approval: the user picks `Yes, file it`, or a free-text answer to
the question (or, when you asked in the chat, the user's next message) plainly approves
this. Anything else cancels: `No, cancel`, an answer that does not plainly approve, an
answer that adds conditions, the question closed without an answer, or the question tool
failing.

Approved → Step 1. Cancelled → report and stop; nothing was locked or written. Do NOT
re-ask, re-word, or retry around a cancel.

The page list cannot be previewed here, on any range — the proposed list exists only once
Stage1 and `plan-fanout` have run, after `begin` has taken the lock, and the pages
themselves only once Stage2 has run. That is a deliberate trade: the gate is over the INPUT
(this conversation, which the user just had and can see), while the write allowlist and the
single transaction remain the gates over the OUTPUT. Buying a page-list preview would cost
an open transaction across a turn boundary.

**When `write_mode` resolves to `implicit`** and the run is not `--whole-session`, skip the
question entirely and go to Step 1 — but announce loudly at Step 1 that per-apply
confirmation is skipped.

**A non-interactive run cannot answer this.** An automated caller has no way to reply.
Because the question precedes any lock, such a run simply stops with nothing written —
which is the intended outcome. Do NOT guess an answer, do NOT proceed to write, do NOT
promote yourself to `write_mode=implicit`, and do NOT stall with a transaction open. Report
that the run needs an interactive session or, except on `--whole-session`, a deliberate
`write_mode=implicit` override; for unattended ingestion, `/wiki-ingest-sessions` is the
command to use.

The `llm-wiki:file` marker path is exempt from EVERY confirmation path (M-d) — but no
marker reaches this command, so that exemption never fires here.

## Step 1 — `begin`: open the transaction, project, normalize, declare

FLOW A (no turn filtering):

```bash
uv run --script "<llmwiki_bin_dir>/llmwiki-ingest" ingest begin "<wiki root>" "<session_id>" --kind=fe_pi_log --cutoff=last-user --exchanges="<exchanges>" --write_mode="<write_mode>" --apply_fanout_k="<apply_fanout_k>"
```

FLOW B (`--whole-session` with narrowing text; adds the two Step 0b paths):

```bash
uv run --script "<llmwiki_bin_dir>/llmwiki-ingest" ingest begin "<wiki root>" "<session_id>" --kind=fe_pi_log --cutoff=last-user --turns="<turns path>" --out_dir="<out dir>" --write_mode="<write_mode>" --apply_fanout_k="<apply_fanout_k>"
```

**Write only the flags that have a value.** `--kind` and `--cutoff` are ALWAYS present.
`--exchanges` is present unless `--whole-session` was given (so never in FLOW B): `begin`
keeps only the last `<exchanges>` exchanges, counted after the cutoff and before the ledger
diff. `--refile` is a bare flag with no value and is not in the lines above: when the user
passed it, add it right after `--cutoff=last-user`, and never as `--refile=...`; when the
user did not pass it, leave it out. `--turns` / `--out_dir` are FLOW B only. `--write_mode` and
`--apply_fanout_k` are present only when `$ARGUMENTS` carried that override; never copy a value
you read from the wiki or the driver into an override. Otherwise leave the flag out entirely:
`--write_mode=""` is not the same as omitting it.

`<source>` is the bare `session_id` from `[wiki-active]`, never a path (F-14: pi session
filenames are `<ts>_<sid>.jsonl`, so the driver's `Path(source).stem` derivation would
extract the wrong value from a path; a path passed by mistake fails closed as a
`ProjectionError`, exit 3, not a silent wrong-session ingest).

`--cutoff=last-user` is passed in BOTH flows: it drops the last user-role turn and
everything after it, which is this very invocation and the narration that follows it. Note
what this does NOT cost you — the previous turn's assistant answer is BEFORE your
invocation, so it IS filed. Only this run's own report is never captured, and a later
`/wiki-file` whose range reaches it picks up anything after the cutoff still worth keeping.

Do NOT pass `--doc_type`: the `fe_pi_log` code floor pins `doc_type: transcript`.

`--out_dir` (FLOW B) is Step 0b's `project-batch` temp dir. Passing it makes `begin` author
`stage1_blob_path` UNDER that dir, so the Stage1 blob you write in Step 2 rides the Step 6
cleanup instead of lingering in a per-run temp dir of its own.

From the printed JSON capture: `declaration`, **`raw_rel_path`** (the wiki-root-relative
path to the redacted raw artifact — Stage1 Reads it at `<wiki root>/<raw_rel_path>`),
**`catalog_path`** (the absolute path of the list of the pages that already exist and that
Stage1 can update; `begin` writes it next to the Stage1 blob), `origin` (always
`fe_pi_log` here), `doc_type` (always `transcript`), `max_count`, `max_bytes`,
`apply_fanout_k`, `dedup_noop`, **`ledger_skipped`**, `refiled`, `reused_raw`,
`redaction_flags`,
**`txn`** (this run's transaction token), and
**`stage1_blob_path`** — the ABSOLUTE, code-authored path where you MUST write the Stage1
JSON blob in Step 2 (do NOT reconstruct or recompute a temp path; copy this value verbatim).

**Keep `txn` and pass it as `--txn=<txn>` to every later `plan-fanout` and `finish` call of
this run, and into every Stage2 apply-worker dispatch (Step 4).** Take the value from THIS
`begin`'s JSON: never reuse an earlier run's `txn`, and never read it from `.llmwiki.txn` or
`.llmwiki.lock` — a value read from disk is not proof that this run opened the transaction.
A driver verb that exits 64 and names `--txn` was called without it: repeat that same call
with `--txn=<txn>`. `txn` is `null` only when `dedup_noop` is `true`, which opens no
transaction. A `begin` that exits non-zero returns no `txn`, so that item has none to pass
(see the lock-held case below).

Then:

- **State the range in one line.** By default and with `--last`: `Scope: the last <N>
  exchange(s) — pass --whole-session to file the whole session.` With `--whole-session`:
  `Scope: the whole session (turns not filed yet).` With `--refile` add: `Refile: the turns
  of this session that are already filed are shown to Stage1 again.`
- **Echo every `declaration` line verbatim** (D5 — the resolved-value announcement precedes
  all stages). If `write_mode` resolved to `implicit`, announce loudly that per-apply
  confirmation is skipped.
- **Surface `redaction_flags`** so the human gate sees what the front-end redacted.
- **Surface `ledger_skipped`** — the number of turns already owned by a prior filing. On a
  re-run this is how the user sees the run was incremental rather than a no-op.
- **With `--refile`, surface `refiled`** — the number of turns this session already had in
  the ledger that Stage1 will see again (`ledger_skipped` then counts only turns another
  session owns). If `reused_raw` is `true`, say that the raw of an earlier filing is this
  run's input again and that nothing new was written to `raw/`.
- **Do NOT narrate the `cutoff_dropped` count** (W1). The cut is expected, not an event:
  this command always stops before its own invocation turn, and that is already stated in
  the description above. A per-run number is not actionable — its value tracks how much
  harness narration happened, not anything the user did.
- **If `dedup_noop` is `true`** (under `--refile` only when no turn of this session was
  shown again, `refiled` 0; otherwise a refile keeps the transaction open on the existing
  raw): nothing new to file since the last run; when `--refile` was not given, mention that
  `--refile` shows the turns of this session to Stage1 again. Report that and STOP —
  `begin` returned `auto_closed: true`, having already rolled back and released the lock
  itself, so do NOT call `finish` (there is no sidecar) and do NOT dispatch the stages.
  (FLOW B: still run Step 6's cleanup.)

If `begin` exits non-zero, report its stderr and stop:

- "not a wiki root" → this command requires an active wiki.
- `config-inconsistency:` → the consistency invariant (`apply_fanout_k ≤ max_count`) was
  violated; nothing was locked or written.
- a `--turns` hash-check failure (FLOW B) → an entry was EDITED, not merely dropped. Nothing
  was locked or written. Redo Step 0b's filtering with deletions only.
- an origin mismatch (FLOW B) → the turns file's stamped `origin` disagrees with
  `--kind=fe_pi_log` (F-1). Re-run Step 0b's `project-batch` with `--kind=fe_pi_log`.
- a lock-held error (`.llmwiki.lock already held`) or `stale-journal:` → transaction
  residue; follow the section "Transaction-residue rule — stop and report" (do not retry
  `begin`, do not call `finish`).

## Step 2 — Stage1 EXTRACT (no write tool; untrusted read)

Dispatch the `wiki-ingest-extract` subagent (declared in `agents/`) via the Agent tool with
`subagent_type: wiki-ingest-extract` (**bare name** — pi resolves agents by exact
frontmatter `name`; an `llm-wiki:`-prefixed name is UNRESOLVED (exit 1), unlike CC's
namespaced dispatch — do NOT re-introduce the prefix on a re-sync). It is the ONLY place the
projected transcript is read, and it has **no write tool** (`tools: read,grep`).

Pass it the `raw_rel_path` and the wiki root (so Stage1 Reads the redacted raw itself at
`<wiki root>/<raw_rel_path>` — you do NOT paste the body inline, E1/§8), plus
`origin: fe_pi_log` and `doc_type=transcript`, instructing it to honor the pinned type and
skip classification (the `fe_pi_log` code floor). Pass `catalog_path` from `begin`'s JSON
too. Also pass the user's narrowing text, if any, as CONTEXT for what matters in this
conversation — it reaches the stages through `$ARGUMENTS`, a channel independent of the
transcript, which is why Step 1's cutoff loses nothing. It tells Stage1 what matters; it
does not override Stage1's own rules.

**Tier.** `origin` is `fe_pi_log`, a projection origin, so instruct Stage1 to propose every
affected page's `rel_path` under `wiki/derived/` (the DERIVED tier). The driver enforces
this in code — `plan-fanout` rejects a proposal whose touched pages leave `wiki/derived/`,
and the Stage2 write gate (D20) admits only that prefix — so proposing the correct tier is
load-bearing, not cosmetic.

End the instruction to Stage1 with exactly this sentence: "Before returning, reread each
proposed line as a reader who has not seen this conversation."

Stage1's ENTIRE reply is one bare JSON object (§6): `{"touched":[...], "edits":[{rel_path,
op, title, summary, proposal}, ...], "contradictions":[...], "doc_type":...}`, with
`touched` equal to the set of `edits[].rel_path`. **Write that JSON blob VERBATIM to the
`stage1_blob_path` value from `begin`'s JSON** (the code-authored absolute path — copy it
exactly). That written file is the only artifact that crosses into `plan-fanout` (Step 3)
and Stage2 (Step 4) — both receive its PATH, never the inlined blob.

## Step 3 — Decide fan-out (touch-count vs K; D23)

```bash
uv run --script "<llmwiki_bin_dir>/llmwiki-ingest" ingest plan-fanout "<wiki root>" "<stage1 blob path>" --txn="<txn>"
```

Always call it, even when the touched count is ≤ K (D-COV: a single-cluster run still needs
its ordinal for the C2 dispatch check). Clustering is code, not LLM (F6). The driver
persists the plan to the sidecar and prints `{"clusters": [[rel_path, ...], ...],
"manifest_paths": [...], "preview": [{"rel_path", "exists", "title", "summary"}, ...]}`,
each cluster ≤ K. `manifest_paths` is unused on this side (pi's Stage2 stages through
`wiki_write`, not by manifest path) — ignore it. `preview` is not shown on this side either:
it exists only while the transaction is open, and asking the user to approve it would hold
`.llmwiki.lock` across an unbounded wait for the answer (Step 0c). The 0-based INDEX of
each cluster is its ORDINAL; keep the workers in that order.

**An empty plan.** If `plan-fanout` returns `"clusters": []`, Stage1 proposed no page.
Dispatch no Stage2 worker (skip Step 4) and go to Step 5, which says how the run closes.

## Step 4 — Stage2 APPLY (typed write gate only; untrusted NOT re-exposed)

Dispatch the `wiki-ingest-apply` subagent (bare name, same resolution rule as Step 2), one
per cluster (none when `clusters` is `[]`). This is **pure dispatch — there is NO write
code in this prompt.** The worker authors each page's content and stages it ONLY through
the `wiki_write` tool (the typed gate over `write_tool.WriteSession`). Its ONLY input is the Stage1
proposed-edits blob, plus the existing pages of its own cluster — **never the raw projected
transcript** (the quarantine seam, D17).

Pass each apply-worker: the Stage1 blob PATH, **this cluster's `rel_path` list** (its entry
from Step 3's `clusters`), `origin: fe_pi_log` (the gate maps it to the derived tier), the
wiki root — so that it can read the existing page at `<wiki root>/<rel_path>` for each
`rel_path` of its cluster, only the pages of its own cluster, nothing else under the wiki
root, and to write a page that is there as an update of it whatever its `op` says —
**this cluster's 0-based ordinal**, and **`txn`** (the value from THIS run's `begin`; the worker
passes it to `wiki_write`, which the driver refuses without it). The worker passes that ordinal straight to
its `wiki_write` call so the driver appends a per-cluster dispatch receipt to the sidecar;
`finish` (Step 5) proves every planned cluster ran from those receipts (C2). The worker
returns ONLY the list of written `rel_path` strings, any `CARRIED history <rel_path> <n> of
<m>` lines its `wiki_write` calls returned (verbatim), and any budget/gate signal. Keep the
`CARRIED history` lines for Step 5's report. If a worker returns a `budget` gate signal,
route it to a human gate and call `finish fail` — do NOT retry around it. Any other
unresolved gate signal → `finish fail` and report it. A worker reporting
`REFUSED no-journal` from `wiki_write` is not a gate signal but transaction residue —
follow the section "Transaction-residue rule — stop and report".

You do NOT collect or thread `expected_pages`: `finish` verifies completeness itself — from the
C2 receipts that every planned cluster ran, and from the pages written that every planned
`rel_path` of each cluster was written — not from a caller-supplied page list. A worker must
therefore return every `rel_path` of its cluster that has an `edits` entry; one it leaves out
makes `finish` fail (Step 5).

## Step 5 — `finish`: central join, single commit OR rollback, always release

**The pre-apply confirmation for this run was already taken at Step 0c.** Do NOT ask again
here — that is the whole point of asking before the lock. If it was cancelled, `begin` never
ran.

```bash
uv run --script "<llmwiki_bin_dir>/llmwiki-ingest" ingest finish "<wiki root>" "<outcome>" --txn="<txn>" --title="<title>"
```

`<outcome>` is `success` or `fail`. **`--title` is optional — leave the whole flag out when
there is no title.** Do not pass it with an empty value. `--txn=<txn>` is required on both
outcomes.

The driver reconstructs the lock handle and checkpoint from the sidecar (you thread no
state beyond `txn`), confirms every planned cluster was dispatched (C2 receipts) and every planned page of it was
written, regenerates the index,
appends the log, appends the novel turn-content-hash entries to the ledger LAST inside the
same transaction, and then performs exactly ONE `commit` (success) or `rollback` (fail),
releasing the lock and deleting the sidecar on every path.

On success (`{"committed": true}`), report the written pages plus the `ledger_skipped` count
from Step 1, so an incremental run reads as incremental. Under `--refile` also report
`refiled` and, when `reused_raw` is `true`, that the existing raw was reused. If a Stage2
worker handed back `CARRIED history <page> <n> of <m>` lines, add them to the report: the
update left out <n> of that page's <m> dated lines and the engine put them back under
`## Earlier dated lines`. When <n> equals <m>, say that the update kept none of that page's
dated lines.

**A `finish success` that is rejected.** When `finish` exits 3 and its stderr reads
`ingest-apply omits planned rel_path(s) (none written for them): {<ordinal>: [<rel_path>, ...]}`,
a Stage2 worker did not write every page planned for its cluster: each key is a cluster
ordinal from Step 3's `clusters`, each list the planned `rel_path`s that no `wiki_write` wrote.
`finish` has already rolled the transaction back, as `finish fail` does — what this run
created is removed and what it modified is restored (a raw reused under `--refile` was not
created by this run and stays), the lock is released and the sidecar deleted — so nothing was
committed. Report a failed run: nothing was written; name the ordinals and `rel_path`s from
the message; the Stage2 worker left them out. Do NOT call `finish` again and do NOT write the
missing page yourself (the Stage2 worker is the only author of page content): this is exit 3
and the transaction is closed, not the residue of the section "Transaction-residue rule —
stop and report". Running the command again starts a fresh run;
the next worker is not guaranteed to return every page. A `finish` that exits non-zero for
any other reason past its argument check has also rolled back and released the lock: report
its stderr and do not call it again.

**An empty plan.** When `clusters` was `[]`, no worker ran and there is no receipt to
check: `finish` with `success` finds no planned cluster, so it regenerates the index,
appends the log line, records this run's turns in the ledger, and commits with 0 pages.
Call it with `success` — filing this input was already approved at Step 0c (or skipped
there under `write_mode=implicit`) — and report `0 pages (turns recorded as filed)`. By
default and with `--last=<N>`, add this sentence: "These turns are now recorded as filed and
a plain run will not offer them again, so a decision approved here whose content sits in an
earlier exchange is filed next time only with --refile --last=<N> covering both." With
`--whole-session`, say instead that these turns are now recorded as filed and a plain
`/wiki-file` does not offer them again (`--refile` does).

**Pre-apply failure path.** When the run failed before Stage2 completed (a Stage1/Stage2
error, or a `plan-fanout` budget gate), call `finish` with `fail`: the journal is replayed,
the lock released, the sidecar deleted. Report the rollback. (A `begin` error is NOT routed
here — `begin` already rolled back and released the lock itself. A transaction-residue
signal is not routed here either — see the section "Transaction-residue rule — stop and
report".)

## Step 6 — FLOW B only: clean up the temp dir

If Step 0b ran, delete its temp dir with the driver verb — code owns the deletion (C3):

```bash
uv run --script "<llmwiki_bin_dir>/llmwiki-ingest" ingest project-batch-cleanup "<out dir>"
```

Run it on BOTH the success and failure paths (the temp turn JSON is pre-redaction). Never
`rm -rf` the directory yourself.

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
