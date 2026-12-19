"""Locate the `@log` region of a task md by its marker LINES (stdlib only).

A marker is a line that holds nothing but `<!-- @log:begin -->` or
`<!-- @log:end -->` (whitespace inside the comment is tolerated, indentation and
trailing text are not). The same text quoted inside a sentence, a code span or a
log entry is body text, not a marker, so a task md that talks about its own
markers keeps the region it was written with.

Two questions, two helpers:
- reading takes every begin..end pair, in file order (`regions`, `bodies`);
- writing needs the one place to put a line, so `sole_region` answers only when
  there is exactly one begin line and exactly one end line, begin first.

`hooks/` and `scripts/` share this module; a JavaScript or TypeScript consumer
re-implements the same two patterns and the pairing rule in `regions`.
"""
from __future__ import annotations

import re
from typing import NamedTuple

BEGIN_LINE_PATTERN = r'^<!--\s*@log:begin\s*-->[ \t\r]*$'
END_LINE_PATTERN = r'^<!--\s*@log:end\s*-->[ \t\r]*$'
BEGIN_LINE_RE = re.compile(BEGIN_LINE_PATTERN, re.MULTILINE)
END_LINE_RE = re.compile(END_LINE_PATTERN, re.MULTILINE)


class Region(NamedTuple):
    """Offsets into the task md text: `begin_at` is the start of the begin
    line, `body_start` the end of its marker, `body_end` the start of the end
    line, `end_at` the end of its marker."""
    begin_at: int
    body_start: int
    body_end: int
    end_at: int


def marker_lines(content: str):
    """(begin matches, end matches) for the marker lines of `content`."""
    return (list(BEGIN_LINE_RE.finditer(content)),
            list(END_LINE_RE.finditer(content)))


def regions(content: str) -> list[Region]:
    """Every begin..end pair, in file order. Walking the marker lines in
    order: a begin opens a region unless one is already open (the earlier begin
    keeps it), an end closes the open region and is ignored when none is open.
    A region still open at the end of the text is not returned."""
    tokens = [(m.start(), m.end(), True) for m in BEGIN_LINE_RE.finditer(content)]
    tokens += [(m.start(), m.end(), False) for m in END_LINE_RE.finditer(content)]
    tokens.sort()
    out: list[Region] = []
    opened = None
    for start, stop, is_begin in tokens:
        if is_begin:
            if opened is None:
                opened = (start, stop)
        elif opened is not None:
            out.append(Region(opened[0], opened[1], start, stop))
            opened = None
    return out


def bodies(content: str) -> list[str]:
    """The text between the markers of each region."""
    return [content[r.body_start:r.body_end] for r in regions(content)]


def log_text(content: str) -> str:
    """All region bodies joined with a newline ('' when there is none)."""
    return '\n'.join(bodies(content))


def sole_region(content: str) -> Region | None:
    """The one region a writer may use: exactly one begin line, exactly one end
    line, begin first. None for anything else (no marker, a lone marker, a
    repeated marker, reversed order)."""
    begins, ends = marker_lines(content)
    if len(begins) != 1 or len(ends) != 1:
        return None
    b, e = begins[0], ends[0]
    if b.end() > e.start():
        return None
    return Region(b.start(), b.end(), e.start(), e.end())
