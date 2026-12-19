# /// script
# requires-python = ">=3.11"
# dependencies = ["duckdb"]
# ///
"""apply_finish — the compound `apply-finish` verb (spec E3 / F1 / F2).

E3 collapses the per-cluster `ingest-apply` calls + the closing `finish` into ONE
driver process (per-sid driver processes 3+k -> 3, k-independent), and closes the
ordinal<->page-set correspondence in code (F2) instead of leaving the manifest
order to the LLM.

Shared module placement (spec §リスク "共有関数化の import 循環 ... 括り出し先は
`llmwiki/ingest/` 配下に限定"): it lives beside `ingest_driver` under
`llmwiki/ingest/` and REUSES the already-verified transaction primitives rather
than duplicating them —
  - the apply body reuses `write_tool.WriteSession` (the D19/D20 allowlist gate —
    the ONE UN-DROPPABLE INVARIANT; apply-finish runs in the driver/CLI, NOT in a
    Stage LLM worker, so this does not weaken the gate);
  - the closing join/index/log/ledger/commit reuses `ingest_driver.finish`
    verbatim (single central commit, D23), and the cluster-drop guard (C2) is
    satisfied by writing the same per-ordinal receipts `ingest-apply` writes.
Import-cycle avoidance: this module imports `ingest_driver` at top; `ingest_driver`
imports THIS module only lazily inside its `apply-finish` verb branch (never at
module top), so there is no load-time cycle. `cli.py` likewise imports it
branch-locally.

Contract (spec E3 / F1):
  synopsis: `apply-finish <root> <origin> --txn=<token> [--manifest <path>]... [--title=<t>]`
  - `--txn` is the token `begin` returned for the open transaction; a missing or empty
    one is a usage error (64), one that is not the sidecar's `lock_token` is refused
    (rc 2, `lock ownership mismatch`) before anything is written.
  - `--manifest` order == cluster ordinal; each `<path>` is a JSON file holding a
    manifest `[{rel_path, content}, ...]` (same shape `ingest-apply` reads on STDIN).
    Zero `--manifest` holds only when the plan is empty (`plan-fanout` gave zero
    clusters): F2 (i) is then 0 == 0 and the closing finish commits with no page.
    With planned clusters it is a `manifest_count` REJECT; with no plan at all
    (`plan-fanout` not run) it is the pre-flight DriverError.
  - F2 pre-apply checks (BEFORE any write): (i) `len(--manifest)` ==
    `len(planned_clusters)`; (ii) each manifest[ordinal]'s rel_path set ==
    `planned_clusters[ordinal]` (a rel_path outside the cluster, or a planned one
    the manifest leaves out, is a `cluster_pageset` REJECT). A mismatch ->
    internal finish FAIL (rollback).
  - F2 (iii), BEFORE any write and after the F1 front-matter transform: for EVERY
    origin, a line that starts with a date in an existing page a manifest
    overwrites, and that the new content lacks, is added at the end of the new
    content under `## Earlier dated lines` (`history.carry_pages`). It is never a
    rejection, and the added bytes count toward `max_bytes`.
  - all manifests apply OK -> internal finish SUCCESS (central join / index
    regenerate / log append / ledger append / commit).
  - any manifest REJECTED (write_tool gate) -> internal finish FAIL (rollback);
    partial-write semantics: manifest[i] REJECTED rolls back manifest[0..i-1]'s
    journaled page writes too (transaction.rollback replays the shared journal).
  - stdout success: `{"clusters":[{"ordinal":N,"written":[rel_path,...]},...],
    "committed":true}`.
  - stderr success: after the commit, one line `CARRIED history <rel_path> <n> of
    <m>` for each page that got lines added (n added, m dated lines of the old
    page), in manifest order; none when nothing was added. Never printed for a
    rolled-back run.
  - stdout failure: `{"rolled_back":true}`, stderr `REJECTED <gate> <reason>`,
    non-zero exit.
  - `--title` threads into `finish`'s log title (kept identical to the granular
    `finish --title` path).
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

from llmwiki.core import history
from llmwiki.ingest import ingest_driver
from llmwiki.ingest.page_frontmatter import (
    PagePreparationRejected, prepare_page_manifest, resolve_page_axes,
)
from llmwiki.write import transaction
from llmwiki.write.write_tool import WriteSession, WriteRejected


# Usage exit code (sysexits.h EX_USAGE), byte-identical to cli.py's EX_USAGE.
EX_USAGE = 64


class ApplyFinishRejected(Exception):
    """A rejected apply-finish that has already rolled the transaction back.

    Carries the `gate`/`reason` for the stderr `REJECTED <gate> <reason>` line
    (F1). Raised only AFTER `ingest_driver.finish(..., "fail")` has rolled the
    transaction back + released the lock + deleted the sidecar, so the caller
    only has to render the `{"rolled_back": true}` stdout + the non-zero exit.
    """

    def __init__(self, gate: str, reason: str):
        super().__init__(f"{gate} {reason}")
        self.gate = gate
        self.reason = reason


def _ws_origin(fe_origin: str) -> str:
    """Map the front-end origin to the WriteSession tier (trust by location, D20).

    Byte-identical to `cli.py:_ingest_apply` (`ws_origin`): projection origins
    (fe_b_prime cc-log / fe_pi_log pi-log) carry UNTRUSTED transcript content and
    map to "derived" (wiki/derived/ only); fe_b (explicit 3rd-party source file)
    maps to "source".
    """
    return "derived" if fe_origin in ("fe_b_prime", "fe_pi_log") else "source"


def _load_manifest(path: str) -> list:
    """Read + validate a manifest JSON file: a list of {rel_path, content} dicts.

    Raises DriverUsageError (a malformed-input protocol violation, not a
    normal-data sentinel) on an unreadable / non-JSON / wrong-shaped file so
    the caller rolls the transaction back and reports (never a raw traceback).
    """
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ingest_driver.DriverUsageError(
            f"manifest unreadable or not JSON: {path} ({exc})") from exc
    if not isinstance(data, list):
        raise ingest_driver.DriverUsageError(
            f"manifest must be a list of {{rel_path, content}}: {path}")
    for entry in data:
        if (not isinstance(entry, dict) or "rel_path" not in entry
                or "content" not in entry):
            raise ingest_driver.DriverUsageError(
                f"manifest entry must be {{rel_path, content}}: {path}")
    return data


def apply_finish(wiki_root: str, fe_origin: str, manifest_paths: "list[str]",
                 *, txn: str, title: "str | None" = None) -> dict:
    """Apply every manifest in ordinal order, then finish(success) (spec E3).

    Returns the success contract dict on success, and after the commit prints one
    `CARRIED history ...` line per page that got dated lines added to stderr;
    raises `ApplyFinishRejected` (transaction already rolled back) on a write
    rejection or an F2 mismatch; raises `ingest_driver.DriverError` on a pre-flight
    setup error (no sidecar / no open transaction / foreign lock) WITHOUT touching
    the transaction.
    """
    ingest_driver.require_txn(txn, "apply-finish")
    root = Path(wiki_root)
    with ingest_driver.active_verb(root):
        return _apply_finish_owned(root, fe_origin, manifest_paths, txn, title)


def _apply_finish_owned(root: Path, fe_origin: str, manifest_paths: "list[str]",
                        txn: str, title: "str | None") -> dict:
    # Pre-flight 1: the transaction must exist and be ours. `begin` wrote the
    # sidecar; `plan-fanout` added planned_clusters. `txn` must be the token
    # `begin` returned: a caller that merely finds a sidecar and a lock on disk is
    # not the owner.
    state = ingest_driver.check_ownership(
        root, ingest_driver._read_sidecar(root), txn, "apply-finish")
    # F3: refuse to write unjournaled — the journal dir must already exist (the
    # driver `begin` created it). Same fail-closed guard as `ingest-apply`.
    if not (root / transaction.JOURNAL_DIR).is_dir():
        raise ingest_driver.DriverError(
            "REFUSED no-journal: apply-finish requires an open transaction "
            "(run `begin` first)")
    planned = state.get("planned_clusters")
    if planned is None:
        raise ingest_driver.DriverError(
            "no planned_clusters in sidecar; run `plan-fanout` before apply-finish")

    try:
        axes = resolve_page_axes(state, fe_origin)
    except PagePreparationRejected as exc:
        ingest_driver.finish(str(root), "fail", txn=txn)
        raise ApplyFinishRejected(exc.gate, exc.reason) from exc

    # F2 (i): manifest count must equal the planned cluster count. A mismatch is
    # a fail (rollback) BEFORE applying — the order-as-ordinal contract cannot
    # hold if the counts differ.
    if len(manifest_paths) != len(planned):
        ingest_driver.finish(str(root), "fail", txn=txn)
        raise ApplyFinishRejected(
            "manifest_count",
            f"--manifest count {len(manifest_paths)} != planned clusters "
            f"{len(planned)}")

    # Load + F2 (ii): each manifest[ordinal]'s rel_path set == planned[ordinal].
    # (Compare on POSIX-normalized paths — write_tool normalizes `\` to `/` and
    # the planned set is authored as POSIX rel_paths.) Any load / set-equality
    # failure is a fail (rollback) BEFORE applying.
    manifests: list[list] = []
    for ordinal, mpath in enumerate(manifest_paths):
        try:
            entries = _load_manifest(mpath)
        except ingest_driver.DriverError as exc:
            ingest_driver.finish(str(root), "fail", txn=txn)
            raise ApplyFinishRejected("manifest", f"manifest[{ordinal}] {exc}")
        manifest_rels = {e["rel_path"].replace("\\", "/") for e in entries}
        planned_rels = {p.replace("\\", "/") for p in planned[ordinal]}
        extra = manifest_rels - planned_rels
        if extra:
            ingest_driver.finish(str(root), "fail", txn=txn)
            raise ApplyFinishRejected(
                "cluster_pageset",
                f"manifest[{ordinal}] rel_path(s) not in planned cluster "
                f"{ordinal}: {sorted(extra)}")
        missing = planned_rels - manifest_rels
        if missing:
            ingest_driver.finish(str(root), "fail", txn=txn)
            raise ApplyFinishRejected(
                "cluster_pageset",
                f"manifest[{ordinal}] omits planned rel_path(s) of cluster "
                f"{ordinal}: {sorted(missing)}")
        manifests.append(entries)

    try:
        manifests = [prepare_page_manifest(entries, axes, ordinal=ordinal)
                     for ordinal, entries in enumerate(manifests)]
    except PagePreparationRejected as exc:
        ingest_driver.finish(str(root), "fail", txn=txn)
        raise ApplyFinishRejected(exc.gate, exc.reason) from exc

    # F2 (iii): a line that starts with a date, in a page this apply overwrites, and
    # missing from the new text is added at the end of the new text. Every origin,
    # documents included: the line is the page's record, whoever wrote the source.
    # Done after F1 and BEFORE the budget and any write, so the added bytes count
    # toward max_bytes. Never a rejection; the notes are printed after the commit.
    carried_notes: list[str] = []
    carried_manifests: list[list] = []
    for entries in manifests:
        entries, notes = history.carry_pages(root, entries)
        carried_manifests.append(entries)
        carried_notes.extend(notes)
    manifests = carried_manifests

    # Apply every manifest in order via the D19/D20 allowlist gate. Budget comes
    # from the driver-owned sidecar (never LLM-threaded), exactly like
    # `ingest-apply`. Each cluster records a C2 dispatch receipt so the closing
    # finish's cluster-drop guard is satisfied.
    ws_origin = _ws_origin(fe_origin)
    max_count = int(state["max_count"])
    max_bytes = int(state["max_bytes"])
    clusters_written: list[dict] = []
    # DEC-BUD-1=A: cumulative bytes across all clusters applied so far in THIS
    # fanout transaction. Threaded into each cluster's WriteSession as
    # initial_bytes so the max_bytes ceiling spans the whole apply-finish, not
    # just one cluster (B-1). Count is gated upstream by the driver, not carried.
    carried_bytes = 0
    try:
        for ordinal, entries in enumerate(manifests):
            sess = WriteSession(root, max_count=max_count, max_bytes=max_bytes,
                                origin=ws_origin, initial_bytes=carried_bytes,
                                preserve_newlines=axes is not None)
            for entry in entries:
                sess.add(entry["rel_path"], entry["content"])
            written = sess.commit()   # journals each target BEFORE writing (F1)
            # CUMULATIVE running total (spec: initial_bytes + sess._bytes), NOT
            # this cluster's own bytes alone -> carried into cluster i+1.
            carried_bytes = sess.initial_bytes + sess._bytes
            clusters_written.append({"ordinal": ordinal, "written": written})
            # C2 receipt (same keys `ingest-apply` writes): read-modify-write the
            # sidecar so finish proves every planned
            # ordinal was dispatched.
            state.setdefault("applied_clusters", []).append(ordinal)
            state.setdefault("applied_written", []).extend(written)
            ingest_driver._write_sidecar(root, state)
    except WriteRejected as exc:
        # partial-write semantics (F1): manifest[0..i-1] writes were journaled by
        # their WriteSession.commit, so finish(fail) -> transaction.rollback
        # replays the shared journal and removes them (and begin's raw) too.
        ingest_driver.finish(str(root), "fail", txn=txn)
        raise ApplyFinishRejected(exc.gate, exc.reason) from exc

    # All manifests applied -> internal finish SUCCESS: central join (cluster
    # receipts now cover every planned ordinal) + index regenerate + log append +
    # ledger append + commit, all inside the single transaction (D23). `--title`
    # threads through to the log title exactly as the granular `finish --title`.
    ingest_driver.finish(str(root), "success", txn=txn, title=title)
    for note in carried_notes:
        print(note, file=sys.stderr)
    return {"clusters": clusters_written, "committed": True}


def run_apply_finish_cli(argv: "list[str]") -> int:
    """CLI adapter shared by `ingest_driver.main` and `cli.py` (verb budget).

    Parses `<root> <origin> --txn=<token> [--manifest <path>]... [--title=<t>]` (both `--flag val`
    and `--flag=val` forms; `--manifest` repeats, order preserved = ordinal),
    calls `apply_finish`, and renders the E3/F1 stdout/stderr contract. Returns
    the process exit code. stdio is already reconfigured to UTF-8 by each caller's
    `main` before dispatch.
    """
    positional: list[str] = []
    manifests: list[str] = []
    title: "str | None" = None
    txn: "str | None" = None
    i = 0
    while i < len(argv):
        a = argv[i]
        if a == "--manifest":
            if i + 1 < len(argv):
                manifests.append(argv[i + 1])
                i += 2
                continue
            i += 1
            continue
        if a.startswith("--manifest="):
            manifests.append(a[len("--manifest="):])
            i += 1
            continue
        if a == "--txn":
            txn = argv[i + 1] if i + 1 < len(argv) else None
            i += 2
            continue
        if a.startswith("--txn="):
            txn = a[len("--txn="):]
            i += 1
            continue
        if a == "--title":
            title = argv[i + 1] if i + 1 < len(argv) else None
            i += 2
            continue
        if a.startswith("--title="):
            title = a[len("--title="):]
            i += 1
            continue
        positional.append(a)
        i += 1

    if len(positional) < 2 or not txn:
        print("usage: apply-finish <root> <origin> --txn=<token> "
              "[--manifest <path>]... [--title=<t>]", file=sys.stderr)
        return EX_USAGE

    root, fe_origin = positional[0], positional[1]
    try:
        result = apply_finish(root, fe_origin, manifests, txn=txn, title=title)
    except ApplyFinishRejected as e:
        # Failure contract (F1): stderr REJECTED line + stdout rolled_back + rc!=0.
        print(f"REJECTED {e.gate} {e.reason}", file=sys.stderr)
        print(json.dumps({"rolled_back": True}, ensure_ascii=False))
        return 1
    except ingest_driver.DriverUsageError as e:
        # Usage / protocol error (2026-07-16 F2): the transaction was NOT
        # touched, so there is no rolled_back to report.
        print(str(e), file=sys.stderr)
        return EX_USAGE
    except ingest_driver.DriverOpError as e:
        # Operational (runtime/environment/verification) error (2026-07-16 F2):
        # the transaction was NOT touched, so there is no rolled_back to report.
        print(str(e), file=sys.stderr)
        return 3
    except ingest_driver.DriverError as e:
        # Pre-flight setup error (no sidecar / no journal / foreign lock): the
        # transaction was NOT touched, so there is no rolled_back to report.
        print(str(e), file=sys.stderr)
        return 2
    print(json.dumps(result, ensure_ascii=False))
    return 0
