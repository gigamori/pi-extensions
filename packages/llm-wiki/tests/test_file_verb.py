import io

import pytest

from llmwiki import cli
from llmwiki.core import content_hash as ch
from llmwiki.ingest import redaction
from llmwiki.write import transaction
from llmwiki.write.write_tool import WriteRejected

_HEADER = ("---\nprovenance: derived\nderived_origin: conversation\n"
           "doc_type: default\n---\n")
_RETRY_TAIL = "; nothing was written; ask the user before running file again"


def _tree(root):
    return {p.relative_to(root).as_posix(): p.read_bytes()
            for p in sorted(root.rglob("*")) if p.is_file()}


def _no_transaction_residue(root):
    return not any((root / name).exists() for name in (
        transaction.LOCK_NAME, transaction.JOURNAL_DIR, transaction.SIDECAR_NAME))


def _make_wiki(tmp_path):
    (tmp_path / "wiki" / "derived").mkdir(parents=True)
    (tmp_path / ".llmwiki").write_text("version: 1\nschema: SCHEMA.md\n",
                                       encoding="utf-8")
    (tmp_path / "SCHEMA.md").write_text("---\nconfig:\n---\n# SCHEMA\n",
                                        encoding="utf-8")
    (tmp_path / "index.md").write_text("# Index\n", encoding="utf-8")
    (tmp_path / "log.md").write_text("# Log\n", encoding="utf-8")
    return str(tmp_path)


def _make_wiki_tiny_bytes(tmp_path):
    (tmp_path / "wiki" / "derived").mkdir(parents=True)
    (tmp_path / ".llmwiki").write_text("version: 1\nschema: SCHEMA.md\n",
                                       encoding="utf-8")
    (tmp_path / "SCHEMA.md").write_text(
        "---\nconfig:\n  max_bytes: 10\n---\n# SCHEMA\n", encoding="utf-8")
    (tmp_path / "index.md").write_text("# Index\n", encoding="utf-8")
    (tmp_path / "log.md").write_text("# Log\n", encoding="utf-8")
    return str(tmp_path)


def _run_file(monkeypatch, capsys, root, page, title, content):
    monkeypatch.setattr("sys.stdin", io.StringIO(content))
    rc = cli.main(["file", root, page, title])
    return rc, capsys.readouterr().out


def test_file_writes_raw_snapshot_and_page(monkeypatch, capsys, tmp_path):
    root = _make_wiki(tmp_path)
    rc, out = _run_file(monkeypatch, capsys, root,
                        "wiki/derived/answer.md", "Answer", "the answer body")
    assert rc == 0
    page = tmp_path / "wiki" / "derived" / "answer.md"
    assert page.read_text(encoding="utf-8") == _HEADER + "the answer body"
    h = ch.content_hash("the answer body")
    raw = tmp_path / "raw" / "derived" / f"{h}.md"
    assert raw.is_file()
    assert raw.read_text(encoding="utf-8") == "the answer body"
    assert "wiki/derived/answer.md" in (
        tmp_path / "index.md").read_text(encoding="utf-8")


def test_file_second_time_is_dedup_noop(monkeypatch, capsys, tmp_path):
    root = _make_wiki(tmp_path)
    _run_file(monkeypatch, capsys, root, "wiki/derived/a.md", "A", "same body")
    rc, out = _run_file(monkeypatch, capsys, root,
                        "wiki/derived/a.md", "A", "same body")
    assert rc == 0
    assert "dedup no-op" in out


def test_file_redacts_secret_in_page_and_flags(monkeypatch, capsys, tmp_path):
    root = _make_wiki(tmp_path)
    secret = "AKIA" + "A" * 16
    body = f"the key is {secret} do not leak"
    rc, out = _run_file(monkeypatch, capsys, root,
                        "wiki/derived/leak.md", "Leak", body)
    assert rc == 0
    page = (tmp_path / "wiki" / "derived" / "leak.md").read_text(encoding="utf-8")
    assert secret not in page, "an AWS-key-shaped literal is masked in the page, not merely flagged"
    assert redaction.PH_SECRET in page
    assert "redaction-flags:" in out


