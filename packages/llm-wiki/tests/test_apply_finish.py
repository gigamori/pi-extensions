import json
import os
from pathlib import Path

import pytest

from txn_support import stage1_file, txn_of
from llmwiki.ingest import ingest_driver as drv
from llmwiki.ingest import apply_finish as af
from llmwiki.ingest import cc_log_project
from llmwiki.ingest import ledger
from llmwiki.write import transaction as tx


_SCHEMA = """---
config:
  activation_scope: scoped
  read_grounding:  implicit
  write_mode:      explicit
  write_autocommit: auto
  override_scope:  operation
  apply_fanout_k:  10
  max_count:       100
  max_bytes:       10485760
---
# SCHEMA
"""


def _init_wiki(tmp_path):
    (tmp_path / ".llmwiki").write_text("version: 1\nschema: SCHEMA.md\n",
                                       encoding="utf-8")
    (tmp_path / "SCHEMA.md").write_text(_SCHEMA, encoding="utf-8")
    (tmp_path / "index.md").write_text("# Index\n", encoding="utf-8")
    (tmp_path / "log.md").write_text("# Log\n", encoding="utf-8")


_SCHEMA_TINY_BYTES = """---
config:
  activation_scope: scoped
  read_grounding:  implicit
  write_mode:      explicit
  write_autocommit: auto
  override_scope:  operation
  apply_fanout_k:  10
  max_count:       100
  max_bytes:       100
---
# SCHEMA
"""


def _init_wiki_tiny_bytes(tmp_path):
    (tmp_path / ".llmwiki").write_text("version: 1\nschema: SCHEMA.md\n",
                                       encoding="utf-8")
    (tmp_path / "SCHEMA.md").write_text(_SCHEMA_TINY_BYTES, encoding="utf-8")
    (tmp_path / "index.md").write_text("# Index\n", encoding="utf-8")
    (tmp_path / "log.md").write_text("# Log\n", encoding="utf-8")


def _manifest_file(tmp_path, name, entries):
    path = tmp_path.parent / name
    path.write_text(json.dumps(entries), encoding="utf-8")
    return str(path)


def _begin_and_plan(tmp_path, touched, *, k="1", note=""):
    src = tmp_path / "input.txt"
    src.write_text("apply-finish fixture " + ",".join(touched) + note, encoding="utf-8")
    drv.begin(str(tmp_path), str(src), kind="fe_b", apply_fanout_k=k)
    out = drv.plan_fanout(str(tmp_path), stage1_file(str(tmp_path), touched), txn=txn_of(str(tmp_path)))
    return out["clusters"]


def test_apply_finish_success_contract(tmp_path, capsys):
    _init_wiki(tmp_path)
    clusters = _begin_and_plan(tmp_path, ["wiki/a.md", "wiki/b.md"], k="1")
    assert clusters == [["wiki/a.md"], ["wiki/b.md"]]

    m0 = _manifest_file(tmp_path, "m0.json",
                        [{"rel_path": "wiki/a.md", "content": "# A"}])
    m1 = _manifest_file(tmp_path, "m1.json",
                        [{"rel_path": "wiki/b.md", "content": "# B"}])

    rc = af.run_apply_finish_cli(
        [str(tmp_path), "fe_b", f"--txn={txn_of(tmp_path)}", "--manifest", m0, "--manifest", m1,
         "--title=two clusters"])
    assert rc == 0

    out = json.loads(capsys.readouterr().out)
    assert out == {
        "clusters": [
            {"ordinal": 0, "written": ["wiki/a.md"]},
            {"ordinal": 1, "written": ["wiki/b.md"]},
        ],
        "committed": True,
    }
    assert (tmp_path / "wiki" / "a.md").read_text(encoding="utf-8") == "# A"
    assert (tmp_path / "wiki" / "b.md").read_text(encoding="utf-8") == "# B"
    index_text = (tmp_path / "index.md").read_text(encoding="utf-8")
    assert "wiki/a.md" in index_text and "wiki/b.md" in index_text
    assert "two clusters" in (tmp_path / "log.md").read_text(encoding="utf-8")
    assert not (tmp_path / drv.SIDECAR_NAME).exists()
    assert not (tmp_path / tx.LOCK_NAME).exists()
    assert not (tmp_path / tx.JOURNAL_DIR).exists()


def test_apply_finish_manifest_count_mismatch_rolls_back(tmp_path):
    _init_wiki(tmp_path)
    _begin_and_plan(tmp_path, ["wiki/a.md", "wiki/b.md"], k="1")
    m0 = _manifest_file(tmp_path, "only.json",
                        [{"rel_path": "wiki/a.md", "content": "# A"}])

    with pytest.raises(af.ApplyFinishRejected) as ei:
        af.apply_finish(str(tmp_path), "fe_b", [m0], txn=txn_of(str(tmp_path)))
    assert ei.value.gate == "manifest_count"
    assert not (tmp_path / "wiki" / "a.md").exists()
    assert not (tmp_path / drv.SIDECAR_NAME).exists()
    assert not (tmp_path / tx.LOCK_NAME).exists()
    assert not (tmp_path / tx.JOURNAL_DIR).exists()


