import shutil
import tempfile
from pathlib import Path

import pytest

from txn_support import txn_of
from llmwiki.core import catalog
from llmwiki.ingest import cc_log_project
from llmwiki.ingest import ingest_driver as drv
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

_PROJECTORS = {
    drv.ORIGIN_FE_B_PRIME: cc_log_project,
    drv.ORIGIN_FE_PI_LOG: pi_log_project,
}
_ORIGINS = [drv.ORIGIN_FE_B, drv.ORIGIN_FE_B_PRIME, drv.ORIGIN_FE_PI_LOG]
_TIER_OF_ORIGIN = {
    drv.ORIGIN_FE_B: "source",
    drv.ORIGIN_FE_B_PRIME: "derived",
    drv.ORIGIN_FE_PI_LOG: "derived",
}


def _init_wiki(root):
    (root / ".llmwiki").write_text("version: 1\nschema: SCHEMA.md\n", encoding="utf-8")
    (root / "SCHEMA.md").write_text(_SCHEMA, encoding="utf-8")
    (root / "index.md").write_text("# Index\n", encoding="utf-8")
    (root / "log.md").write_text("# Log\n", encoding="utf-8")


def _page(root, rel, text):
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(text.encode("utf-8"))


def _stage1_dirs():
    return set(Path(tempfile.gettempdir()).glob(f"{drv._STAGE1_DIR_PREFIX}*"))


@pytest.fixture
def begin(tmp_path, monkeypatch):
    made = []

    def _begin(origin, **kwargs):
        if origin == drv.ORIGIN_FE_B:
            src = tmp_path / "input.md"
            src.write_text(kwargs.pop("body", "third party content"), encoding="utf-8")
            out = drv.begin(str(tmp_path), str(src), kind=origin, **kwargs)
        else:
            module = _PROJECTORS[origin]
            monkeypatch.setattr(module, "extract_owned", lambda sid, *, ledger: [])
            monkeypatch.setattr(
                module, "project_from_turns",
                lambda root, sid, turns, *, ledger: module.ProjectionResult(
                    markdown="# Transcript\n", novel_entries=[], ledger_skipped=0))
            out = drv.begin(str(tmp_path), "somesid", kind=origin, **kwargs)
        stage = Path(out["stage1_blob_path"]).parent
        if stage.name.startswith(drv._STAGE1_DIR_PREFIX):
            made.append(stage)
        return out

    yield _begin
    for stage in made:
        shutil.rmtree(stage, ignore_errors=True)


def _bullets(catalog_path):
    text = Path(catalog_path).read_text(encoding="utf-8")
    return [line for line in text.splitlines() if line.startswith("- ")]