def test_file_redaction_flag_previews_cap_at_20_and_report_true_total(monkeypatch, capsys, tmp_path):
    root = _make_wiki(tmp_path)
    body = "\n".join(f"key line {i}: AKIA{'A' * 16}" for i in range(100))
    rc, out = _run_file(monkeypatch, capsys, root,
                        "wiki/derived/many-leaks.md", "Many", body)
    assert rc == 0
    assert "redaction-flags: 100 " in out
    line_previews = [ln for ln in out.splitlines() if ln.startswith("  [line ")]
    assert len(line_previews) == 20
    assert "flags_total=100" in out


def test_file_outside_wiki_derived_is_rejected(monkeypatch, capsys, tmp_path):
    root = _make_wiki(tmp_path)
    monkeypatch.setattr("sys.stdin", io.StringIO("body"))
    with pytest.raises(WriteRejected):
        cli.main(["file", root, "wiki/not-derived.md", "Outside"])
    out = capsys.readouterr().out
    assert "REJECTED" in out


def test_file_usage_discloses_wiki_derived_constraint(capsys):
    rc = cli.main(["file", "only-root"])
    assert rc == cli.EX_USAGE
    err = capsys.readouterr().err
    assert "wiki/derived/" in err


def test_file_tiny_max_bytes_rejects_budget(monkeypatch, capsys, tmp_path):
    root = _make_wiki_tiny_bytes(tmp_path)
    monkeypatch.setattr("sys.stdin", io.StringIO("this body is over ten bytes"))
    with pytest.raises(WriteRejected):
        cli.main(["file", root, "wiki/derived/over.md", "Over"])
    out = capsys.readouterr().out
    assert "REJECTED budget" in out
    assert not (tmp_path / "wiki" / "derived" / "over.md").exists()


def test_file_default_budget_matches_dataclass_defaults(monkeypatch, capsys, tmp_path):
    root = _make_wiki(tmp_path)
    rc, out = _run_file(monkeypatch, capsys, root,
                        "wiki/derived/normal.md", "Normal", "a normal body")
    assert rc == 0
    page = tmp_path / "wiki" / "derived" / "normal.md"
    assert page.read_text(encoding="utf-8") == _HEADER + "a normal body"


def test_file_rejects_an_existing_page_and_writes_nothing(monkeypatch, capsys, tmp_path):
    root = _make_wiki(tmp_path)
    _run_file(monkeypatch, capsys, root, "wiki/derived/a.md", "A", "body X")
    before = _tree(tmp_path)
    monkeypatch.setattr("sys.stdin", io.StringIO("body Y"))

    with pytest.raises(WriteRejected) as caught:
        cli.main(["file", root, "wiki/derived/a.md", "A"])

    assert caught.value.gate == "exists"
    out = capsys.readouterr().out
    assert ("REJECTED exists page already exists: wiki/derived/a.md" + _RETRY_TAIL) in out
    assert _tree(tmp_path) == before, (
        "the page, raw/derived, the source-ref ledger, index.md and log.md are all "
        "byte-identical after the refusal")
    assert _no_transaction_residue(tmp_path)


def test_file_rejects_an_existing_page_that_was_written_by_hand(monkeypatch, capsys, tmp_path):
    root = _make_wiki(tmp_path)
    (tmp_path / "wiki" / "derived" / "hand.md").write_text("# Hand\n\nwritten by hand\n",
                                                            encoding="utf-8")
    before = _tree(tmp_path)
    monkeypatch.setattr("sys.stdin", io.StringIO("a new answer"))

    with pytest.raises(WriteRejected) as caught:
        cli.main(["file", root, "wiki/derived/hand.md", "Hand"])

    assert caught.value.gate == "exists"
    assert _tree(tmp_path) == before


def test_file_gate_cross_namespace_wins_over_exists_and_keeps_its_own_reason(
        monkeypatch, capsys, tmp_path):
    root = _make_wiki(tmp_path)
    (tmp_path / "wiki" / "x.md").write_text("# X\n", encoding="utf-8")
    monkeypatch.setattr("sys.stdin", io.StringIO("body"))

    with pytest.raises(WriteRejected) as caught:
        cli.main(["file", root, "wiki/x.md", "X"])

    assert caught.value.gate == "cross_namespace", (
        "the allowlist gate speaks first, so a target it refuses is never reported as exists")
    assert "ask the user before running file again" not in caught.value.reason, (
        "cross_namespace is cured by retargeting under wiki/derived/, so its reason must not "
        "tell the caller to stop and ask")
    assert "REJECTED cross_namespace" in capsys.readouterr().out


