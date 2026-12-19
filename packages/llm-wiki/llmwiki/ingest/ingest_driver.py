# /// script
# requires-python = ">=3.11"
# dependencies = ["duckdb"]
# ///
"""ingest_driver — the deterministic ingest CLI (plan C1, §3 contract).

Owns ALL code steps + transaction state for an ingest. It does NOT author page
content and does NOT dispatch subagents (that stays in the orchestrator prompt).
State between `begin` and `finish`/`abort` is carried on disk via the
`.llmwiki.txn` sidecar — ZERO LLM-threaded transaction state (plan R-d / T2
completion criterion).

Verbs (the four transaction verbs below + the read-only `enumerate`,
`session-plan` and `project-batch` helpers, plan §2 A-1; the four transaction
verbs honor plan R-f's verb budget <=4 — the read-only helpers are OUTSIDE that
budget, opening no transaction):

  begin <root> <source> [--kind=auto|fe_b|fe_b_prime|fe_pi_log] [--write_mode=..]
        [--apply_fanout_k=..] [--doc_type=..] [--external=..] [--turns=<path>]
        [--cutoff=none|last-user] [--exchanges=<N>] [--refile]
    marker.detect -> config_resolver.resolve_all + declare_all
    -> config_resolver.check_consistency (raises ConfigInconsistency) BEFORE
       locking (plan §3 / D-c: violation surfaces before any side effect)
    -> transaction.acquire_lock THEN transaction.checkpoint (lock-first, so only
       the lock holder ever creates the fixed-path journal dir; F1 fix)
    -> front-end (FE-B: frontends.fe_b ; FE-B': cc_log_project.extract_owned
       BEFORE the lock, then project_from_turns IN-LOCK (#19: the ledger diff
       is the read side of a read-modify-write and must not race a concurrent
       finish), then frontends.fe_b_prime). The FE runs redaction/secret-scan +
       content-hash dedup itself.
    -> write the raw artifact (unless dedup no-op) + append its D12 origin
       record to the source-ref log (`source_ref_log`, journaled with the raw so
       the two roll back together; the raw's own bytes are never touched, so the
       D18 content-hash is unaffected) + write the sidecar
    -> print JSON {declaration[], raw_rel_path, declaration_hash,
       stage1_blob_path, catalog_path, origin, doc_type, max_count, max_bytes,
       apply_fanout_k, dedup_noop, redaction_flags[], ledger_skipped,
       cutoff_dropped, exchanges_dropped, refiled, reused_raw, txn}
       `txn` is the transaction's ownership token (null when begin auto-closed):
       plan-fanout, ingest-apply, apply-finish and finish each need it as
       `--txn=<token>` (missing -> EX_USAGE; not this transaction's -> rc 2
       `lock ownership mismatch`, nothing touched).
       (E1/D-1: `raw_rel_path`=
       `fe.rel_path` + code-side `declaration_hash` REPLACE the old inline
       `redacted_body`). `stage1_blob_path` (#1 follow-up) is the ABSOLUTE path the
       caller Writes the Stage1 blob to — code-authored so the LLM never
       reconstructs a temp path. Its DIRECTORY is run-unique: `--out_dir` when
       given (Path B's per-batch mkdtemp), else a fresh per-run
       `llmwiki-stage1-*` temp dir this begin creates (see `_STAGE1_DIR_PREFIX`
       for the cross-run collision that keying on the source stem alone caused).
    `catalog_path` is the ABSOLUTE path of `catalog-<stem>.md` in that same
    directory: the pages that already exist in the layer this origin writes
    (`catalog.entries`: projection origins -> `wiki/derived/`, fe_b -> `wiki/`
    outside `wiki/derived/`), one bullet each with its title and summary under a
    line naming the wiki root the paths are relative to, read inside the lock. Stage1 Reads it so that a source that adds to a subject the
    wiki already covers becomes an update. A dedup no-op writes no file (no
    stage runs) and still names the path. Failing to write the file closes the
    transaction like any other failure after the lock.
    If dedup_noop, the raw already existed so it was NOT written and NO sidecar
    was written; begin auto-closes the transaction itself (rollback +
    release_lock, C1) and returns `auto_closed: true`, so the caller only reports
    and does NOT call finish (there is no sidecar to finish).
    `--turns=<path>` (FE-B' Path B, R1/F-H1): use the pre-extracted turns at
    <path> (from `project-batch`) instead of re-scanning the corpus — begin then
    runs only the cheap per-sid projection half (project_from_turns, in-lock).
    Path A omits it (begin extracts the one sid itself via extract_owned before
    the lock; the diff+render half is the same in-lock project_from_turns).
    `--kind=fe_pi_log` dispatches to `pi_log_project` instead of `cc_log_project`
    for BOTH Path A (extract_owned) and Path B (project_from_turns) — same call
    shape, table-dispatched (design B / OI-1). F-14: for `--kind=fe_pi_log`,
    `<source>` MUST be a bare sid, never a file path — pi session filenames are
    `<ts>_<sid>.jsonl` (NOT `<sid>.jsonl` like cc), so `Path(source).stem` on a
    pi filename would extract the wrong value. A path passed by mistake fails
    closed as a pi ProjectionError (file-not-found for the bogus "sid") -> exit 3.
    F-1: when `--turns` is given, the turns JSON must be the `{sid, origin,
    turns}` object `project-batch` writes, and its `"origin"` is checked against
    the resolved `--kind`; a missing `"origin"` or a mismatch is a fail-closed
    DriverUsageError.
    D14: `--turns` entries are additionally HASH-VERIFIED — each entry's carried
    `hash` must equal `ledger.compute_hash(role, text)` of that same entry, so a
    caller (the `/wiki-file` narrowing flow) may only REMOVE entries, never edit
    them; a mismatch is EX_USAGE. A cc-log (`fe_b_prime`) entry must also carry a
    `speaker` from the projector's headings and the `speaker_check` that binds it
    to the hash; a missing, unknown or edited `speaker` is EX_USAGE too (pi turns
    carry no `speaker` and are not checked).
    D13: `--cutoff=last-user` (opt-in, projection origins; default `none`) drops
    the LAST USER-ROLE turn and everything after it — the running session's own
    `/wiki-file` invocation is an INSTRUCTION, not payload. Role + order only
    (no text inspection; see `_apply_cutoff` for why the earlier "non-empty"
    qualifier was removed). Applied to BOTH channels after the turn list is
    assembled, before the lock; the number of turns it removed is reported as
    `cutoff_dropped`. Passing it with `--kind=fe_b` is a usage error — a
    document has no turn list to cut.
    `--exchanges=<N>` (opt-in, projection origins; default no window) keeps only
    the last N EXCHANGES. An exchange runs from a turn whose `exchange_start` is
    true (the human's own utterance on the main thread; the projector decides it
    from the record's `isSidechain` / `isMeta` / `origin.kind`) to the turn before
    the next one. A turn dict with no `exchange_start` key (the pi projector's)
    counts a non-empty user turn as a start. Applied after `--cutoff`, before the
    lock and therefore before the ledger diff, on BOTH channels: the window is a
    position in the conversation, so it must not stretch back over turns an
    earlier ingest already owns. Turns before the N-th start from the end are
    dropped; with N or fewer starts nothing is. N must be a positive integer, and
    `--kind=fe_b` is a usage error (a document has no exchanges). The number of
    turns dropped is reported as `exchanges_dropped` (0 without the flag).
    `--refile` (a bare flag, no value; projection origins; opt-in) shows Stage1
    again the turns of THIS session that the ledger already holds. The ledger
    diff ignores only the rows whose `first_sid` is the current session; a turn
    another session owns is still dropped and still counted in `ledger_skipped`
    (a shared prefix is not re-presented once per session). The re-presented
    turns are reported as `refiled` (0 without the flag). The turns the ledger
    does not hold yet are the only ones appended to it at finish, so a refile
    never adds a duplicate row. When the projected raw already exists (a refile
    of an unchanged session, the usual case) begin does NOT take the dedup
    no-op exit: it keeps the transaction open on the existing raw — the raw
    write and the source-ref line are skipped as for any existing raw, the
    existing raw is not journaled (a rollback leaves it) — writes the sidecar,
    the catalog and the Stage1 dir, reports `reused_raw: true` and
    `dedup_noop: false`, and the caller runs finish. A refile that shows no
    turn again (`refiled` 0) takes the ordinary dedup no-op exit instead. The sidecar records
    `refile: true`, which makes `finish` title the log.md line
    `refile <fe_hash12>`. `--refile` with `--kind=fe_b` is a usage error (a
    document has no ledger rows to re-present). Without the flag nothing
    differs from before, apart from the two stdout keys (0 / false).
    D12: `--external=<locator>` (FE-B only) records a url/permalink for the
    ingested document in the source-ref log. Passing it with a projection origin
    is a usage error — a session transcript has no external locator, and
    `frontends.fe_b_prime` / `frontends.fe_pi_log` never accepted one, so the
    value used to be dropped silently at the `_FE_BY_ORIGIN` dispatch. A local
    absolute path is refused too (D12 keeps absolute paths out of a wiki).

  plan-fanout <root> <stage1_proposal_path> --txn=<token>
    touched <= k -> one cluster; touched > k -> ceil(touched/k) clusters each
    <= k. touched > max_count -> DriverError (F2 ingest-grain budget / human gate,
    since the per-worker WriteSession budget would otherwise be multiplied by the
    cluster count). Print {clusters: [[rel_path,...], ...], manifest_paths:
    [...], preview: [{rel_path, exists, title, summary}, ...]}. `preview` lists
    the pages that can be written (the plan's `touched`, in plan order) for a
    human to approve before anything is written: `exists` is decided here from the file
    system, `title` / `summary` come from the blob's `edits[]` element with the
    same `rel_path` (empty string when there is none). It is not saved in the
    sidecar.

  finish <root> <outcome:success|fail> --txn=<token>
    reconstruct the lock handle from the sidecar -> join (every
    plan-fanout cluster has an ingest-apply receipt) -> wiki_index.regenerate -> wiki_log.append
    (FE-dispatched prefix) -> transaction.commit (discard journal, success) OR
    transaction.rollback (replay journal, fail) -> transaction.release_lock
    (always) -> delete the sidecar. Print {committed:true} or {rolled_back:true}.

  abort <root> [--txn=<token>] [--not-running=<pid>]
    rollback + release_lock + delete sidecar (manual recovery, D-g; an operator
    verb, never run by an orchestrator). Recovers from a sidecar, a journal or a
    lock alone; no-op-with-message if none of them remains. With a sidecar it
    changes nothing and exits 2 (printing the transaction's token, origin,
    source, start time and last recorded stage time) unless `--txn` names that
    transaction; a wrong token exits 2 `lock ownership mismatch`. It also exits
    2 while a live pid works on the transaction (an `active-<pid>` mark in the
    journal dir, or, with no sidecar, the pid in the lock); `--not-running=<pid>`
    drops that one pid from the check. It cannot tell whether a session that is
    between verbs or waiting for an answer will come back: naming `--txn` is the
    operator's statement that it will not, so confirm that first.

  enumerate <root> <glob>   (read-only helper, plan §2 A-1 / G-a/G-b/G-e/G-d)
    Expand the glob in Python (`Path.glob`, no shell expansion; OS-independent +
    deterministic via sorting). A relative glob or directory resolves against the
    process CWD (the same base a single-file `begin` uses), not against <root>;
    an absolute glob is accepted. The metacharacter-free leading part of the
    pattern is resolved first and the rest is expanded beneath it.
    Force-exclude self-ingestion paths (G-b), files only. Matched at any depth:
    .git/, .qmd/, .llmwiki[.lock/.txn], .cc-turn-ledger.jsonl and the other
    llm-wiki state names. Matched only directly under a wiki root (<root> and
    any ancestor directory holding a `.llmwiki` marker): raw/, wiki/, SCHEMA.md,
    log.md, index.md. (F7: the turn ledger is a driver state file — excluding
    it prevents enumerate from self-ingesting it.)
    A directory-only argument (`./docs/`) is sugar for `<dir>/**/*` restricted to
    a text-type extension allowlist (G-e). `**` recurses (G-d). Zero matches or
    an unexpandable pattern is an explicit error (rc 2). No lock / checkpoint /
    write — pure enumeration. Print {files: [path,...], excluded: <count>,
    pattern: <effective glob>, base: <CWD, POSIX>}; each `files` entry is
    accepted verbatim by `begin` run from the same CWD.

  session-plan <root> [--pj=<name>] [--workspace] [--scope=<scope>]
        [--kind=auto|fe_b_prime|fe_pi_log] [--sid=<sid>]
        (read-only Path B resolver, T6 / F1-b/F2-B, design C; D2/D3/D4/D5/D6
        workspace-session-ingest.md)
    Resolve the SET of session ids for a Path B project ingest and return them
    ORDERED BY session-start ts ASCENDING, plus the wiki/default `write_mode`
    resolved without a prompt override. It does NOT
    partition ownership / emit an owned-turn manifest (F1-b/F2-B: ownership is
    decided per-begin by the ledger diff); it does NOT open a transaction (read
    only, outside the verb budget).
    `--kind` (default `auto` -> `fe_b_prime`, same "auto->fe_b_prime 既定" as
    project-batch below; this verb is projection-only so FE-B has no meaning
    here): `auto`/`fe_b_prime` resolves the CC-log session set (unchanged from
    before this flag existed); `fe_pi_log` resolves the pi-log session set
    instead (pi_log_project-backed).
      - `--kind=auto|fe_b_prime`:
        - --workspace (explicit, D3), OR --pj/--workspace both omitted AND
          --scope=workspace (no-args A-follow, D2): union EVERY sid in
          `_projects/_state/*.json`, NO `project` filter (`_sids_workspace`) —
          harness-neutral, sidesteps the lossy CC slug reverse-mapping
          entirely; scope "workspace". Only session state files count
          (36-character stem, `wiki_root_resolver.is_session_state_file`), here
          and in the `--pj` enumeration, so e.g. `kanban-port-*.json` is no sid.
        - --pj=<name> given (explicit, unchanged): filter `_projects/_state/*.json`
          (the taskflow state dir under the process CWD, exactly as
          wiki_root_resolver locates it) by `project == <name>`; the matching
          state files' filename STEMS are the sids (state file is `<sid>.json`,
          `{"project": ...}`).
        - --pj/--workspace both omitted, --scope in (pj, prompt) (no-args,
          D2): resolve THIS session's taskflow-APPLIED project via
          `_active_project_for_sid(--sid)` (`_projects/_state/<sid>.json`
          `project` field, NOT a name derived from the wiki path), then the
          same `--pj`-style enumeration; unresolvable -> DriverError guiding
          the caller to `--pj=<name>` (fail-closed, NOT a silent narrow-to-cwd
          fall-back — that silent narrowing was the diagnosed symptom).
        - --pj/--workspace both omitted, --scope in (None, cwd) — and, since
          the resolver's `child` scope was added 2026-08-08, any other scope
          string, `child` included: a child wiki is CWD-adjacent, so it takes
          the same branch (D4,
          UNCHANGED from before kind/sid/scope existed): resolve the CC
          project dir from the RUNNING session's own log location as ground
          truth (U3) — find `<cc-projects-root>/*/<current-
          sid>.jsonl` (cc-projects-root = `$CLAUDE_CONFIG_DIR/projects` then
          `~/.claude/projects`, first hit wins; current-sid =
          $CLAUDE_CODE_SESSION_ID — D5 fix, was
          the wrong env name — or `--sid` if given — F-13: an explicit `--sid`
          takes priority over the env var) and take its PARENT dir
          (CC-internal-encoding independent), then the sids are that dir's
          `*.jsonl` stems. SECONDARY fallback only: reverse-generate the
          slug from the CWD (path separators + the drive colon -> `-`).
        ts to sort by = each sid's earliest record timestamp (`cc_session.started`
        = min(ts) in the vendored views) — the authoritative in-log event clock,
        not file mtime (mtime drifts on copy/resume/fork/checkout).
      - `--kind=fe_pi_log` (UNCHANGED — D3's workspace path is cc-only for now,
        see the module's Follow-ups):
        - --pj=<name> given: same `_sids_for_pj` enumeration (harness-neutral),
          then F-2 locality filter — intersect with the sids that actually have a
          pi session file (from the same directory walk used for ordering below);
          filtered-out sids (present in taskflow state but with no pi session
          file, e.g. a foreign harness's sid) are counted and reported as
          `filtered_out: <n>` (never silently dropped).
        - --pj omitted: primary `--sid=<sid>` (F-13, pi has no env fallback,
          arg-only) -> `pi_log_project.session_dir_for_sid(sid)`; if that is
          `None` (not found, F-6) or `--sid` was omitted, fallback to
          `pi_log_project.session_dir_for_cwd(cwd)`. If the fallback dir also
          does not exist, DriverError (fail-closed, mirroring the CC path's
          zero-match message shape).
        ts to sort by = the session filename's `<ts>_<sid>.jsonl` prefix
        ASCENDING (no DuckDB; design fact 11) — NOT `cc_session.started`
        (pi sids are not in the cc corpus).
    `--sid=<sid>` (F-13): an explicit override for the cwd-path's "current
    session" resolution, taking priority over the env var; it ALSO feeds the
    no-args `--scope pj|prompt` active-project resolution (D2, cc kind only).
    Omitted, both kinds' cwd-path behavior is unchanged from before this flag
    existed (env-only for cc; `session_dir_for_cwd` fallback only for pi), and
    the no-args pj/prompt branch cannot resolve (fails closed).
    `--workspace` (D3, cc kind only, explicit; a `--pj`-independent boolean
    flag) and `--scope=<scope>` (D2, the caller's resolved WIKI_SCOPE — one of
    `prompt|pj|workspace|cwd` — used ONLY in the no-args case, i.e. `--pj` and
    `--workspace` both absent) together implement the no-args scope tree; an
    explicit `--pj` or `--workspace` always overrides `--scope`.
    Flags are parsed strictly, as for `begin`: a value flag needs `--key=value`,
    `--workspace` is bare, and an unknown flag, an empty value or a positional
    besides <root> is EX_USAGE (a space-separated value would otherwise reach
    the verb empty and silently change the resolved set).
    Zero matches is an explicit error (fail-closed, like `enumerate`). Print
    {sids: [sid,...], scope: "pj"|"workspace"|"cwd", pattern: <state-glob or
    project-dir>, filtered_out: <n>, write_mode: <str>} (`filtered_out` is present
    for the `fe_pi_log` pj-path; 0 for every other path). `write_mode` uses the
    marker's schema path and the same config resolver as `begin`: missing/empty
    config falls back to `explicit`; unknown non-empty values are preserved, as
    in `begin` (only `implicit` skips confirmation). An unreadable or non-UTF-8
    schema raises DriverOpError (exit 3), with no write or guessed value.
    This is a read-time value, not a reservation: `begin` still resolves and
    declares its own values, honoring any prompt override at that later time.

  project-batch <root> <sid> [<sid>...] [--kind=auto|fe_b_prime|fe_pi_log]
        (read-only Path B scan-collapse; R1/F-H1)
    Extract the turns for ALL given sids in ONE scan
    (`cc_log_project.extract_turns_batch` for `auto`/`fe_b_prime`,
    `pi_log_project.extract_turns_batch` for `fe_pi_log`; default `auto` ->
    `fe_b_prime` since this verb is projection-only, same "auto->fe_b_prime
    既定" as session-plan above) so Path B does not re-scan the corpus once per
    begin (N sids -> N scans). Writes each sid's extracted turns (boilerplate-
    stripped, F5-hash-carrying) to a per-sid JSON file under a fresh temp dir
    OUTSIDE the wiki root (never journaled / never enumerated); each file also
    carries `"origin": <resolved --kind>` (F-1) so the paired `begin --turns`
    can verify it was extracted under the SAME kind (fail-closed on mismatch).
    Prints {out_dir, turns: {sid: <path>}, scanned, turns_total}. The Path B loop passes
    each begin `--turns=<path>` (and the SAME `--kind`) so begin runs only the
    cheap per-sid half (project_from_turns) — the ledger read-after-write (F3)
    stays sequential. Opens NO transaction (outside the R-f verb budget). The
    loop hands the temp dir to `project-batch-cleanup` (C3).

  project-batch-cleanup <out_dir>   (C3 step 1: code owns temp-dir deletion)
    Delete a `project-batch` temp dir — replaces the orchestrator prompt's bare
    `rm -rf "$OUT_DIR"`. REFUSES (DriverError, no deletion) unless <out_dir>'s
    basename starts with `_BATCH_TURNS_PREFIX` AND its parent is
    `tempfile.gettempdir()` (the two properties `project-batch`'s mkdtemp
    guarantees), then `shutil.rmtree(ignore_errors=True)`. As a backstop
    (C3 step 2 / F3: the temp turn JSON is pre-redaction) `project-batch` also
    prunes stale (>24h) `llmwiki-turns-*` dirs at its start. Opens NO transaction.

  sweep-start <root> --sid=<sid> --items=sessions|docs [flags]
  sweep-next  <root> --sid=<sid> [--answer=<symbol>] [--pending] [--cancel]
    (compound verbs, S1; `llmwiki.ingest.sweep`) Run a SET of items — every
    session of a scope (`--items=sessions`) or every file of a glob
    (`--items=docs`, one file too) — one transaction per item, with the loop, the
    failure routes, the counters, the questions and the summary decided in code
    and kept in a state directory (`SWEEP_DIR_PREFIX`) under the system temp
    dir. Each call composes the verbs above inside one process and returns ONE
    action as JSON (`dispatch` a subagent, `ask` a question, `done`, `stopped`);
    the verb itself never starts a subagent. Like `apply-finish` they open no
    transaction primitive of their own, so they are outside plan R-f's budget of
    four transaction verbs. Stage replies are saved by the plugin's PostToolUse
    hook (`hooks/wiki_sweep_capture.py`) to the path the code registered.

Sidecar `.llmwiki.txn` (JSON, beside `.llmwiki.lock`):
  {journal_dir, origin, doc_type, max_count, max_bytes,
   apply_fanout_k, fe_hash, pid, lock_token, started_at, source,
   pending_ledger_entries, refile}

`refile` is present (true) only when `begin` ran with `--refile`; `finish` then
titles the log.md line `refile <fe_hash12>` instead of `ingest <fe_hash12>`.

`pending_ledger_entries` (S8-b / T4) carries the novel turn-content-hash
entries from `begin` to `finish` on disk. `finish(success)` journals the turn
ledger (`.cc-turn-ledger.jsonl`) then appends them inside the single
transaction; on rollback the journal reverts the append (F3). The T2 projector
populates this list; the current FE paths emit none, so `begin` writes it empty.

`lock_token` (DEC-R1=D) records the ownership token `begin` wrote into the lock
file and returned as `txn`. Every verb that works on the open transaction
compares the caller's `--txn` with it (and with the lock file's token), so a
caller that was not handed the token — e.g. the loser of a lock-held `begin` —
cannot close, roll back or write into someone else's transaction.
`started_at` (offset-aware ISO8601) and `source` (begin's <source> argument)
are shown by `abort` when it refuses to act without `--txn`.

NOTE: the FE-B' projector module is `cc_log_project` (fork-aware; projects a
single sid out of the vendored DuckDB views, dedups + ledger-diffs the turns).
"""

