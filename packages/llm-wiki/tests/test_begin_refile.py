import json
from pathlib import Path

import pytest

from txn_support import txn_of
from llmwiki.core import wiki_log
from llmwiki.ingest import cc_log_project
from llmwiki.ingest import ingest_driver as drv
from llmwiki.ingest import ledger
from llmwiki.ingest import pi_log_project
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

_KINDS = [drv.ORIGIN_FE_B_PRIME, drv.ORIGIN_FE_PI_LOG]


def _init_wiki(tmp_path):
    root = tmp_path / "wiki"
    root.mkdir()
    (root / ".llmwiki").write_text("version: 1\nschema: SCHEMA.md\n",
                                   encoding="utf-8")
    (root / "SCHEMA.md").write_text(_SCHEMA, encoding="utf-8")
    (root / "index.md").write_text("# Index\n", encoding="utf-8")
    (root / "log.md").write_text("# Log\n", encoding="utf-8")
    return root


def _turn(kind, role, text):
    turn_hash = ledger.compute_hash(role, text)
    if kind == drv.ORIGIN_FE_B_PRIME:
        speaker = "Human" if role == "user" else "Assistant"
        return {"role": role, "uuid": f"u-{turn_hash[:6]}",
                "ts": "2026-12-01T00:00:00", "projected_text": text,
                "hash": turn_hash, "speaker": speaker,
                "speaker_check": ledger.compute_hash(speaker, turn_hash)}
    return {"id": f"i-{turn_hash[:6]}", "parentId": "", "role": role,
            "ts": "2026-12-01T00:00:00", "text": text, "hash": turn_hash}


def _turns_file(tmp_path, name, sid, kind, turns):
    path = tmp_path / f"{name}.json"
    path.write_text(json.dumps({"sid": sid, "origin": kind, "turns": turns}),
                    encoding="utf-8")
    return str(path)


def _begin(root, sid, kind, turns_path, **kw):
    return drv.begin(str(root), sid, kind=kind, turns=turns_path, **kw)


def _commit(root, title=None):
    return drv.finish(str(root), "success", title=title, txn=txn_of(str(root)))


def _raw_text(root, out):
    return (root / out["raw_rel_path"]).read_text(encoding="utf-8")


def _ledger_hashes(root):
    return [json.loads(line)["hash"] for line in ledger.read_ledger_lines(root)]


def _quiet(root):
    return (not (root / tx.LOCK_NAME).exists()
            and not (root / drv.SIDECAR_NAME).exists())


@pytest.mark.parametrize("kind", _KINDS)
def test_refile_after_commit_keeps_the_transaction_open_on_the_existing_raw(
        tmp_path, kind):
    root = _init_wiki(tmp_path)
    turns = [_turn(kind, "user", "decide the cache policy"),
             _turn(kind, "assistant", "keep entries for one hour")]
    tf = _turns_file(tmp_path, "t", "sid-a", kind, turns)
    first = _begin(root, "sid-a", kind, tf)
    _commit(root)
    assert (root / first["raw_rel_path"]).exists()

    again = _begin(root, "sid-a", kind, tf, refile=True)

    assert again["raw_rel_path"] == first["raw_rel_path"]
    assert again["reused_raw"] is True
    assert again["refiled"] == 2
    assert again["ledger_skipped"] == 0
    assert again["dedup_noop"] is False, (
        "a refile of an unchanged session projects the raw that exists, and "
        "must not take the exit that closes the transaction")
    assert again["auto_closed"] is False
    assert (root / tx.LOCK_NAME).exists()
    state = json.loads((root / drv.SIDECAR_NAME).read_text(encoding="utf-8"))
    assert state["refile"] is True
    assert state["pending_ledger_entries"] == []
    assert state["fe_hash"] == first["raw_rel_path"].split("/")[-1][:-3]
    catalog = again["catalog_path"]
    assert Path(catalog).is_file(), (
        "the catalog Stage1 reads is written for the reused raw too")
    assert Path(again["stage1_blob_path"]).parent == Path(catalog).parent
    drv.abort(str(root), txn=txn_of(str(root)))
    assert (root / first["raw_rel_path"]).exists(), (
        "the reused raw is not journaled, so aborting the refile leaves it")
    assert _quiet(root)