def test_apply_finish_rel_path_not_in_cluster_rolls_back(tmp_path):
    _init_wiki(tmp_path)
    _begin_and_plan(tmp_path, ["wiki/a.md", "wiki/b.md"], k="1")
    m0 = _manifest_file(tmp_path, "p0.json",
                        [{"rel_path": "wiki/a.md", "content": "# A"}])
    m1 = _manifest_file(tmp_path, "p1.json",
                        [{"rel_path": "wiki/c.md", "content": "# C"}])

    with pytest.raises(af.ApplyFinishRejected) as ei:
        af.apply_finish(str(tmp_path), "fe_b", [m0, m1], txn=txn_of(str(tmp_path)))
    assert ei.value.gate == "cluster_pageset"
    assert not (tmp_path / "wiki" / "a.md").exists()
    assert not (tmp_path / "wiki" / "c.md").exists()
    assert not (tmp_path / drv.SIDECAR_NAME).exists()
    assert not (tmp_path / tx.LOCK_NAME).exists()


def test_apply_finish_second_manifest_reject_rolls_back_first(tmp_path, capsys, monkeypatch):
    _init_wiki(tmp_path)
    _begin_derived(tmp_path, monkeypatch)
    state = drv._read_sidecar(tmp_path)
    state["apply_fanout_k"] = 1
    drv._write_sidecar(tmp_path, state)
    drv.plan_fanout(str(tmp_path), stage1_file(str(tmp_path), ["wiki/derived/a.md", "wiki/derived/b.md"]), txn=txn_of(str(tmp_path)))
    state = drv._read_sidecar(tmp_path)
    state["planned_clusters"][1] = ["wiki/b.md"]
    drv._write_sidecar(tmp_path, state)
    m0 = _manifest_file(tmp_path, "d0.json",
                        [{"rel_path": "wiki/derived/a.md", "content": "# A"}])
    m1 = _manifest_file(tmp_path, "d1.json",
                        [{"rel_path": "wiki/b.md", "content": "# B"}])

    rc = af.run_apply_finish_cli(
        [str(tmp_path), "fe_b_prime", f"--txn={txn_of(tmp_path)}", "--manifest", m0, "--manifest", m1])
    assert rc == 1
    captured = capsys.readouterr()
    assert json.loads(captured.out) == {"rolled_back": True}
    assert "REJECTED cross_namespace" in captured.err
    assert not (tmp_path / "wiki" / "derived" / "a.md").exists()
    assert not (tmp_path / "wiki" / "b.md").exists()
    assert not (tmp_path / drv.SIDECAR_NAME).exists()
    assert not (tmp_path / tx.LOCK_NAME).exists()
    assert not (tmp_path / tx.JOURNAL_DIR).exists()


def test_apply_finish_refuses_foreign_lock(tmp_path):
    _init_wiki(tmp_path)
    _begin_and_plan(tmp_path, ["wiki/a.md"], k="1")
    m0 = _manifest_file(tmp_path, "f0.json",
                        [{"rel_path": "wiki/a.md", "content": "# A"}])
    (tmp_path / tx.LOCK_NAME).write_text(
        json.dumps({"pid": os.getpid(), "token": "FOREIGN"}), encoding="utf-8")

    with pytest.raises(drv.DriverError, match="ownership mismatch"):
        af.apply_finish(str(tmp_path), "fe_b", [m0], txn=txn_of(str(tmp_path)))
    assert (tmp_path / tx.LOCK_NAME).exists()
    assert (tmp_path / drv.SIDECAR_NAME).exists()
    assert not (tmp_path / "wiki" / "a.md").exists()
    (tmp_path / tx.LOCK_NAME).unlink()


def test_apply_finish_cross_cluster_combined_over_budget_rolls_back(tmp_path, capsys):
    _init_wiki_tiny_bytes(tmp_path)
    clusters = _begin_and_plan(
        tmp_path, ["wiki/a.md", "wiki/b.md", "wiki/c.md"], k="1")
    assert clusters == [["wiki/a.md"], ["wiki/b.md"], ["wiki/c.md"]]

    body = "x" * 40
    m0 = _manifest_file(tmp_path, "c0.json",
                        [{"rel_path": "wiki/a.md", "content": body}])
    m1 = _manifest_file(tmp_path, "c1.json",
                        [{"rel_path": "wiki/b.md", "content": body}])
    m2 = _manifest_file(tmp_path, "c2.json",
                        [{"rel_path": "wiki/c.md", "content": body}])

    rc = af.run_apply_finish_cli(
        [str(tmp_path), "fe_b", f"--txn={txn_of(tmp_path)}", "--manifest", m0, "--manifest", m1,
         "--manifest", m2])
    assert rc == 1
    captured = capsys.readouterr()
    assert json.loads(captured.out) == {"rolled_back": True}
    assert "REJECTED budget" in captured.err
    assert not (tmp_path / "wiki" / "a.md").exists()
    assert not (tmp_path / "wiki" / "b.md").exists()
    assert not (tmp_path / "wiki" / "c.md").exists()
    assert not (tmp_path / drv.SIDECAR_NAME).exists()
    assert not (tmp_path / tx.LOCK_NAME).exists()
    assert not (tmp_path / tx.JOURNAL_DIR).exists()