from __future__ import annotations

import json
import math
import os
import re
import shutil
import sys
import tempfile
import time
from contextlib import contextmanager
from dataclasses import asdict
from datetime import datetime
from pathlib import Path

from llmwiki.core import marker
from llmwiki.core import catalog
from llmwiki.core import config_resolver
from llmwiki.core import content_hash
from llmwiki.write import transaction
from llmwiki.ingest import frontends
from llmwiki.core import wiki_index
from llmwiki.core import wiki_log
from llmwiki.core import wiki_root_resolver
from llmwiki.ingest import cc_log_project
from llmwiki.ingest import cc_paths
from llmwiki.ingest import pi_log_project
from llmwiki.ingest import ledger
from llmwiki.ingest import source_ref_log


SIDECAR_NAME = ".llmwiki.txn"

# Front-end origins (log prefix dispatch keys). FE-B = 3rd-party source,
# FE-B' = cc-log jsonl transcript, fe_pi_log = pi-log jsonl transcript
# (design §4 / OI-1 design B).
ORIGIN_FE_B = "fe_b"
ORIGIN_FE_B_PRIME = "fe_b_prime"
ORIGIN_FE_PI_LOG = "fe_pi_log"

# Projection-origin dispatch tables (OI-1 design B, 案Y). Membership in
# `_PROJECTOR_BY_ORIGIN` also DOUBLES as "is this a projection origin"
# (change point 5: `origin in _PROJECTOR_BY_ORIGIN` replaces the old
# `origin == ORIGIN_FE_B_PRIME` gates now that fe_pi_log is a second
# projection origin).
_PROJECTOR_BY_ORIGIN = {
    ORIGIN_FE_B_PRIME: cc_log_project,
    ORIGIN_FE_PI_LOG: pi_log_project,
}
_FE_BY_ORIGIN = {
    ORIGIN_FE_B_PRIME: frontends.fe_b_prime,
    ORIGIN_FE_PI_LOG: frontends.fe_pi_log,
}
_LOG_HEADER_BY_ORIGIN = {
    ORIGIN_FE_B: wiki_log.header_for_fe_b,
    ORIGIN_FE_B_PRIME: wiki_log.header_for_fe_b_prime,
    ORIGIN_FE_PI_LOG: wiki_log.header_for_fe_pi_log,
}
_PROJECTION_ERRORS = (cc_log_project.ProjectionError, pi_log_project.ProjectionError)


# Exit-code contract (theme1 i:39, generalized to this entrypoint 2026-07-16).
# rc 0 = success. rc 2 = verb-specific SENTINEL only — a state notice (no
# marker / no sidecar / REFUSED / zero-match / busy) that callers consume as
# data, NOT a failure; bare DriverError and transaction.LockHeld surface here.
# rc 3 = OPERATIONAL error (runtime/environment/verification failure, e.g.
# non-UTF-8 source, corrupt sidecar, apply-verification mismatch); raised as
# DriverOpError. Usage / protocol errors (bad args, unknown verb, malformed
# --turns/--kind, Stage1 contract violations) return EX_USAGE so a contract
# drift surfaces as a hard failure instead of masquerading as a sentinel;
# raised as DriverUsageError. 64 = sysexits.h EX_USAGE, byte-identical to
# cli.py's EX_USAGE.
EX_USAGE = 64


class DriverError(Exception):
    """A driver-level state SENTINEL (surfaced to the CLI as exit 2).

    Bare `DriverError` (not one of the subclasses below) is a normal-data
    state notice a caller consumes as data (e.g. "no .llmwiki marker" /
    "no .llmwiki.txn sidecar" / a REFUSED / zero-match result) — NOT a
    failure.
    """


class DriverUsageError(DriverError):
    """A usage / protocol error (surfaced to the CLI as EX_USAGE=64).

    Bad argv shape, malformed --turns/--kind input, or a Stage1 output that
    violates its contract (e.g. a tier mismatch). Subclasses DriverError so
    a handler for the base class (apply_finish's manifest load and its
    sentinel fallback, main()'s fallback) also catches it; `main()` and
    apply_finish dispatch this to EX_USAGE via a most-specific-first except
    chain.
    """


class DriverOpError(DriverError):
    """A runtime / environment / verification failure (exit 3).

    Not a usage error and not a normal-data state sentinel: a non-UTF-8
    source, a corrupt sidecar field, a missing optional dependency (duckdb),
    or an apply-time verification mismatch. Subclasses DriverError for the
    same reason as DriverUsageError: one base-class handler catches all
    three types.
    """


# Canonical ingest verb set (single source of truth). main()'s own usage /
# unknown-verb banners derive from this tuple, and the bin/ shim imports it to
# BUILD both its usage banner and its "did you mean" hint (no literal re-listing
# anywhere), so a new verb is declared in exactly one place.
INGEST_VERBS = (
    "begin",
    "plan-fanout",
    "finish",
    "apply-finish",
    "abort",
    "enumerate",
    "session-plan",
    "project-batch",
    "project-batch-cleanup",
    "sweep-start",
    "sweep-next",
)

# begin's accepted --flags (DEC-a: strict parse for begin and session-plan; the
# central _parse_opts stays permissive for every other verb). A --flag outside
# this set, or any of these supplied with no value, is a usage error (EX_USAGE)
# rather than a silently-ignored token.
_BEGIN_OPTS = frozenset({
    "kind", "write_mode", "apply_fanout_k", "doc_type",
    "external", "turns", "out_dir", "cutoff", "exchanges", "refile",
})

# begin's value-less flags: `--refile` is a bare boolean, so it is exempt from
# the empty-value check and a `--refile=x` is the usage error instead.
_BEGIN_BARE_OPTS = frozenset({"refile"})

# session-plan's accepted --flags, same strict parse as begin. `_parse_opts`
# reads a value only from `--key=value`: a space-separated value would reach the
# verb as "" and land in the positionals, so a value flag with no value, a
# valued `--workspace` (a bare boolean) and any positional besides <root> are
# usage errors rather than a silently different session set.
_SESSION_PLAN_VALUE_OPTS = frozenset({"pj", "scope", "sid", "kind"})
_SESSION_PLAN_BARE_OPTS = frozenset({"workspace"})
_SESSION_PLAN_USAGE = (
    "usage: session-plan <root> [--pj=<name> | --workspace] [--scope=<scope>] "
    "[--sid=<sid>] [--kind=auto|fe_b_prime|fe_pi_log]")

# --cutoff selectors (D13). Opt-in and projection-origin only; the DEFAULT is
# no cutoff, so `/wiki-ingest-docs` and `/wiki-ingest-sessions` — which project
# COMPLETED sessions whose final user turn is a genuine utterance — keep today's
# behavior untouched. Only `/wiki-file` (filing the RUNNING conversation, whose
# last user turn is the invocation instruction) passes `last-user`.
_CUTOFF_NONE = "none"
_CUTOFF_LAST_USER = "last-user"
_CUTOFFS = (_CUTOFF_NONE, _CUTOFF_LAST_USER)


# --------------------------------------------------------------------------- #
# sidecar (on-disk transaction state — replaces LLM-threaded state)
# --------------------------------------------------------------------------- #
def _sidecar_path(wiki_root: "str | Path") -> Path:
    return Path(wiki_root) / SIDECAR_NAME


def _write_sidecar(wiki_root: "str | Path", state: dict) -> None:
    _sidecar_path(wiki_root).write_text(
        json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8"
    )


def _read_sidecar(wiki_root: "str | Path") -> "dict | None":
    path = _sidecar_path(wiki_root)
    if not path.is_file():
        return None
    return json.loads(path.read_text(encoding="utf-8"))


def _delete_sidecar(wiki_root: "str | Path") -> None:
    try:
        _sidecar_path(wiki_root).unlink()
    except FileNotFoundError:
        pass


def _lock_handle(wiki_root: "str | Path") -> transaction.LockHandle:
    return transaction.LockHandle(path=Path(wiki_root) / transaction.LOCK_NAME)


def require_txn(txn: "str | None", verb: str) -> str:
    """The `--txn` token a transaction verb must carry; usage error (64) if absent."""
    if not txn:
        raise DriverUsageError(
            f"{verb} requires --txn=<token> (the `txn` value `begin` returned "
            f"for this transaction)")
    return txn


def check_ownership(root: Path, state: "dict | None", txn: str, verb: str) -> dict:
    """Return `state` when `txn` owns the transaction; else raise a rc-2 sentinel.

    No sidecar -> `no .llmwiki.txn sidecar`; a token that is not the sidecar's
    `lock_token`, or an on-disk lock that carries a different token ->
    `lock ownership mismatch`. Nothing is touched on a refusal.
    """
    if state is None:
        raise DriverError(
            f"no .llmwiki.txn sidecar; {verb} needs an open transaction "
            f"(run `begin` first)")
    if transaction.ownership_mismatch(root, state.get("lock_token"), txn):
        raise DriverError(
            f"lock ownership mismatch: --txn is not the token of the open "
            f"transaction (or .llmwiki.lock is held by a different ingest); "
            f"refusing to {verb} (to recover a transaction, run `abort`)")
    return state


@contextmanager
def active_verb(root: "str | Path"):
    """Mark this process as working on the open transaction while the body runs.

    `abort` refuses while a live pid holds a mark. The mark is made BEFORE the
    sidecar is read, so an `abort` that claims the sidecar after our read still
    finds the mark. A nested use in the same process (`apply-finish` -> `finish`)
    makes no second mark.
    """
    mark = transaction.mark_active(root)
    try:
        yield
    finally:
        transaction.clear_active(mark)


# --------------------------------------------------------------------------- #
# verb: begin
# --------------------------------------------------------------------------- #
def _resolve_kind(kind: str) -> str:
    """Resolve the --kind selector to a front-end origin.

    `auto` defaults to FE-B (3rd-party source) — FE-B' is opt-in for cc-log
    jsonl since its extractor pass is jsonl-specific (design §4 / FE-B').
    """
    if kind in ("auto", "", None, "fe_b"):
        return ORIGIN_FE_B
    if kind == "fe_b_prime":
        return ORIGIN_FE_B_PRIME
    if kind == "fe_pi_log":
        return ORIGIN_FE_PI_LOG
    raise DriverUsageError(f"unknown --kind: {kind!r} (auto|fe_b|fe_b_prime|fe_pi_log)")


def _turn_text(turn: dict) -> str:
    """The turn dict's projected text, across both projection origins.

    cc_log_project's hand-off dict carries `projected_text`; pi_log_project's
    carries `text`. Both hash that value with `ledger.compute_hash(role, text)`
    (F5), so this one accessor serves the D14 re-verification for either origin.
    """
    if "projected_text" in turn:
        return turn.get("projected_text") or ""
    return turn.get("text") or ""


