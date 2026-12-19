import json
from pathlib import Path

import pytest

from llmwiki.ingest import cc_log_project as proj
from llmwiki.ingest import cc_paths, ledger
from llmwiki.ingest import ingest_driver as drv


def _record(kind, text, uuid, sid, minute):
    content = text if kind == "user" else [{"type": "text", "text": text}]
    return {"type": kind, "uuid": uuid, "sessionId": sid,
            "timestamp": f"2026-09-28T18:{minute:02d}:00.000Z",
            "message": {"role": kind, "content": content}}


def _write(corpus, project, name, records):
    d = Path(corpus) / project
    d.mkdir(parents=True, exist_ok=True)
    lines = [json.dumps(r, ensure_ascii=False) for r in records]
    (d / name).write_text("\n".join(lines) + "\n", encoding="utf-8")
    return d


def _session(corpus, project, sid, minute, words):
    return _write(corpus, project, f"{sid}.jsonl", [
        _record("user", f"{words} question", f"{sid}-u", sid, minute),
        _record("assistant", f"{words} answer", f"{sid}-a", sid, minute + 1),
    ])


@pytest.fixture
def corpus(tmp_path, monkeypatch):
    root = tmp_path / "projects"
    monkeypatch.setattr(cc_paths, "cc_projects_roots", lambda: [root])
    monkeypatch.setattr(
        cc_paths, "read_cc_views_sql",
        lambda path: path.read_text(encoding="utf-8").replace(
            cc_paths.CC_PROJECTS_GLOB_ANCHOR,
            f"'{root.as_posix()}/**/*.jsonl'"))
    return root


def test_session_project_dirs_lists_only_dirs_holding_a_planned_sid(corpus):
    _session(corpus, "proj-a", "sid-a", 1, "alpha")
    _session(corpus, "proj-b", "sid-b", 3, "bravo")
    _session(corpus, "proj-c", "sid-c", 5, "charlie")

    dirs = cc_paths.session_project_dirs(["sid-a", "sid-c", "sid-missing"])

    assert [d.name for d in dirs] == ["proj-a", "proj-c"]
    assert cc_paths.session_project_dirs(["sid-missing"]) == []


def test_session_project_dirs_does_not_match_a_sid_inside_an_agent_file_name(corpus):
    _write(corpus, "proj-a", "agent-sid-a.jsonl", [
        _record("user", "child", "child-u", "sid-a", 1)])

    assert cc_paths.session_project_dirs(["sid-a"]) == []


def test_project_dirs_glob_replaces_the_anchor_with_one_glob_per_dir(tmp_path):
    odd = tmp_path / "cfg [test]" / "proj"
    plain = tmp_path / "plain"
    sql = f"FROM read_json_objects({cc_paths.CC_PROJECTS_GLOB_ANCHOR}, x)"

    out = cc_paths.apply_project_dirs_glob(sql, [odd, plain])

    assert cc_paths.CC_PROJECTS_GLOB_ANCHOR not in out
    assert f"{tmp_path.as_posix()}/cfg [[]test[]]/proj/**/*.jsonl" in out
    assert f"{plain.as_posix()}/**/*.jsonl" in out


def test_narrow_batch_returns_what_the_full_scan_returns_for_the_same_sids(corpus):
    pytest.importorskip("duckdb")
    _session(corpus, "proj-a", "sid-a", 1, "alpha")
    _session(corpus, "proj-b", "sid-b", 3, "bravo")
    _session(corpus, "proj-c", "sid-c", 5, "charlie")
    sids = ["sid-a", "sid-b"]

    full = proj.extract_turns_batch(sids, ledger=ledger)
    narrow = proj.extract_turns_batch(sids, ledger=ledger, narrow=True)

    assert [t["projected_text"] for t in narrow["sid-a"]] == [
        "alpha question", "alpha answer"]
    assert narrow == full, "narrowing must not change what a planned sid yields"


def test_narrow_batch_reads_a_sid_files_agent_children_in_the_same_dir(corpus):
    pytest.importorskip("duckdb")
    d = _session(corpus, "proj-a", "sid-a", 1, "alpha")
    child = d / "sid-a" / "subagents"
    child.mkdir(parents=True)
    (child / "agent-1.jsonl").write_text(
        json.dumps(_record("assistant", "child answer", "child-a", "sid-a", 9)) + "\n",
        encoding="utf-8")
    _session(corpus, "proj-z", "sid-z", 20, "zulu")

    narrow = proj.extract_turns_batch(["sid-a"], ledger=ledger, narrow=True)

    assert "child answer" in [t["projected_text"] for t in narrow["sid-a"]]


