import copy
import io
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

from txn_support import stage1_file, txn_of
from llmwiki import cli
from llmwiki.ingest import apply_finish as af
from llmwiki.ingest import ingest_driver as drv
from llmwiki.write import transaction as tx
from llmwiki.write.write_tool import WriteRejected, WriteSession


_ORIGINS = [("fe_b_prime", "cc-log"), ("fe_pi_log", "pi-log")]
_REL = "wiki/derived/page.md"


def _axes(origin, eol="\n"):
    return eol.join(["provenance: derived", f"derived_origin: {origin}",
                     "doc_type: transcript", ""])


def _wrapped(body, origin, eol="\n"):
    return "---" + eol + _axes(origin, eol) + "---" + (eol + body if body else "")


def _fm(header, body="# 日本語𠮷\n", eol="\n"):
    return "---" + eol + header + "---" + eol + body


_HEADERS = [
    "", "\n # retained\n   \n", "title: 'a # b'\nurl: \"a: b\"\n",
    "source_ref:\n  raw_path: raw/derived/x.md\n",
    "extra:\n  doc_type: nested\ndescription: |\n  provenance: text\n",
    "extra:\n  doc_type: |\n    nested-text\n  other: x\n",
    "dates:\n- 2026-01-01\n- name: x\n    nested: yes\n",
    "title: Don't change & * ! ' \" these\ntags: [a, b]\n",
    "anchor: &a {x: y}\nalias: *a\ntagged: !!str value\n",
    "'quoted.key': [a, b]\n\"other-key\": {a: b}\nDoc_type: custom\n",
    "extra:\n    child: x\n child: y\n  same: x\n  same: y\n",
    "title: \"multiline\n  quote\"\nvalue: plain: opaque\n",
    "description: |2\n    text\n  text\nempty: >\n",
    "null: yes\ntrue: false\ny: x\nunder.score: opaque\n",
] + [f"description: {indicator}\n  # text\n  [x] &a !t\n\n    deep\n"
     for indicator in ("|", "|-", "|+", ">", ">-", ">+")]

_ACCEPTED = [("# P\n\n本文𠮷\n", None), ("# P", None), ("", None),
             ("----\n# P", None), ("***\n# P", None), ("---text\n# P", None),
             ("---#text\n# P", None), ("\n---\nbody\r\n", None),
             ("\nbody", None), ("body\r\n\n", None), ("body\rtext", None)]
_ACCEPTED += [(_fm(header), header) for header in _HEADERS]
_ACCEPTED += [(_fm(header + "doc_type: 'wrong' # private\n"
                  "provenance: null\nderived_origin: \"wrong\"\n"), header)
              for header in _HEADERS]
_ACCEPTED += [("---\n---", "eof"),
              (_fm("title: keep\r\n", "body\n\t𠮷\r\n\r\n", "\r\n"), "crlf"),
              (_fm("title: keep\n", "---\r...\n```\n\x00\t𠮷\u0085\u2028\u2029\n\n"),
               "title: keep\n")]


_ACCEPTED += [(_fm(_axes("cc-log")), "")]
_ACCEPTED += [(_fm(f"provenance: {value}\nderived_origin: {value}\ndoc_type: {value}\n"), "")
              for value in ("", "null", "false", "123", "'can''t' # note", '"x" # note',
                            "wrong # note", "plain: opaque & mid", "https://example.test")]