def _verify_turn_hashes(turn_list: list, *, check_speaker: bool = False) -> None:
    """D14: re-compute every incoming turn's hash and fail closed on a mismatch.

    With `check_speaker` (cc-log turns, `fe_b_prime`), each entry must also carry
    a `speaker` from `cc_log_project.SPEAKERS` and a `speaker_check` equal to
    `ledger.compute_hash(speaker, hash)`; a missing, unknown or edited `speaker`
    is refused the same way. Pi turns carry no `speaker` and are not checked.

    `--turns` is the ONLY channel through which a caller-supplied turn list
    reaches the projector, and `/wiki-file`'s natural-language narrowing (D4)
    drives it: the orchestrator runs the read-only `project-batch` verb, DELETES
    whole entries per the user's scoping text, and passes the file here. This
    check makes that channel DROP-ONLY BY CONSTRUCTION — an entry survives
    byte-for-byte or the ingest refuses — so the LLM never becomes an author of
    transcript content. It also closes a pre-existing gap: the sid and origin
    guards proved WHICH session and pipeline the file belonged to, but nothing
    proved the entries were unmodified.

    Raised as a DriverUsageError (EX_USAGE): a tampered/garbled turns file is
    protocol drift by the caller, not a data-dependent per-file condition.
    """
    for i, turn in enumerate(turn_list):
        if not isinstance(turn, dict):
            raise DriverUsageError(
                f"--turns entry {i} is not an object (fail-closed, D14)")
        carried = turn.get("hash")
        recomputed = ledger.compute_hash(turn.get("role") or "", _turn_text(turn))
        if carried != recomputed:
            raise DriverUsageError(
                f"--turns entry {i} (uuid={turn.get('uuid')!r}) fails the hash "
                f"check: carried {carried!r} but its own role+text hash to "
                f"{recomputed!r}. The turns file may only have ENTRIES REMOVED, "
                f"never edited (fail-closed, D14)")
        if not check_speaker:
            continue
        speaker = turn.get("speaker")
        if speaker is None or turn.get("speaker_check") is None:
            raise DriverUsageError(
                f"--turns entry {i} (uuid={turn.get('uuid')!r}) is missing "
                f"`speaker` or `speaker_check`. The turns file may only have "
                f"ENTRIES REMOVED, never edited (fail-closed, D14)")
        if speaker not in cc_log_project.SPEAKERS:
            raise DriverUsageError(
                f"--turns entry {i} (uuid={turn.get('uuid')!r}) has `speaker` "
                f"{speaker!r}, which is not one of the projector's headings. "
                f"The turns file may only have ENTRIES REMOVED, never edited "
                f"(fail-closed, D14)")
        carried_check = turn.get("speaker_check")
        recomputed_check = ledger.compute_hash(speaker, carried)
        if carried_check != recomputed_check:
            raise DriverUsageError(
                f"--turns entry {i} (uuid={turn.get('uuid')!r}) fails the speaker "
                f"check: carried {carried_check!r} but its `speaker` and hash "
                f"give {recomputed_check!r}. The turns file may only have "
                f"ENTRIES REMOVED, never edited (fail-closed, D14)")


def _apply_cutoff(turn_list: list, cutoff: str) -> list:
    """D13: drop the trailing instruction turns for a running-session filing.

    `last-user` takes every turn BEFORE the LAST USER-ROLE turn, dropping that
    turn and everything after it. Role + order ONLY — no text inspection, no LLM
    judgement (D2).

    ROLE ONLY, deliberately: an earlier draft anchored on the last user turn with
    NON-EMPTY text, reasoning that a pure-boilerplate record could then never
    become the anchor (D12's denylist is an open list). That qualifier inverted
    the failure mode and broke the primary case. D7 strips the `/wiki-file`
    invocation LINE at extraction, so on a bare `/wiki-file` the invocation turn
    arrives here with EMPTY text — the non-empty rule skipped past it and
    anchored on the user's last real question, silently dropping the very Q&A
    the run exists to file (measured before this fix: a 3-turn projection
    collapsed to 0).

    The two failure modes are not symmetric, which is the whole argument:
      - anchor too EARLY (the non-empty rule) -> real conversation is deleted;
      - anchor too LATE (an unlisted noise record trailing the invocation) ->
        the invocation turn survives into the payload, where D7 has already
        stripped it to empty and the empty-turn guard drops it, leaving at most
        some assistant narration — exactly the residue D9 already accepts.
    Prefer the benign failure.

    With no user turn at all (an assistant-only fragment), nothing is dropped —
    there is no invocation turn to exclude.

    ZERO SURVIVORS IS ACCEPTED, NOT A BUG (decided 2026-08-12; do not "fix" this
    by adding a guard here or in `begin`). When the anchor lands at index 0 —
    the shape a bare `/wiki-file` sent as a session's FIRST turn produces — this
    returns `[]` and `begin` goes on to open a transaction and write a raw that
    is the transcript heading and nothing else. Measured on BOTH harnesses; the
    pi side raised it as a shared-core defect and the disposition was to accept:
    the artifact is inert (constant content -> constant hash, so every later
    occurrence in a wiki collapses into the existing `dedup_noop` path), and
    `abort` rolls the first one back cleanly. The SIBLING shape — a sid with no
    session file at all — is NOT accepted and fails closed upstream of here
    (`cc_log_project._require_session_file`). Full record + the measurements:
    `_projects/llm-wiki/project-notes/investigations/empty-projection-begin-no-op.md`.
    """
    if cutoff == _CUTOFF_NONE:
        return turn_list
    anchor = None
    for i, turn in enumerate(turn_list):
        if isinstance(turn, dict) and (turn.get("role") or "") == "user":
            anchor = i
    return turn_list if anchor is None else turn_list[:anchor]


def _parse_exchanges(exchanges: "str | int | None") -> "int | None":
    """`--exchanges` value -> a positive int (None when the flag is absent)."""
    if exchanges is None:
        return None
    text = str(exchanges)
    if not re.fullmatch(r"[0-9]+", text) or int(text) < 1:
        raise DriverUsageError(
            f"--exchanges must be a positive integer, got {exchanges!r}")
    return int(text)


def _is_exchange_start(turn) -> bool:
    if not isinstance(turn, dict):
        return False
    if "exchange_start" in turn:
        return bool(turn["exchange_start"])
    return (turn.get("role") or "") == "user" and bool(_turn_text(turn).strip())


def _apply_exchange_window(turn_list: list, exchanges: int) -> list:
    """Keep the turns from the `exchanges`-th exchange start counted from the end.

    Position and the projector's `exchange_start` mark only — no text inspection,
    no LLM judgement. With `exchanges` or fewer starts nothing is dropped.
    """
    starts = [i for i, turn in enumerate(turn_list) if _is_exchange_start(turn)]
    if len(starts) <= exchanges:
        return turn_list
    return turn_list[starts[-exchanges]:]


