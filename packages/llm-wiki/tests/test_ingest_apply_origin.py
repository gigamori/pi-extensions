import io
import json

import pytest

from llmwiki import cli
from llmwiki.write import transaction
from llmwiki.write.write_tool import WriteRejected


def _init_wiki_with_txn(tmp_path, origin="fe_b", max_bytes=10485760):
    (tmp_path / ".llmwiki").write_text("version: 1\nschema: SCHEMA.md\n",
                                       encoding="utf-8")
    (tmp_path / "SCHEMA.md").write_text("# SCHEMA\n", encoding="utf-8")
    (tmp_path / "index.md").write_text("# Index\n", encoding="utf-8")
    (tmp_path / "log.md").write_text("# Log\n", encoding="utf-8")
    (tmp_path / transaction.JOURNAL_DIR).mkdir()
    (tmp_path / ".llmwiki.txn").write_text(
        json.dumps({"lock_token": "tok-fixture", "max_count": 100, "max_bytes": max_bytes,
                    "origin": origin, "doc_type": "" if origin == "fe_b" else "transcript"}),
        encoding="utf-8")


def _run_ingest_apply(monkeypatch, root, origin, manifest) -> int:
    monkeypatch.setattr("sys.stdin", io.StringIO(json.dumps(manifest)))
    return cli._ingest_apply([str(root), origin, "--txn=tok-fixture", "0"])


def test_fe_pi_log_maps_to_derived_tier(tmp_path, monkeypatch):
    _init_wiki_with_txn(tmp_path, "fe_pi_log")
    with pytest.raises(WriteRejected) as exc:
        _run_ingest_apply(monkeypatch, tmp_path, "fe_pi_log",
                          [{"rel_path": "wiki/evil.md", "content": "x"}])
    assert exc.value.gate == "cross_namespace"
    assert not (tmp_path / "wiki" / "evil.md").exists()


def test_fe_pi_log_derived_target_accepted(tmp_path, monkeypatch):
    _init_wiki_with_txn(tmp_path, "fe_pi_log")
    rc = _run_ingest_apply(monkeypatch, tmp_path, "fe_pi_log",
                           [{"rel_path": "wiki/derived/ok.md", "content": "x"}])
    assert rc == 0
    assert (tmp_path / "wiki" / "derived" / "ok.md").is_file()


def test_fe_b_prime_maps_to_derived_tier(tmp_path, monkeypatch):
    _init_wiki_with_txn(tmp_path, "fe_b_prime")
    with pytest.raises(WriteRejected) as exc:
        _run_ingest_apply(monkeypatch, tmp_path, "fe_b_prime",
                          [{"rel_path": "wiki/evil.md", "content": "x"}])
    assert exc.value.gate == "cross_namespace"


def test_fe_b_maps_to_source_tier(tmp_path, monkeypatch):
    _init_wiki_with_txn(tmp_path)
    rc = _run_ingest_apply(monkeypatch, tmp_path, "fe_b",
                           [{"rel_path": "wiki/from-source.md", "content": "x"}])
    assert rc == 0
    assert (tmp_path / "wiki" / "from-source.md").is_file()


def _expected_page(origin, body):
    if origin == "fe_b":
        return body
    axis = "cc-log" if origin == "fe_b_prime" else "pi-log"
    return f"---\nprovenance: derived\nderived_origin: {axis}\ndoc_type: transcript\n---\n" + body


_LOG_OLD = (
    "# Release log\n\n"
    "Current state (checked 2026-08-01).\n\n"
    "- 2026-04-01: A was merged\n"
    "- 2026-05-02: B was released\n"
)

_UPDATE_TARGETS = [
    ("fe_b", "wiki/release-log.md"),
    ("fe_b_prime", "wiki/derived/release-log.md"),
    ("fe_pi_log", "wiki/derived/release-log.md"),
]


def _seed_page(root, rel, text):
    (root / transaction.JOURNAL_DIR / "backup").mkdir(exist_ok=True)
    page = root / rel
    page.parent.mkdir(parents=True, exist_ok=True)
    page.write_text(text, encoding="utf-8")
    return page


_HEADING = "## Earlier dated lines"


@pytest.mark.parametrize("origin,rel", _UPDATE_TARGETS)
def test_ingest_apply_writes_an_update_that_keeps_every_dated_line(
        tmp_path, monkeypatch, capsys, origin, rel):
    _init_wiki_with_txn(tmp_path, origin)
    page = _seed_page(tmp_path, rel, _LOG_OLD)
    rewritten = (
        "# Release log\n\n"
        "Current state (checked 2026-09-01).\n\n"
        "    - 2026-04-01:  A was merged   \n"
        "- 2026-05-02:\tB was released\n"
        "- 2026-09-01: C was shipped\n"
    )
    rc = _run_ingest_apply(
        monkeypatch, tmp_path, origin, [{"rel_path": rel, "content": rewritten}])
    assert rc == 0 and page.read_text(encoding="utf-8") == _expected_page(origin, rewritten), (
        "rewording the statements and respacing the dated lines must pass")
    assert capsys.readouterr().err == "", (
        "nothing is added back, so nothing is reported on stderr")