def test_apply_finish_cross_cluster_under_combined_budget_succeeds(tmp_path, capsys):
    _init_wiki(tmp_path)
    _begin_and_plan(tmp_path, ["wiki/a.md", "wiki/b.md", "wiki/c.md"], k="1")

    body = "x" * 40
    m0 = _manifest_file(tmp_path, "g0.json",
                        [{"rel_path": "wiki/a.md", "content": body}])
    m1 = _manifest_file(tmp_path, "g1.json",
                        [{"rel_path": "wiki/b.md", "content": body}])
    m2 = _manifest_file(tmp_path, "g2.json",
                        [{"rel_path": "wiki/c.md", "content": body}])

    rc = af.run_apply_finish_cli(
        [str(tmp_path), "fe_b", f"--txn={txn_of(tmp_path)}", "--manifest", m0, "--manifest", m1,
         "--manifest", m2])
    assert rc == 0, (
        "the same three manifests commit under the default budget, so the sibling "
        "test fails on the cross-cluster carry and not on a per-cluster limit"
    )
    assert (tmp_path / "wiki" / "a.md").read_text(encoding="utf-8") == body
    assert (tmp_path / "wiki" / "b.md").read_text(encoding="utf-8") == body
    assert (tmp_path / "wiki" / "c.md").read_text(encoding="utf-8") == body


def _new_wiki(tmp_path, name):
    root = tmp_path / name
    root.mkdir()
    _init_wiki(root)
    return root


def _begin_derived(root, monkeypatch):
    monkeypatch.setattr(cc_log_project, "extract_owned",
                        lambda sid, *, ledger: [])
    monkeypatch.setattr(
        cc_log_project, "project_from_turns",
        lambda wiki_root, sid, turn_list, *, ledger:
            cc_log_project.ProjectionResult(markdown="# CC Session transcript\n"))
    drv.begin(str(root), "sid-a", kind="fe_b_prime")


def _unmet(*checks):
    return [label for label, holds in checks if not holds]


def _run_cli(argv, capsys):
    capsys.readouterr()
    rc = af.run_apply_finish_cli([argv[0], argv[1], f"--txn={txn_of(argv[0])}", *argv[2:]])
    return rc, capsys.readouterr()


def test_apply_finish_cli_commits_an_empty_plan_without_manifest(tmp_path, capsys):
    _init_wiki(tmp_path)
    assert _begin_and_plan(tmp_path, []) == []
    rc, captured = _run_cli([str(tmp_path), "fe_b"], capsys)
    raws = [p for p in (tmp_path / "raw").glob("*") if p.is_file()]
    entries = [line for line in (tmp_path / "log.md").read_text(
        encoding="utf-8").splitlines() if line.startswith("## [")]
    unmet = _unmet(
        ("an empty plan needs no manifest and exits 0", rc == 0),
        ("stdout reports the empty commit",
         captured.out.strip() == json.dumps({"clusters": [], "committed": True})),
        ("no sidecar is left", not (tmp_path / drv.SIDECAR_NAME).exists()),
        ("no lock is left", not (tmp_path / tx.LOCK_NAME).exists()),
        ("no journal is left", not (tmp_path / tx.JOURNAL_DIR).exists()),
        ("the raw snapshot is kept when no page is written", len(raws) == 1),
        ("the commit appends exactly one log entry", len(entries) == 1),
    )
    assert not unmet, f"an empty plan must commit without a manifest; unmet: {unmet}"


def test_apply_finish_cli_without_manifest_against_planned_clusters_rejects_and_rolls_back(
        tmp_path, capsys):
    _init_wiki(tmp_path)
    _begin_and_plan(tmp_path, ["wiki/a.md"])
    rc, captured = _run_cli([str(tmp_path), "fe_b"], capsys)
    raws = [p for p in (tmp_path / "raw").glob("*") if p.is_file()]
    unmet = _unmet(
        ("a planned cluster with no manifest exits 1", rc == 1),
        ("the rejection names the manifest_count gate",
         "REJECTED manifest_count" in captured.err),
        ("the rejection reports the rollback on stdout",
         captured.out.strip() == json.dumps({"rolled_back": True})),
        ("no lock is left", not (tmp_path / tx.LOCK_NAME).exists()),
        ("no sidecar is left", not (tmp_path / drv.SIDECAR_NAME).exists()),
        ("the rollback removes the raw snapshot written by begin", raws == []),
    )
    assert not unmet, (
        f"a planned cluster with no manifest must be rejected; unmet: {unmet}")


_LOG_OLD = (
    "# Release log\n\n"
    "Current state (checked 2026-08-01).\n\n"
    "- 2026-04-01: A was merged\n"
    "- 2026-05-02: B was released\n"
)

_UPDATE_TARGETS = [
    ("fe_b", "wiki/release-log.md"),
    ("fe_b_prime", "wiki/derived/release-log.md"),
]