def begin(wiki_root: str, source: str, *, kind: str = "auto",
          write_mode: "str | None" = None,
          apply_fanout_k: "str | None" = None,
          doc_type: "str | None" = None,
          external: "str | None" = None,
          turns: "str | None" = None,
          out_dir: "str | None" = None,
          cutoff: str = _CUTOFF_NONE,
          exchanges: "str | None" = None,
          refile: bool = False) -> dict:
    root = Path(wiki_root)
    if cutoff not in _CUTOFFS:
        raise DriverUsageError(
            f"unknown --cutoff: {cutoff!r} ({'|'.join(_CUTOFFS)})")
    exchange_count = _parse_exchanges(exchanges)

    # 1) marker.detect — the directory must be a wiki root (D8).
    mk = marker.detect(root)
    if mk is None:
        raise DriverError(f"no .llmwiki marker at {wiki_root} (not a wiki root)")

    # 1b) A-3 fail-closed kind gate (DEC-KIND-1 = Option A / F-3). A session-log
    #     `.jsonl` source under auto/empty --kind must NOT be silently ingested as
    #     plain text (FE-B) — that trust-tier decision belongs to the caller, not
    #     an implicit default (the finding). Inspect the RAW --kind string HERE,
    #     BEFORE _resolve_kind (which conflates explicit `fe_b` with auto): gate on
    #     ("auto", "", None) ONLY, so an EXPLICIT --kind=fe_b (or fe_b_prime /
    #     fe_pi_log) bypasses while auto/empty does not. Refuse with a BARE
    #     DriverError -> rc2 SENTINEL (NOT EX_USAGE): this is data-dependent ("this
    #     source needs an explicit flag"), which the glob/dir loop consumes as a
    #     per-file `failed` and continues (G-f); EX_USAGE stays reserved for
    #     argv/protocol drift. Raised before acquire_lock, so nothing is locked or
    #     written. Kind tokens are the real ORIGIN_* CLI values (fe_b_prime cc log,
    #     fe_pi_log pi log, fe_b plain text).
    if kind in ("auto", "", None) and Path(source).suffix.lower() == ".jsonl":
        raise DriverError(
            f"jsonl source under --kind=auto: {source} looks like a session log; "
            "refusing to ingest it implicitly as plain text. Pass "
            "--kind=fe_b_prime (cc log), --kind=fe_pi_log (pi log), or an explicit "
            "--kind=fe_b to ingest this jsonl as a plain-text data file."
        )

    # 2) config_resolver.resolve_all + declare_all.
    wiki_config = config_resolver.load_config(mk.schema_path)
    prompt_values: dict[str, str] = {}
    if write_mode:
        prompt_values["write_mode"] = write_mode
    if apply_fanout_k:
        prompt_values["apply_fanout_k"] = apply_fanout_k
    resolutions = config_resolver.resolve_all(prompt_values, wiki_config)
    declaration_block = config_resolver.declare_all(resolutions)
    declaration = declaration_block.splitlines() if declaration_block else []
    # E1/E4 (D-2/F4): a short, code-side hash of the resolved-value declaration
    # block. The Path B orchestrator echoes sid 1's declaration in full, then for
    # later sids emits one line iff this hash matches sid 1's (an equality check
    # only — the LLM never re-derives the declaration, avoiding a fail-open text
    # compare). content_hash is the toolkit's canonical sha-256; truncated to the
    # same 12-hex short form the log title already uses (fe_hash[:12]).
    declaration_hash = content_hash.content_hash(declaration_block)[:12]
    # The resolved-value declaration is announced before any write op (D5).
    print(declaration_block, file=sys.stderr)

    # 3) validate the consistency invariant BEFORE locking (D-c). A violation
    #    raises ConfigInconsistency before any side effect (no checkpoint, no
    #    lock, no FE) so begin aborts cleanly with the tree untouched.
    config_resolver.check_consistency(resolutions)

    origin = _resolve_kind(kind)

    # 3a) `--cutoff` is meaningful only where there is a TURN LIST to cut, i.e.
    #     the projection origins. FE-B ingests a document, which has no turns at
    #     all, so a cutoff there would be silently ignored — refuse instead
    #     (misuse-resistant, consistent with this verb's other fail-closed
    #     guards). Raised before acquire_lock, so nothing is locked or written.
    if cutoff != _CUTOFF_NONE and origin == ORIGIN_FE_B:
        raise DriverUsageError(
            f"--cutoff={cutoff} is not applicable to --kind={kind} (origin "
            f"{origin!r}): a cutoff cuts a projected TURN LIST, and FE-B "
            f"ingests a document. Drop the flag, or use a projection kind "
            f"(fe_b_prime / fe_pi_log).")

    # 3a-1) `--exchanges` likewise cuts a TURN LIST: a document has no exchanges.
    #     Same fail-closed answer, raised before acquire_lock.
    if exchange_count is not None and origin == ORIGIN_FE_B:
        raise DriverUsageError(
            f"--exchanges is not applicable to --kind={kind} (origin "
            f"{origin!r}): an exchange window cuts a projected TURN LIST, and "
            f"FE-B ingests a document. Drop the flag, or use a projection kind "
            f"(fe_b_prime / fe_pi_log).")

    # 3a-1b) `--refile` re-presents ledger-held TURNS, so like the two flags
    #     above it needs a projection origin. Same fail-closed answer, raised
    #     before acquire_lock.
    if refile and origin == ORIGIN_FE_B:
        raise DriverUsageError(
            f"--refile is not applicable to --kind={kind} (origin "
            f"{origin!r}): a refile re-presents turns the ledger already "
            f"holds, and FE-B ingests a document. Drop the flag, or use a "
            f"projection kind (fe_b_prime / fe_pi_log).")

    # 3a-2) `--external` is meaningful only where there IS an external source to
    #     locate, i.e. FE-B (a 3rd-party document). The projection origins build
    #     their raw from a local session transcript, and their FEs
    #     (`frontends.fe_b_prime` / `frontends.fe_pi_log`) take `(wiki_root,
    #     markdown)` only — so a locator passed here used to be dropped in
    #     SILENCE at the `_FE_BY_ORIGIN` dispatch, one hop before the FE. Refuse
    #     instead, symmetric with the `--cutoff` guard directly above: same
    #     "this flag does nothing for this origin" shape, same fail-closed
    #     answer. Raised before acquire_lock, so nothing is locked or written.
    if external and origin != ORIGIN_FE_B:
        raise DriverUsageError(
            f"--external is not applicable to --kind={kind} (origin "
            f"{origin!r}): an external locator names a 3rd-party source, and a "
            f"projection origin builds its raw from a session transcript that "
            f"has none. Drop the flag, or ingest the document with "
            f"--kind=fe_b.")

    # 3a-3) D12 forbids absolute local paths anywhere in the wiki (they are
    #     secrets, and the source-ref log persists this value). A URL locator is
    #     the intended input; a drive-letter / leading-slash / `file://` value is
    #     not. Checked HERE (pre-lock, as a usage error) so the same rejection
    #     never has to surface mid-transaction as a `SourceRefRejected` traceback
    #     out of `source_ref_log.SourceRefEntry`.
    if external and source_ref_log.is_local_abs_path(external):
        raise DriverUsageError(
            f"--external must be an external locator (url/permalink), not a "
            f"local absolute path: {external!r}. Absolute paths are never "
            f"recorded in a wiki (D12).")

    # 3b) read the source as pure input (no side effect). FE-B reads text+ext;
    #     FE-B' extracts the jsonl transcript to markdown. A non-UTF-8 (binary)
    #     source is a clean per-file DriverError (R6) — so a glob loop counts it
    #     as a failure and continues (G-f) instead of dying with a traceback.
    if origin == ORIGIN_FE_B:
        try:
            fe_b_content = Path(source).read_text(encoding="utf-8")
        except UnicodeDecodeError as exc:
            raise DriverOpError(
                f"source is not UTF-8 text (binary?): {source}") from exc
        except (FileNotFoundError, IsADirectoryError, PermissionError) as exc:
            # DEC-b: a missing / directory / unreadable source is an OPERATIONAL
            # error (exit 3, clean stderr) — not an uncaught traceback. Same
            # per-file DriverError shape as the UnicodeDecodeError above so a
            # glob loop counts it as a failure and continues (G-f).
            raise DriverOpError(
                f"source not readable (missing/dir/permission): {source}") from exc
        fe_b_ext = Path(source).suffix.lstrip(".") or "txt"
    else:  # FE-B' / fe_pi_log (projection origins; table-dispatched, design B)
        # Normalize the source to a session id. Path A surface: `source` is a
        # session jsonl path whose filename stem IS the sid for cc (empirically
        # `<sid>.jsonl`, 100%). Path B's session-plan sid (T6) reuses this branch
        # by passing the sid as the source (its stem is the sid too, so the same
        # derivation holds). F-14: for `--kind=fe_pi_log` `source` MUST be a bare
        # sid (never a path) — pi session filenames are `<ts>_<sid>.jsonl`, so
        # `Path(source).stem` on a pi filename would extract the wrong value
        # (`<ts>_<sid>`, not `<sid>`); this is NOT satisfied by the cc-filename
        # convention this line was originally written for. Here (pre-lock) the
        # projector only EXTRACTS that sid (+ agent/fork children, per-origin)
        # out of its backing store and strips boilerplate — the dedup + turn-
        # ledger diff (T4) + markdown render run IN-LOCK below (#19).
        sid = Path(source).stem
        projector = _PROJECTOR_BY_ORIGIN[origin]
        if turns is not None:
            # Path B scan-collapse (R1/F-H1): the turns were already extracted by
            # the read-only `project-batch` verb in ONE scan before the loop;
            # `--turns` is the path to this sid's turn-JSON. begin does NOT
            # re-scan — it only runs the cheap per-sid half (dedup + ledger diff +
            # markdown) so the ledger read-after-write (F3) stays sequential.
            turns_path = Path(turns)
            try:
                extracted = json.loads(turns_path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError) as exc:
                raise DriverUsageError(
                    f"--turns file unreadable or not JSON: {turns}") from exc
            # Guard the sid<->turns pairing: the turn-JSON's sid must match the
            # source's sid (a mismatched pairing would silently mis-attribute a
            # session's turns). The batch file records its sid under "sid"; each
            # turn's provenance also carries the owning sid on the first entry.
            if not isinstance(extracted, dict):
                raise DriverUsageError(
                    "--turns JSON must be the {sid, origin, turns:[...]} object "
                    "project-batch writes")
            turns_sid = extracted.get("sid")
            turns_origin = extracted.get("origin")
            turn_list = extracted.get("turns")
            if turns_sid is not None and turns_sid != sid:
                raise DriverUsageError(
                    f"--turns sid mismatch: file is for {turns_sid!r} but source "
                    f"resolves to {sid!r}")
            # F-1: cross-origin --turns must fail closed. A flag drop/mixup
            # between session-plan -> project-batch -> begin would otherwise let
            # a cc-extracted turn dict (key `projected_text`) reach the pi
            # projector's `project_from_turns` (which reads `turn["text"]`),
            # silently skipping every turn as textless -> an empty "successful"
            # ingest. A file with no "origin" names no origin, so it is refused
            # the same way.
            if turns_origin is None:
                raise DriverUsageError(
                    "--turns JSON has no \"origin\"; re-extract it with "
                    "project-batch (fail-closed, F-1)")
            if turns_origin != origin:
                raise DriverUsageError(
                    f"--turns origin mismatch: file is for "
                    f"{turns_origin!r} but --kind resolves to "
                    f"{origin!r} (fail-closed, F-1)")
            if not isinstance(turn_list, list):
                raise DriverUsageError(
                    "--turns JSON must be the {sid, origin, turns:[...]} object "
                    "project-batch writes")
            # D14: the caller-supplied list must be a SUBSET of what the
            # projector emitted — every surviving entry hashes to its own
            # role+text, so the narrowing channel can only DROP.
            _verify_turn_hashes(
                turn_list, check_speaker=origin == ORIGIN_FE_B_PRIME)
        else:
            # Path A: run ONLY the extract half here (read-only: DuckDB / session
            # walk; NO wiki state — `ledger` is used solely for compute_hash).
            # The ledger DIFF moves INSIDE the lock below (#19): reading
            # read_seen_hashes before acquire_lock was a TOCTOU — a concurrent
            # ingest could finish() between our diff and our lock, leaving this
            # begin to re-file turns the other ingest now owns (duplicate pages
            # + last-wins first_sid corruption in the ledger).
            # DEC-b: keep the projection-origin source contract symmetric with
            # FE-B — a missing / inaccessible backing store (source absent) is an
            # OPERATIONAL error (exit 3, clean stderr), never an uncaught
            # traceback. (ProjectionError already lands rc3 via _PROJECTION_ERRORS
            # in main(); this only covers raw read OSErrors.)
            try:
                turn_list = projector.extract_owned(sid, ledger=ledger)
            except (FileNotFoundError, IsADirectoryError, PermissionError) as exc:
                raise DriverOpError(
                    f"projection source unavailable (missing backing store?): "
                    f"{source}") from exc

        # 3c) D13 cutoff — applied to BOTH channels (Path A's fresh extract and
        #     Path B / narrowed `--turns`), after the list is assembled and
        #     before the lock, so the in-lock half sees the final turn set.
        _pre_cutoff_count = len(turn_list)
        turn_list = _apply_cutoff(turn_list, cutoff)
        # F-5: how many trailing turns the cutoff removed, surfaced on stdout so
        # "why is that turn not in the page?" is answerable without re-running
        # the projector by hand. 0 whenever cutoff is `none`.
        cutoff_dropped = _pre_cutoff_count - len(turn_list)

        # 3d) `--exchanges` window — after the cutoff (so the running session's own
        #     invocation turn is already gone), before the lock and the in-lock
        #     ledger diff (a conversation position, not a count of unowned
        #     turns). Both channels, like the cutoff.
        _pre_window_count = len(turn_list)
        if exchange_count is not None:
            turn_list = _apply_exchange_window(turn_list, exchange_count)
        exchanges_dropped = _pre_window_count - len(turn_list)

    # 4) acquire_lock THEN checkpoint (lock-first). Only the lock holder ever
    #    creates/touches the fixed-path journal dir, so a second ingest that fails
    #    to lock never races on it (F1 fix; the old checkpoint-before-lock order
    #    existed only for the now-removed git stash). LockHeld propagates before
    #    any journal is created — nothing to clean up.
    handle = transaction.acquire_lock(root)
    try:
        cp = transaction.checkpoint(root)
    except Exception:
        transaction.release_lock(handle)
        raise

    try:
        # 4b) projection cheap half IN-LOCK (#19): within-sid exact dedup ->
        #     ledger diff -> markdown. The seen-set read (`read_seen_hashes`
        #     inside project_from_turns) now happens strictly AFTER acquire_lock,
        #     so begin's diff can no longer race a concurrent ingest's finish
        #     (its ledger append is ordered before our read by the lock). Path A
        #     and Path B share this single in-lock code path; a failure here is
        #     cleaned up by the except below (rollback + release + sidecar).
        #     `--refile` passes the current sid so the projector ignores only
        #     the ledger rows this session owns; without it the call is exactly
        #     the pre-refile one.
        if origin != ORIGIN_FE_B:
            if refile:
                proj = projector.project_from_turns(
                    root, sid, turn_list, ledger=ledger, refile_sid=sid)
            else:
                proj = projector.project_from_turns(root, sid, turn_list,
                                                    ledger=ledger)

        # 5) run the matching front-end (the source was already read in 3b; the
        #    front-end assembly is pure: redaction/secret-scan + content-hash
        #    dedup, no source read). frontends.py owns redact-before-hash (D16/D18).
        if origin == ORIGIN_FE_B:
            fe = frontends.fe_b(root, fe_b_content, fe_b_ext,
                                external_locator=external)
        else:  # projection origins: table-dispatched FE over the projected
               # novel-turn markdown (fe_b_prime for cc, fe_pi_log for pi).
            fe = _FE_BY_ORIGIN[origin](root, proj.markdown)

        # D-4: a refile of an unchanged session projects the raw that already
        # exists. That is not a dedup no-op — the caller asked for Stage1 to see
        # the turns again — so the transaction stays open on the existing raw.
        # `live` is what the sidecar, the catalog and the Stage1 dir key on;
        # a dedup no-op (`fe.exists` without refile) stays the auto-closing exit,
        # and so does a refile that shows no turn again (every held turn belongs
        # to another session), which would otherwise run Stage1 on an empty raw.
        reused_raw = bool(refile) and fe.exists and proj.refiled > 0
        live = (not fe.exists) or reused_raw

        # doc_type: the projection-origin floor fixes transcript; FE-B takes the
        # prompt value or the FE-provided frontmatter doc_type if any.
        resolved_doc_type = (
            fe.frontmatter.get("doc_type")
            or doc_type
            or ("transcript" if origin in _PROJECTOR_BY_ORIGIN else "")
        )

        max_count = int(resolutions["max_count"].value)
        max_bytes = int(resolutions["max_bytes"].value)
        k = int(resolutions["apply_fanout_k"].value)

        # 6) write the raw artifact (FE does not write). On dedup no-op the raw
        #    already exists, so skip the write AND the sidecar; begin auto-closes
        #    the transaction itself below (C1) — the caller no longer runs
        #    finish(fail) to reclaim the lock. Journal the create BEFORE writing so
        #    a failed finish/abort removes the orphan raw (required for D18 dedup
        #    correctness).
        if not fe.exists:
            # Journal the raw AND the source-ref log together: the log line
            # describes this raw, so the two must roll back as one (a line
            # outliving its raw would claim an artifact that is not there).
            transaction.journal_before_write(
                root, [fe.rel_path, source_ref_log.SOURCE_REF_LOG_NAME])
            raw_path = root / Path(fe.rel_path)
            raw_path.parent.mkdir(parents=True, exist_ok=True)
            raw_path.write_text(fe.body, encoding="utf-8")
            # 6b) D12: record WHERE this raw came from. The FE assembles the
            #     source_ref fields but writes nothing (frontends.py), and the
            #     raw's own bytes stay untouched so the content-hash (D18) and
            #     `sha256(file) == filename` are unaffected — see
            #     source_ref_log's docstring for why the metadata cannot live in
            #     the artifact itself. Engine-written like index/log/the turn
            #     ledger, never through the Stage2 allowlist.
            source_ref_log.append_entries(root, [source_ref_log.SourceRefEntry(
                raw_rel_path=fe.rel_path,
                content_hash=fe.hash,
                provenance=str(fe.frontmatter.get("provenance", "")),
                derived_origin=str(fe.frontmatter.get("derived_origin", "")),
                doc_type=resolved_doc_type,
                external_locator=external or "",
                recorded_at=source_ref_log.today(),
            )])

        # 7) write the sidecar (on-disk transaction state) ONLY when a raw was
        #    actually written (skip on dedup no-op — C1: begin auto-closes the txn
        #    below, so there is no transaction to hand to a finish and thus no
        #    sidecar to persist). `lock_token` records the ownership token so
        #    finish/abort can refuse a foreign txn (DEC-R1=D).
        #    `pending_ledger_entries` carries the novel turn-content-hash entries
        #    (S8-b / T4) from begin to finish on-disk (ZERO LLM-threaded state);
        #    finish(success) journals + appends them to the turn ledger. The
        #    projector's in-lock cheap half (project_from_turns, 4b above)
        #    populates this at projection time (it diffs each projected turn's
        #    hash against ledger.read_seen_hashes and emits the novel
        #    LedgerEntry list); the FE-B path has no projection, so it emits none.
        if live:
            _write_sidecar(root, {
                "journal_dir": cp.journal_dir,
                "origin": origin,
                "doc_type": resolved_doc_type,
                "max_count": max_count,
                "max_bytes": max_bytes,
                "apply_fanout_k": k,
                "fe_hash": fe.hash,
                "pid": handle_pid(handle),
                "lock_token": handle.token,
                "started_at": datetime.now().astimezone().isoformat(
                    timespec="seconds"),
                "source": source,
                # Projection origins (fe_b_prime, fe_pi_log) carry the projector's
                # novel turn-content-hash entries; FE-B has no projection so it
                # emits none.
                "pending_ledger_entries": (
                    proj.novel_entries if origin in _PROJECTOR_BY_ORIGIN else []
                ),
                **({"refile": True} if refile else {}),
            })

        # 7a) The catalog text: the existing pages of the layer this origin
        #     writes (the same `_PROJECTOR_BY_ORIGIN` membership that decides the
        #     WriteSession "derived" tier, D20, and `plan_fanout`'s tier check).
        #     Read HERE, inside the lock, so a concurrent ingest cannot add a page
        #     between this listing and the transaction; a read failure takes the
        #     rollback below. Only a live transaction needs it (no stage runs on a
        #     dedup no-op). The file is written at 7d, once its directory exists.
        catalog_text = None
        if live:
            catalog_tier = "derived" if origin in _PROJECTOR_BY_ORIGIN else "source"
            catalog_text = catalog.render(
                catalog.entries(root, catalog_tier), catalog_tier, root)
    except Exception:
        # Any failure after locking: replay the journal (removes the just-written
        # raw, if any) and release the lock so begin does not strand the wiki. The
        # sidecar (if written) is removed too.
        transaction.rollback(root)
        transaction.release_lock(handle)
        _delete_sidecar(root)
        raise

    # 7b) C1 dedup no-op auto-close: on `fe.exists` begin wrote no raw, no
    #     sidecar, and appended no ledger entries — there is no transaction to
    #     hand back, so close it here with finish(fail)'s exact terminal effect:
    #     transaction.rollback (a no-op journal replay — dedup journaled nothing)
    #     THEN transaction.release_lock. This removes the LLM dependency where a
    #     missed `finish fail` stranded the lock (LockHeld / F2). A non-dedup
    #     begin still hands a held lock + sidecar to the caller's finish.
    if not live:
        transaction.rollback(root)
        transaction.release_lock(handle)

    # 7c) Per-run Stage1 blob dir (`_STAGE1_DIR_PREFIX`) — created ONLY when this
    #     begin hands back a live transaction AND no `--out_dir` was supplied.
    #     Both conditions are load-bearing:
    #       - `not out_dir`: Path B already gets run-uniqueness from
    #         project-batch's own mkdtemp, and its blob must stay inside that dir
    #         so `project-batch-cleanup` still sweeps it. Creating a second dir
    #         there would leak one per sid.
    #       - `not fe.exists`: a dedup no-op dispatches no stages (the SKILLs stop
    #         at the `dedup_noop` branch), so a dir made here would be an empty
    #         leak on every no-op run. Creating it only on the branch that uses it
    #         means the deterministic paths leave ZERO residue by construction —
    #         no compensating cleanup on the auto-close or failure branch. Note
    #         the placement: AFTER the try/except above, so a begin that raises
    #         has not created one either.
    #     A crash between here and the closing verb is the only way to strand one;
    #     `_prune_stale_batch_dirs` (called just below, and by project-batch)
    #     collects those after 24h.
    stage1_dir: "Path | None" = None
    if not out_dir and live:
        _prune_stale_batch_dirs()
        stage1_dir = Path(tempfile.mkdtemp(prefix=_STAGE1_DIR_PREFIX))

    # 7d) Where the Stage1 blob and the catalog go: one directory for both (the
    #     DIRECTORY carries run-uniqueness, see the stage1_blob_path note below).
    #     The catalog file is written only for a live transaction. A failure here
    #     leaves the lock held and a sidecar behind, so close the transaction the
    #     way the except above does and remove the temp dir this begin made (a
    #     begin that raises leaves no residue, see 7c). The text goes out as
    #     bytes so a Windows write keeps its LF line ends.
    blob_dir = (Path(out_dir) if out_dir
                else (stage1_dir if stage1_dir is not None
                      else Path(tempfile.gettempdir())))
    catalog_file = blob_dir / f"catalog-{Path(source).stem}.md"
    if catalog_text is not None:
        try:
            catalog_file.parent.mkdir(parents=True, exist_ok=True)
            catalog_file.write_bytes(catalog_text.encode("utf-8"))
        except Exception:
            if stage1_dir is not None:
                shutil.rmtree(stage1_dir, ignore_errors=True)
            transaction.rollback(root)
            transaction.release_lock(handle)
            _delete_sidecar(root)
            raise

    # 8) print the JSON contract (plan §3).
    out = {
        "declaration": declaration,
        # E1 (D-1): the raw artifact's wiki-relative path REPLACES the inline
        # `redacted_body`. The raw was already journaled+written above (or already
        # exists on a dedup no-op — `fe.rel_path` is always resolvable either way),
        # so a downstream stage Reads `<WIKI_ROOT>/<raw_rel_path>` instead of the
        # begin stdout carrying the whole body (keeps stdout at a few hundred bytes,
        # so the harness never truncates it). Old `redacted_body` contract dropped.
        "raw_rel_path": fe.rel_path,
        # E1/E4: short declaration hash for the sid-to-sid "declaration unchanged"
        # equality check (see the declaration_hash computation above).
        "declaration_hash": declaration_hash,
        # E1 follow-up (#1 stage1-blob path): the ABSOLUTE path where the
        # orchestrator MUST Write the Stage1 proposed-edits blob, then pass verbatim
        # to plan-fanout + each Stage2 worker. Code authors it so the LLM never
        # reconstructs a temp path across turns — on Windows a reconstructed
        # `AppData\Local\Temp\...` was resolved against the CWD (not %LOCALAPPDATA%),
        # so the blob Read failed once per sid and drove an improvised recovery turn
        # (the very cost E1/E2 remove). `Path(source).stem` keys the FILENAME per sid
        # / per source file exactly as the two SKILLs named it.
        #
        # The DIRECTORY is what carries run-uniqueness (see `_STAGE1_DIR_PREFIX` for
        # the collision this closes):
        #   - `--out_dir` given (Path B): project-batch's own per-batch mkdtemp, so
        #     the blob rides `project-batch-cleanup`. Already run-unique.
        #   - otherwise (Path A): this run's `stage1_dir` (7c).
        #   - dedup no-op with no out_dir: no dir was created because no stage will
        #     run; the system temp fallback keeps the field a well-formed absolute
        #     path that the caller is instructed never to use.
        # `plan-fanout` derives each manifest path from THIS path's parent, so the
        # manifests inherit the same uniqueness with no separate keying.
        "stage1_blob_path": str(
            blob_dir / f"stage1-{Path(source).stem}.json"
        ),
        # The absolute path of the existing-page list Stage1 Reads (written at
        # 7d, beside the blob; not written on a dedup no-op, which still names it
        # so the key is on every begin's stdout).
        "catalog_path": str(catalog_file),
        "origin": origin,
        "doc_type": resolved_doc_type,
        "max_count": max_count,
        "max_bytes": max_bytes,
        "apply_fanout_k": k,
        # The transaction's ownership token: every verb that works on this open
        # transaction (plan-fanout, ingest-apply, apply-finish, finish) must be
        # given it as `--txn`. None when begin auto-closed (no transaction).
        "txn": handle.token if live else None,
        "dedup_noop": not live,
        # C1: begin auto-closed the txn on a dedup no-op (rollback + release_lock
        # above), so the caller must NOT run finish — true iff dedup_noop.
        "auto_closed": not live,
        "redaction_flags": [asdict(f) for f in fe.redaction_flags[:20]],
        "flags_total": len(fe.redaction_flags),
        # FE-B' per-run ledger-skipped TURN count (F6): how many projected turns
        # were dropped because a prior ingest already owns them (turn-content-hash
        # ledger diff). Surfaced so the Path B loop (wiki-ingest-sessions.md) can sum
        # it across sids and report it — an incremental re-run must not look like a
        # silent no-op (RS-d). Gated to the projection origins exactly like
        # pending_ledger_entries; FE-B has no projection so it is 0.
        "ledger_skipped": (
            proj.ledger_skipped if origin in _PROJECTOR_BY_ORIGIN else 0
        ),
        # D13 cutoff drop count (F-5): trailing turns removed by `--cutoff`
        # BEFORE dedup/ledger ran, so it is a separate signal from
        # `ledger_skipped` (already-owned) — a `/wiki-file` run reports both.
        # 0 for FE-B (no turn list) and whenever cutoff is `none`.
        "cutoff_dropped": (
            cutoff_dropped if origin in _PROJECTOR_BY_ORIGIN else 0
        ),
        # `--exchanges` window drop count: turns before the N-th exchange start
        # from the end, removed before dedup/ledger ran. Separate from both
        # `cutoff_dropped` and `ledger_skipped`; 0 without the flag and for FE-B.
        "exchanges_dropped": (
            exchanges_dropped if origin in _PROJECTOR_BY_ORIGIN else 0
        ),
        # `--refile`: turns of this session that the ledger already held and the
        # projection showed again (0 without the flag and for FE-B), and whether
        # the open transaction reuses a raw that already existed.
        "refiled": (
            proj.refiled if origin in _PROJECTOR_BY_ORIGIN else 0
        ),
        "reused_raw": reused_raw,
    }
    return out


def handle_pid(handle: transaction.LockHandle) -> "int | None":
    """Read the pid the lock file recorded (acquire_lock writes {pid, token})."""
    try:
        data = json.loads(handle.path.read_text(encoding="utf-8"))
        return int(data["pid"])
    except (OSError, ValueError, KeyError, TypeError, json.JSONDecodeError):
        return None


# --------------------------------------------------------------------------- #
# verb: plan-fanout
# --------------------------------------------------------------------------- #
def _parse_proposal(stage1_proposal: str):
    p = Path(stage1_proposal)
    if not p.is_file():
        raise DriverUsageError(
            f"stage1 proposal file not found: {stage1_proposal}")
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise DriverUsageError(f"stage1 proposal file is not JSON: {exc}") from exc