_REJECTED = [
    ("\ufeff# P", 1, "bom"), ("\ufeff---\n---", 1, "bom"),
    ("\ufeff\ufeff# P", 1, "bom"),
    (" ---\nbody", 1, "fence"), ("--- \nbody", 1, "fence"),
    ("--- # x\nbody", 1, "fence"), ("...\nbody", 1, "fence"),
    ("---", 1, "unclosed_header"), ("---\n# body\ntext\n", 1, "unclosed_header"),
    ("---\n...\n", 1, "unclosed_header"),
    ("---\nhello\n---", 2, "structure"),
    ("---\r---", 1, "header_newline"),
    ("---\nkey: x\r\n---", 2, "header_newline"),
    ("---\nkey: x\r---", 2, "header_newline"),
    ("---\nkey: x\n---\r", 3, "header_newline"),
    ("\ud800", 1, "invalid_text"),
] + [(_fm(line + "\n"), 2, reason) for line, reason in [
    ("  ---", "fence"), ("--- ", "fence"), ("...", "unsupported_yaml"),
    ("%YAML 1.2", "unsupported_yaml"), ("%TAG ! tag:example.test", "unsupported_yaml"),
    ("123", "structure"), ("- x", "structure"), ("[a,b]", "structure"),
    ("{a: b}", "structure"), ("title : x", "structure"), ("123: x", "structure"),
    ("? key", "structure"), ("<<: *a", "structure"),
    ("'doc_type': x", "quoted_key"), ('"provenance": x', "quoted_key"),
    ('"doc_\\u0074ype": x', "quoted_key"), ('"doc_\\x74ype": x', "quoted_key"),
    ("\tkey: x", "structure"), ("  orphan: x", "structure"),
    ("key: \x00", "header_character"), ("key: \x7f", "header_character"),
    ("key: \u0085", "header_character"), ("key: \u2028", "header_character"),
    ("key: \u2029", "header_character"),
]] + [(_fm(f"{key}: x\n{key}: y\n"), 3, "duplicate_key")
      for key in ("provenance", "derived_origin", "doc_type", "title")]
_REJECTED += [(_fm("title: x\n' title': y\ntitle: z\n"), 4, "duplicate_key"),
              (_fm("title: x\n\"title\": y\n"), 3, "duplicate_key"),
              (_fm("key: scalar\n- x\n"), 3, "structure")]
_REJECTED += [(_fm(f"{key}: {value}\n"), 2, "axis_value_shape")
              for key in ("provenance", "derived_origin", "doc_type")
              for value in ("[]", "{}", "[a, b]", "&a x", "*a", "!!str x",
                            "|", "|-", "|+", ">", ">-", ">+", "|2", ">2-",
                            "\"unclosed", "'unclosed", "\"x\" garbage", "@x", "`x")]
_REJECTED += [(_fm(f"{key}:\n{child}\n"), 3, "axis_value_shape")
              for key in ("provenance", "derived_origin", "doc_type")
              for child in ("  nested: x", "- x", "  - x")]


def _snapshot(root):
    return {p.relative_to(root).as_posix(): p.read_bytes()
            for p in root.rglob("*") if p.is_file()}


def _open(root, monkeypatch, origin="fe_b_prime", rels=None):
    root.mkdir()
    (root / ".llmwiki").write_text("version: 1\nschema: SCHEMA.md\n", encoding="utf-8")
    (root / "SCHEMA.md").write_text("# SCHEMA\n", encoding="utf-8")
    (root / "index.md").write_bytes(b"# Index\r\n")
    (root / "log.md").write_bytes(b"# Log\n")
    page = root / _REL
    page.parent.mkdir(parents=True)
    page.write_bytes(b"---\r\ntitle: old\r\n---\r\nold\r\n")
    (root / "wiki/derived/untouched.md").write_bytes(b"untouched\r\n")
    (root / drv.ledger.LEDGER_NAME).write_bytes((json.dumps({
        "hash": drv.ledger.compute_hash("user", "existing"), "first_sid": "old-sid",
        "first_uuid": "old-uuid", "first_ts": "2026-01-01T00:00:00+00:00"}) + "\r\n").encode("utf-8"))
    before = _snapshot(root)
    if origin == "fe_b":
        source = root.parent / (root.name + "-source.txt")
        source.write_text("source", encoding="utf-8")
        drv.begin(str(root), str(source), kind=origin, out_dir=str(root / ".output"))
    else:
        projector = drv._PROJECTOR_BY_ORIGIN[origin]
        monkeypatch.setattr(projector, "extract_owned", lambda sid, *, ledger: [])
        monkeypatch.setattr(projector, "project_from_turns",
                            lambda *args, **kwargs: drv.cc_log_project.ProjectionResult(
                                markdown="# transcript\n", novel_entries=[{
                                    "hash": drv.ledger.compute_hash("user", "novel"),
                                    "first_sid": "sid-frontmatter", "first_uuid": "new-uuid",
                                    "first_ts": "2026-01-02T00:00:00+00:00"}]))
        drv.begin(str(root), "sid-frontmatter", kind=origin, apply_fanout_k="1",
                  out_dir=str(root / ".output"))
    drv.plan_fanout(str(root), stage1_file(str(root), [_REL] if rels is None else rels), txn=txn_of(str(root)))
    return before