@pytest.mark.parametrize("origin,rel", _UPDATE_TARGETS)
def test_ingest_apply_writes_an_update_that_drops_a_dated_line_with_the_line_added_back(
        tmp_path, monkeypatch, capsys, origin, rel):
    _init_wiki_with_txn(tmp_path, origin)
    page = _seed_page(tmp_path, rel, _LOG_OLD)
    dropping = (
        "# Release log\n\n"
        "Current state (checked 2026-09-01).\n\n"
        "- 2026-05-02: B was released\n"
    )
    rc = _run_ingest_apply(
        monkeypatch, tmp_path, origin, [{"rel_path": rel, "content": dropping}])
    captured = capsys.readouterr()
    carried = dropping + "\n" + _HEADING + "\n\n- 2026-04-01: A was merged\n"
    assert rc == 0, "dropping a dated line from an existing page is not a rejection"
    assert page.read_text(encoding="utf-8") == _expected_page(origin, carried), (
        "the stored page ends with the heading and the dropped line")
    assert captured.out == f"written: {[rel]}\n", (
        "stdout keeps the written list and nothing else")
    assert captured.err == f"CARRIED history {rel} 1 of 2\n", (
        "stderr holds one carried line: the page, 1 added of 2")


@pytest.mark.parametrize("origin,rel", _UPDATE_TARGETS)
def test_ingest_apply_adds_nothing_to_a_page_that_has_no_existing_content(
        tmp_path, monkeypatch, capsys, origin, rel):
    _init_wiki_with_txn(tmp_path, origin)
    content = "# Fresh\n\n- 2026-04-01: only the new text\n"
    rc = _run_ingest_apply(
        monkeypatch, tmp_path, origin, [{"rel_path": rel, "content": content}])
    assert rc == 0 and (tmp_path / rel).read_text(encoding="utf-8") == _expected_page(origin, content), (
        "a page with no existing content has no dated line to keep, so it is written as given")
    assert capsys.readouterr().err == "", (
        "a page with no existing content reports nothing on stderr")


def test_ingest_apply_adds_lines_with_crlf_when_the_new_content_uses_crlf(
        tmp_path, monkeypatch, capsys):
    rel = "wiki/derived/release-log.md"
    _init_wiki_with_txn(tmp_path, "fe_b_prime")
    page = _seed_page(tmp_path, rel, _LOG_OLD)
    page.write_bytes(_LOG_OLD.replace("\n", "\r\n").encode("utf-8"))
    new = "# Release log\r\n\r\n- 2026-05-02: B was released\r\n"
    rc = _run_ingest_apply(
        monkeypatch, tmp_path, "fe_b_prime", [{"rel_path": rel, "content": new}])
    front = ("---\r\nprovenance: derived\r\nderived_origin: cc-log\r\n"
             "doc_type: transcript\r\n---\r\n")
    expected = front + new + "\r\n" + _HEADING + "\r\n\r\n- 2026-04-01: A was merged\r\n"
    assert rc == 0 and page.read_bytes() == expected.encode("utf-8"), (
        "every line break of the stored page, the added ones included, is CRLF")
    assert capsys.readouterr().err == f"CARRIED history {rel} 1 of 2\n"


def test_ingest_apply_counts_the_added_lines_toward_max_bytes(
        tmp_path, monkeypatch, capsys):
    _init_wiki_with_txn(tmp_path, max_bytes=100)
    rel = "wiki/release-log.md"
    line = "- 2026-04-01: " + "x" * 60 + "\n"
    page = _seed_page(tmp_path, rel, line)
    new = "# A\n"
    assert len((new + line).encode("utf-8")) <= 100, (
        "the update with the line kept fits max_bytes, so only the added bytes can overflow")
    with pytest.raises(WriteRejected) as exc:
        _run_ingest_apply(
            monkeypatch, tmp_path, "fe_b", [{"rel_path": rel, "content": new}])
    assert exc.value.gate == "budget"
    assert page.read_text(encoding="utf-8") == line
    assert "CARRIED" not in capsys.readouterr().err, (
        "a rejected write reports no carried line")


def test_ingest_apply_leaves_a_target_outside_wiki_to_the_write_gate(
        tmp_path, monkeypatch, capsys):
    root = tmp_path / "w"
    root.mkdir()
    _init_wiki_with_txn(root)
    (tmp_path / "outside-log.md").write_text(
        "- 2026-04-01: not a wiki page\n", encoding="utf-8")
    with pytest.raises(WriteRejected) as exc:
        _run_ingest_apply(
            monkeypatch, root, "fe_b",
            [{"rel_path": "../outside-log.md", "content": "# Replaced\n"}])
    assert exc.value.gate == "traversal", (
        "a target outside wiki/ is rejected by the write gate, not by the "
        "dated-line check reading a file that is not a wiki page")
    assert "not a wiki page" not in capsys.readouterr().out