def _load_touched(stage1_proposal: str) -> list[str]:
    """The Stage1 touched-page set from the proposal file's `{"touched": [...]}`."""
    data = _parse_proposal(stage1_proposal)
    if not isinstance(data, dict):
        raise DriverUsageError("stage1 proposal JSON must be an object {touched: [...]}")
    touched = data.get("touched", [])
    if not all(isinstance(t, str) for t in touched):
        raise DriverUsageError("touched entries must be rel_path strings")
    return list(touched)


def _edit_labels(stage1_proposal: str) -> dict:
    """rel_path -> (title, summary) from the blob's `edits[]` (empty when absent).

    Only labels the preview; `touched` alone decides what can be written. The
    first element for a rel_path wins; a missing or non-string value is "".
    """
    data = _parse_proposal(stage1_proposal)
    labels: dict = {}
    edits = data.get("edits") if isinstance(data, dict) else None
    if not isinstance(edits, list):
        return labels
    for edit in edits:
        if not isinstance(edit, dict) or not isinstance(edit.get("rel_path"), str):
            continue
        title, summary = edit.get("title"), edit.get("summary")
        labels.setdefault(edit["rel_path"].replace("\\", "/"), (
            title if isinstance(title, str) else "",
            summary if isinstance(summary, str) else ""))
    return labels


def plan_fanout(wiki_root: str, stage1_proposal: str, *, txn: str) -> dict:
    """touched <= k -> one cluster; touched > k -> ceil(touched/k) clusters,

    each cluster <= k (plan §3 / F6 cluster split = code, D23). Total touched is
    first gated against max_count (F2 ingest-grain budget) -> human gate.
    `txn` is the token `begin` returned; a different one is refused."""
    require_txn(txn, "plan-fanout")
    root = Path(wiki_root)
    with active_verb(root):
        return _plan_fanout_owned(root, stage1_proposal, txn)


def _plan_fanout_owned(root: Path, stage1_proposal: str, txn: str) -> dict:
    state = check_ownership(root, _read_sidecar(root), txn, "plan-fanout")
    k = int(state["apply_fanout_k"])
    if k <= 0:
        raise DriverUsageError(f"apply_fanout_k must be positive, got {k}")
    touched = _load_touched(stage1_proposal)
    # #2 follow-up (tier enforcement in code, F2 principle): the derived-tier
    # prefix is a DETERMINISTIC function of the origin — projection origins
    # (fe_b_prime / fe_pi_log, the `_PROJECTOR_BY_ORIGIN` membership that also
    # decides the WriteSession "derived" tier, D20) may only write under
    # `wiki/derived/`. `_load_touched` takes the Stage1-proposed rel_paths verbatim,
    # so a proposal that omits the `wiki/derived/` prefix produced `planned_clusters`
    # the Stage2 workers (correctly told the derived tier) could never match —
    # surfacing only as a late `apply-finish` cluster_pageset REJECT. Enforce the
    # tier HERE, fail-closed, before persisting planned_clusters or any write, so the
    # error is early + precise rather than a confusing downstream mismatch. Do NOT
    # silently auto-prefix: rewriting paths next to the D20 gate risks mis-filing.
    origin = state.get("origin")
    if origin in _PROJECTOR_BY_ORIGIN:
        mis = [t for t in touched
               if not t.replace("\\", "/").startswith("wiki/derived/")]
        if mis:
            raise DriverUsageError(
                f"tier mismatch: origin {origin!r} writes the derived tier, so "
                f"every Stage1 touched page must be under 'wiki/derived/'; "
                f"got: {mis}")
    n = len(touched)
    # F2: max_count is the per-apply-worker WriteSession budget (write_tool.py);
    # fanout would otherwise multiply it (ceil(n/k) workers x max_count each), so
    # the D19 "budget overflow -> human gate" never fires at the INGEST grain.
    # Gate the whole touched set here — the one place the total n is known before
    # any Stage2 write — so a runaway Stage1 proposal is escalated, not silently
    # fanned out. (k <= max_count holds by check_consistency, so a legal single
    # cluster never trips this.)
    max_count = int(state["max_count"])
    if n > max_count:
        raise DriverError(
            f"budget overflow: touched pages ({n}) > max_count ({max_count}); "
            f"escalate to the human gate")
    if n <= k:
        clusters = [touched] if touched else []
    else:
        num = math.ceil(n / k)
        clusters = [touched[i * k:(i + 1) * k] for i in range(num)]
    # B-6 (F-2): one code-authored ABSOLUTE manifest path per cluster ordinal, so
    # the orchestrator/worker never reconstructs a temp path across turns (same
    # defect class + rationale as #1 stage1_blob_path above). Directory: the
    # proposal file's own dir (Path A this run's `llmwiki-stage1-*` dir / Path B
    # $OUT_DIR, so the manifest rides the project-batch-cleanup sweep on Path B).
    # Filename keys the txn's fe_hash[:12] (already in the sidecar `state`) + the
    # 0-based ordinal (== cluster list INDEX == the ordinal `finish` checks).
    # NOTE the inheritance is what makes the manifests run-unique too: fe_hash is
    # a CONTENT hash, so two concurrent runs projecting identical content produce
    # the same `fe_hash12` — identical manifest FILENAMES. Only the per-run parent
    # dir separates them, so this must keep deriving from the blob's parent rather
    # than re-deriving a temp path of its own.
    manifest_dir = Path(stage1_proposal).parent
    fe_hash12 = str(state.get("fe_hash", ""))[:12]
    manifest_paths = [
        str(manifest_dir / f"manifest-{fe_hash12}-{i}.json")
        for i in range(len(clusters))
    ]
    # C2 (Option C): persist the planned cluster set so `finish` can prove every
    # cluster was dispatched. The 0-based ordinal is the list INDEX of each
    # cluster in `planned_clusters`; `ingest-apply` appends that ordinal to
    # `applied_clusters` per run, and finish checks the ordinal set is covered.
    # Read-modify-write the sidecar begin already wrote (do NOT clobber its
    # transaction keys — journal_dir, lock_token, pending_ledger_entries, ...).
    state["planned_clusters"] = clusters
    _write_sidecar(root, state)
    # Preview of what can be written (the plan's `touched`, in plan order): whether
    # each page exists is read from the file system here, never from Stage1's `op`
    # (unverified). Not persisted — it is output for the human who approves.
    labels = _edit_labels(stage1_proposal)
    preview = []
    for rel in touched:
        title, summary = labels.get(rel.replace("\\", "/"), ("", ""))
        preview.append({"rel_path": rel, "exists": (root / rel).exists(),
                        "title": title, "summary": summary})
    return {"clusters": clusters, "manifest_paths": manifest_paths,
            "preview": preview}


# --------------------------------------------------------------------------- #
# verb: finish
# --------------------------------------------------------------------------- #
def _log_header_for_origin(origin: str) -> tuple[str, str]:
    header_fn = _LOG_HEADER_BY_ORIGIN.get(origin)
    if header_fn is None:
        raise DriverOpError(f"unknown origin in sidecar: {origin!r}")
    return header_fn()


def finish(wiki_root: str, outcome: str, *, txn: str,
           title: "str | None" = None) -> dict:
    if outcome not in ("success", "fail"):
        raise DriverUsageError(f"outcome must be success|fail, got {outcome!r}")
    require_txn(txn, "finish")
    root = Path(wiki_root)
    with active_verb(root):
        return _finish_owned(root, outcome, txn, title)


def _finish_owned(root: Path, outcome: str, txn: str,
                  title: "str | None") -> dict:
    # reconstruct the lock handle from the sidecar (zero LLM-threaded
    # state — single transaction, D23 central join).
    # Ownership: the caller must hold the token `begin` returned for THIS
    # transaction (success and fail alike) — a call that merely finds a sidecar
    # and a lock on disk is not the owner and must not close or roll back the
    # transaction. Refusal touches nothing (lock/journal/sidecar stay).
    state = check_ownership(root, _read_sidecar(root), txn, "finish")
    handle = _lock_handle(root)

    try:
        if outcome == "success":
            # Any failure on the success path (missing join, regenerate, log
            # append, or commit) must roll back to the checkpoint before the
            # finally releases the lock + deletes the sidecar — otherwise a
            # partial index/log/raw + a stale lock/sidecar would strand with no
            # recovery handle. This makes finish honour its invariant: exactly one
            # of commit / rollback before release_lock (wiki-ingest-docs/SKILL.md §finish),
            # symmetric with begin's post-lock except.
            try:
                # join (D23 central), C2 (Option C) cluster-receipt check.
                # Every planned cluster (plan-fanout persisted, 0-based ordinal =
                # index in `planned_clusters`) MUST carry an ingest-apply
                # receipt in `applied_clusters`. A missing ordinal is a whole
                # cluster that was never dispatched -> rollback. A cluster is
                # never planned empty, so an apply that left a planned rel_path
                # out of `applied_written` (a partial or empty manifest) is a
                # dropped page -> rollback. No plan-fanout (dedup / no clusters)
                # -> planned empty -> no check.
                planned = state.get("planned_clusters") or []
                applied = set(state.get("applied_clusters") or [])
                missing_clusters = [i for i in range(len(planned))
                                    if i not in applied]
                if missing_clusters:
                    raise DriverOpError(
                        "cluster(s) never dispatched (no ingest-apply "
                        f"receipt): ordinals {missing_clusters} "
                        f"(planned {len(planned)}, applied {sorted(applied)})")
                written = {w.replace("\\", "/")
                           for w in state.get("applied_written") or []}
                omitted = {
                    i: [p for p in cluster
                        if p.replace("\\", "/") not in written]
                    for i, cluster in enumerate(planned)}
                omitted = {i: ps for i, ps in omitted.items() if ps}
                if omitted:
                    raise DriverOpError(
                        "ingest-apply omits planned rel_path(s) "
                        f"(none written for them): {omitted}")
                # central index/log regenerate + append (inside the single tx).
                # Journal index.md/log.md AND the turn ledger before the central
                # writers mutate them (raw + pages were already journaled by
                # begin / ingest-apply). The ledger is a DRIVER-written state file
                # exactly like index.md/log.md — same journal-before-write path,
                # so rollback restores its pre-append backup (F3: on fail the
                # novel entries are NOT appended). The Stage2 allowlist write tool
                # is never involved.
                pending = [ledger.LedgerEntry(**e)
                           for e in state.get("pending_ledger_entries", [])]
                journal_targets = ["index.md", "log.md"]
                if pending:
                    journal_targets.append(ledger.LEDGER_NAME)
                transaction.journal_before_write(root, journal_targets)
                wiki_index.regenerate(root)
                op, tag = _log_header_for_origin(state["origin"])
                default_title = (
                    f"{'refile' if state.get('refile') else 'ingest'} "
                    f"{state.get('fe_hash', '')[:12]}")
                wiki_log.append(root / "log.md", op, tag, title or default_title)
                # Append the novel turn-content-hash entries (S8-b) LAST, still
                # inside the same transaction, so a failure above reaches the
                # except -> rollback and the ledger append is never committed.
                ledger.append_entries(root, pending)
                transaction.commit(root, f"ingest: {title or state.get('fe_hash','')[:12]}")
                result = {"committed": True}
            except Exception:
                transaction.rollback(root)
                raise
        else:  # fail
            transaction.rollback(root)
            result = {"rolled_back": True}
    finally:
        # release_lock always; delete sidecar on every terminal path (R-a).
        transaction.release_lock(handle)
        _delete_sidecar(root)
    return result


# --------------------------------------------------------------------------- #
# verb: abort
# --------------------------------------------------------------------------- #
def _abort_facts(root: Path, state: dict) -> str:
    """The refusal text of `abort` without `--txn`: what the transaction is."""
    try:
        last = datetime.fromtimestamp(
            _sidecar_path(root).stat().st_mtime).astimezone().isoformat(
                timespec="seconds")
    except OSError:
        last = "unknown"
    return (
        "abort refused without --txn: an open transaction exists "
        f"(token={state.get('lock_token')}, origin={state.get('origin')}, "
        f"source={state.get('source', 'unknown')}, "
        f"started_at={state.get('started_at', 'unknown')}, "
        f"last_recorded_stage_at={last}). Nothing was changed. If its owner is "
        f"not running, roll it back with `abort <root> --txn={state.get('lock_token')}`; "
        "an ingest that is waiting between verbs or for an answer looks the "
        "same from outside and would be rolled back too")


def _claim_sidecar(root: Path) -> "tuple[Path | None, bool]":
    """Move the sidecar into the journal dir so no new verb can read it.

    Returns (claimed path or None when the sidecar was already gone, whether this
    call created the journal dir).
    """
    jr = root / transaction.JOURNAL_DIR
    created = not jr.is_dir()
    jr.mkdir(parents=True, exist_ok=True)
    claimed = jr / transaction.CLAIMED_SIDECAR
    try:
        os.replace(_sidecar_path(root), claimed)
    except FileNotFoundError:
        if created:
            _rmdir_quiet(jr)
        return None, False
    except PermissionError as exc:
        if created:
            _rmdir_quiet(jr)
        raise DriverError(
            f"abort refused: the sidecar is in use right now ({exc}); retry") from exc
    return claimed, created


def _rmdir_quiet(path: Path) -> None:
    try:
        path.rmdir()
    except OSError:
        pass


def _unclaim_sidecar(root: Path, claimed: Path, created_journal: bool) -> None:
    """Put a claimed sidecar back; a sidecar a verb wrote meanwhile wins."""
    if _sidecar_path(root).exists():
        try:
            claimed.unlink()
        except FileNotFoundError:
            pass
    else:
        os.replace(claimed, _sidecar_path(root))
    if created_journal:
        _rmdir_quiet(root / transaction.JOURNAL_DIR)


def abort(wiki_root: str, *, txn: "str | None" = None,
          not_running: "int | None" = None) -> dict:
    """Manual recovery (D-g): rollback + release_lock + delete sidecar.

    Sidecar-INDEPENDENT (F1): `begin` writes the sidecar LAST (after the lock, the
    journal dir and the raw artifact), so a hard crash in that window leaves a held
    lock + a journal (+ orphan raw) but NO sidecar. Keying recovery on the sidecar
    alone would strand that lock forever and leave the orphan raw to poison D18
    dedup. So abort recovers from ANY of {sidecar, journal dir, lock file}: it
    replays the journal (fixed path under the root — removes the orphan raw) and
    releases the lock regardless of whether the sidecar was ever written. Truly
    nothing present => no-op-with-message. Idempotent (rollback is a no-op replay).

    A transaction that HAS a sidecar is rolled back only when the operator names it
    with `txn` (the token `begin` returned); without `txn` the call changes nothing
    and prints the transaction's facts (rc 2). Whether the owning session will come
    back between verbs is not decidable here; naming the token is the operator's
    statement that it will not. What IS decidable is refused: while a live pid works
    on the transaction (an `active-<pid>` mark, or — with no sidecar — the pid in the
    lock) abort exits rc 2; `not_running` removes one named pid from that check.
    The sidecar is claimed (moved into the journal dir) BEFORE the live-pid check,
    so a verb that starts later finds no sidecar, and one that started earlier has
    already left its mark.
    """
    root = Path(wiki_root)
    state = _read_sidecar(root)
    journal_present = (root / transaction.JOURNAL_DIR).is_dir()
    lock_present = (root / transaction.LOCK_NAME).is_file()
    if state is None and not journal_present and not lock_present:
        return {"aborted": False, "message": "no .llmwiki.txn sidecar; nothing to abort"}
    mismatch = (
        "lock ownership mismatch; --txn is not the token of this transaction "
        "— not aborting")
    if state is not None:
        if not txn:
            raise DriverError(_abort_facts(root, state))
        if transaction.ownership_mismatch(root, state.get("lock_token"), txn):
            raise DriverError(mismatch)
        lock_token = state.get("lock_token")
    else:
        lock_token = transaction.read_lock_token(root)
        if txn and lock_token is not None and txn != lock_token:
            raise DriverError(mismatch)
    skip = frozenset({not_running}) if not_running is not None else frozenset()
    claimed, created_journal = (None, False)
    own_handle = None
    restore = False
    if state is not None:
        claimed, created_journal = _claim_sidecar(root)
        if claimed is None:
            return {"aborted": False, "message": (
                "the transaction was closed while abort ran; nothing to abort")}
        restore = True
    try:
        live = transaction.live_pids(
            root, include_lock_pid=state is None, skip=skip)
        if live:
            raise DriverError(
                f"abort refused: process(es) {live} are working on this "
                "transaction; wait for them, or if a pid is not running pass "
                "--not-running=<pid>")
        if state is not None and lock_present:
            if transaction.read_lock_token(root) != lock_token:
                _unlink_quiet(claimed)
                restore = False
                return {"aborted": False, "message": (
                    "the transaction was closed while abort ran; nothing to abort")}
        if not lock_present:
            own_handle = transaction.acquire_lock(root)
        restore = False
    finally:
        if restore:
            _unclaim_sidecar(root, claimed, created_journal)
    try:
        transaction.rollback(root)
    finally:
        if own_handle is not None:
            transaction.release_lock(own_handle)
        else:
            transaction.release_lock_if_token(root, lock_token)
        if claimed is not None:
            _unlink_quiet(claimed)
            try:
                current = _read_sidecar(root)
            except ValueError:
                current = None
            if (current is not None
                    and current.get("lock_token") == state.get("lock_token")):
                _delete_sidecar(root)
    return {"aborted": True, "recovered_without_sidecar": state is None}


def _unlink_quiet(path: Path) -> None:
    try:
        path.unlink()
    except FileNotFoundError:
        pass