@pytest.mark.parametrize("kind", _KINDS)
def test_without_refile_held_turns_are_skipped_and_the_keys_are_zero(
        tmp_path, kind):
    root = _init_wiki(tmp_path)
    turns = [_turn(kind, "user", "one"), _turn(kind, "assistant", "two")]
    tf = _turns_file(tmp_path, "t", "sid-a", kind, turns)
    first = _begin(root, "sid-a", kind, tf)
    assert first["refiled"] == 0
    assert first["reused_raw"] is False
    _commit(root)
    rerun = _begin(root, "sid-a", kind, tf)
    assert rerun["refiled"] == 0
    assert rerun["reused_raw"] is False
    assert rerun["ledger_skipped"] == 2
    drv.abort(str(root), txn=txn_of(str(root)))
    assert _quiet(root)


@pytest.mark.parametrize("kind", _KINDS)
def test_without_refile_an_existing_raw_still_closes_itself(tmp_path, kind):
    root = _init_wiki(tmp_path)
    turns = [_turn(kind, "user", "one"), _turn(kind, "assistant", "two")]
    tf = _turns_file(tmp_path, "t", "sid-a", kind, turns)
    first = _begin(root, "sid-a", kind, tf)
    _commit(root)
    ledger.ledger_path(root).unlink()
    rerun = _begin(root, "sid-a", kind, tf)
    assert rerun["raw_rel_path"] == first["raw_rel_path"]
    assert rerun["dedup_noop"] is True
    assert rerun["auto_closed"] is True
    assert rerun["reused_raw"] is False
    assert _quiet(root)


@pytest.mark.parametrize("kind", _KINDS)
def test_refile_shows_own_turns_again_and_still_drops_another_sessions_turns(
        tmp_path, kind):
    root = _init_wiki(tmp_path)
    mine = _turn(kind, "user", "my own earlier question")
    theirs = _turn(kind, "assistant", "an answer another session owns")
    fresh = _turn(kind, "user", "a question nobody filed")
    ledger.append_entries(root, [
        ledger.LedgerEntry(mine["hash"], "sid-a", "u1", "t1"),
        ledger.LedgerEntry(theirs["hash"], "sid-b", "u2", "t2"),
    ])
    tf = _turns_file(tmp_path, "t", "sid-a", kind, [mine, theirs, fresh])

    out = _begin(root, "sid-a", kind, tf, refile=True)

    raw = _raw_text(root, out)
    assert "my own earlier question" in raw
    assert "a question nobody filed" in raw
    assert "an answer another session owns" not in raw, (
        "refile ignores only the ledger rows the current session owns")
    assert out["refiled"] == 1
    assert out["ledger_skipped"] == 1
    assert out["reused_raw"] is False
    state = json.loads((root / drv.SIDECAR_NAME).read_text(encoding="utf-8"))
    assert [e["hash"] for e in state["pending_ledger_entries"]] == [
        fresh["hash"]]
    drv.abort(str(root), txn=txn_of(str(root)))


@pytest.mark.parametrize("kind", _KINDS)
def test_refile_in_a_batch_does_not_show_the_shared_prefix_again(
        tmp_path, kind):
    root = _init_wiki(tmp_path)
    shared = _turn(kind, "user", "a prefix both sessions carry")
    only_a = _turn(kind, "assistant", "only the first session says this")
    only_b = _turn(kind, "assistant", "only the second session says this")
    tf_a = _turns_file(tmp_path, "ta", "sid-a", kind, [shared, only_a])
    tf_b = _turns_file(tmp_path, "tb", "sid-b", kind, [shared, only_b])
    _begin(root, "sid-a", kind, tf_a)
    _commit(root)
    second = _begin(root, "sid-b", kind, tf_b)
    assert second["ledger_skipped"] == 1
    _commit(root)

    refile_a = _begin(root, "sid-a", kind, tf_a, refile=True)
    raw_a = _raw_text(root, refile_a)
    drv.abort(str(root), txn=txn_of(str(root)))
    refile_b = _begin(root, "sid-b", kind, tf_b, refile=True)
    raw_b = _raw_text(root, refile_b)
    drv.abort(str(root), txn=txn_of(str(root)))

    assert "a prefix both sessions carry" in raw_a
    assert refile_a["refiled"] == 2
    assert "a prefix both sessions carry" not in raw_b, (
        "the shared turn belongs to the session that filed it first, so "
        "refiling the later session does not show it again")
    assert "only the second session says this" in raw_b
    assert refile_b["refiled"] == 1
    assert refile_b["ledger_skipped"] == 1