def test_file_gate_budget_wins_over_exists_and_keeps_its_own_reason(
        monkeypatch, capsys, tmp_path):
    root = _make_wiki_tiny_bytes(tmp_path)
    (tmp_path / "wiki" / "derived" / "a.md").write_text("# A\n", encoding="utf-8")
    monkeypatch.setattr("sys.stdin", io.StringIO("this body is over ten bytes"))

    with pytest.raises(WriteRejected) as caught:
        cli.main(["file", root, "wiki/derived/a.md", "A"])

    assert caught.value.gate == "budget", (
        "the budget gate speaks first, so an oversize body for an existing page is a budget "
        "refusal")
    assert "ask the user before running file again" not in caught.value.reason
    assert "REJECTED budget" in capsys.readouterr().out


def test_file_same_body_to_the_same_page_is_still_a_dedup_noop(monkeypatch, capsys, tmp_path):
    root = _make_wiki(tmp_path)
    _run_file(monkeypatch, capsys, root, "wiki/derived/a.md", "A", "same body")
    before = _tree(tmp_path)

    rc, out = _run_file(monkeypatch, capsys, root, "wiki/derived/a.md", "A", "same body")

    assert rc == 0 and "dedup no-op" in out
    assert "REJECTED" not in out, "dedup is decided before the existence check"
    assert _tree(tmp_path) == before


def test_file_new_page_carries_the_three_key_header_and_raw_stays_bare(
        monkeypatch, capsys, tmp_path):
    root = _make_wiki(tmp_path)
    body = "# Title\n\nThe answer.\n"

    rc, _ = _run_file(monkeypatch, capsys, root, "wiki/derived/h.md", "H", body)

    assert rc == 0
    page = (tmp_path / "wiki" / "derived" / "h.md").read_text(encoding="utf-8")
    assert page == _HEADER + body
    raw = tmp_path / "raw" / "derived" / f"{ch.content_hash(body)}.md"
    assert raw.read_text(encoding="utf-8") == body, (
        "the raw snapshot is the body without a header, so the content hash and dedup are unchanged")


def test_file_body_that_starts_with_a_header_gets_the_three_keys_and_keeps_the_rest(
        monkeypatch, capsys, tmp_path):
    root = _make_wiki(tmp_path)
    body = "---\nprovenance: source\ntitle: Kept\n---\n# Answer\n"

    rc, _ = _run_file(monkeypatch, capsys, root, "wiki/derived/g.md", "G", body)

    assert rc == 0
    page = (tmp_path / "wiki" / "derived" / "g.md").read_text(encoding="utf-8")
    assert page == ("---\nprovenance: derived\nderived_origin: conversation\n"
                    "doc_type: default\ntitle: Kept\n---\n# Answer\n")


def test_file_unclosed_header_is_rejected_as_page_frontmatter_and_writes_nothing(
        monkeypatch, capsys, tmp_path):
    root = _make_wiki(tmp_path)
    before = _tree(tmp_path)
    monkeypatch.setattr("sys.stdin", io.StringIO("---\ntitle: never closed\nbody\n"))

    with pytest.raises(WriteRejected) as caught:
        cli.main(["file", root, "wiki/derived/u.md", "U"])

    assert caught.value.gate == "page_frontmatter"
    assert caught.value.reason.endswith(_RETRY_TAIL)
    assert "REJECTED page_frontmatter" in capsys.readouterr().out
    assert _tree(tmp_path) == before
    assert _no_transaction_residue(tmp_path)


def test_file_header_counts_toward_the_byte_budget(monkeypatch, capsys, tmp_path):
    (tmp_path / "wiki" / "derived").mkdir(parents=True)
    (tmp_path / ".llmwiki").write_text("version: 1\nschema: SCHEMA.md\n", encoding="utf-8")
    (tmp_path / "SCHEMA.md").write_text(
        f"---\nconfig:\n  max_bytes: {len('tiny') + 20}\n---\n# SCHEMA\n", encoding="utf-8")
    (tmp_path / "index.md").write_text("# Index\n", encoding="utf-8")
    (tmp_path / "log.md").write_text("# Log\n", encoding="utf-8")
    monkeypatch.setattr("sys.stdin", io.StringIO("tiny"))

    with pytest.raises(WriteRejected) as caught:
        cli.main(["file", str(tmp_path), "wiki/derived/t.md", "T"])

    assert caught.value.gate == "budget", (
        "a four-byte body fits the limit alone, so only the header's bytes can overflow it")