# --------------------------------------------------------------------------- #
# verb: enumerate  (read-only glob expansion; plan §2 A-1, G-a/G-b/G-e/G-d)
# --------------------------------------------------------------------------- #
# Force-excluded wiki-internal paths (G-b): self-ingestion guard. These names are
# llm-wiki-specific (or `.git`), so they cannot collide with a user's own files:
# a candidate whose output path has one as a directory segment, or whose basename
# is one of the files, is dropped at ANY depth. The generic names (raw, wiki,
# SCHEMA.md, log.md, index.md) are matched only under a wiki root, below.
_EXCLUDED_DIRS = (".git", ".llmwiki.txn.d", ".llmwiki.toggle.d", ".llmwiki.offer.d", ".qmd")
_EXCLUDED_FILES = (
    ".llmwiki", ".llmwiki.lock", ".llmwiki.txn",
    ".cc-turn-ledger.jsonl",
    # The source-ref log is a driver state file exactly like the turn ledger
    # above — referenced by constant (not re-typed) so a rename cannot drift
    # this exclusion and let `enumerate` self-ingest it.
    source_ref_log.SOURCE_REF_LOG_NAME,
)

# Generic names that are wiki-internal only directly under a wiki root (`<root>` as
# given, or an ancestor directory holding a `.llmwiki` marker); elsewhere they are
# ordinary user folders and documents.
_ROOT_ONLY_DIRS = ("raw", "wiki")
_ROOT_ONLY_FILES = ("SCHEMA.md", "log.md", "index.md")

# Text-type default extension allowlist (G-e). A directory-only argument
# (e.g. `./docs/`) is sugar for `<dir>/**/*` restricted to these extensions;
# non-text (images etc.) is never picked. Fixed, documented allowlist.
_TEXT_EXTENSIONS = frozenset({
    ".md", ".markdown", ".txt", ".text", ".json", ".jsonl",
})


def _is_excluded_internal(out_posix: str) -> bool:
    """True if an output path carries an any-depth llm-wiki state name (G-b)."""
    parts = out_posix.split("/")
    # Drop anything under an excluded directory (.git/, .qmd/, ...) at any depth.
    if any(seg in _EXCLUDED_DIRS for seg in parts):
        return True
    # Drop excluded state files matched anywhere in the tree.
    if parts[-1] in _EXCLUDED_FILES:
        return True
    return False


def _is_wiki_root_internal(path: Path, wiki_root: Path, marker_cache: dict) -> bool:
    """True if `path` is a generic-named internal directly under a wiki root.

    Wiki roots are `wiki_root` as given plus every ancestor of the resolved
    candidate that holds a `.llmwiki` marker (D8), so a neighbouring or enclosing
    wiki is guarded the same way. Containment is judged on resolved paths.
    """
    resolved = path.resolve()
    roots = [wiki_root]
    for ancestor in resolved.parents:
        has_marker = marker_cache.get(ancestor)
        if has_marker is None:
            has_marker = (ancestor / marker.MARKER_NAME).exists()
            marker_cache[ancestor] = has_marker
        if has_marker:
            roots.append(ancestor)
    for root in roots:
        try:
            parts = resolved.relative_to(root).parts
        except ValueError:
            continue
        if len(parts) > 1 and parts[0] in _ROOT_ONLY_DIRS:
            return True
        if len(parts) == 1 and parts[0] in _ROOT_ONLY_FILES:
            return True
    return False


def _split_glob_anchor(pattern: str) -> tuple[str, str]:
    """Split `pattern` into (leading directories free of metacharacters, the rest).

    The leading part ends at the last separator before the first `*`, `?` or `[`;
    `.` and `..` segments stay in it. With no metacharacter the whole pattern is
    the leading part.
    """
    metas = [i for i in (pattern.find(c) for c in "*?[") if i >= 0]
    if not metas:
        return pattern, ""
    first_meta = min(metas)
    cut = max(pattern.rfind("/", 0, first_meta), pattern.rfind("\\", 0, first_meta)) + 1
    return pattern[:cut], pattern[cut:]


def enumerate_files(wiki_root: str, glob: str) -> dict:
    """Expand a glob in Python (G-a), drop internal paths (G-b), files only.

    - A relative `glob` resolves against the process CWD (the base a single-file
      `begin` reads from), NOT against `wiki_root`; an absolute `glob` is accepted.
      The metacharacter-free leading directories are resolved first (lexically,
      `..` allowed) and the rest is expanded beneath them with `pathlib.Path.glob`
      (NO shell expansion; OS-independent + deterministic via sorting).
    - A directory-only argument (trailing `/`, or an existing directory with no
      glob metacharacters) is sugar for `<dir>/**/*` restricted to the text-type
      extension allowlist (G-e).
    - An explicit glob with its own extension is honored as-is; the G-b internal
      exclusions still apply: llm-wiki state names at any depth, and the generic
      names (raw/, wiki/, SCHEMA.md, log.md, index.md) only directly under a wiki
      root (`wiki_root`, or an ancestor holding a `.llmwiki` marker).
    - `**` recursion works (G-d). Zero matches is an explicit error (G-d), and so
      is a pattern `pathlib` cannot expand; both are the bare DriverError (rc 2).

    Read-only: no lock, no checkpoint, no writes (the per-file transaction stays
    in begin->finish; TA2 wires the loop).

    Output: {files: [<path>...], excluded: <count>, pattern: <effective glob>,
    base: <CWD, POSIX>}. A relative pattern yields paths relative to the CWD, an
    absolute pattern yields absolute POSIX paths; either is accepted verbatim by
    `begin` run from the same CWD.
    """
    root = Path(wiki_root).resolve()
    cwd = Path.cwd()
    base_posix = cwd.as_posix()

    # Directory-only sugar (G-e): a trailing slash, or a metacharacter-free token
    # that resolves to an existing directory, becomes `<dir>/**/*` + allowlist.
    glob_meta = any(c in glob for c in "*?[")
    is_dir_only = glob.endswith(("/", "\\")) or (
        not glob_meta and Path(glob).is_dir()
    )
    if is_dir_only:
        dir_token = glob.rstrip("/\\")
        if dir_token:
            effective_pattern = f"{dir_token}/**/*"
        elif glob:
            effective_pattern = f"{glob[0]}**/*"
        else:
            effective_pattern = "**/*"
        restrict_to_text = True
    else:
        effective_pattern = glob
        restrict_to_text = False

    anchor_text, rest = _split_glob_anchor(effective_pattern)
    absolute = bool(anchor_text) and (
        os.path.isabs(anchor_text) or anchor_text[0] in "/\\"
    )
    if not anchor_text:
        anchor_dir = cwd
    elif absolute:
        anchor_dir = Path(anchor_text)
    else:
        anchor_dir = Path(os.path.normpath(os.path.join(cwd, anchor_text)))

    if not rest:
        matches = [anchor_dir] if anchor_dir.is_file() else []
    else:
        try:
            matches = sorted(anchor_dir.glob(rest))
        except (ValueError, NotImplementedError, OSError) as exc:
            raise DriverError(
                f"cannot expand glob {glob!r} (effective pattern "
                f"{effective_pattern!r}, base {base_posix}): {exc}"
            ) from exc

    files: list[str] = []
    excluded = 0
    marker_cache: dict = {}
    for path in matches:
        if not path.is_file():          # files only (drop directory entries)
            continue
        if absolute:
            out_posix = path.as_posix()
        else:
            out_posix = Path(os.path.relpath(path, cwd)).as_posix()
        if _is_excluded_internal(out_posix):
            excluded += 1
            continue
        if _is_wiki_root_internal(path, root, marker_cache):
            excluded += 1
            continue
        if restrict_to_text and path.suffix.lower() not in _TEXT_EXTENSIONS:
            excluded += 1
            continue
        files.append(out_posix)

    if not files:
        raise DriverError(
            f"glob matched zero files: {glob!r} "
            f"(effective pattern {effective_pattern!r}, base {base_posix}, "
            f"{excluded} excluded)"
        )

    return {
        "files": files, "excluded": excluded, "pattern": effective_pattern,
        "base": base_posix,
    }


# --------------------------------------------------------------------------- #
# verb: session-plan  (read-only Path B session-set resolver; T6 / F1-b / F2-B)
# --------------------------------------------------------------------------- #
# The taskflow state dir is a WORKSPACE concept (keyed off the process CWD),
# NOT under the wiki `<root>`: it lives at `<cwd>/_projects/_state/*.json`, the
# exact location wiki_root_resolver._session_state_project reads (each file is
# `<sid>.json` with a `{"project": ...}` body). We locate it the same way. The
# directory also holds non-session JSON (e.g. `kanban-port-*.json`), so the
# scans below keep to `wiki_root_resolver.is_session_state_file`.
_STATE_SUBPATH = ("_projects", "_state")

# The CC session-log roots (U3 ground truth) come from `cc_paths`, which owns the
# ONE `$CLAUDE_CONFIG_DIR`-aware resolution rule: the union
# `[$CLAUDE_CONFIG_DIR, ~/.claude]`, env universe first (first-wins = env
# priority), env value taken literally (no expanduser) exactly as CC takes it.
# No absolute path is baked in anywhere (repo secret rule).
#
# SYNC CONTRACT (all `~/.claude/projects`-shaped, all env-aware):
#   1. `cc_views.sql` keeps its single quoted anchor glob literal
#      `'~/.claude/projects/**/*.jsonl'` UNCHANGED — `cc_paths` rewrites that one
#      literal in the loader (`cc_paths.read_cc_views_sql`), so the file itself
#      stays valid stand-alone SQL. Its canonical copy is the CC-side
#      `skills/inspect-cc-log/scripts/views.sql` (ai-agent-toolkit).
#   2. this module's dir lookups below (`cc_paths.cc_projects_roots()`).
# Design: `_projects/pi-extensions-dev/project-notes/specs/agent-dir-env-support-design.md`.
_CC_PROJECTS_ROOTS_DOC = "$CLAUDE_CONFIG_DIR/projects or ~/.claude/projects"


def _cc_projects_roots() -> "list[Path]":
    """Seam over `cc_paths.cc_projects_roots` (tests monkeypatch this one name)."""
    return cc_paths.cc_projects_roots()

# The env var that exposes the RUNNING session's id to a runtime script.
# D5 fix (workspace-session-ingest.md): the OS process env var Claude Code
# actually sets for a `uv run --script` bin is `CLAUDE_CODE_SESSION_ID` (probe,
# 2026-07-10: `CLAUDE_SESSION_ID` UNSET / `CLAUDE_CODE_SESSION_ID` SET len=36).
# `${CLAUDE_SESSION_ID}` in skills/create-skill/advanced-mode.md's "String
# Substitutions" table is a DIFFERENT thing — a harness PROMPT-template
# substitution (replaced in the .md text before the model sees it), NOT an OS
# process env var; the two were previously conflated (the old comment cited
# that table as authority for the env var name, which it is not).
_CURRENT_SID_ENV = "CLAUDE_CODE_SESSION_ID"


def _state_dir(cwd: "Path | None" = None) -> Path:
    """The taskflow state dir `<cwd>/_projects/_state` (process CWD, not wiki root).

    Mirrors wiki_root_resolver._session_state_project's location rule so pj
    resolution agrees with the rest of the toolkit on where the workspace is.
    """
    base = cwd if cwd is not None else Path.cwd()
    return base.joinpath(*_STATE_SUBPATH)


def _sids_for_pj(project: str, cwd: "Path | None" = None) -> list[str]:
    """The sids whose state file's `project` field == <project>.

    Each `_projects/_state/<sid>.json` is `{"project": ..., ...}`; the filename
    STEM is the sid (verified: state file is written as `<session_id>.json` by
    taskflow session_init.py). Only session state files count
    (`wiki_root_resolver.is_session_state_file`), so non-session JSON carrying
    the same `project` never becomes a sid. A malformed / unreadable state file
    is skipped (never fatal — a foreign or half-written file must not sink the
    resolve).
    """
    state_dir = _state_dir(cwd)
    sids: list[str] = []
    try:
        candidates = sorted(p for p in state_dir.glob("*.json")
                            if p.is_file()
                            and wiki_root_resolver.is_session_state_file(p))
    except OSError:
        candidates = []
    for path in candidates:
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if isinstance(data, dict) and data.get("project") == project:
            sids.append(path.stem)
    return sids


def _sids_workspace(cwd: "Path | None" = None) -> list[str]:
    """D3: the union of every sid under `_projects/_state/*.json`, NO project filter.

    A `project`-filter-free variant of `_sids_for_pj` (same state-dir glob, same
    session-file rule, same malformed-file skip) used for the `workspace` scope
    (D2/D3/--workspace): a
    workspace whose sub-projects were launched from different directories is
    still fully covered, because this enumerates taskflow's harness-neutral
    `_state` records rather than reconstructing a CC project-dir slug per
    launch-dir (sidesteps the lossy `re.sub` slug reverse-mapping entirely).
    """
    state_dir = _state_dir(cwd)
    sids: list[str] = []
    try:
        candidates = sorted(p for p in state_dir.glob("*.json")
                            if p.is_file()
                            and wiki_root_resolver.is_session_state_file(p))
    except OSError:
        candidates = []
    for path in candidates:
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if isinstance(data, dict):
            sids.append(path.stem)
    return sids


