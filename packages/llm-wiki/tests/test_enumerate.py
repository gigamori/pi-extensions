from pathlib import Path

import pytest

from txn_support import txn_of
from llmwiki.init import wiki_init
from llmwiki.ingest import ingest_driver as drv


def _touch(path, body="x"):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(body, encoding="utf-8")


def _mark(root):
    _touch(root / ".llmwiki", "version: 1\nschema: SCHEMA.md\n")


def _workspace(tmp_path, monkeypatch):
    ws = tmp_path / "ws"
    root = ws / "_llm-wiki"
    _mark(root)
    _touch(ws / "docs" / "plan.md")
    monkeypatch.chdir(ws)
    return ws, root


def test_explicit_glob_expands_in_python_sorted(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    _touch(tmp_path / "b.md")
    _touch(tmp_path / "a.md")
    _touch(tmp_path / "c.txt")

    out = drv.enumerate_files(str(tmp_path), "*.md")
    assert out["files"] == ["a.md", "b.md"]
    assert out["pattern"] == "*.md"
    assert out["excluded"] == 0


def test_internal_paths_excluded(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    _touch(tmp_path / "docs" / "keep.md")
    _touch(tmp_path / "raw" / "x.md")
    _touch(tmp_path / "wiki" / "y.md")
    _touch(tmp_path / "wiki" / "derived" / "z.md")
    _touch(tmp_path / ".git" / "config")
    _touch(tmp_path / "SCHEMA.md")
    _touch(tmp_path / ".llmwiki")
    _touch(tmp_path / "log.md")
    _touch(tmp_path / "index.md")

    out = drv.enumerate_files(str(tmp_path), "**/*.md")
    assert out["files"] == ["docs/keep.md"]
    assert out["excluded"] >= 6


def test_qmd_dir_excluded(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    _touch(tmp_path / "docs" / "keep.md")
    _touch(tmp_path / ".qmd" / "index.yml")
    _touch(tmp_path / ".qmd" / "index.sqlite")

    out = drv.enumerate_files(str(tmp_path), "**/*")
    assert out["files"] == ["docs/keep.md"]
    assert ".qmd/index.yml" not in out["files"]


@pytest.mark.parametrize("state_dir", [".llmwiki.toggle.d", ".llmwiki.offer.d"])
def test_per_session_state_dirs_are_excluded(tmp_path, monkeypatch, state_dir):
    monkeypatch.chdir(tmp_path)
    _touch(tmp_path / "docs" / "keep.md")
    _touch(tmp_path / state_dir / "sid-a.md")

    out = drv.enumerate_files(str(tmp_path), "**/*.md")
    assert out["files"] == ["docs/keep.md"], (
        f"{state_dir} holds per-session hook state and must never be ingested")


def test_directory_only_applies_text_allowlist(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    docs = tmp_path / "docs"
    _touch(docs / "note.md")
    _touch(docs / "data.json")
    _touch(docs / "log.txt")
    _touch(docs / "image.png")
    _touch(docs / "archive.zip")

    out = drv.enumerate_files(str(tmp_path), "docs/")
    assert out["files"] == ["docs/data.json", "docs/log.txt", "docs/note.md"]
    assert out["excluded"] == 2
    assert out["pattern"] == "docs/**/*"


def test_enumerate_dir_keeps_jsonl(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    docs = tmp_path / "docs"
    _touch(docs / "a.jsonl")
    _touch(docs / "b.txt")

    out = drv.enumerate_files(str(tmp_path), "docs/")
    assert "docs/a.jsonl" in out["files"], (
        "the text allowlist keeps .jsonl so a directory enumeration still surfaces "
        "session logs for the per-file kind gate to refuse loudly"
    )


def test_directory_only_without_trailing_slash(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    docs = tmp_path / "docs"
    _touch(docs / "note.md")
    _touch(docs / "image.png")

    out = drv.enumerate_files(str(tmp_path), "docs")
    assert out["files"] == ["docs/note.md"]
    assert out["pattern"] == "docs/**/*"


def test_explicit_glob_with_extension_honored_no_allowlist(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    _touch(tmp_path / "a.png")
    _touch(tmp_path / "b.png")

    out = drv.enumerate_files(str(tmp_path), "*.png")
    assert out["files"] == ["a.png", "b.png"]
    assert out["pattern"] == "*.png"


def test_doublestar_recurses(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    _touch(tmp_path / "top.md")
    _touch(tmp_path / "a" / "mid.md")
    _touch(tmp_path / "a" / "b" / "deep.md")

    out = drv.enumerate_files(str(tmp_path), "**/*.md")
    assert out["files"] == ["a/b/deep.md", "a/mid.md", "top.md"]


def test_zero_match_is_error(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    _touch(tmp_path / "a.txt")
    with pytest.raises(drv.DriverError):
        drv.enumerate_files(str(tmp_path), "*.md")


def test_all_excluded_is_error(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    _touch(tmp_path / "raw" / "only.md")
    with pytest.raises(drv.DriverError):
        drv.enumerate_files(str(tmp_path), "**/*.md")


def test_files_only_directories_not_emitted(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    _touch(tmp_path / "docs" / "keep.md")
    (tmp_path / "docs" / "sub").mkdir(parents=True, exist_ok=True)

    out = drv.enumerate_files(str(tmp_path), "docs/**/*")
    assert out["files"] == ["docs/keep.md"]


def test_enumerate_is_read_only(tmp_path, monkeypatch):
    from llmwiki.write import transaction as tx
    monkeypatch.chdir(tmp_path)
    _touch(tmp_path / "docs" / "keep.md")
    drv.enumerate_files(str(tmp_path), "**/*.md")
    assert not (tmp_path / tx.LOCK_NAME).exists()
    assert not (tmp_path / drv.SIDECAR_NAME).exists()


def test_relative_dir_resolves_against_cwd_not_wiki_root(tmp_path, monkeypatch):
    _, root = _workspace(tmp_path, monkeypatch)

    out = drv.enumerate_files(str(root), "./docs/")

    assert out["files"] == ["docs/plan.md"]


def test_relative_glob_resolves_against_cwd_not_wiki_root(tmp_path, monkeypatch):
    _, root = _workspace(tmp_path, monkeypatch)

    out = drv.enumerate_files(str(root), "./docs/**/*.md")

    assert out["files"] == ["docs/plan.md"]


@pytest.mark.parametrize("template", ["{ws}/docs/", "{ws}/docs/**/*.md"])
def test_absolute_dir_and_glob_are_expanded(tmp_path, monkeypatch, template):
    ws, root = _workspace(tmp_path, monkeypatch)

    out = drv.enumerate_files(str(root), template.format(ws=ws.as_posix()))

    assert out["files"] == [(ws / "docs" / "plan.md").as_posix()]


@pytest.mark.parametrize("template,names_base", [
    ("{ws}/missing/", True),
    ("docs/a**b", False),
])
def test_cli_enumerate_unmatched_or_unexpandable_pattern_is_rc2_naming_it(
        tmp_path, monkeypatch, capsys, template, names_base):
    ws, root = _workspace(tmp_path, monkeypatch)
    pattern = template.format(ws=ws.as_posix())

    rc = drv.main(["enumerate", str(root), pattern])

    err = capsys.readouterr().err
    assert rc == 2, f"an unmatched or unexpandable pattern must exit 2; got {rc}"
    assert pattern in err, f"stderr must name the pattern {pattern!r}; got {err!r}"
    if names_base:
        assert Path.cwd().as_posix() in err, (
            f"stderr must name the base the pattern was resolved against; got {err!r}"
        )


def test_user_folders_named_like_wiki_internals_are_enumerated(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    _mark(tmp_path)
    for rel in ("docs/wiki/a.md", "docs/raw/b.md", "docs/index.md",
                "docs/log.md", "docs/sub/SCHEMA.md"):
        _touch(tmp_path / rel)

    out = drv.enumerate_files(str(tmp_path), "docs/")

    assert sorted(out["files"]) == [
        "docs/index.md", "docs/log.md", "docs/raw/b.md",
        "docs/sub/SCHEMA.md", "docs/wiki/a.md",
    ], "folders and files that merely share a wiki-internal name are user documents"


def test_wiki_internals_stay_excluded_when_cwd_is_the_wiki_parent(tmp_path, monkeypatch):
    ws, root = _workspace(tmp_path, monkeypatch)
    _touch(ws / "docs" / "a.md")
    for rel in ("SCHEMA.md", "index.md", "log.md", "wiki/p.md",
                "wiki/derived/q.md", "raw/r.md"):
        _touch(root / rel)

    out = drv.enumerate_files(str(root), "**/*.md")

    assert sorted(out["files"]) == ["docs/a.md", "docs/plan.md"], (
        "a glob that reaches the wiki root from outside must not pick up its internals"
    )


def test_internals_of_another_marked_wiki_root_are_excluded(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    _mark(tmp_path)
    _mark(tmp_path / "other")
    for rel in ("other/wiki/x.md", "other/index.md", "other/SCHEMA.md",
                "other/notes.md", "docs/d.md"):
        _touch(tmp_path / rel)

    out = drv.enumerate_files(str(tmp_path), "**/*.md")

    assert [f for f in out["files"] if f.startswith("other/")] == ["other/notes.md"]
    assert "docs/d.md" in out["files"]


def test_enumerated_paths_feed_begin_from_the_same_cwd(tmp_path, monkeypatch):
    ws = tmp_path / "ws"
    root = wiki_init.init_wiki(ws / "_llm-wiki", "workspace").root
    _touch(ws / "docs" / "plan.md", "# plan\n")
    monkeypatch.chdir(ws)

    out = drv.enumerate_files(str(root), "./docs/")
    began = drv.begin(str(root), out["files"][0])
    drv.finish(str(root), "fail", txn=txn_of(str(root)))

    assert began["raw_rel_path"], "begin must accept an enumerated path verbatim"


def test_enumerate_reports_base_and_names_it_on_zero_match(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    _mark(tmp_path)
    _touch(tmp_path / "docs" / "plan.md")
    base = Path.cwd().as_posix()

    out = drv.enumerate_files(str(tmp_path), "./docs/")
    assert out["base"] == base

    with pytest.raises(drv.DriverError) as err:
        drv.enumerate_files(str(tmp_path), "./nothing-here/*.md")
    assert base in str(err.value), "the zero-match error must name the base directory"