@pytest.mark.parametrize("kind", _KINDS)
def test_refile_finish_appends_only_new_hashes_and_titles_the_log_line(
        tmp_path, kind):
    root = _init_wiki(tmp_path)
    old = _turn(kind, "user", "already held by this session")
    fresh = _turn(kind, "assistant", "not held yet")
    ledger.append_entries(root, [
        ledger.LedgerEntry(old["hash"], "sid-a", "u1", "t1")])
    tf = _turns_file(tmp_path, "t", "sid-a", kind, [old, fresh])
    _begin(root, "sid-a", kind, tf, refile=True)
    fe_hash12 = json.loads(
        (root / drv.SIDECAR_NAME).read_text(encoding="utf-8"))["fe_hash"][:12]

    assert _commit(root) == {"committed": True}

    hashes = _ledger_hashes(root)
    assert sorted(hashes) == sorted([old["hash"], fresh["hash"]])
    assert len(hashes) == len(set(hashes)), (
        "a refile never adds a second row for a hash the ledger holds")
    assert ledger.read_ledger(root)[old["hash"]].first_sid == "sid-a"
    titles = [e.title for e in wiki_log.parse(root / "log.md")]
    assert titles[-1] == f"refile {fe_hash12}"


@pytest.mark.parametrize("kind", _KINDS)
def test_refile_of_an_unchanged_session_leaves_the_ledger_as_it_was(
        tmp_path, kind):
    root = _init_wiki(tmp_path)
    turns = [_turn(kind, "user", "q"), _turn(kind, "assistant", "a")]
    tf = _turns_file(tmp_path, "t", "sid-a", kind, turns)
    _begin(root, "sid-a", kind, tf)
    _commit(root)
    before = ledger.read_ledger_lines(root)
    _begin(root, "sid-a", kind, tf, refile=True)
    _commit(root)
    assert ledger.read_ledger_lines(root) == before
    assert _quiet(root)


@pytest.mark.parametrize("kind", _KINDS)
def test_refile_that_shows_no_turn_again_closes_like_a_dedup_noop(
        tmp_path, kind):
    root = _init_wiki(tmp_path)
    shared = _turn(kind, "user", "a turn the first session filed")
    tf_a = _turns_file(tmp_path, "ta", "sid-a", kind, [shared])
    tf_b = _turns_file(tmp_path, "tb", "sid-b", kind, [shared])
    _begin(root, "sid-a", kind, tf_a)
    _commit(root)
    plain = _begin(root, "sid-b", kind, tf_b)
    if not plain["dedup_noop"]:
        _commit(root)

    out = _begin(root, "sid-b", kind, tf_b, refile=True)

    assert out["refiled"] == 0
    assert out["reused_raw"] is False
    assert out["dedup_noop"] is True, (
        "with every held turn owned by another session there is nothing to "
        "show again, so Stage1 must not run on an empty transcript")
    assert _quiet(root)


def test_refile_with_fe_b_is_a_usage_error_and_locks_nothing(tmp_path):
    root = _init_wiki(tmp_path)
    src = tmp_path / "doc.txt"
    src.write_text("a document", encoding="utf-8")
    with pytest.raises(drv.DriverUsageError):
        drv.begin(str(root), str(src), kind="fe_b", refile=True)
    assert _quiet(root)


def test_cli_accepts_a_bare_refile_and_reports_the_keys(tmp_path, capsys):
    root = _init_wiki(tmp_path)
    kind = drv.ORIGIN_FE_PI_LOG
    turns = [_turn(kind, "user", "cli question")]
    tf = _turns_file(tmp_path, "t", "sid-a", kind, turns)
    rc = drv.main(["begin", str(root), "sid-a", f"--kind={kind}",
                   f"--turns={tf}", "--refile"])
    assert rc == 0
    out = json.loads(capsys.readouterr().out)
    assert out["refiled"] == 0
    assert out["reused_raw"] is False
    drv.abort(str(root), txn=txn_of(str(root)))


def test_cli_rejects_a_valued_refile(tmp_path):
    root = _init_wiki(tmp_path)
    kind = drv.ORIGIN_FE_PI_LOG
    tf = _turns_file(tmp_path, "t", "sid-a", kind,
                     [_turn(kind, "user", "q")])
    rc = drv.main(["begin", str(root), "sid-a", f"--kind={kind}",
                   f"--turns={tf}", "--refile=yes"])
    assert rc == drv.EX_USAGE
    assert _quiet(root)