@pytest.mark.parametrize("origin", _ORIGINS)
def test_begin_catalog_lists_every_page_of_the_layer_the_origin_writes(
        tmp_path, begin, origin):
    _init_wiki(tmp_path)
    _page(tmp_path, "wiki/zeta.md", "# Zeta\n\nAbout zeta.\n")
    _page(tmp_path, "wiki/alpha.md", "# Alpha\n\nAbout alpha.\n")
    _page(tmp_path, "wiki/a-b.md", "# Dash\n\nAbout dash.\n")
    _page(tmp_path, "wiki/a/x.md", "# Nested\n\nAbout nested.\n")
    _page(tmp_path, "wiki/derived/mid.md", "# Mid\n\nAbout mid.\n")
    _page(tmp_path, "wiki/derived/beta.md", "# Beta\n\nAbout beta.\n")
    _page(tmp_path, "wiki/derived/d/inner.md", "# Inner\n\nAbout inner.\n")
    _page(tmp_path, "wiki/derived/e-f.md", "# Efdash\n\nAbout efdash.\n")
    _page(tmp_path, "wiki/derived/e/g.md", "# Egnest\n\nAbout egnest.\n")
    source = [
        ("wiki/a-b.md", "Dash", "About dash."),
        ("wiki/a/x.md", "Nested", "About nested."),
        ("wiki/alpha.md", "Alpha", "About alpha."),
        ("wiki/zeta.md", "Zeta", "About zeta."),
    ]
    derived = [
        ("wiki/derived/beta.md", "Beta", "About beta."),
        ("wiki/derived/d/inner.md", "Inner", "About inner."),
        ("wiki/derived/e-f.md", "Efdash", "About efdash."),
        ("wiki/derived/e/g.md", "Egnest", "About egnest."),
        ("wiki/derived/mid.md", "Mid", "About mid."),
    ]
    tier = _TIER_OF_ORIGIN[origin]
    own, other = (source, derived) if tier == "source" else (derived, source)
    header = ("# Existing pages in wiki/ (not wiki/derived/)" if tier == "source"
              else "# Existing pages in wiki/derived/")

    out = begin(origin)

    path = Path(out["catalog_path"])
    assert path.is_absolute()
    assert path.parent == Path(out["stage1_blob_path"]).parent
    stem = "input" if origin == drv.ORIGIN_FE_B else "somesid"
    assert path.name == f"catalog-{stem}.md"
    assert Path(out["stage1_blob_path"]).name == f"stage1-{stem}.json"
    expected = (header + "\n\n" + f"Each path is relative to the wiki root {tmp_path}.\n\n"
                + "".join(f"- {rel}: {title} — {summary}\n"
                         for rel, title, summary in own))
    assert path.read_bytes() == expected.encode("utf-8"), (
        "the catalog names the wiki root the paths are relative to, then holds every "
        "page of the layer this origin writes, in ascending rel_path string order, "
        "and nothing from the other layer, with LF line ends"
    )
    assert not any(rel in expected for rel, _, _ in other)

    drv.abort(str(tmp_path), txn=txn_of(str(tmp_path)))
    _page(tmp_path, "wiki/fresh-own.md" if tier == "source" else "wiki/derived/fresh-own.md",
          "# Fresh own\n\nAdded after the first begin.\n")
    _page(tmp_path, "wiki/derived/fresh-other.md" if tier == "source" else "wiki/fresh-other.md",
          "# Fresh other\n\nAdded to the other layer.\n")
    again = begin(origin)
    rels = [line[2:].split(": ", 1)[0] for line in _bullets(again["catalog_path"])]
    own_fresh = "wiki/fresh-own.md" if tier == "source" else "wiki/derived/fresh-own.md"
    other_fresh = "wiki/derived/fresh-other.md" if tier == "source" else "wiki/fresh-other.md"
    assert own_fresh in rels, "a page added to the writable layer must appear"
    assert other_fresh not in rels, "a page added to the other layer must not appear"
    assert rels == sorted(rels)
    drv.abort(str(tmp_path), txn=txn_of(str(tmp_path)))


@pytest.mark.parametrize("origin", [drv.ORIGIN_FE_B, drv.ORIGIN_FE_B_PRIME])
def test_begin_catalog_of_a_layer_with_no_pages_has_no_bullets(tmp_path, begin, origin):
    _init_wiki(tmp_path)
    other = "wiki/derived/only.md" if origin == drv.ORIGIN_FE_B else "wiki/only.md"
    _page(tmp_path, other, "# Only\n\nIn the other layer.\n")

    out = begin(origin)

    assert _bullets(out["catalog_path"]) == []
    text = Path(out["catalog_path"]).read_text(encoding="utf-8")
    assert text.startswith("# Existing pages in ")
    assert f"\nEach path is relative to the wiki root {tmp_path}.\n" in text, (
        "a catalog with no pages still names the wiki root")
    drv.abort(str(tmp_path), txn=txn_of(str(tmp_path)))