def _seed_page(root, rel, text):
    page = root / rel
    page.parent.mkdir(parents=True, exist_ok=True)
    page.write_text(text, encoding="utf-8")
    return page


def _open_update(tmp_path, monkeypatch, name, origin, rel, old_text):
    root = _new_wiki(tmp_path, name)
    page = _seed_page(root, rel, old_text) if old_text is not None else root / rel
    if origin == "fe_b_prime":
        _begin_derived(root, monkeypatch)
        drv.plan_fanout(str(root), stage1_file(str(root), [rel]), txn=txn_of(str(root)))
    else:
        _begin_and_plan(root, [rel])
    return root, page


def _apply_one(root, origin, rel, content, name, capsys):
    manifest = _manifest_file(root, name, [{"rel_path": rel, "content": content}])
    return _run_cli([str(root), origin, "--manifest", manifest], capsys)


def _expected_page(origin, body):
    if origin == "fe_b":
        return body
    return "---\nprovenance: derived\nderived_origin: cc-log\ndoc_type: transcript\n---\n" + body


def _no_transaction_left(root):
    return _unmet(
        ("no lock is left", not (root / tx.LOCK_NAME).exists()),
        ("no sidecar is left", not (root / drv.SIDECAR_NAME).exists()),
        ("no journal is left", not (root / tx.JOURNAL_DIR).exists()),
    )


_HEADING = "## Earlier dated lines"


def _carried_lines(err):
    return [line for line in err.splitlines() if line.startswith("CARRIED ")]


@pytest.mark.parametrize("origin,rel", _UPDATE_TARGETS)
def test_apply_finish_commits_an_update_that_keeps_every_dated_line(
        tmp_path, monkeypatch, capsys, origin, rel):
    root, page = _open_update(tmp_path, monkeypatch, "keeps", origin, rel, _LOG_OLD)
    rewritten = (
        "# Release log\n\n"
        "Current state (checked 2026-09-01).\n\n"
        "    - 2026-04-01:  A was merged   \n"
        "- 2026-05-02:\tB was released\n"
        "- 2026-09-01: C was shipped\n"
    )
    rc, captured = _apply_one(root, origin, rel, rewritten, "keeps.json", capsys)
    unmet = _unmet(
        ("an update that keeps both dated lines exits 0", rc == 0),
        ("the update is committed",
         json.loads(captured.out).get("committed") is True),
        ("the page carries the rewritten text, whitespace changes included",
         page.read_text(encoding="utf-8") == _expected_page(origin, rewritten)),
        ("nothing is added back, so stderr reports no carried line",
         _carried_lines(captured.err) == []),
    )
    assert not unmet, (
        "rewording the statements and respacing the dated lines must pass; "
        f"unmet: {unmet}")


@pytest.mark.parametrize("origin,rel", _UPDATE_TARGETS)
def test_apply_finish_commits_an_update_that_drops_a_dated_line_with_the_line_added_back(
        tmp_path, monkeypatch, capsys, origin, rel):
    root, page = _open_update(tmp_path, monkeypatch, "drops", origin, rel, _LOG_OLD)
    dropping = (
        "# Release log\n\n"
        "Current state (checked 2026-09-01).\n\n"
        "- 2026-05-02: B was released\n"
    )
    rc, captured = _apply_one(root, origin, rel, dropping, "drops.json", capsys)
    carried = dropping + "\n" + _HEADING + "\n\n- 2026-04-01: A was merged\n"
    unmet = _unmet(
        ("an update that drops a dated line exits 0", rc == 0),
        ("stdout keeps the success shape",
         json.loads(captured.out) == {
             "clusters": [{"ordinal": 0, "written": [rel]}], "committed": True}),
        ("the stored page ends with the heading and the dropped line",
         page.read_text(encoding="utf-8") == _expected_page(origin, carried)),
        ("stderr reports one carried line: the page, 1 added of 2",
         _carried_lines(captured.err) == [f"CARRIED history {rel} 1 of 2"]),
        ("no rejection is reported", "REJECTED" not in captured.err),
        *[(label, False) for label in _no_transaction_left(root)],
    )
    assert not unmet, (
        f"dropping a dated line from an existing page is added back, not rejected; unmet: {unmet}")


@pytest.mark.parametrize("origin,rel", _UPDATE_TARGETS)
def test_apply_finish_adds_nothing_to_a_page_that_has_no_existing_content(
        tmp_path, monkeypatch, capsys, origin, rel):
    root, page = _open_update(tmp_path, monkeypatch, "fresh", origin, rel, None)
    content = "# Fresh\n\n- 2026-04-01: only the new text\n"
    rc, captured = _apply_one(root, origin, rel, content, "fresh.json", capsys)
    assert rc == 0 and page.read_text(encoding="utf-8") == _expected_page(origin, content), (
        "a page with no existing content has no dated line to keep, so it is written as given")
    assert _carried_lines(captured.err) == [], (
        "a page with no existing content reports nothing")