def test_cli_refile_with_fe_b_exits_with_usage(tmp_path):
    root = _init_wiki(tmp_path)
    src = tmp_path / "doc.txt"
    src.write_text("a document", encoding="utf-8")
    rc = drv.main(["begin", str(root), str(src), "--kind=fe_b", "--refile"])
    assert rc == drv.EX_USAGE
    assert _quiet(root)


def test_cli_without_refile_is_unchanged_for_a_document(tmp_path, capsys):
    root = _init_wiki(tmp_path)
    src = tmp_path / "doc.txt"
    src.write_text("a document", encoding="utf-8")
    rc = drv.main(["begin", str(root), str(src), "--kind=fe_b"])
    assert rc == 0
    out = json.loads(capsys.readouterr().out)
    assert out["refiled"] == 0
    assert out["reused_raw"] is False
    drv.abort(str(root), txn=txn_of(str(root)))


@pytest.mark.parametrize("module,kind", [
    (cc_log_project, drv.ORIGIN_FE_B_PRIME),
    (pi_log_project, drv.ORIGIN_FE_PI_LOG),
])
def test_projector_without_refile_sid_reports_zero_refiled(
        tmp_path, module, kind):
    root = _init_wiki(tmp_path)
    held = _turn(kind, "user", "held")
    ledger.append_entries(root, [
        ledger.LedgerEntry(held["hash"], "sid-a", "u", "t")])
    res = module.project_from_turns(root, "sid-a", [held], ledger=ledger)
    assert res.refiled == 0
    assert res.ledger_skipped == 1
    assert res.novel_entries == []


@pytest.mark.parametrize("module,kind", [
    (cc_log_project, drv.ORIGIN_FE_B_PRIME),
    (pi_log_project, drv.ORIGIN_FE_PI_LOG),
])
def test_projector_with_refile_sid_renders_own_rows_and_skips_novel_entry(
        tmp_path, module, kind):
    root = _init_wiki(tmp_path)
    own = _turn(kind, "user", "own turn")
    other = _turn(kind, "assistant", "other turn")
    ledger.append_entries(root, [
        ledger.LedgerEntry(own["hash"], "sid-a", "u", "t"),
        ledger.LedgerEntry(other["hash"], "sid-b", "u", "t"),
    ])
    res = module.project_from_turns(root, "sid-a", [own, other],
                                    ledger=ledger, refile_sid="sid-a")
    assert "own turn" in res.markdown
    assert "other turn" not in res.markdown
    assert res.refiled == 1
    assert res.ledger_skipped == 1
    assert res.novel_entries == []


@pytest.mark.parametrize("module,kind", [
    (cc_log_project, drv.ORIGIN_FE_B_PRIME),
    (pi_log_project, drv.ORIGIN_FE_PI_LOG),
])
def test_refile_without_turns_file_reuses_the_raw_after_a_commit(
        tmp_path, monkeypatch, module, kind):
    root = _init_wiki(tmp_path)
    turns = [_turn(kind, "user", "single session question"),
             _turn(kind, "assistant", "single session answer")]
    monkeypatch.setattr(module, "extract_owned",
                        lambda sid, *, ledger: [dict(t) for t in turns])
    first = drv.begin(str(root), "sid-a", kind=kind)
    _commit(root)

    again = drv.begin(str(root), "sid-a", kind=kind, refile=True)

    assert again["raw_rel_path"] == first["raw_rel_path"]
    assert again["reused_raw"] is True
    assert again["refiled"] == 2
    assert again["dedup_noop"] is False
    drv.abort(str(root), txn=txn_of(str(root)))
    assert _quiet(root)


@pytest.mark.parametrize("module,kind", [
    (cc_log_project, drv.ORIGIN_FE_B_PRIME),
    (pi_log_project, drv.ORIGIN_FE_PI_LOG),
])
def test_project_batch_reports_the_total_of_extracted_turns(
        tmp_path, monkeypatch, module, kind):
    root = _init_wiki(tmp_path)
    monkeypatch.setattr(
        module, "extract_turns_batch",
        lambda sids, *, ledger: {"sid-a": [{"x": 1}, {"x": 2}],
                                 "sid-b": [{"x": 3}]})
    out = drv.project_batch(str(root), ["sid-a", "sid-b", "sid-c"], kind=kind)
    assert out["scanned"] == 3
    assert out["turns_total"] == 3, (
        "a sid with no extracted turns adds nothing to the total shown in the "
        "refile confirmation")
    drv.project_batch_cleanup(out["out_dir"])