def test_narrow_batch_does_not_read_a_dir_that_holds_none_of_the_sids(corpus):
    pytest.importorskip("duckdb")
    _session(corpus, "proj-a", "sid-a", 1, "alpha")
    _write(corpus, "proj-other", "sid-other.jsonl", [
        _record("user", "copy held elsewhere", "other-u", "sid-a", 30)])

    full = proj.extract_turns_batch(["sid-a"], ledger=ledger)
    narrow = proj.extract_turns_batch(["sid-a"], ledger=ledger, narrow=True)

    assert "copy held elsewhere" in [t["projected_text"] for t in full["sid-a"]], (
        "the control: the full scan does see a record of the sid kept in another dir")
    assert "copy held elsewhere" not in [t["projected_text"] for t in narrow["sid-a"]]


def test_narrow_batch_with_no_session_file_anywhere_opens_no_scan(corpus, monkeypatch):
    pytest.importorskip("duckdb")
    _session(corpus, "proj-a", "sid-a", 1, "alpha")

    def refuse():
        raise AssertionError("duckdb.connect called")

    monkeypatch.setattr(proj.duckdb, "connect", refuse)

    out = proj.extract_turns_batch(["sid-gone"], ledger=ledger, narrow=True)

    assert out == {"sid-gone": []}


def test_narrow_ordering_matches_the_full_ordering(corpus):
    pytest.importorskip("duckdb")
    _session(corpus, "proj-a", "sid-late", 40, "late")
    _session(corpus, "proj-b", "sid-early", 2, "early")
    _session(corpus, "proj-c", "sid-mid", 20, "mid")
    sids = ["sid-late", "sid-early", "sid-mid", "sid-none"]

    full = drv._order_sids_by_started_ts(sids)
    narrow = drv._order_sids_by_started_ts(sids, narrow=True)

    assert full == ["sid-early", "sid-mid", "sid-late", "sid-none"]
    assert narrow == full


def test_narrow_ordering_with_no_session_file_sorts_by_sid_without_a_scan(
        corpus, monkeypatch):
    pytest.importorskip("duckdb")
    import duckdb

    def refuse():
        raise AssertionError("duckdb.connect called")

    monkeypatch.setattr(duckdb, "connect", refuse)

    assert drv._order_sids_by_started_ts(["sid-b", "sid-a"], narrow=True) == [
        "sid-a", "sid-b"]


class _Projector:
    def __init__(self):
        self.kwargs = []

    def extract_turns_batch(self, sids, *, ledger, **kw):
        self.kwargs.append(kw)
        return {sid: [] for sid in sids}


def _wiki(tmp_path):
    root = tmp_path / "wiki-root"
    root.mkdir()
    (root / ".llmwiki").write_text("version: 1\nschema: SCHEMA.md\n", encoding="utf-8")
    (root / "SCHEMA.md").write_text("---\nconfig:\n---\n# SCHEMA\n", encoding="utf-8")
    return root


@pytest.mark.parametrize("narrow,expected", [(False, {}), (True, {"narrow": True})])
def test_project_batch_passes_narrow_only_when_asked(
        tmp_path, monkeypatch, narrow, expected):
    root = _wiki(tmp_path)
    fake = _Projector()
    monkeypatch.setitem(drv._PROJECTOR_BY_ORIGIN, drv.ORIGIN_FE_B_PRIME, fake)
    monkeypatch.setattr(drv, "_prune_stale_batch_dirs", lambda *a, **k: 0)
    dest = tmp_path / "turns"

    drv.project_batch(str(root), ["sid-a"], _dest_dir=dest, _narrow_scan=narrow)

    assert fake.kwargs == [expected]


def test_project_batch_never_narrows_a_pi_scan(tmp_path, monkeypatch):
    root = _wiki(tmp_path)
    fake = _Projector()
    monkeypatch.setitem(drv._PROJECTOR_BY_ORIGIN, drv.ORIGIN_FE_PI_LOG, fake)
    monkeypatch.setattr(drv, "_prune_stale_batch_dirs", lambda *a, **k: 0)

    drv.project_batch(str(root), ["sid-a"], kind="fe_pi_log",
                      _dest_dir=tmp_path / "turns", _narrow_scan=True)

    assert fake.kwargs == [{}]