def test_apply_finish_counts_dated_lines_outside_front_matter_and_fences_only(
        tmp_path, monkeypatch, capsys):
    old = (
        "---\ndates:\n  - 2026-01-01\n---\n"
        "# Notes\n\n"
        "```\n- 2026-02-02: inside a fence\n```\n\n"
        "- 2026-03-03: outside\n"
    )
    rel = "wiki/notes.md"
    keeps_root, keeps_page = _open_update(
        tmp_path, monkeypatch, "skips", "fe_b", rel, old)
    kept = "# Notes\n\n- 2026-03-03: outside\n"
    rc_kept, kept_out = _apply_one(keeps_root, "fe_b", rel, kept, "skips.json", capsys)

    drops_root, drops_page = _open_update(
        tmp_path, monkeypatch, "counts", "fe_b", rel, old)
    dropped = "# Notes\n\nnothing dated\n"
    rc_dropped, carried_out = _apply_one(
        drops_root, "fe_b", rel, dropped, "counts.json", capsys)

    unmet = _unmet(
        ("dropping the front matter and the fenced dated line adds nothing",
         rc_kept == 0 and keeps_page.read_text(encoding="utf-8") == kept
         and _carried_lines(kept_out.err) == []),
        ("dropping the dated line outside both adds that line alone: 1 of 1",
         rc_dropped == 0
         and _carried_lines(carried_out.err) == [f"CARRIED history {rel} 1 of 1"]
         and drops_page.read_text(encoding="utf-8")
         == dropped + "\n" + _HEADING + "\n\n- 2026-03-03: outside\n"),
    )
    assert not unmet, (
        f"only dated lines outside front matter and fences are added back; unmet: {unmet}")


def test_apply_finish_adds_one_line_when_a_repeated_dated_line_keeps_one_copy(
        tmp_path, monkeypatch, capsys):
    rel = "wiki/repeat.md"
    old = "- 2026-04-01: A was merged\n- 2026-04-01: A was merged\n"
    root, page = _open_update(tmp_path, monkeypatch, "repeat", "fe_b", rel, old)
    one_copy = "- 2026-04-01: A was merged\n"
    rc, captured = _apply_one(root, "fe_b", rel, one_copy, "repeat.json", capsys)
    assert rc == 0 and _carried_lines(captured.err) == [f"CARRIED history {rel} 1 of 2"], (
        "one copy of a line that appeared twice leaves the second copy to be added back")
    assert page.read_text(encoding="utf-8") == (
        one_copy + "\n" + _HEADING + "\n\n- 2026-04-01: A was merged\n")


def test_apply_finish_adds_back_a_dated_line_whose_date_is_followed_by_text_but_not_by_a_digit(
        tmp_path, monkeypatch, capsys):
    rel = "wiki/suffix.md"
    old = (
        "# Notes\n\n"
        "- 2026-04-01\u306bA\u3092\u30de\u30fc\u30b8\u3057\u305f\n"
        "- 2026-04-02T09:00 B was released\n"
        "- 2026-04-010 C is not a date\n"
    )
    runs = {}
    for name, new in {
        "overflow": old.replace("- 2026-04-010 C is not a date\n", ""),
        "particle": old.replace("- 2026-04-01\u306bA\u3092\u30de\u30fc\u30b8\u3057\u305f\n", ""),
        "time": old.replace("- 2026-04-02T09:00 B was released\n", ""),
    }.items():
        root, page = _open_update(tmp_path, monkeypatch, name, "fe_b", rel, old)
        rc, captured = _apply_one(root, "fe_b", rel, new, f"{name}.json", capsys)
        runs[name] = (rc, _carried_lines(captured.err),
                      page.read_text(encoding="utf-8"), new)

    tail = "\n" + _HEADING + "\n\n"
    unmet = _unmet(
        ("dropping the line whose date runs on into more digits adds nothing",
         runs["overflow"][0] == 0 and runs["overflow"][1] == []
         and runs["overflow"][2] == runs["overflow"][3]),
        ("dropping the line whose date is followed by a particle adds that line: 1 of 2",
         runs["particle"][0] == 0
         and runs["particle"][1] == [f"CARRIED history {rel} 1 of 2"]
         and runs["particle"][2]
         == runs["particle"][3] + tail + "- 2026-04-01\u306bA\u3092\u30de\u30fc\u30b8\u3057\u305f\n"),
        ("dropping the line whose date is followed by a time adds that line: 1 of 2",
         runs["time"][0] == 0
         and runs["time"][1] == [f"CARRIED history {rel} 1 of 2"]
         and runs["time"][2]
         == runs["time"][3] + tail + "- 2026-04-02T09:00 B was released\n"),
    )
    assert not unmet, (
        "a bullet line that starts with YYYY-MM-DD is a dated line whatever text "
        f"follows the date, unless a further digit does; unmet: {unmet}")