def _active_project_for_sid(sid: "str | None", cwd: "Path | None" = None) -> "str | None":
    """D2: THIS session's taskflow-applied project (`_state/<sid>.json`.`project`).

    Reads ONLY the exact per-session state file taskflow's session_init.py
    writes — no mtime-latest fallback (that would silently resolve a DIFFERENT
    concurrent session's project, reintroducing the cross-talk D6/P1 closes).
    Returns None (never raises) when `sid` is falsy, the file is absent /
    unreadable / not a JSON object, or it has no non-empty `project` field — the
    caller (session_plan's no-args pj/prompt branch) treats None as "fail closed,
    ask for --pj".
    """
    if not sid:
        return None
    state_file = _state_dir(cwd) / f"{sid}.json"
    if not state_file.is_file():
        return None
    try:
        data = json.loads(state_file.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    if not isinstance(data, dict):
        return None
    project = data.get("project")
    if not isinstance(project, str) or not project.strip():
        return None
    return project.strip()


def _cc_project_dir_from_running_session(sid: "str | None" = None) -> "Path | None":
    """U3 PRIMARY: the CC project dir of the RUNNING session, as ground truth.

    Find `<cc-projects-root>/*/<current-sid>.jsonl` (current-sid = the `sid`
    argument if given, else $CLAUDE_CODE_SESSION_ID (D5) — F-13 arg-over-env: an explicit
    `sid` takes priority over the env var, but the DEFAULT no-arg call is
    byte-identical to before this parameter existed) and return its PARENT dir
    — the CC-internal-encoding of the dir name is irrelevant because we locate
    the dir by the session file that lives in it, never by reconstructing the
    slug. Returns None if no sid is resolved (arg absent + env unset) or no
    such jsonl exists (the caller then tries the fallback).

    Searches every root in `_cc_projects_roots()` in order and takes the FIRST
    hit, so a `$CLAUDE_CONFIG_DIR` universe wins over `~/.claude` when the same
    sid exists in both (e.g. a half-migrated corpus).
    """
    effective_sid = sid or os.environ.get(_CURRENT_SID_ENV)
    if not effective_sid:
        return None
    for root in _cc_projects_roots():
        if not root.is_dir():
            continue
        matches = sorted(root.rglob(f"{effective_sid}.jsonl"))
        if matches:
            return matches[0].parent
    return None


def _cc_project_dir_from_cwd(cwd: "Path | None" = None) -> "Path | None":
    """U3 SECONDARY fallback: reverse-generate the CC dir slug from the CWD.

    CC encodes a project dir as the absolute cwd with path separators AND the
    drive colon replaced by `-`. This is a best-effort fallback used ONLY when
    the running session's own log cannot be located (primary path). Returns the
    dir Path if the slug dir exists under one of `_cc_projects_roots()` (env
    universe first), else None.
    """
    base = (cwd if cwd is not None else Path.cwd()).resolve()
    # Replace every path separator and the drive colon with `-` (e.g.
    # `C:\a\b` / `/home/a/b` -> `C--a-b` / `-home-a-b`).
    slug = re.sub(r"[\\/:]", "-", str(base))
    for root in _cc_projects_roots():
        candidate = root / slug
        if candidate.is_dir():
            return candidate
    return None


def _sids_in_project_dir(project_dir: Path) -> list[str]:
    """The session sids in a CC project dir = the stems of its session `*.jsonl`.

    A session log's filename IS `<sid>.jsonl` (100%, per the task doc). Agent
    child logs are named `agent-*.jsonl` (they carry the parent sid INSIDE the
    JSON, not in the filename) — excluded here so only real sessions are planned;
    the projector folds each session's agent children in by the shared sid.
    """
    sids: list[str] = []
    for path in sorted(project_dir.glob("*.jsonl")):
        stem = path.stem
        if stem.startswith("agent-") or stem == "journal":
            continue
        sids.append(stem)
    return sids


def _order_sids_by_started_ts(sids: list[str], *, narrow: bool = False) -> list[str]:
    """Order sids by each session's earliest record ts ASCENDING (F2-B).

    The sort key is `cc_session.started` (= min(ts) over the session's records)
    from the vendored DuckDB views — the authoritative in-log event clock, which
    (unlike file mtime) is stable across copy/resume/fork/checkout and is what
    the whole view stack + revert already order by. A sid with no `started` row
    (e.g. a log DuckDB could not parse) sorts LAST but is still returned (never
    dropped) so the plan stays complete; ties fall back to the sid string for a
    deterministic order.

    `narrow` (internal, set by `sweep-start`): read only the project dirs that
    hold a `<sid>.jsonl` of `sids` (`cc_paths.session_project_dirs`) instead of
    every session log; no such dir -> every sid sorts last, by sid string.
    """
    if not sids:
        return []
    views_sql = None
    if narrow:
        project_dirs = cc_paths.session_project_dirs(sids)
        if not project_dirs:
            return sorted(sids)
        views_sql = cc_paths.read_cc_views_sql_for_dirs(
            cc_log_project._VIEWS_SQL, project_dirs)
    try:
        import duckdb
    except ImportError as exc:  # pragma: no cover - declared in the PEP723 header
        raise DriverOpError(f"duckdb unavailable for session-plan ordering: {exc}") from exc
    try:
        con = duckdb.connect()
        # Reuse the projector's vendored views (single source of truth for the
        # cc-log DuckDB schema — cc_log_project._VIEWS_SQL points at cc_views.sql).
        # Loaded through cc_paths so the base glob covers the same universes the
        # dir lookups above do (`$CLAUDE_CONFIG_DIR` union `~/.claude`).
        con.execute(views_sql if views_sql is not None
                    else cc_paths.read_cc_views_sql(cc_log_project._VIEWS_SQL))
        placeholders = ",".join("?" for _ in sids)
        rows = con.execute(
            f"SELECT session_id, started FROM cc_session "
            f"WHERE session_id IN ({placeholders})",
            sids,
        ).fetchall()
    except Exception as exc:  # noqa: BLE001 - surface as a driver error
        raise DriverOpError(f"session-plan ts ordering failed: {exc}") from exc
    started: dict[str, object] = {sid: ts for sid, ts in rows}
    # None-started sids sort last (True > False); then by ts, then by sid.
    return sorted(
        sids,
        key=lambda s: (started.get(s) is None, started.get(s), s),
    )


def _resolve_projection_kind(kind: str) -> str:
    """Resolve --kind for the projection-only verbs (session-plan/project-batch).

    These verbs have no FE-B raw-source origin (they operate purely on
    projector session ids), so unspecified/`auto` defaults to
    `ORIGIN_FE_B_PRIME` rather than `begin`'s `ORIGIN_FE_B` default (change
    point 7/9, design B/C "auto->fe_b_prime 既定"). Reuses `_resolve_kind` for
    the actual vocabulary/validation (1-vocabulary principle) then remaps the
    FE-B result.
    """
    resolved = _resolve_kind(kind)
    return ORIGIN_FE_B_PRIME if resolved == ORIGIN_FE_B else resolved


def _pi_walk_ts_by_sid() -> "dict[str, str]":
    """ONE walk under the pi session dir -> {sid: ts_prefix} (design C, F-2).

    Reuses `pi_log_project`'s internal batch-walk helper (the same single-walk
    contract `extract_turns_batch` uses, R1) so the pj-path locality filter and
    the fe_pi_log ordering below share this one walk's cost (the plan's "追加
    walk コストはゼロ"; mirrors this module's existing cross-module reuse of
    `cc_log_project._VIEWS_SQL`). Multiple files matching one sid use the most
    recent by mtime (same tie-break as `pi_log_project.extract_turns_batch`).
    """
    by_sid = pi_log_project._walk_all_session_files()
    ts_by_sid: "dict[str, str]" = {}
    for sid, matches in by_sid.items():
        chosen = max(matches, key=lambda p: p.stat().st_mtime)
        parsed = pi_log_project._parse_session_stem(chosen.stem)
        if parsed is not None:
            ts_by_sid[sid] = parsed[0]
    return ts_by_sid


def _order_sids(sids, kind: str, *, narrow: bool = False) -> list[str]:
    """Dispatch session ordering by kind (design C, change point 9).

    `auto`/`fe_b_prime` (cc): `sids` is a bare sid list; delegates UNCHANGED to
    `_order_sids_by_started_ts` (pure delegation, no logic change — R-OI1-10,
    non-regression is confirmed by the existing cc-ordering pytest staying
    green).
    `fe_pi_log`: `sids` is a list of `(ts, sid)` pairs (design fact 11) —
    session filenames are `<ts>_<sid>.jsonl` and the ts prefix is the pi
    ground-truth clock (no DuckDB corpus to query, unlike cc). Orders by ts
    ASCENDING, then the sid string as the tie-break (mirrors the cc None-last/
    ts/sid tie-break shape; the F-2 locality filter already excludes ts-less
    sids upstream, so there is no None case to handle here).
    """
    if kind == ORIGIN_FE_PI_LOG:
        return [sid for _ts, sid in sorted(sids, key=lambda pair: (pair[0], pair[1]))]
    if narrow:
        return _order_sids_by_started_ts(sids, narrow=True)
    return _order_sids_by_started_ts(sids)


def session_plan(wiki_root: str, *, pj: "str | None" = None,
                 kind: str = "auto", sid: "str | None" = None,
                 workspace: bool = False,
                 scope: "str | None" = None,
                 _narrow_scan: bool = False) -> dict:
    """Resolve the Path B session-id SET, ordered by session-start ts ascending.

    Read-only (no lock / checkpoint / write / transaction). Ownership is NOT
    partitioned here (F1-b/F2-B): each begin decides ownership dynamically via
    the ledger diff. `wiki_root` confirms the marker and supplies the schema for
    resolving `write_mode` without a prompt override. The state dir and session-log
    dir are resolved off the process CWD / $HOME (not under the wiki root).

    `kind` (design C, OI-1 change point 9): `auto`/`fe_b_prime` resolves cc-log
    sids — this verb's historical behavior, UNCHANGED (`_resolve_projection_kind`
    defaults unspecified/`auto` to `fe_b_prime`, this verb being projection-
    only). `fe_pi_log` resolves pi-log sids instead (pi_log_project-backed).

    `sid` (F-13, arg-over-env): an explicit override for the cwd-path's
    "current session" resolution. cc path: takes priority over
    $CLAUDE_CODE_SESSION_ID (passed down to `_cc_project_dir_from_running_session`,
    D5); OMITTED, behavior is byte-identical to before this parameter existed
    (env-only, same zero-arg call). pi path: arg-only (no env fallback, F-13
    "写像表") — `pi_log_project.session_dir_for_sid(sid)` primary, falling back
    to `session_dir_for_cwd` if `sid` is omitted or not found (F-6). `sid` also
    feeds `_active_project_for_sid` on the no-args scope-`pj`/`prompt` cc branch
    below (D2).

    `workspace` (D2/D3, explicit `--workspace`, cc-only for now — see the
    module's fe_pi_log Follow-up) and `scope` (D2, the caller's resolved
    `WIKI_SCOPE` — "prompt"|"pj"|"workspace"|"cwd"|"child"|None — threaded for the
    no-args case) together implement the no-args scope tree (D2) so a
    workspace-scoped wiki's Path B set follows the resolved wiki scope instead
    of narrowing to one cwd-slug dir. `workspace=True` is an explicit override
    (like `pj`) and wins over `scope`.

    Resolution (kind cc; kind pi UNCHANGED, see below — D3's workspace path is
    cc-only):
      - `workspace=True` (explicit `--workspace`, D2/D3) OR
        (workspace omitted, pj omitted, `scope == "workspace"`, A-follow) ->
                     `_sids_workspace()`: every sid in `_projects/_state/*.json`,
                     NO project filter (D3); scope "workspace". Here and in
                     the `pj` enumeration only session state files count
                     (`wiki_root_resolver.is_session_state_file`).
      - `pj` given (explicit, unchanged) -> `_projects/_state/*.json` filtered
                     by `project == pj`; scope "pj".
      - workspace/pj both omitted, `scope in (None, "cwd")` — and, since the
                     resolver's `child` scope was added 2026-08-08, any other
                     scope string, `child` included (a child wiki is
                     CWD-adjacent, so it takes this same branch) (D4, UNCHANGED
                     from before kind/sid/scope existed) -> the running session's CC
                     project dir (U3 primary, `sid` override or env), else the
                     cwd-reverse-generated dir (U3 secondary); scope "cwd".
      - workspace/pj both omitted, `scope in ("pj", "prompt")` (D2; `prompt` is
                     PROVISIONALLY treated like `pj`, see the module's
                     Follow-ups) -> resolve THIS session's taskflow-applied
                     project via `_active_project_for_sid(sid)` (the
                     `_projects/_state/<sid>.json` `project` field, NOT a name
                     derived from the wiki path), then `_sids_for_pj(project)`;
                     scope "pj". Unresolvable (`sid` missing, no state file, no
                     `project` field) -> DriverError guiding the caller to
                     `--pj=<name>` (fail-closed, NOT a silent fall-back to the
                     narrow cwd-slug set).
      - kind pi, pj given  -> the same `_sids_for_pj` enumeration (harness-
                     neutral) intersected with the sids that actually have a
                     pi session file (F-2 locality filter, via the single
                     `_pi_walk_ts_by_sid` walk); filtered-out sids are counted,
                     not silently dropped; scope "pj".
      - kind pi, pj omitted-> `session_dir_for_sid(sid)` primary (if `sid`
                     given) else/on not-found `session_dir_for_cwd(cwd)`
                     fallback (F-6); scope "cwd".
    Zero matches -> DriverError (fail-closed, like enumerate).

    Output: {sids: [sid,...], scope: "pj"|"workspace"|"cwd", pattern: <state-glob|dir>,
             filtered_out: <n>, write_mode: <str>}. `filtered_out` counts sids
             present in taskflow state but with no discoverable pi session file
             (only possible on the `fe_pi_log` pj-path); it is 0 on every other path.
    `write_mode` is the wiki/default read-time value, not a reservation for begin.
    `_narrow_scan` (internal; the CLI never sets it, `sweep-start` does) narrows
    the cc start-ts ordering to the project dirs holding the planned sids'
    `<sid>.jsonl` (see `_order_sids_by_started_ts`).
    Missing/empty config uses the default; unknown non-empty values are preserved
    like begin. Schema read/decoding failures raise DriverOpError before any write.
    """
    root = Path(wiki_root)
    mk = marker.detect(root)
    if mk is None:
        raise DriverError(f"no .llmwiki marker at {wiki_root} (not a wiki root)")

    try:
        wiki_config = config_resolver.load_config(mk.schema_path)
    except (OSError, UnicodeError) as exc:
        raise DriverOpError(
            f"session-plan: schema not readable (I/O or UTF-8): {mk.schema_path}") from exc
    write_mode = config_resolver.resolve("write_mode", wiki_config=wiki_config).value

    origin = _resolve_projection_kind(kind)

    if origin == ORIGIN_FE_PI_LOG:
        filtered_out = 0
        if pj:
            candidate_sids = _sids_for_pj(pj)
            scope = "pj"
            pattern = str(_state_dir()) + os.sep + "*.json"
            ts_by_sid = _pi_walk_ts_by_sid()
            pairs = [(ts_by_sid[s], s) for s in candidate_sids if s in ts_by_sid]
            filtered_out = len(candidate_sids) - len(pairs)
            if not pairs:
                raise DriverError(
                    f"session-plan matched zero sessions for --pj {pj!r} "
                    f"(no _projects/_state/*.json with project=={pj!r} "
                    "having a discoverable pi session file)")
        else:
            primary = pi_log_project.session_dir_for_sid(sid) if sid else None
            if primary is not None:
                session_dir = primary
                source = "sid"
            else:
                session_dir = pi_log_project.session_dir_for_cwd(Path.cwd())
                source = "cwd-fallback"
            if not session_dir.is_dir():
                raise DriverError(
                    "session-plan could not resolve the pi session dir: "
                    + (f"--sid {sid!r} did not locate a session file, and "
                       if sid else "")
                    + f"the cwd session dir {session_dir} does not exist "
                    "(fail-closed)")
            pairs = pi_log_project.sids_in_session_dir(session_dir)
            scope = "cwd"
            pattern = str(session_dir)
            if not pairs:
                raise DriverError(
                    f"session-plan matched zero sessions in pi session dir "
                    f"{session_dir} (resolved via {source})")
        ordered = _order_sids(pairs, origin)
        return {"sids": ordered, "scope": scope, "pattern": pattern,
                "filtered_out": filtered_out, "write_mode": write_mode}

    # kind cc: extended with the no-args scope tree + explicit --workspace
    # (D2/D3/D4). `scope_out` is the LOCAL result-scope var (kept distinct from
    # the `scope` PARAMETER — the caller's resolved WIKI_SCOPE — so the no-args
    # branch can read its input while building its own output).
    state_pattern = str(_state_dir()) + os.sep + "*.json"
    if workspace or (not pj and scope == "workspace"):
        # D3: explicit --workspace, or no-args follow of a workspace-scoped wiki.
        sids = _sids_workspace()
        scope_out = "workspace"
        pattern = state_pattern
        if not sids:
            raise DriverError(
                "session-plan matched zero sessions for the workspace scope "
                f"(no _projects/_state/*.json under {_state_dir()})")
    elif pj:
        sids = _sids_for_pj(pj)
        scope_out = "pj"
        pattern = state_pattern
        if not sids:
            raise DriverError(
                f"session-plan matched zero sessions for --pj {pj!r} "
                f"(no _projects/_state/*.json with project=={pj!r})")
    elif scope in ("pj", "prompt"):
        # D2 no-args pj/prompt: the taskflow-APPLIED project for THIS session
        # (never a name derived from the wiki path); unresolvable -> fail
        # closed with guidance, NOT a silent narrow-to-cwd-slug fall-back
        # (that silent narrowing was the symptom D2 fixes). `prompt` is
        # PROVISIONALLY folded into this branch (see module Follow-ups).
        project = _active_project_for_sid(sid)
        if project is None:
            raise DriverError(
                "session-plan could not resolve an active taskflow project "
                f"for scope {scope!r} (no _projects/_state/<sid>.json "
                "project for this session); specify --pj=<name>")
        sids = _sids_for_pj(project)
        scope_out = "pj"
        pattern = state_pattern
        if not sids:
            raise DriverError(
                f"session-plan matched zero sessions for the active project "
                f"{project!r} (no _projects/_state/*.json with "
                f"project=={project!r})")
    else:
        # D4, UNCHANGED from before kind/sid/scope existed: no-args with
        # scope in (None, "cwd") — the running session's CC project dir (U3
        # primary), else the cwd-reverse-generated slug dir (U3 secondary).
        project_dir = (_cc_project_dir_from_running_session(sid) if sid
                       else _cc_project_dir_from_running_session())
        source = "running-session"
        if project_dir is None:
            project_dir = _cc_project_dir_from_cwd()
            source = "cwd-fallback"
        if project_dir is None:
            raise DriverError(
                "session-plan could not resolve the CC project dir: "
                f"${_CURRENT_SID_ENV} did not locate a session jsonl under "
                f"{_CC_PROJECTS_ROOTS_DOC}, and the cwd-reverse-generated slug dir "
                "does not exist (fail-closed)")
        sids = _sids_in_project_dir(project_dir)
        scope_out = "cwd"
        pattern = str(project_dir)
        if not sids:
            raise DriverError(
                f"session-plan matched zero sessions in CC project dir "
                f"{project_dir} (resolved via {source})")

    ordered = _order_sids(sids, origin, narrow=_narrow_scan)
    return {"sids": ordered, "scope": scope_out, "pattern": pattern,
            "filtered_out": 0, "write_mode": write_mode}


# --------------------------------------------------------------------------- #
# verb: project-batch  (read-only Path B scan-collapse; R1 / F-H1)
# --------------------------------------------------------------------------- #
# Path B must not re-scan the whole ~/.claude/projects corpus once per begin
# (N sids -> N full scans). This read-only verb runs the EXPENSIVE projection
# (one corpus scan for ALL sids via cc_log_project.extract_turns_batch), writes
# each sid's extracted turns to a per-sid JSON file under a fresh temp dir, and
# returns the {sid: path} map. The Path B loop then passes each begin
# `--turns=<path>` so begin runs only the cheap per-sid half (dedup + ledger diff
# + markdown), keeping the ledger read-after-write (F3) sequential. Opens NO
# transaction (outside the R-f verb budget), exactly like enumerate/session-plan.
_BATCH_TURNS_PREFIX = "llmwiki-turns-"

# Per-RUN Stage1 blob dir prefix. `begin` creates one of these (mkdtemp) whenever
# no `--out_dir` was supplied, so the Stage1 blob — and, by parent-dir
# inheritance, `plan-fanout`'s manifests — are unique to THIS run.
#
# Why it exists: the pre-fix path was
# `<system temp>/stage1-<Path(source).stem>.json`, keyed ONLY on the source stem,
# with no run-unique component. Two concurrent runs of the same sid (or the same
# source filename) therefore shared ONE file. Measured: five parallel `/wiki-file`
# runs of one sid overwrote each other's blob; `plan-fanout` consumed a foreign
# run's content, and because `planned_clusters` AND the Stage2 manifest both
# derive from that same file, `apply-finish`'s F2 gate cannot detect the swap —
# a run could silently file another run's content and report success. The
# per-wiki-root `.llmwiki.lock` does NOT cover this: its scope is one wiki root
# while the blob path was global, so two runs against DIFFERENT roots collided
# with both locks held legitimately.
_STAGE1_DIR_PREFIX = "llmwiki-stage1-"

# Backstop prune threshold (C3 step 2 / F4): a `llmwiki-turns-*` /
# `llmwiki-stage1-*` temp dir older than this is removed at the next
# project-batch / begin. 24h is deliberately long so a still-running concurrent
# batch's live dir is never deleted mid-flight — project_batch is intentionally
# lock-free (R-f), so age is the only safe liveness signal available here.
_BATCH_STALE_PRUNE_SECONDS = 24 * 60 * 60

# One directory per sweep (`sweep-start` / `sweep-next`) holds every temp file of
# that sweep: its state, the projected turn files, each item's Stage1 blob,
# catalog and manifests, and the capture registrations.
SWEEP_DIR_PREFIX = "llmwiki-sweep-"

# Every driver-created temp dir prefix the backstop prune is responsible for.
_PRUNABLE_TEMP_PREFIXES = (_BATCH_TURNS_PREFIX, _STAGE1_DIR_PREFIX,
                           SWEEP_DIR_PREFIX)


def _prune_stale_batch_dirs(now: "float | None" = None,
                            prefixes: "tuple[str, ...] | None" = None) -> int:
    """Remove stale driver temp dirs under `tempfile.gettempdir()`.

    C3 step 2 backstop, covering BOTH driver-created temp-dir families
    (`_PRUNABLE_TEMP_PREFIXES`):

      - `llmwiki-turns-*` (project-batch): `project-batch-cleanup` is the primary
        deletion path (the temp turn JSON is pre-redaction, F3), but a crashed /
        interrupted Path B loop can still leave a batch dir behind.
      - `llmwiki-stage1-*` (begin, no `--out_dir`): the deterministic paths never
        leak one — begin only creates it on the branch that hands back a live
        transaction — so only a crash between `begin` and the closing verb can
        strand one. There is no per-run cleanup verb for it (it is NOT a
        `project-batch-cleanup` target: that verb's guard admits the turns prefix
        only), which is exactly why this backstop must cover it.

    Any such dir whose mtime is older than `_BATCH_STALE_PRUNE_SECONDS` (24h) is
    `rmtree`'d. The long threshold avoids deleting a concurrently-running batch's
    or run's live dir (project_batch is intentionally lock-free, F4). Best-effort:
    unreadable / racing entries are skipped, never fatal. Returns the count pruned.
    """
    cutoff = (time.time() if now is None else now) - _BATCH_STALE_PRUNE_SECONDS
    tmp_root = Path(tempfile.gettempdir())
    pruned = 0
    for prefix in (_PRUNABLE_TEMP_PREFIXES if prefixes is None else prefixes):
        try:
            candidates = sorted(tmp_root.glob(f"{prefix}*"))
        except OSError:
            continue
        for d in candidates:
            try:
                if not d.is_dir() or d.stat().st_mtime >= cutoff:
                    continue
            except OSError:
                continue
            shutil.rmtree(d, ignore_errors=True)
            pruned += 1
    return pruned


def project_batch(wiki_root: str, sids: "list[str]", *,
                  kind: str = "auto",
                  _dest_dir: "Path | None" = None,
                  _narrow_scan: bool = False) -> dict:
    """Extract turns for ALL sids in one scan; write per-sid JSON; return the map.

    Read-only (no lock / checkpoint / write to the wiki / transaction). The turn
    files are written OUTSIDE the wiki root (a temp dir), so they are never
    journaled and never enumerated; the Path B loop owns their cleanup.

    `kind` (change point 7, design B): resolved via `_resolve_projection_kind`
    (unspecified/`auto` defaults to `fe_b_prime` — this verb is projection-only,
    "auto->fe_b_prime 既定"). Dispatches to
    `_PROJECTOR_BY_ORIGIN[resolved].extract_turns_batch` — cc_log_project for
    `fe_b_prime`, pi_log_project for `fe_pi_log` (same call shape, table B).

    `_narrow_scan` (internal; the CLI never sets it, `sweep-start` does): for
    `fe_b_prime` the scan reads only the project dirs holding a `<sid>.jsonl`
    of the given sids instead of every session log (so it fits one 600 s Bash
    call on a large corpus). It does not apply to `fe_pi_log`.

    Output: {out_dir: <temp dir>, turns: {sid: <per-sid turn-json path>},
             scanned: <sid count>, turns_total: <extracted turns, all sids>}.
             `turns_total` is the sum of the per-sid turn-list lengths before
             any cutoff, window, dedup or ledger diff (a `--refile` sweep shows
             it to the user as the size of what it may show Stage1 again).
             Each per-sid JSON file is
             `{"sid":..., "origin": <resolved kind>, "turns":[...]}` — the
             `"origin"` stamp (F-1) lets the paired `begin --turns` verify it
             was extracted under the SAME kind (fail-closed on mismatch).
    """
    root = Path(wiki_root)
    mk = marker.detect(root)
    if mk is None:
        raise DriverError(f"no .llmwiki marker at {wiki_root} (not a wiki root)")
    if not sids:
        raise DriverUsageError("project-batch requires at least one sid")

    # C3 step 2 backstop: prune stale (>24h) llmwiki-turns-* temp dirs left by a
    # crashed / interrupted prior loop before creating this run's dir (F4-safe).
    _prune_stale_batch_dirs()

    origin = _resolve_projection_kind(kind)
    projector = _PROJECTOR_BY_ORIGIN[origin]

    # One scan for all sids (the expensive half; R1). ledger is the hash single
    # source of truth — the extracted turns carry their F5 hash so begin's
    # project_from_turns agrees on the dedup/ledger key without re-hashing.
    if _narrow_scan and origin == ORIGIN_FE_B_PRIME:
        extracted = projector.extract_turns_batch(sids, ledger=ledger, narrow=True)
    else:
        extracted = projector.extract_turns_batch(sids, ledger=ledger)

    if _dest_dir is not None:
        out_dir = Path(_dest_dir)
        out_dir.mkdir(parents=True, exist_ok=True)
    else:
        out_dir = Path(tempfile.mkdtemp(prefix=_BATCH_TURNS_PREFIX))
    turns_map: dict[str, str] = {}
    turns_total = 0
    for sid in sids:
        turn_list = extracted.get(sid, [])
        turns_total += len(turn_list)
        out_path = out_dir / f"{sid}.json"
        # Record the owning sid + origin alongside the turns so begin's --turns
        # path can guard the sid<->file pairing AND the origin pairing
        # (fail-closed on mismatch, F-1).
        out_path.write_text(
            json.dumps({"sid": sid, "origin": origin, "turns": turn_list},
                      ensure_ascii=False),
            encoding="utf-8",
        )
        turns_map[sid] = str(out_path)
    return {"out_dir": str(out_dir), "turns": turns_map, "scanned": len(sids),
            "turns_total": turns_total}


# --------------------------------------------------------------------------- #
# verb: project-batch-cleanup  (C3 step 1: code owns the temp-dir deletion)
# --------------------------------------------------------------------------- #
def project_batch_cleanup(out_dir: str) -> dict:
    """Delete a `project-batch` temp dir — code owns the deletion (C3 step 1).

    Replaces the orchestrator prompt's bare `rm -rf "$OUT_DIR"`. Deletion is
    bounded by TWO guards checked BEFORE any removal (either failing is a REFUSED
    DriverError with NO deletion): the basename must start with
    `_BATCH_TURNS_PREFIX` (the prefix `project-batch`'s mkdtemp stamped) AND the
    parent dir must be `tempfile.gettempdir()` (where that mkdtemp places it). So
    the verb refuses any path the driver did not itself create as a batch dir —
    it never trusts the caller-supplied `<out_dir>` blindly the way `rm -rf` did.
    On a validated dir: `shutil.rmtree(ignore_errors=True)`. The parent match is
    over resolved paths (symlinked temp roots, e.g. macOS /var -> /private/var).
    """
    target = Path(out_dir)
    if not target.name.startswith(_BATCH_TURNS_PREFIX):
        raise DriverError(
            f"project-batch-cleanup REFUSED: {out_dir!r} basename does not start "
            f"with {_BATCH_TURNS_PREFIX!r} (not a project-batch temp dir)")
    tmp_root = Path(tempfile.gettempdir())
    if target.resolve().parent != tmp_root.resolve():
        raise DriverError(
            f"project-batch-cleanup REFUSED: {out_dir!r} is not directly under "
            f"the system temp dir {str(tmp_root)!r} (refusing to delete)")
    shutil.rmtree(target, ignore_errors=True)
    return {"cleaned": str(target)}


# --------------------------------------------------------------------------- #
# CLI
# --------------------------------------------------------------------------- #
def _parse_opts(argv: list[str]) -> tuple[list[str], dict[str, str]]:
    positional: list[str] = []
    opts: dict[str, str] = {}
    for tok in argv:
        if tok.startswith("--"):
            key, _, val = tok[2:].partition("=")
            opts[key] = val
        else:
            positional.append(tok)
    return positional, opts


def _check_session_plan_argv(pos: list[str], opts: dict[str, str]) -> None:
    """Reject session-plan argv that `_parse_opts` would silently misread."""
    known = _SESSION_PLAN_VALUE_OPTS | _SESSION_PLAN_BARE_OPTS
    unknown = sorted(k for k in opts if k not in known)
    if unknown:
        raise DriverUsageError(
            "session-plan: unknown flag(s): "
            + ", ".join("--" + k for k in unknown)
            + ". " + _SESSION_PLAN_USAGE)

    empty = sorted(k for k in opts
                   if k in _SESSION_PLAN_VALUE_OPTS and opts[k] == "")
    if empty:
        raise DriverUsageError(
            "session-plan: flag(s) need a value in --key=value form: "
            + ", ".join("--" + k for k in empty)
            + ". " + _SESSION_PLAN_USAGE)

    valued = sorted(k for k in opts
                    if k in _SESSION_PLAN_BARE_OPTS and opts[k] != "")
    if valued:
        raise DriverUsageError(
            "session-plan: flag(s) take no value: "
            + ", ".join("--" + k for k in valued)
            + ". " + _SESSION_PLAN_USAGE)

    if len(pos) != 1:
        raise DriverUsageError(
            f"session-plan requires exactly the positional arg <root> (1), "
            f"got {len(pos)}. " + _SESSION_PLAN_USAGE)


def main(argv: "list[str] | None" = None) -> int:
    # Fix stdio to UTF-8 regardless of the host locale (S1; same idiom as
    # cli.py:main). This subsumes the old stdout-only reconfigure that sat just
    # before the JSON print: stdin is STRICT (fail fast on corrupted input),
    # stdout/stderr replace (reporting never crashes). Wins over PYTHONIOENCODING.
    #
    # `newline="\n"` (2026-08-07) pins the line terminator to LF on every
    # platform, matching cli.py:main. Windows text mode would otherwise write
    # "\r\n", and this entrypoint's contract JSON carries values the caller
    # transcribes into later commands (`stage1_blob_path`, `out_dir`, the
    # per-sid `turns` paths). A CR that rides along on one of those is invisible
    # in every log and diff that would be consulted to explain the failure.
    if hasattr(sys.stdin, "reconfigure"):
        sys.stdin.reconfigure(encoding="utf-8")
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace", newline="\n")
    argv = list(sys.argv[1:] if argv is None else argv)
    if not argv:
        print(f"usage: ingest_driver.py <{'|'.join(INGEST_VERBS)}> ...",
              file=sys.stderr)
        return EX_USAGE
    verb, rest = argv[0], argv[1:]
    # E3 compound verb: `apply-finish` owns its own arg parsing (repeated
    # `--manifest`, order = ordinal — the flat `_parse_opts` dict below would
    # collapse repeats) AND its own dual-output contract (stdout `{"rolled_back":
    # true}` + non-zero exit on a REJECTED, which the common tail's single JSON
    # print cannot express). It is imported LAZILY here (never at module top) so
    # `apply_finish`'s top-level `import ingest_driver` forms no load-time cycle.
    if verb == "apply-finish":
        from llmwiki.ingest.apply_finish import run_apply_finish_cli
        return run_apply_finish_cli(rest)
    # S1 compound verbs: like `apply-finish` they own their argv parsing and a
    # richer stdout/stderr/exit contract, and compose the verbs above inside one
    # process. Imported lazily: `sweep` imports this module at its top.
    if verb in ("sweep-start", "sweep-next"):
        from llmwiki.ingest.sweep import run_sweep_cli
        return run_sweep_cli(verb, rest)
    pos, opts = _parse_opts(rest)
    try:
        if verb == "begin":
            # DEC-a: strict parse (unknown-flag reject + empty-value detection +
            # exact arity); session-plan applies the same rules in
            # `_check_session_plan_argv`.
            _begin_usage = (
                "usage: begin <root> <source> "
                "[--kind=auto|fe_b|fe_b_prime|fe_pi_log] [--write_mode=...] "
                "[--apply_fanout_k=N] [--doc_type=...] [--external=...] "
                "[--turns=<path>] [--out_dir=<dir>] [--cutoff=none|last-user] "
                "[--exchanges=<N>] [--refile]")
            unknown = sorted(k for k in opts if k not in _BEGIN_OPTS)
            if unknown:
                raise DriverUsageError(
                    "begin: unknown flag(s): "
                    + ", ".join("--" + k for k in unknown)
                    + " (use --key=value; origin is set via --kind=). "
                    + _begin_usage)
            empty = sorted(k for k in opts
                           if opts[k] == "" and k not in _BEGIN_BARE_OPTS)
            if empty:
                raise DriverUsageError(
                    "begin: flag(s) need a value in --key=value form: "
                    + ", ".join("--" + k for k in empty)
                    + ". " + _begin_usage)
            valued = sorted(k for k in opts
                            if k in _BEGIN_BARE_OPTS and opts[k] != "")
            if valued:
                raise DriverUsageError(
                    "begin: flag(s) take no value: "
                    + ", ".join("--" + k for k in valued)
                    + ". " + _begin_usage)
            if len(pos) != 2:
                raise DriverUsageError(
                    f"begin requires exactly the positional args <root> <source> "
                    f"(2), got {len(pos)}. " + _begin_usage)
            result = begin(
                pos[0], pos[1],
                kind=opts.get("kind", "auto"),
                write_mode=opts.get("write_mode"),
                apply_fanout_k=opts.get("apply_fanout_k"),
                doc_type=opts.get("doc_type"),
                external=opts.get("external"),
                turns=opts.get("turns"),
                out_dir=opts.get("out_dir"),
                cutoff=opts.get("cutoff", _CUTOFF_NONE),
                exchanges=opts.get("exchanges"),
                refile="refile" in opts,
            )
        elif verb == "plan-fanout":
            if len(pos) < 2:
                raise DriverUsageError(
                    "plan-fanout requires <root> <stage1_proposal_path> "
                    "--txn=<token>")
            result = plan_fanout(pos[0], pos[1], txn=require_txn(
                opts.get("txn"), "plan-fanout"))
        elif verb == "finish":
            if len(pos) < 2:
                raise DriverUsageError(
                    "finish requires <root> <outcome:success|fail> --txn=<token>")
            if "expected_pages" in opts:
                raise DriverUsageError(
                    "finish: --expected_pages was removed; finish checks the "
                    "ingest-apply receipts of every plan-fanout cluster itself")
            result = finish(pos[0], pos[1],
                            txn=require_txn(opts.get("txn"), "finish"),
                            title=opts.get("title"))
        elif verb == "abort":
            if len(pos) < 1:
                raise DriverUsageError("abort requires <root>")
            if "txn" in opts and not opts["txn"]:
                raise DriverUsageError(
                    "abort: --txn needs a value in --txn=<token> form")
            not_running = None
            if "not-running" in opts:
                try:
                    not_running = int(opts["not-running"])
                except ValueError:
                    raise DriverUsageError(
                        "abort: --not-running needs an integer pid in "
                        "--not-running=<pid> form") from None
            result = abort(pos[0], txn=opts.get("txn"), not_running=not_running)
        elif verb == "enumerate":
            if len(pos) < 2:
                raise DriverUsageError("enumerate requires <root> <glob>")
            result = enumerate_files(pos[0], pos[1])
        elif verb == "session-plan":
            _check_session_plan_argv(pos, opts)
            # `--workspace` (D3) is a bare boolean flag (no value); `_parse_opts`
            # records it as opts["workspace"] = "".
            result = session_plan(pos[0], pj=opts.get("pj"),
                                  kind=opts.get("kind", "auto"),
                                  sid=opts.get("sid"),
                                  workspace="workspace" in opts,
                                  scope=opts.get("scope"))
        elif verb == "project-batch":
            if len(pos) < 2:
                raise DriverUsageError("project-batch requires <root> <sid> [<sid>...]")
            result = project_batch(pos[0], pos[1:], kind=opts.get("kind", "auto"))
        elif verb == "project-batch-cleanup":
            if len(pos) < 1:
                raise DriverUsageError("project-batch-cleanup requires <out_dir>")
            result = project_batch_cleanup(pos[0])
        else:
            print(f"unknown verb: {verb!r} ({'|'.join(INGEST_VERBS)})",
                  file=sys.stderr)
            return EX_USAGE
    except config_resolver.ConfigInconsistency as e:
        # A resolved-config contract violation (D-c) — operational, not a
        # usage error (the CLI args were fine) and not a normal-data
        # sentinel (2026-07-16 D3).
        print(f"config-inconsistency: {e}", file=sys.stderr)
        return 3
    except _PROJECTION_ERRORS as e:
        print(f"extract: {e}", file=sys.stderr)
        return 3
    except transaction.StaleJournal as e:
        # Recoverable via `abort` — a state notice, not a failure (2026-07-16 D3).
        print(f"stale-journal: {e}", file=sys.stderr)
        return 2
    except DriverUsageError as e:
        print(str(e), file=sys.stderr)
        return EX_USAGE
    except DriverOpError as e:
        print(str(e), file=sys.stderr)
        return 3
    except (DriverError, transaction.LockHeld) as e:
        # Bare DriverError (SENTINEL) and LockHeld (busy) are both normal-data
        # state notices, not failures (2026-07-16 D3 — LockHeld unified with
        # the :729 lock-ownership REFUSED sentinel).
        print(str(e), file=sys.stderr)
        return 2

    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
