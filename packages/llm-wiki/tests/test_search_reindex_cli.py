import contextlib
import io

import pytest

from llmwiki import cli


_DEFAULT_PAGES = {
    "wiki/alpha.md": "a",
    "wiki/derived/beta.md": "b",
    "wiki/README.md": "r",
}


def _make_wiki(tmp_path, *, backend=None, qmd_bin=None, pages=None):
    (tmp_path / "wiki" / "derived").mkdir(parents=True)
    for rel, body in (_DEFAULT_PAGES if pages is None else pages).items():
        target = tmp_path / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(body, encoding="utf-8")
    (tmp_path / ".llmwiki").write_text("version: 1\nschema: SCHEMA.md\n",
                                       encoding="utf-8")
    cfg = ["---", "config:"]
    if backend is not None:
        cfg.append(f"  search_backend: {backend}")
    if qmd_bin is not None:
        cfg.append(f"  qmd_bin: {qmd_bin}")
    cfg.append("  qmd_page_threshold: 0")
    cfg += ["---", "", "# SCHEMA"]
    (tmp_path / "SCHEMA.md").write_text("\n".join(cfg), encoding="utf-8")
    return str(tmp_path)


def _run(argv):
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        rc = cli.main(argv)
    return rc, out.getvalue(), err.getvalue()


def _headings(stdout):
    return [line for line in stdout.splitlines() if line and not line.startswith(" ")]


def _blocks(stdout):
    return [block.splitlines() for block in stdout.split("\n\n") if block.strip()]


_REVIEW_LINES = [
    "# プラットフォームレビュー",
    "",
    "## 決済ゲートウェイの待ち時間",
    "",
    "- backoff の待ち時間の上限は 30 秒とする。",
    "",
]
_REVIEW_PAGES = {
    "wiki/derived/platform-review.md": "\n".join(_REVIEW_LINES),
    "wiki/alpha.md": "# Alpha\n\nunrelated text about logging.\n",
    "wiki/gamma.md": "# Gamma\n\nanother unrelated note.\n",
}


def test_search_returns_only_pages_whose_body_matches_the_query(tmp_path):
    root = _make_wiki(tmp_path, backend="index", pages=_REVIEW_PAGES)
    rc, out, _ = _run(["search", root, "--q", "backoff 上限"])
    assert rc == 0
    assert _headings(out) == ["derived wiki/derived/platform-review.md"], (
        "only the page whose body holds the query terms may be returned")


def test_search_prints_matched_terms_and_numbered_lines_under_their_heading(tmp_path):
    root = _make_wiki(tmp_path, backend="index", pages=_REVIEW_PAGES)
    rc, out, _ = _run(["search", root, "--q", "backoff 上限"])
    assert rc == 0
    number = _REVIEW_LINES.index("- backoff の待ち時間の上限は 30 秒とする。") + 1
    assert "  matched 2/2: backoff, 上限" in out.splitlines(), (
        "the block must list how many query terms matched and which")
    assert (f"  L{number} [決済ゲートウェイの待ち時間]: "
            "- backoff の待ち時間の上限は 30 秒とする。") in out.splitlines(), (
        "the matched line must carry its real line number and its section heading")


def test_search_ranks_pages_by_idf_weighted_distinct_terms(tmp_path):
    pages = {
        "wiki/a-common.md": "# A\n\n時間\n",
        "wiki/b-time.md": "# B\n\n時間\n",
        "wiki/c-time.md": "# C\n\n時間\n",
        "wiki/zz-rare.md": "# Z\n\n上限\n",
    }
    root = _make_wiki(tmp_path, backend="index", pages=pages)
    rc, out, _ = _run(["search", root, "--q", "上限 時間"])
    assert rc == 0
    assert _headings(out)[0] == "source wiki/zz-rare.md", (
        "with one term per page, only the rarer term's weight can put zz-rare "
        "ahead of a-common")


def test_search_splits_japanese_query_into_katakana_and_kanji_runs(tmp_path):
    pages = {
        "wiki/a-gateway.md": "# A\n\n決済ゲートウェイの仕様\n",
        "wiki/b-retention.md": "# B\n\nログの保持期間\n",
    }
    root = _make_wiki(tmp_path, backend="index", pages=pages)
    rc, out, _ = _run(["search", root, "--q", "ゲートウェイ呼び出しの上限は何秒"])
    assert rc == 0
    assert _headings(out) == ["source wiki/a-gateway.md"], (
        "a sentence with no spaces must be cut at script changes so the katakana "
        "run still finds its page")


def test_search_matches_ascii_terms_on_alphanumeric_boundaries_case_insensitively(tmp_path):
    pages = {
        "wiki/a-constant.md": "# A\n\n`PAYMENT_BACKOFF_CAP_S` is the ceiling.\n",
        "wiki/b-office.md": "# B\n\nbackoffice capacity planning.\n",
    }
    root = _make_wiki(tmp_path, backend="index", pages=pages)
    rc, out, _ = _run(["search", root, "--q", "backoff cap"])
    assert rc == 0
    assert _headings(out) == ["source wiki/a-constant.md"], (
        "underscore separates words and a longer alphanumeric run does not match")