def test_apply_finish_commits_every_cluster_when_a_later_cluster_drops_dated_lines(
        tmp_path, capsys):
    root = _new_wiki(tmp_path, "two")
    rel = "wiki/release-log.md"
    page = _seed_page(root, rel, _LOG_OLD)
    clusters = _begin_and_plan(root, ["wiki/a.md", rel], k="1")
    assert clusters == [["wiki/a.md"], [rel]]
    m0 = _manifest_file(root, "two0.json",
                        [{"rel_path": "wiki/a.md", "content": "# A"}])
    m1 = _manifest_file(root, "two1.json",
                        [{"rel_path": rel,
                          "content": "# Release log\n"}])
    rc, captured = _run_cli(
        [str(root), "fe_b", "--manifest", m0, "--manifest", m1], capsys)
    unmet = _unmet(
        ("the run exits 0", rc == 0),
        ("stdout lists both clusters as committed",
         json.loads(captured.out) == {
             "clusters": [{"ordinal": 0, "written": ["wiki/a.md"]},
                          {"ordinal": 1, "written": [rel]}],
             "committed": True}),
        ("the first cluster's page is on disk",
         (root / "wiki" / "a.md").read_text(encoding="utf-8") == "# A"),
        ("the later cluster's page holds both dated lines under the heading",
         page.read_text(encoding="utf-8") == (
             "# Release log\n\n" + _HEADING + "\n\n"
             "- 2026-04-01: A was merged\n- 2026-05-02: B was released\n")),
        ("stderr reports the later page: 2 added of 2",
         _carried_lines(captured.err) == [f"CARRIED history {rel} 2 of 2"]),
        *[(label, False) for label in _no_transaction_left(root)],
    )
    assert not unmet, (
        f"a dated-line drop in any cluster does not stop the run; unmet: {unmet}")


def test_apply_finish_leaves_a_target_outside_wiki_to_the_write_gate(
        tmp_path, capsys):
    root = _new_wiki(tmp_path, "outside")
    secret = tmp_path / "outside-log.md"
    secret.write_text("- 2026-04-01: not a wiki page\n", encoding="utf-8")
    rel = "../outside-log.md"
    _begin_and_plan(root, [rel])
    rc, captured = _apply_one(root, "fe_b", rel, "# Replaced\n", "outside.json", capsys)
    unmet = _unmet(
        ("the run exits 1", rc == 1),
        ("the write gate names the traversal", "REJECTED traversal" in captured.err),
        ("the dated-line carry never reads outside wiki/",
         _carried_lines(captured.err) == []
         and "not a wiki page" not in captured.err),
    )
    assert not unmet, (
        f"a target outside wiki/ is the write gate's to reject; unmet: {unmet}")


def test_apply_finish_applying_a_carried_page_again_adds_nothing_and_reports_nothing(
        tmp_path, monkeypatch, capsys):
    rel = "wiki/release-log.md"
    root, page = _open_update(tmp_path, monkeypatch, "again", "fe_b", rel, _LOG_OLD)
    rc_first, first = _apply_one(
        root, "fe_b", rel, "# Release log\n", "again0.json", capsys)
    carried = page.read_text(encoding="utf-8")
    _begin_and_plan(root, [rel], note=" again")
    rc_second, second = _apply_one(root, "fe_b", rel, carried, "again1.json", capsys)
    unmet = _unmet(
        ("the first run adds both dated lines",
         rc_first == 0
         and _carried_lines(first.err) == [f"CARRIED history {rel} 2 of 2"]),
        ("the second run exits 0", rc_second == 0),
        ("the second run reports no carried line", _carried_lines(second.err) == []),
        ("the page is unchanged by the second run",
         page.read_text(encoding="utf-8") == carried),
        ("the heading appears once", carried.count(_HEADING) == 1),
    )
    assert not unmet, (
        f"applying a page that already holds the added lines changes nothing; unmet: {unmet}")


def test_apply_finish_adds_lines_without_a_second_heading_when_the_last_heading_is_the_fixed_one(
        tmp_path, monkeypatch, capsys):
    rel = "wiki/release-log.md"
    root, page = _open_update(tmp_path, monkeypatch, "heading", "fe_b", rel, _LOG_OLD)
    new = "# Release log\n\n" + _HEADING + "\n\n- 2026-05-02: B was released\n"
    rc, captured = _apply_one(root, "fe_b", rel, new, "heading.json", capsys)
    assert rc == 0 and _carried_lines(captured.err) == [f"CARRIED history {rel} 1 of 2"]
    assert page.read_text(encoding="utf-8") == new + "- 2026-04-01: A was merged\n", (
        "the missing line goes under the heading the page already ends with")


def test_apply_finish_closes_an_unclosed_fence_before_the_added_lines(
        tmp_path, monkeypatch, capsys):
    rel = "wiki/release-log.md"
    root, page = _open_update(tmp_path, monkeypatch, "fence", "fe_b", rel, _LOG_OLD)
    new = "# Release log\n\n```\nnot closed\n"
    rc, captured = _apply_one(root, "fe_b", rel, new, "fence.json", capsys)
    assert rc == 0 and _carried_lines(captured.err) == [f"CARRIED history {rel} 2 of 2"]
    assert page.read_text(encoding="utf-8") == (
        new + "```\n\n" + _HEADING + "\n\n"
        "- 2026-04-01: A was merged\n- 2026-05-02: B was released\n"), (
        "the added lines sit outside the fence, so they count as dated lines")