def _apply(root, origin, entries, mode, monkeypatch, ordinal=0):
    if mode == "compound":
        path = root.parent / (root.name + "-manifest.json")
        path.write_text(json.dumps(entries, ensure_ascii=True), encoding="utf-8")
        original = path.read_bytes()
        result = af.apply_finish(str(root), origin, [str(path)], txn=txn_of(str(root)))
        assert path.read_bytes() == original
        assert result == {"clusters": [{"ordinal": 0, "written": [e["rel_path"] for e in entries]}],
                          "committed": True}
    else:
        monkeypatch.setattr(sys, "stdin", io.StringIO(json.dumps(entries)))
        assert cli._ingest_apply([str(root), origin, str(ordinal), f"--txn={txn_of(root)}"]) == 0


@pytest.mark.parametrize("origin,axis", _ORIGINS)
@pytest.mark.parametrize("content,remaining", _ACCEPTED)
def test_projection_candidates_match_across_apply_paths(
        tmp_path, monkeypatch, origin, axis, content, remaining):
    if remaining is None:
        eol = "\r\n" if "\n" in content and content[:content.index("\n")].endswith("\r") else "\n"
        expected = _wrapped(content, axis, eol)
    elif remaining == "eof":
        expected = "---\n" + _axes(axis) + "---"
    elif remaining == "crlf":
        expected = "---\r\n" + _axes(axis, "\r\n") + content[5:]
    else:
        body = content.split("\n---\n", 1)[1] if "\n---\n" in content else "# 日本語𠮷\n"
        expected = _fm(_axes(axis) + remaining, body)
    entries = [{"rel_path": _REL, "content": content}]
    original = copy.deepcopy(entries)
    outputs = []
    for mode in ("compound", "granular"):
        root = tmp_path / mode
        _open(root, monkeypatch, origin)
        _apply(root, origin, entries, mode, monkeypatch)
        outputs.append((root / _REL).read_bytes())
        assert outputs[-1] == expected.encode("utf-8"), "only root axes may change; all retained slices stay byte-exact"
        assert (root / "wiki/derived/untouched.md").read_bytes() == b"untouched\r\n"
        if mode == "granular":
            assert drv.finish(str(root), "success", txn=txn_of(str(root))) == {"committed": True}
    assert outputs[0] == outputs[1]
    assert entries == original


@pytest.mark.parametrize("mode", ["compound", "granular"])
@pytest.mark.parametrize("content,line,reason", _REJECTED)
def test_projection_frontmatter_rejection_has_location_without_content(
        tmp_path, monkeypatch, capsys, mode, content, line, reason):
    root = tmp_path / "wiki-root"
    before = _open(root, monkeypatch)
    capsys.readouterr()
    error = af.ApplyFinishRejected if mode == "compound" else WriteRejected
    with pytest.raises(error) as exc:
        _apply(root, "fe_b_prime", [{"rel_path": _REL, "content": content}], mode, monkeypatch)
    assert exc.value.gate == "page_frontmatter"
    label = "manifest[0]" if mode == "compound" else "manifest"
    assert exc.value.reason == f"{label} entry[0] {_REL}:{line} {reason}"
    if mode == "granular":
        state = drv._read_sidecar(root)
        assert "applied_clusters" not in state
        assert (root / tx.JOURNAL_DIR).is_dir()
        captured = capsys.readouterr()
        assert "REJECTED page_frontmatter" in captured.out and "rolled_back" not in captured.out
        assert drv.finish(str(root), "fail", txn=txn_of(str(root))) == {"rolled_back": True}
    assert {k: v for k, v in _snapshot(root).items() if not k.startswith(".output/")} == before


