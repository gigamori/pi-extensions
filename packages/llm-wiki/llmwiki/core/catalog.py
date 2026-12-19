"""catalog — the pages that already exist in the layer an ingest writes (stdlib only).

`begin` writes the list to a file next to the Stage1 blob and prints the file's path as
`catalog_path`. Stage1 reads it, so that a source that adds to a subject the wiki already
has becomes an update of that page and not a second page about the same subject.

I/O contract:
    entries(wiki_root, tier) -> list[CatalogEntry]
      tier : "source" (every page under wiki/ outside wiki/derived/) or
             "derived" (every page under wiki/derived/) — the layer the ingest can write.
             The pages come from `wiki_index.scan_pages`, tier from `wiki_index.tier_of`.
      out  : one entry per page, in ascending order of `rel_path` as a string.
             title   = the text of the first `# ` heading outside fenced code, whitespace
                       collapsed; the file name's stem when the page has none.
             summary = the first paragraph after that heading (the lines up to the next
                       blank line, heading or fence, whitespace collapsed), cut to its
                       first 200 characters; empty when there is none. A page with no
                       `# ` heading takes the first paragraph of its body, passing over
                       any heading lines that come before it.
             Front matter is skipped.
    entry_of(wiki_root, rel_path) -> CatalogEntry
      out  : the entry of one page by the same rule, whether or not the path is a file
             (an unreadable path gets its stem and an empty summary). `entries` and
             `wiki_index.build_index` both take their rows from here.
    render(items, tier, wiki_root) -> str
      out  : a heading, the line `Each path is relative to the wiki root <absolute path>.`,
             then a Markdown bullet list, one line per page:
             `- <rel_path>: <title>` plus ` — <summary>` when the summary is not empty.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import Path

from llmwiki.core import wiki_index

TIERS = ("source", "derived")
SUMMARY_CHARS = 200

_H1_RE = re.compile(r"^#[ \t]+(\S.*?)[ \t]*$")
_ANY_HEADING_RE = re.compile(r"^#{1,6}[ \t]")
_FENCE_RE = re.compile(r"^[ \t]*(`{3,}|~{3,})")
_LAYER = {
    "source": "wiki/ (not wiki/derived/)",
    "derived": "wiki/derived/",
}


@dataclass
class CatalogEntry:
    rel_path: str
    title: str
    summary: str


def _text_lines(text: str) -> "list[str]":
    lines = re.split(r"\r\n|\n|\r", text.lstrip("\ufeff"))
    start = 0
    if lines and lines[0].strip() == "---":
        for j in range(1, len(lines)):
            if lines[j].strip() == "---":
                start = j + 1
                break
    out: "list[str]" = []
    fence = None
    for line in lines[start:]:
        match = _FENCE_RE.match(line)
        if fence is None:
            if match:
                fence = (match.group(1)[0], len(match.group(1)))
                out.append("")
            else:
                out.append(line)
            continue
        out.append("")
        stripped = line.strip()
        if stripped and set(stripped) == {fence[0]} and len(stripped) >= fence[1]:
            fence = None
    return out


def _first_paragraph(lines: "list[str]", skip_leading_headings: bool = False) -> str:
    block: "list[str]" = []
    for line in lines:
        if not line.strip():
            if block:
                break
            continue
        if _ANY_HEADING_RE.match(line):
            if skip_leading_headings and not block:
                continue
            break
        block.append(line.strip())
    return " ".join(" ".join(block).split())[:SUMMARY_CHARS]


def _title_and_summary(rel_path: str, text: str) -> "tuple[str, str]":
    lines = _text_lines(text)
    for i, line in enumerate(lines):
        match = _H1_RE.match(line)
        if match:
            return " ".join(match.group(1).split()), _first_paragraph(lines[i + 1:])
    return Path(rel_path).stem, _first_paragraph(lines, skip_leading_headings=True)


def entry_of(wiki_root: "str | Path", rel_path: str) -> "CatalogEntry":
    try:
        text = (Path(wiki_root) / rel_path).read_text(encoding="utf-8", errors="replace")
    except OSError:
        text = ""
    title, summary = _title_and_summary(rel_path, text)
    return CatalogEntry(rel_path, title, summary)


def entries(wiki_root: "str | Path", tier: str) -> "list[CatalogEntry]":
    if tier not in TIERS:
        raise ValueError(f"tier must be one of {TIERS}, got {tier!r}")
    root = Path(wiki_root)
    out: "list[CatalogEntry]" = []
    for page in sorted((p for p in wiki_index.scan_pages(root) if p.tier == tier),
                       key=lambda p: p.rel_path):
        if not (root / page.rel_path).is_file():
            continue
        out.append(entry_of(root, page.rel_path))
    return out


def render(items: "list[CatalogEntry]", tier: str, wiki_root: "str | Path") -> str:
    root = Path(wiki_root).absolute()
    lines = [f"# Existing pages in {_LAYER[tier]}", "",
             f"Each path is relative to the wiki root {root}.", ""]
    for entry in items:
        line = f"- {entry.rel_path}: {entry.title}"
        if entry.summary:
            line += f" — {entry.summary}"
        lines.append(line)
    return "\n".join(lines) + "\n"