def test_apply_finish_adds_lines_with_crlf_when_the_new_content_uses_crlf(
        tmp_path, monkeypatch, capsys):
    rel = "wiki/derived/release-log.md"
    root, page = _open_update(
        tmp_path, monkeypatch, "crlf", "fe_b_prime", rel, _LOG_OLD)
    page.write_bytes(_LOG_OLD.replace("\n", "\r\n").encode("utf-8"))
    new = "# Release log\r\n\r\n- 2026-05-02: B was released\r\n"
    rc, captured = _apply_one(root, "fe_b_prime", rel, new, "crlf.json", capsys)
    front = ("---\r\nprovenance: derived\r\nderived_origin: cc-log\r\n"
             "doc_type: transcript\r\n---\r\n")
    expected = front + new + "\r\n" + _HEADING + "\r\n\r\n- 2026-04-01: A was merged\r\n"
    assert rc == 0 and _carried_lines(captured.err) == [f"CARRIED history {rel} 1 of 2"]
    assert page.read_bytes() == expected.encode("utf-8"), (
        "every line break of the stored page, the added ones included, is CRLF")


def test_apply_finish_counts_the_added_lines_toward_max_bytes(tmp_path, capsys):
    root = tmp_path / "budget"
    root.mkdir()
    _init_wiki_tiny_bytes(root)
    rel = "wiki/release-log.md"
    line = "- 2026-04-01: " + "x" * 60 + "\n"
    page = _seed_page(root, rel, line)
    _begin_and_plan(root, [rel])
    new = "# A\n"
    rc, captured = _apply_one(root, "fe_b", rel, new, "budget.json", capsys)
    unmet = _unmet(
        ("the update with the line kept fits max_bytes",
         len((new + line).encode("utf-8")) <= 100),
        ("the run exits 1", rc == 1),
        ("the rejection names the budget gate", "REJECTED budget" in captured.err),
        ("the rejection reports the rollback on stdout",
         captured.out.strip() == json.dumps({"rolled_back": True})),
        ("no carried line is reported on a rolled-back run",
         _carried_lines(captured.err) == []),
        ("the existing page is untouched", page.read_text(encoding="utf-8") == line),
        *[(label, False) for label in _no_transaction_left(root)],
    )
    assert not unmet, (
        f"the added lines count toward max_bytes with the rest of the page; unmet: {unmet}")


def test_apply_finish_reports_no_carried_line_when_a_later_manifest_rolls_the_run_back(
        tmp_path, monkeypatch, capsys):
    root = _new_wiki(tmp_path, "rollback")
    rel = "wiki/derived/release-log.md"
    page = _seed_page(root, rel, _LOG_OLD)
    _begin_derived(root, monkeypatch)
    state = drv._read_sidecar(root)
    state["apply_fanout_k"] = 1
    drv._write_sidecar(root, state)
    drv.plan_fanout(str(root), stage1_file(str(root), [rel, "wiki/derived/b.md"]), txn=txn_of(str(root)))
    state = drv._read_sidecar(root)
    state["planned_clusters"][1] = ["wiki/b.md"]
    drv._write_sidecar(root, state)
    m0 = _manifest_file(root, "rb0.json",
                        [{"rel_path": rel, "content": "# Release log\n"}])
    m1 = _manifest_file(root, "rb1.json",
                        [{"rel_path": "wiki/b.md", "content": "# B"}])
    rc, captured = _run_cli(
        [str(root), "fe_b_prime", "--manifest", m0, "--manifest", m1], capsys)
    unmet = _unmet(
        ("the run exits 1", rc == 1),
        ("the write gate rejects the second manifest",
         "REJECTED cross_namespace" in captured.err),
        ("the rejection reports the rollback on stdout",
         captured.out.strip() == json.dumps({"rolled_back": True})),
        ("no carried line is reported on a rolled-back run",
         _carried_lines(captured.err) == []),
        ("the first manifest's page is restored",
         page.read_text(encoding="utf-8") == _LOG_OLD),
        *[(label, False) for label in _no_transaction_left(root)],
    )
    assert not unmet, (
        f"a rolled-back run leaves the page as it was and reports nothing; unmet: {unmet}")


def test_apply_finish_reports_no_carried_line_when_the_closing_finish_fails(
        tmp_path, monkeypatch, capsys):
    rel = "wiki/release-log.md"
    root, page = _open_update(tmp_path, monkeypatch, "finishfail", "fe_b", rel, _LOG_OLD)
    commits = []

    def failing_commit(wiki_root, message):
        commits.append(message)
        raise drv.DriverOpError("commit failed")

    monkeypatch.setattr(tx, "commit", failing_commit)
    rc, captured = _apply_one(
        root, "fe_b", rel, "# Release log\n", "finishfail.json", capsys)
    unmet = _unmet(
        ("the closing finish reached its commit exactly once", len(commits) == 1),
        ("the run exits 3", rc == 3),
        ("stderr carries the commit error", "commit failed" in captured.err),
        ("no carried line is reported when the commit did not happen",
         _carried_lines(captured.err) == []),
        ("the existing page is restored", page.read_text(encoding="utf-8") == _LOG_OLD),
        *[(label, False) for label in _no_transaction_left(root)],
    )
    assert not unmet, (
        f"a carried line is reported only after the commit succeeded; unmet: {unmet}")


