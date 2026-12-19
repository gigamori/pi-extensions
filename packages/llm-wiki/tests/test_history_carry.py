import pytest

from llmwiki.core import history


_HEADING = "## Earlier dated lines"
_OLD = (
    "# Log\n\n"
    "- 2026-04-01: A was merged\n"
    "- 2026-05-02: B was released\n"
)
_BOTH = "- 2026-04-01: A was merged\n- 2026-05-02: B was released\n"


def test_carry_forward_returns_the_new_text_when_no_dated_line_is_missing():
    new = "# Log\n\n   - 2026-04-01:  A was merged\n- 2026-05-02:\tB was released\n"
    assert history.carry_forward(_OLD, new) == (new, 0)


def test_carry_forward_appends_the_missing_lines_under_the_heading_in_old_page_order():
    old = "# Log\n\n- 2026-01-01: first\n- 2026-02-02: second\n- 2026-03-03: third\n"
    new = "# Log\n\n- 2026-02-02: second\n"
    text, added = history.carry_forward(old, new)
    assert added == 2
    assert text == new + "\n" + _HEADING + "\n\n- 2026-01-01: first\n- 2026-03-03: third\n"


def test_carry_forward_writes_each_line_in_the_normalized_form():
    old = "   *  2026-04-01:\tA   was  merged  \n"
    text, added = history.carry_forward(old, "# Log\n")
    assert added == 1
    assert text.endswith(_HEADING + "\n\n* 2026-04-01: A was merged\n")


def test_carry_forward_ends_an_unterminated_new_text_with_a_line_break_first():
    text, added = history.carry_forward(_OLD, "# Log")
    assert added == 2
    assert text == "# Log\n\n" + _HEADING + "\n\n" + _BOTH


def test_carry_forward_puts_no_blank_line_before_the_heading_of_an_empty_new_text():
    text, added = history.carry_forward(_OLD, "")
    assert added == 2
    assert text == _HEADING + "\n\n" + _BOTH


@pytest.mark.parametrize("new,eol", [
    ("# Log\r\n\r\nbody\r\n", "\r\n"),
    ("# Log\n\nbody\n", "\n"),
    ("# Log\r\nbody\nmore\n", "\r\n"),
    ("# Log\nbody\r\nmore\r\n", "\n"),
    ("# Log", "\n"),
])
def test_carry_forward_uses_the_first_line_break_of_the_new_text(new, eol):
    text, _ = history.carry_forward(_OLD, new)
    expected_tail = (eol + _HEADING + eol + eol
                     + "- 2026-04-01: A was merged" + eol
                     + "- 2026-05-02: B was released" + eol)
    assert text.endswith(expected_tail), (
        "the heading, the blank lines and the added lines all use the first line break")
    assert text.startswith(new)


@pytest.mark.parametrize("new,closer", [
    ("# Log\n\n```\ncode\n", "```"),
    ("# Log\n\n````python\ncode\n", "````"),
    ("# Log\n\n~~~\ncode\n", "~~~"),
    ("  ~~~~ text\ncode", "~~~~"),
])
def test_carry_forward_closes_a_fence_the_new_text_leaves_open(new, closer):
    text, added = history.carry_forward(_OLD, new)
    base = new if new.endswith("\n") else new + "\n"
    assert added == 2
    assert text == base + closer + "\n\n" + _HEADING + "\n\n" + _BOTH
    assert history.dated_lines(text) == [
        "- 2026-04-01: A was merged", "- 2026-05-02: B was released"], (
        "the added lines sit outside the fence, so they count as dated lines")


def test_carry_forward_adds_no_heading_when_the_last_heading_is_the_fixed_one():
    new = "# Log\n\n" + _HEADING + "\n\n- 2026-05-02: B was released\n"
    assert history.carry_forward(_OLD, new) == (new + "- 2026-04-01: A was merged\n", 1)


@pytest.mark.parametrize("trailing", [" ", "\t", " \t  "])
def test_carry_forward_ignores_trailing_whitespace_of_the_last_fixed_heading(trailing):
    new = "# Log\n\n" + _HEADING + trailing + "\n\n- 2026-05-02: B was released\n"
    assert history.carry_forward(_OLD, new) == (new + "- 2026-04-01: A was merged\n", 1), (
        "trailing whitespace on the heading line does not make it another heading")


@pytest.mark.parametrize("new", [
    "# Log\n\n" + _HEADING + "\n\n- 2026-05-02: B was released\n\n## Sources\n",
    "# Log\n\n```\n" + _HEADING + "\n```\n",
    "# Log\n\n### Earlier dated lines\n",
    "---\n" + _HEADING + "\n---\n",
])
def test_carry_forward_adds_the_heading_unless_the_last_heading_is_exactly_the_fixed_one(new):
    text, added = history.carry_forward(_OLD, new)
    assert added == len(history.dropped(_OLD, new))
    assert text == new + "\n" + _HEADING + "\n\n" + "".join(
        line + "\n" for line in history.dated_lines(_OLD)
        if line not in history.dated_lines(new))