@pytest.mark.parametrize("mode", ["compound", "granular"])
@pytest.mark.parametrize("start,updates,cli_origin,reason", [
    ("fe_b_prime", {"origin": "__missing__"}, "fe_b_prime", "origin_missing"),
    ("fe_b_prime", {"origin": None}, "fe_b_prime", "origin_missing"),
    ("fe_b_prime", {"origin": ""}, "fe_b_prime", "origin_invalid"),
    ("fe_b_prime", {"origin": "private-unknown"}, "fe_b_prime", "origin_invalid"),
    ("fe_b_prime", {"origin": []}, "fe_b_prime", "origin_invalid"),
    ("fe_b_prime", {"origin": "fe_pi_log"}, "fe_b_prime", "origin_mismatch"),
    ("fe_pi_log", {}, "fe_b_prime", "origin_mismatch"),
    ("fe_b_prime", {}, "fe_b", "origin_mismatch"),
    ("fe_b", {}, "fe_b_prime", "origin_mismatch"),
    ("fe_b_prime", {}, "auto", "origin_mismatch"),
    ("fe_b_prime", {"doc_type": "__missing__"}, "fe_b_prime", "doc_type_mismatch"),
    ("fe_b_prime", {"doc_type": None}, "fe_b_prime", "doc_type_mismatch"),
    ("fe_b_prime", {"doc_type": ""}, "fe_b_prime", "doc_type_mismatch"),
    ("fe_b_prime", {"doc_type": "spec"}, "fe_b_prime", "doc_type_mismatch"),
])
def test_metadata_is_checked_even_for_empty_manifests(
        tmp_path, monkeypatch, mode, start, updates, cli_origin, reason):
    root = tmp_path / "wiki-root"
    before = _open(root, monkeypatch, start, rels=[])
    state = drv._read_sidecar(root)
    for key, value in updates.items():
        if value == "__missing__":
            state.pop(key, None)
        else:
            state[key] = value
    drv._write_sidecar(root, state)
    error = af.ApplyFinishRejected if mode == "compound" else WriteRejected
    with pytest.raises(error) as exc:
        if mode == "compound":
            af.apply_finish(str(root), cli_origin, [], txn=txn_of(str(root)))
        else:
            _apply(root, cli_origin, [], mode, monkeypatch)
    assert (exc.value.gate, exc.value.reason) == ("transaction_metadata", f"transaction {reason}")
    if mode == "granular":
        assert drv._read_sidecar(root) == state
        drv.finish(str(root), "fail", txn=txn_of(str(root)))
    assert {k: v for k, v in _snapshot(root).items() if not k.startswith(".output/")} == before


@pytest.mark.parametrize("mode", ["compound", "granular"])
@pytest.mark.parametrize("delta", [-1, 0])
def test_projection_budget_counts_the_three_generated_lines(tmp_path, monkeypatch, mode, delta):
    root = tmp_path / "wiki-root"
    before = _open(root, monkeypatch)
    content = "# P\n"
    state = drv._read_sidecar(root)
    state["max_bytes"] = len(_wrapped(content, "cc-log").encode("utf-8")) + delta
    drv._write_sidecar(root, state)
    if delta == 0:
        _apply(root, "fe_b_prime", [{"rel_path": _REL, "content": content}], mode, monkeypatch)
        assert (root / _REL).read_bytes() == _wrapped(content, "cc-log").encode("utf-8")
        if mode == "granular":
            drv.finish(str(root), "fail", txn=txn_of(str(root)))
    else:
        error = af.ApplyFinishRejected if mode == "compound" else WriteRejected
        with pytest.raises(error) as exc:
            _apply(root, "fe_b_prime", [{"rel_path": _REL, "content": content}], mode, monkeypatch)
        assert exc.value.gate == "budget"
        if mode == "granular":
            drv.finish(str(root), "fail", txn=txn_of(str(root)))
        assert {k: v for k, v in _snapshot(root).items() if not k.startswith(".output/")} == before