def test_apply_finish_reports_carried_lines_in_cluster_order_not_path_order(
        tmp_path, capsys):
    root = _new_wiki(tmp_path, "order")
    first, second = "wiki/z.md", "wiki/a.md"
    _seed_page(root, first, _LOG_OLD)
    _seed_page(root, second,
               "- 2026-01-01: one\n- 2026-02-02: two\n- 2026-03-03: three\n")
    clusters = _begin_and_plan(root, [first, second], k="1")
    m0 = _manifest_file(root, "order0.json", [{"rel_path": first, "content": "# Z\n"}])
    m1 = _manifest_file(root, "order1.json", [{"rel_path": second, "content": "# A\n"}])
    rc, captured = _run_cli(
        [str(root), "fe_b", "--manifest", m0, "--manifest", m1], capsys)
    unmet = _unmet(
        ("the first cluster holds the path that sorts last",
         clusters == [[first], [second]]),
        ("the run exits 0", rc == 0),
        ("stderr lists the first cluster's page before the second cluster's page",
         _carried_lines(captured.err) == [
             f"CARRIED history {first} 2 of 2", f"CARRIED history {second} 3 of 3"]),
    )
    assert not unmet, (
        f"carried lines follow the manifest order across clusters; unmet: {unmet}")


_OMISSION_CASES = [
    ([{"rel_path": "wiki/a.md", "content": "# A"}], ["wiki/b.md"]),
    ([], ["wiki/a.md", "wiki/b.md"]),
]


@pytest.mark.parametrize("entries,omitted", _OMISSION_CASES, ids=["subset", "empty"])
def test_apply_finish_rejects_a_manifest_that_omits_a_planned_page(
        tmp_path, entries, omitted):
    _init_wiki(tmp_path)
    clusters = _begin_and_plan(tmp_path, ["wiki/a.md", "wiki/b.md"], k="10")
    assert clusters == [["wiki/a.md", "wiki/b.md"]]
    log_before = (tmp_path / "log.md").read_text(encoding="utf-8")
    m0 = _manifest_file(tmp_path, "omit.json", entries)

    with pytest.raises(af.ApplyFinishRejected) as ei:
        af.apply_finish(str(tmp_path), "fe_b", [m0], txn=txn_of(str(tmp_path)))

    raws = [p for p in (tmp_path / "raw").glob("*") if p.is_file()]
    unmet = _unmet(
        ("the rejection names the cluster_pageset gate",
         ei.value.gate == "cluster_pageset"),
        ("the reason says the manifest omits planned pages",
         "omits planned rel_path" in ei.value.reason),
        ("the reason lists every omitted page",
         all(p in ei.value.reason for p in omitted)),
        ("no page is written", not (tmp_path / "wiki" / "a.md").exists()),
        ("the raw snapshot written by begin is removed", raws == []),
        ("no sidecar is left", not (tmp_path / drv.SIDECAR_NAME).exists()),
        ("no lock is left", not (tmp_path / tx.LOCK_NAME).exists()),
        ("no journal is left", not (tmp_path / tx.JOURNAL_DIR).exists()),
        ("no ledger is written", not (tmp_path / ledger.LEDGER_NAME).exists()),
        ("the log is untouched",
         (tmp_path / "log.md").read_text(encoding="utf-8") == log_before),
    )
    assert not unmet, (
        f"a manifest that omits a planned page must be rejected; unmet: {unmet}")


def test_apply_finish_rejects_an_omission_in_a_later_cluster_before_any_write(
        tmp_path, capsys):
    _init_wiki(tmp_path)
    clusters = _begin_and_plan(tmp_path, ["wiki/a.md", "wiki/b.md"], k="1")
    assert clusters == [["wiki/a.md"], ["wiki/b.md"]]
    m0 = _manifest_file(tmp_path, "c0.json",
                        [{"rel_path": "wiki/a.md", "content": "# A"}])
    m1 = _manifest_file(tmp_path, "c1.json", [])

    rc, captured = _run_cli(
        [str(tmp_path), "fe_b", "--manifest", m0, "--manifest", m1], capsys)

    unmet = _unmet(
        ("the run exits 1", rc == 1),
        ("the rejection names cluster 1",
         "REJECTED cluster_pageset manifest[1] omits planned rel_path(s) of "
         "cluster 1: ['wiki/b.md']" in captured.err),
        ("stdout reports the rollback",
         captured.out.strip() == json.dumps({"rolled_back": True})),
        ("the earlier cluster's page is not written",
         not (tmp_path / "wiki" / "a.md").exists()),
        ("no sidecar is left", not (tmp_path / drv.SIDECAR_NAME).exists()),
    )
    assert not unmet, (
        f"an omission in cluster 1 must reject the whole run; unmet: {unmet}")