_PAIRS = [
    (_OLD, ""),
    (_OLD, "# Log"),
    (_OLD, "# Log\n"),
    (_OLD, "# Log\r\n\r\n"),
    (_OLD, "```\nopen"),
    (_OLD, "~~~~\n- 2026-04-01: A was merged\n"),
    (_OLD, "# Log\n\n" + _HEADING + "\n"),
    (_OLD, "---\nk: v\n---\n"),
    (_OLD, "---\nunclosed front matter\n"),
    (_OLD, _OLD),
    ("- 2026-04-01: a\n- 2026-04-01: a\n", "- 2026-04-01: a\n"),
    ("- 2026-04-01: a\n", "\ufeff# Log\n"),
    ("- 2026-04-01: a\n* 2026-04-02: b\n+ 2026-04-03: c\n", "\r\nplain\r"),
]


@pytest.mark.parametrize("old,new", _PAIRS)
def test_carry_forward_result_drops_nothing_and_a_second_pass_changes_nothing(old, new):
    text, added = history.carry_forward(old, new)
    assert added == len(history.dropped(old, new))
    assert history.dropped(old, text) == [], "every dated line of the old page is in the result"
    assert history.carry_forward(old, text) == (text, 0), (
        "applying the result again adds neither a heading nor a line")


def _wiki_page(root, rel, text):
    page = root / rel
    page.parent.mkdir(parents=True, exist_ok=True)
    page.write_text(text, encoding="utf-8")
    return page


def test_carry_pages_adds_the_missing_lines_and_reports_the_page(tmp_path):
    _wiki_page(tmp_path, "wiki/release-log.md", _OLD)
    entries = [{"rel_path": "wiki/release-log.md", "content": "# Log\n", "extra": 1}]
    carried, notes = history.carry_pages(tmp_path, entries)
    assert carried == [{"rel_path": "wiki/release-log.md", "extra": 1,
                        "content": "# Log\n\n" + _HEADING + "\n\n" + _BOTH}]
    assert notes == ["CARRIED history wiki/release-log.md 2 of 2"]
    assert entries[0]["content"] == "# Log\n", "the input entries are not modified"


def test_carry_pages_reports_n_of_m_with_m_counting_every_dated_line_of_the_old_page(tmp_path):
    _wiki_page(tmp_path, "wiki/release-log.md", _OLD)
    _, notes = history.carry_pages(tmp_path, [
        {"rel_path": "wiki/release-log.md",
         "content": "# Log\n\n- 2026-05-02: B was released\n"}])
    assert notes == ["CARRIED history wiki/release-log.md 1 of 2"]


def test_carry_pages_names_the_page_with_forward_slashes(tmp_path):
    _wiki_page(tmp_path, "wiki/sub/release-log.md", _OLD)
    carried, notes = history.carry_pages(
        tmp_path, [{"rel_path": "wiki\\sub\\release-log.md", "content": ""}])
    assert notes == ["CARRIED history wiki/sub/release-log.md 2 of 2"]
    assert carried[0]["rel_path"] == "wiki\\sub\\release-log.md", (
        "the entry keeps the path it was given; the write gate normalizes it")


def test_carry_pages_reports_pages_in_entry_order(tmp_path):
    _wiki_page(tmp_path, "wiki/a.md", "- 2026-01-01: a\n")
    _wiki_page(tmp_path, "wiki/b.md", "- 2026-02-02: b\n- 2026-03-03: c\n")
    _, notes = history.carry_pages(tmp_path, [
        {"rel_path": "wiki/b.md", "content": "# B\n"},
        {"rel_path": "wiki/fresh.md", "content": "# Fresh\n"},
        {"rel_path": "wiki/a.md", "content": "# A\n"},
    ])
    assert notes == ["CARRIED history wiki/b.md 2 of 2",
                     "CARRIED history wiki/a.md 1 of 1"]


def test_carry_pages_leaves_a_page_without_an_existing_file_alone(tmp_path):
    (tmp_path / "wiki").mkdir()
    entries = [{"rel_path": "wiki/fresh.md", "content": "# Fresh\n\n- 2026-04-01: new\n"}]
    assert history.carry_pages(tmp_path, entries) == (entries, [])


def test_carry_pages_leaves_a_page_that_keeps_every_dated_line_alone(tmp_path):
    _wiki_page(tmp_path, "wiki/release-log.md", _OLD)
    entries = [{"rel_path": "wiki/release-log.md", "content": _OLD + "- 2026-09-01: C\n"}]
    assert history.carry_pages(tmp_path, entries) == (entries, [])


def test_carry_pages_never_compares_a_target_outside_wiki_or_not_a_markdown_file(tmp_path):
    root = tmp_path / "w"
    _wiki_page(root, "wiki/notes.txt", "- 2026-04-01: not a page\n")
    (root / "wiki" / "folder.md").mkdir()
    _wiki_page(root, "index.md", "- 2026-04-01: not under wiki\n")
    _wiki_page(tmp_path, "outside-log.md", "- 2026-04-01: not in the wiki\n")
    entries = [{"rel_path": rel, "content": "# Replaced\n"} for rel in (
        "wiki/notes.txt", "wiki/folder.md", "index.md", "../outside-log.md")]
    assert history.carry_pages(root, entries) == (entries, []), (
        "only an existing .md file under wiki/ is read; the write gate judges the rest")


def test_carry_pages_passes_an_entry_that_is_not_a_pair_of_strings_through(tmp_path):
    _wiki_page(tmp_path, "wiki/release-log.md", _OLD)
    entries = [{"rel_path": "wiki/release-log.md", "content": None},
               {"rel_path": 7, "content": "# Log\n"}]
    assert history.carry_pages(tmp_path, entries) == (entries, [])