def test_later_compound_frontmatter_is_checked_before_any_page_write(tmp_path, monkeypatch, capsys):
    root = tmp_path / "wiki-root"
    before = _open(root, monkeypatch, rels=[_REL, "wiki/derived/z.md"])
    paths = []
    for i, (rel, content) in enumerate([(_REL, "new\n"), ("wiki/derived/z.md", "\ufeffsecret")]):
        path = tmp_path / f"manifest-{i}.json"
        path.write_text(json.dumps([{"rel_path": rel, "content": content}]), encoding="utf-8")
        paths.append(str(path))
    calls = []
    commit = WriteSession.commit

    def record(session):
        calls.append(session)
        return commit(session)

    monkeypatch.setattr(WriteSession, "commit", record)
    capsys.readouterr()
    assert af.run_apply_finish_cli([str(root), "fe_b_prime", f"--txn={txn_of(root)}", "--manifest", paths[0],
                                    "--manifest", paths[1]]) == 1
    captured = capsys.readouterr()
    assert json.loads(captured.out) == {"rolled_back": True}
    rejected_path = "wiki/derived/z.md"
    assert captured.err.strip() == f"REJECTED page_frontmatter manifest[1] entry[0] {rejected_path}:1 bom"
    assert calls == [], "all compound candidates must be prepared before the first commit"
    assert {k: v for k, v in _snapshot(root).items() if not k.startswith(".output/")} == before


def test_granular_rejection_leaves_prior_receipt_until_finish_fail(tmp_path, monkeypatch):
    root = tmp_path / "wiki-root"
    before = _open(root, monkeypatch, rels=[_REL, "wiki/derived/z.md"])
    _apply(root, "fe_b_prime", [{"rel_path": _REL, "content": "new\n"}], "granular", monkeypatch)
    state = drv._read_sidecar(root)
    with pytest.raises(WriteRejected) as exc:
        _apply(root, "fe_b_prime", [{"rel_path": "wiki/derived/z.md", "content": "\ufeffsecret"}],
               "granular", monkeypatch, ordinal=1)
    assert exc.value.gate == "page_frontmatter"
    assert drv._read_sidecar(root) == state
    assert state["applied_clusters"] == [0]
    assert (root / _REL).read_bytes() == _wrapped("new\n", "cc-log").encode("utf-8")
    assert not (root / "wiki/derived/z.md").exists()
    assert drv.finish(str(root), "fail", txn=txn_of(str(root))) == {"rolled_back": True}
    assert {k: v for k, v in _snapshot(root).items() if not k.startswith(".output/")} == before


@pytest.mark.parametrize("mode", ["compound", "granular"])
def test_source_documents_are_not_frontmatter_normalized(tmp_path, monkeypatch, mode):
    root = tmp_path / "wiki-root"
    _open(root, monkeypatch, "fe_b")
    content = "\ufeff---\ndoc_type: [opaque]\n---\nsource"
    _apply(root, "fe_b", [{"rel_path": _REL, "content": content}], mode, monkeypatch)
    assert (root / _REL).read_text(encoding="utf-8") == content
    if mode == "granular":
        drv.finish(str(root), "fail", txn=txn_of(str(root)))