def test_catalog_entries_read_title_and_summary_from_the_page(tmp_path):
    _init_wiki(tmp_path)
    _page(tmp_path, "wiki/framed.md",
          "---\ntitle: ignored\n# a comment in the front matter\n---\n"
          "# Framed title\n\nFirst line of the paragraph\ncontinues here\n   and here.\n\n"
          "Second paragraph.\n")
    _page(tmp_path, "wiki/long.md", "# Long\n\n" + "abcdefghij" * 30 + "\n")
    _page(tmp_path, "wiki/bare.md", "Just text and no heading.\n")
    _page(tmp_path, "wiki/fenced.md",
          "```\n# not a heading\n```\n\n# Real title\n\nReal paragraph\n")
    _page(tmp_path, "wiki/no-paragraph.md", "# Only heading\n\n## Section\n\ntext\n")
    _page(tmp_path, "wiki/crlf.md", "# CRLF title\r\n\r\nline one\r\nline two\r\n")
    _page(tmp_path, "wiki/jp.md", "# 日本語の題\n\n本文の最初の段落。\n")
    _page(tmp_path, "wiki/empty.md", "")
    _page(tmp_path, "wiki/after-fence.md", "# Fence below\n\n```\ncode\n```\nafter the fence\n")

    got = {e.rel_path: (e.title, e.summary) for e in catalog.entries(tmp_path, "source")}

    assert got == {
        "wiki/framed.md": ("Framed title",
                           "First line of the paragraph continues here and here."),
        "wiki/long.md": ("Long", ("abcdefghij" * 30)[:200]),
        "wiki/bare.md": ("bare", "Just text and no heading."),
        "wiki/fenced.md": ("Real title", "Real paragraph"),
        "wiki/no-paragraph.md": ("Only heading", ""),
        "wiki/crlf.md": ("CRLF title", "line one line two"),
        "wiki/jp.md": ("日本語の題", "本文の最初の段落。"),
        "wiki/empty.md": ("empty", ""),
        "wiki/after-fence.md": ("Fence below", "after the fence"),
    }


def test_catalog_summary_of_a_page_without_a_heading_is_its_first_paragraph(tmp_path):
    _init_wiki(tmp_path)
    _page(tmp_path, "wiki/framed-bare.md",
          "---\nprovenance: derived\n---\nFirst line\ncontinues here.\n\nSecond paragraph.\n")
    _page(tmp_path, "wiki/fenced-bare.md", "```\ncode\n```\n\nAfter the fence.\n")
    _page(tmp_path, "wiki/long-bare.md", "abcdefghij" * 30 + "\n")
    _page(tmp_path, "wiki/crlf-bare.md", "line one\r\nline two\r\n")
    _page(tmp_path, "wiki/blank.md", "\n\n")
    _page(tmp_path, "wiki/h2-first.md", "## Decisions\n\n- Use X.\n\n## Later\n\nNot this.\n")
    _page(tmp_path, "wiki/framed-h2.md",
          "---\nprovenance: derived\n---\n## Summary\n\nThe answer text.\n")
    _page(tmp_path, "wiki/h2-only.md", "## Only a heading\n")

    got = {e.rel_path: (e.title, e.summary) for e in catalog.entries(tmp_path, "source")}

    assert got == {
        "wiki/h2-first.md": ("h2-first", "- Use X."),
        "wiki/framed-h2.md": ("framed-h2", "The answer text."),
        "wiki/h2-only.md": ("h2-only", ""),
        "wiki/framed-bare.md": ("framed-bare", "First line continues here."),
        "wiki/fenced-bare.md": ("fenced-bare", "After the fence."),
        "wiki/long-bare.md": ("long-bare", ("abcdefghij" * 30)[:200]),
        "wiki/crlf-bare.md": ("crlf-bare", "line one line two"),
        "wiki/blank.md": ("blank", ""),
    }


def test_begin_catalog_line_of_a_page_without_a_heading_carries_its_first_paragraph(
        tmp_path, begin):
    _init_wiki(tmp_path)
    _page(tmp_path, "wiki/bare.md", "Answer text with no heading.\n\nMore.\n")

    out = begin(drv.ORIGIN_FE_B)

    assert _bullets(out["catalog_path"]) == ["- wiki/bare.md: bare — Answer text with no heading."]
    drv.abort(str(tmp_path), txn=txn_of(str(tmp_path)))


def test_catalog_entries_skip_a_directory_named_like_a_page(tmp_path):
    _init_wiki(tmp_path)
    _page(tmp_path, "wiki/real.md", "# Real\n")
    (tmp_path / "wiki" / "folder.md").mkdir()

    assert [e.rel_path for e in catalog.entries(tmp_path, "source")] == ["wiki/real.md"]


def test_catalog_entries_reject_an_unknown_tier(tmp_path):
    _init_wiki(tmp_path)

    with pytest.raises(ValueError):
        catalog.entries(tmp_path, "both")