def test_search_with_no_matching_page_prints_nothing_and_says_so(tmp_path):
    root = _make_wiki(tmp_path, backend="index")
    rc, out, err = _run(["search", root, "--q", "存在"])
    assert rc == 0
    assert out == "", (
        "an empty result is data, not an error, and must not fall back to listing "
        "every page")
    assert "[search] no page matched" in err


def test_search_returns_top_k_and_reports_how_many_matched(tmp_path):
    pages = {f"wiki/hit-{n:02d}.md": f"# Hit {n}\n\nbackoff note {n}\n" for n in range(12)}
    pages["wiki/miss-a.md"] = "# Miss\n\nnothing here\n"
    pages["wiki/miss-b.md"] = "# Miss\n\nnothing there\n"
    root = _make_wiki(tmp_path, backend="index", pages=pages)
    rc, out, err = _run(["search", root, "--q", "backoff", "--k", "10"])
    assert rc == 0
    assert len(_headings(out)) == 10
    assert "12 pages matched" in err


def test_search_ignores_frontmatter_readme_and_raw(tmp_path):
    pages = {
        "wiki/tagged.md": "---\ntags: zebra\n---\n# Tagged\n\nplain text\n",
        "wiki/README.md": "zebra\n",
        "raw/x.md": "zebra\n",
    }
    root = _make_wiki(tmp_path, backend="index", pages=pages)
    rc, out, _ = _run(["search", root, "--q", "zebra"])
    assert rc == 0
    assert out == "", "frontmatter, README and raw files are outside the searched text"


def test_search_requires_query(tmp_path):
    root = _make_wiki(tmp_path, backend="index")
    rc, _, err = _run(["search", root])
    assert rc == cli.EX_USAGE and "usage: search" in err


def test_search_qmd_selected_but_binary_absent_falls_back_to_content_search(tmp_path):
    pages = {
        "wiki/alpha.md": "# Alpha\n\nbackoff ceiling\n",
        "wiki/derived/beta.md": "# Beta\n\nunrelated\n",
    }
    root = _make_wiki(tmp_path, backend="qmd",
                      qmd_bin="llmwiki-no-such-qmd-binary-xyz", pages=pages)
    rc, out, err = _run(["search", root, "--q", "backoff"])
    assert rc == 0
    assert _headings(out) == ["source wiki/alpha.md"], (
        "the fallback must search page bodies, not list every page")
    assert "[search]" in err and "not on PATH" in err


def test_search_query_without_searchable_terms_is_usage_error(tmp_path):
    root = _make_wiki(tmp_path, backend="index")
    rc, out, err = _run(["search", root, "--q", "の"])
    assert rc == cli.EX_USAGE
    assert out == ""
    assert "no searchable terms" in err


def test_qmd_ranked_hits_are_printed_in_the_content_hit_shape(tmp_path, monkeypatch):
    from llmwiki.read import qmd_search

    pages = {
        "wiki/b.md": "# Page B\n\nnothing relevant\n",
        "wiki/derived/a.md": "# Page A\n\nthe backoff ceiling is 30\n",
    }
    root = _make_wiki(tmp_path, backend="qmd", qmd_bin="qmd", pages=pages)
    monkeypatch.setattr(qmd_search, "is_available", lambda *a, **k: True)
    monkeypatch.setattr(qmd_search, "should_use", lambda *a, **k: True)
    monkeypatch.setattr(qmd_search, "is_initialized", lambda *a, **k: True)
    monkeypatch.setattr(qmd_search, "update", lambda *a, **k: None)
    monkeypatch.setattr(
        qmd_search, "query",
        lambda *a, **k: [("source", "wiki/b.md"), ("derived", "wiki/derived/a.md")])
    rc, out, _ = _run(["search", root, "--q", "backoff"])
    assert rc == 0
    blocks = _blocks(out)
    assert [b[0] for b in blocks] == ["source wiki/b.md", "derived wiki/derived/a.md"], (
        "qmd's own order must be kept")
    assert blocks[0][1:] == ["  matched 0/1 (ranked by qmd)", "  L1: # Page B"], (
        "a ranked page with no matching term shows its first heading line")
    assert blocks[1][1] == "  matched 1/1: backoff"
    assert blocks[1][2] == "  L3 [Page A]: the backoff ceiling is 30"


def test_reindex_not_a_wiki(tmp_path):
    rc, _, err = _run(["reindex", str(tmp_path)])
    assert rc == 2 and "NOT-A-WIKI" in err


def test_reindex_noop_when_backend_index(tmp_path):
    root = _make_wiki(tmp_path, backend="index")
    rc, out, _ = _run(["reindex", root])
    assert rc == 0
    assert "not qmd" in out and "nothing to reindex" in out


def test_reindex_noop_when_qmd_absent(tmp_path):
    root = _make_wiki(tmp_path, backend="qmd",
                      qmd_bin="llmwiki-no-such-qmd-binary-xyz")
    rc, out, _ = _run(["reindex", root])
    assert rc == 0
    assert "not on PATH" in out and "skipped" in out