@pytest.mark.parametrize("origin,axis", _ORIGINS)
@pytest.mark.parametrize("eol", ["\n", "\r\n"])
def test_real_dep_free_cli_preserves_utf8_and_newline_bytes(tmp_path, monkeypatch, origin, axis, eol):
    root = tmp_path / "wiki-root"
    _open(root, monkeypatch, origin)
    content = _fm("title: 日本語𠮷" + eol, "body\n\t𠮷\r\n\r\n", eol)
    expected = "---" + eol + _axes(axis, eol) + content[len("---" + eol):]
    env = dict(os.environ, PYTHONUTF8="1", PYTHONDONTWRITEBYTECODE="1", PYTHON_BASIC_REPL="1")
    entry = Path(__file__).resolve().parent.parent / "bin/llmwiki"
    proc = subprocess.run([sys.executable, "-S", str(entry), "ingest-apply", str(root), origin, "0", f"--txn={txn_of(root)}"],
                          input=json.dumps([{"rel_path": _REL, "content": content}], ensure_ascii=False).encode("utf-8"),
                          capture_output=True, env=env, timeout=60, shell=False, cwd=root)
    assert proc.returncode == 0, proc.stderr.decode("utf-8")
    assert proc.stdout.decode("utf-8").startswith("written:")
    assert (root / _REL).read_bytes() == expected.encode("utf-8")
    drv.finish(str(root), "fail", txn=txn_of(str(root)))


@pytest.mark.parametrize("failure", ["no-journal", "no-sidecar", "foreign-lock"])
def test_granular_preflight_refuses_without_mutating_the_transaction(tmp_path, monkeypatch, failure):
    root = tmp_path / "wiki-root"
    _open(root, monkeypatch)
    token = txn_of(root)
    if failure == "no-journal":
        (root / tx.JOURNAL_DIR).rename(root / "saved-journal")
    elif failure == "no-sidecar":
        (root / tx.SIDECAR_NAME).rename(root / "saved-sidecar")
    else:
        (root / tx.LOCK_NAME).write_text(json.dumps({"token": "foreign"}), encoding="utf-8")
    before = _snapshot(root)
    monkeypatch.setattr(sys, "stdin", io.StringIO("[]"))
    assert cli._ingest_apply([str(root), "fe_b", "0", f"--txn={token}"]) == 2
    assert _snapshot(root) == before, "ownership and existence checks precede metadata rejection or any rollback"


@pytest.mark.parametrize("gate", ["page_frontmatter", "transaction_metadata"])
def test_real_granular_cli_rejects_without_receipt_or_rollback(tmp_path, monkeypatch, gate):
    root = tmp_path / "wiki-root"
    before = _open(root, monkeypatch)
    origin = "fe_b_prime" if gate == "page_frontmatter" else "fe_b"
    entry = Path(__file__).resolve().parent.parent / "bin/llmwiki"
    env = dict(os.environ, PYTHONUTF8="1", PYTHONDONTWRITEBYTECODE="1", PYTHON_BASIC_REPL="1")
    proc = subprocess.run([sys.executable, "-S", str(entry), "ingest-apply", str(root), origin, "0", f"--txn={txn_of(root)}"],
                          input=json.dumps([{"rel_path": _REL, "content": "\ufeffprivate-value"}]).encode("utf-8"),
                          capture_output=True, env=env, timeout=60, shell=False, cwd=root)
    assert proc.returncode == 1
    stdout = proc.stdout.decode("utf-8")
    stderr = proc.stderr.decode("utf-8")
    assert stdout.startswith(f"REJECTED {gate} ") and "rolled_back" not in stdout
    assert "private-value" not in stdout + stderr
    assert "applied_clusters" not in drv._read_sidecar(root)
    assert (root / tx.JOURNAL_DIR).is_dir()
    assert drv.finish(str(root), "fail", txn=txn_of(str(root))) == {"rolled_back": True}
    assert {k: v for k, v in _snapshot(root).items() if not k.startswith(".output/")} == before