def test_begin_catalog_lands_beside_the_blob_under_out_dir(tmp_path, begin):
    _init_wiki(tmp_path)
    _page(tmp_path, "wiki/p.md", "# P\n\nAbout p.\n")
    _page(tmp_path, "wiki/q.md", "# Q\n")
    _page(tmp_path, "wiki/r.md", "no heading here\n")
    out_dir = tmp_path / "batchtmp"
    out_dir.mkdir()

    before = _stage1_dirs()
    out = begin(drv.ORIGIN_FE_B, out_dir=str(out_dir))
    after = _stage1_dirs()

    assert Path(out["catalog_path"]) == out_dir / "catalog-input.md"
    assert Path(out["stage1_blob_path"]).parent == out_dir
    assert _bullets(out["catalog_path"]) == [
        "- wiki/p.md: P — About p.",
        "- wiki/q.md: Q",
        "- wiki/r.md: r — no heading here",
    ]
    assert after == before, "begin created a stage1 temp dir despite --out_dir"
    drv.abort(str(tmp_path), txn=txn_of(str(tmp_path)))


def test_begin_creates_an_out_dir_that_does_not_exist_yet(tmp_path, begin):
    _init_wiki(tmp_path)
    out_dir = tmp_path / "made" / "by" / "begin"

    out = begin(drv.ORIGIN_FE_B, out_dir=str(out_dir))

    assert Path(out["catalog_path"]) == out_dir / "catalog-input.md"
    assert Path(out["catalog_path"]).is_file()
    drv.abort(str(tmp_path), txn=txn_of(str(tmp_path)))


def test_begin_dedup_noop_names_a_catalog_path_and_writes_no_file(tmp_path, begin):
    _init_wiki(tmp_path)
    _page(tmp_path, "wiki/p.md", "# P\n\nAbout p.\n")
    first = begin(drv.ORIGIN_FE_B, body="identical body")
    assert first["dedup_noop"] is False
    assert Path(first["catalog_path"]).is_file()
    drv.finish(str(tmp_path), "success", title="dup", txn=txn_of(str(tmp_path)))

    before = set(Path(tempfile.gettempdir()).glob("catalog-*.md"))
    stage_before = _stage1_dirs()
    second = begin(drv.ORIGIN_FE_B, body="identical body")
    after = set(Path(tempfile.gettempdir()).glob("catalog-*.md"))

    assert second["dedup_noop"] is True
    assert "catalog_path" in second
    assert Path(second["catalog_path"]).parent == Path(second["stage1_blob_path"]).parent
    assert not Path(second["catalog_path"]).exists()
    assert after == before, "a dedup no-op begin left a catalog file in the temp dir"
    assert _stage1_dirs() == stage_before


def test_begin_leaves_nothing_behind_when_the_catalog_cannot_be_written(
        tmp_path, monkeypatch):
    _init_wiki(tmp_path)
    src = tmp_path / "input.md"
    src.write_text("third party content", encoding="utf-8")
    real_write_bytes = Path.write_bytes

    def _fail_on_catalog(self, *args, **kwargs):
        if self.name.startswith("catalog-"):
            raise OSError("simulated write failure")
        return real_write_bytes(self, *args, **kwargs)

    monkeypatch.setattr(Path, "write_bytes", _fail_on_catalog)
    before = _stage1_dirs()

    with pytest.raises(OSError, match="simulated write failure"):
        drv.begin(str(tmp_path), str(src), kind=drv.ORIGIN_FE_B)

    assert not (tmp_path / drv.SIDECAR_NAME).exists()
    assert not (tmp_path / tx.LOCK_NAME).exists()
    assert not (tmp_path / tx.JOURNAL_DIR).exists()
    assert list(tmp_path.glob("raw/*")) == []
    assert _stage1_dirs() == before, "a failed begin left its stage1 temp dir behind"


def test_begin_fails_closed_when_out_dir_cannot_be_created(tmp_path):
    _init_wiki(tmp_path)
    src = tmp_path / "input.md"
    src.write_text("third party content", encoding="utf-8")
    blocker = tmp_path / "blocker"
    blocker.write_text("a file, not a directory", encoding="utf-8")

    with pytest.raises(OSError):
        drv.begin(str(tmp_path), str(src), kind=drv.ORIGIN_FE_B,
                  out_dir=str(blocker / "sub"))

    assert not (tmp_path / drv.SIDECAR_NAME).exists()
    assert not (tmp_path / tx.LOCK_NAME).exists()
    assert not (tmp_path / tx.JOURNAL_DIR).exists()
    assert list(tmp_path.glob("raw/*")) == []