def test_granular_rejects_a_page_outside_its_planned_cluster_without_write_or_receipt(tmp_path, monkeypatch):
    root = tmp_path / "wiki-root"
    before = _open(root, monkeypatch)
    extra = "wiki/derived/extra.md"
    entries = [{"rel_path": _REL, "content": "new\n"}, {"rel_path": extra, "content": "x\n"}]
    monkeypatch.setattr(sys, "stdin", io.StringIO(json.dumps(entries)))
    with pytest.raises(WriteRejected) as exc:
        cli._ingest_apply([str(root), "fe_b_prime", "0", f"--txn={txn_of(root)}"])
    assert exc.value.gate == "cluster_pageset", "a page outside the planned cluster must fail the cluster_pageset gate"
    assert extra in exc.value.reason and _REL not in exc.value.reason
    assert "applied_clusters" not in drv._read_sidecar(root), "a rejected call must leave no receipt"
    assert not (root / extra).exists()
    assert (root / _REL).read_bytes() == b"---\r\ntitle: old\r\n---\r\nold\r\n", "the planned page must stay unwritten too"
    assert drv.finish(str(root), "fail", txn=txn_of(str(root))) == {"rolled_back": True}
    assert {k: v for k, v in _snapshot(root).items() if not k.startswith(".output/")} == before


def test_granular_without_an_ordinal_is_a_usage_error_and_writes_nothing(tmp_path, monkeypatch):
    root = tmp_path / "wiki-root"
    _open(root, monkeypatch)
    before = _snapshot(root)
    entries = [{"rel_path": _REL, "content": "new\n"}]
    monkeypatch.setattr(sys, "stdin", io.StringIO(json.dumps(entries)))
    assert cli._ingest_apply([str(root), "fe_b_prime", f"--txn={txn_of(root)}"]) == cli.EX_USAGE
    assert _snapshot(root) == before
    drv.finish(str(root), "fail", txn=txn_of(str(root)))


def test_projection_cross_cluster_budget_carries_normalized_bytes(tmp_path, monkeypatch):
    root = tmp_path / "wiki-root"
    before = _open(root, monkeypatch, rels=[_REL, "wiki/derived/z.md"])
    content = "# P\n"
    state = drv._read_sidecar(root)
    state["max_bytes"] = 2 * len(_wrapped(content, "cc-log").encode("utf-8")) - 1
    drv._write_sidecar(root, state)
    paths = []
    for i, rel in enumerate((_REL, "wiki/derived/z.md")):
        path = tmp_path / f"budget-{i}.json"
        path.write_text(json.dumps([{"rel_path": rel, "content": content}]), encoding="utf-8")
        paths.append(str(path))
    with pytest.raises(af.ApplyFinishRejected) as exc:
        af.apply_finish(str(root), "fe_b_prime", paths, txn=txn_of(str(root)))
    assert exc.value.gate == "budget"
    assert {k: v for k, v in _snapshot(root).items() if not k.startswith(".output/")} == before


def test_normalization_is_idempotent_and_preserves_input_objects():
    from llmwiki.ingest.page_frontmatter import prepare_page_manifest

    retained = "extra:\n  doc_type: nested\ntags: [a, b]\n"
    for current, previous in (("cc-log", "pi-log"), ("pi-log", "cc-log")):
        entries = [{"rel_path": _REL, "content": _fm(_axes(previous) + retained),
                    "extra": "retained"}]
        original = copy.deepcopy(entries)
        once = prepare_page_manifest(entries, current)
        twice = prepare_page_manifest(once, current)
        assert once == twice and once is not twice and once[0] is not twice[0]
        assert entries == original
        assert twice[0]["content"].encode("utf-8") == _fm(_axes(current) + retained).encode("utf-8")


def test_projection_writer_journals_before_writing_exact_bytes(tmp_path, monkeypatch):
    old = b"old\r\n"
    page = tmp_path / _REL
    page.parent.mkdir(parents=True)
    page.write_bytes(old)
    tx.checkpoint(tmp_path)
    journal = tx.journal_before_write
    observed = []

    def record(root, rels):
        observed.append(page.read_bytes())
        journal(root, rels)

    monkeypatch.setattr(tx, "journal_before_write", record)
    session = WriteSession(tmp_path, origin="derived", preserve_newlines=True)
    session.add(_REL, "日本語𠮷\nbody\r\n\n")
    assert session.commit() == [_REL]
    assert observed == [old]
    assert page.read_bytes() == "日本語𠮷\nbody\r\n\n".encode("utf-8")
    tx.rollback(tmp_path)
    assert page.read_bytes() == old
