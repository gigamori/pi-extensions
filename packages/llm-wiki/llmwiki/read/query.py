# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
"""content search read path (read/ layer).

The `search` verb dispatches HERE when the qmd backend is off / absent / below
threshold, and when qmd is selected but unavailable or returns nothing. It searches the
page bodies that `wiki_index.scan_pages` returns and ranks them; it has no external
dependency and is deterministic. Imports `core` only, so the `search` verb keeps a
clean read-profile closure (D-2).

Terms (`extract_terms`): the query is NFKC-normalised and ASCII-lowercased, then cut
at script changes into ASCII runs, katakana runs and kanji runs (2+ characters each,
at most MAX_TERMS, de-duplicated in order of appearance). Hiragana, symbols and
single characters are not terms. An ASCII term matches a line only on alphanumeric
boundaries (`_` and `-` separate words); katakana and kanji terms match as substrings,
and a kanji run of 3+ characters also matches through any of its 2-character parts.

Matching is per line. A page's leading YAML frontmatter is never matched. A page's
score is the sum over the distinct terms it matches of ln(1 + N / df), where N is the
number of scanned pages and df the number of pages that match the term; ties go to the
page with more matching lines, then to the smaller `rel_path`.

Output shape (`format_hit`), one block per page:

    <tier> <rel_path>
      matched <m>/<n>: <term>, <term>
      L<line> [<section heading>]: <line text>
"""
from __future__ import annotations

import math
import re
import unicodedata
from dataclasses import dataclass, field

from llmwiki.core import wiki_index

MAX_TERMS = 16
MAX_SHOWN_LINES = 3
MAX_LINE_CHARS = 200

_ASCII_LOWER = {c: c + 32 for c in range(ord("A"), ord("Z") + 1)}

_STOPWORDS = frozenset("""
a an and are as at be but by can could did do does for from had has have he her his how
i if in into is it its me my no not of on or our she should so such than that the their
them then there these they this to us was we were what when where which who why will with
would you your about also between here over under via vs
""".split())

_KANJI = "\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff\u3005\u3006\U00020000-\U0002fa1f"
_TERM_RE = re.compile(
    r"(?P<ascii>[a-z0-9][a-z0-9_-]*)"
    r"|(?P<kata>[\u30a1-\u30fa\u30fc]+)"
    rf"|(?P<kanji>[{_KANJI}]+)"
)
_HEADING_RE = re.compile(r"^\s{0,3}#{1,6}\s+(.*?)\s*$")
_FENCE_RE = re.compile(r"^\s*(?:```|~~~)")


@dataclass
class Term:
    text: str
    kind: str
    variants: tuple = ()
    pattern: "re.Pattern | None" = None

    def matches(self, line: str) -> bool:
        if self.kind == "ascii":
            return self.pattern.search(line) is not None
        return any(v in line for v in self.variants)


@dataclass
class Hit:
    tier: str
    rel_path: str
    matched: list = field(default_factory=list)
    shown: list = field(default_factory=list)
    by_qmd: bool = False


def _norm(text: str) -> str:
    return unicodedata.normalize("NFKC", text).translate(_ASCII_LOWER)


def extract_terms(q: str) -> list:
    terms: list = []
    seen: set = set()
    for m in _TERM_RE.finditer(_norm(q)):
        if len(terms) >= MAX_TERMS:
            break
        kind = m.lastgroup
        text = m.group(kind)
        if kind == "ascii":
            text = text.rstrip("-_")
            if len(text) < 2 or text in _STOPWORDS:
                continue
            term = Term(
                text, kind,
                pattern=re.compile(rf"(?<![a-z0-9]){re.escape(text)}(?![a-z0-9])"))
        else:
            if len(text) < 2:
                continue
            variants = (text,)
            if kind == "kanji" and len(text) >= 3:
                variants += tuple(text[j:j + 2] for j in range(len(text) - 1))
            term = Term(text, kind, variants=variants)
        if text in seen:
            continue
        seen.add(text)
        terms.append(term)
    return terms


def _read_lines(root, rel_path: str) -> list:
    try:
        with open(f"{root}/{rel_path}", "rb") as f:
            raw = f.read()
    except OSError:
        return []
    text = raw.decode("utf-8", errors="replace").lstrip("\ufeff")
    return text.replace("\r\n", "\n").replace("\r", "\n").split("\n")


def _body_start(lines: list) -> int:
    if lines and lines[0].strip() == "---":
        for j in range(1, len(lines)):
            if lines[j].strip() == "---":
                return j + 1
    return 0


def _squeeze(text: str) -> str:
    return " ".join(text.split())


def _clip(text: str) -> str:
    text = _squeeze(text)
    return text if len(text) <= MAX_LINE_CHARS else text[:MAX_LINE_CHARS] + "\u2026"


def _headings(lines: list, start: int) -> dict:
    out: dict = {}
    fenced = False
    for j in range(start, len(lines)):
        if _FENCE_RE.match(lines[j]):
            fenced = not fenced
            continue
        if fenced:
            continue
        m = _HEADING_RE.match(lines[j])
        if m:
            out[j] = _squeeze(m.group(1).rstrip("#").rstrip())
    return out


def _section_of(headings: dict, index: int):
    nearest = None
    for j in headings:
        if j < index:
            nearest = j
        else:
            break
    return headings[nearest] if nearest is not None else None


def _scan_page(root, entry, terms: list):
    lines = _read_lines(root, entry.rel_path)
    start = _body_start(lines)
    per_line = []
    page_terms: set = set()
    for j in range(start, len(lines)):
        norm = _norm(lines[j])
        hit = [i for i, term in enumerate(terms) if term.matches(norm)]
        if hit:
            per_line.append((j, hit))
            page_terms.update(hit)
    return lines, start, per_line, page_terms


def _shown_lines(lines: list, start: int, per_line: list) -> list:
    headings = _headings(lines, start)
    chosen = sorted(per_line, key=lambda item: (-len(item[1]), item[0]))[:MAX_SHOWN_LINES]
    shown = []
    for j, _ in sorted(chosen, key=lambda item: item[0]):
        section = None if j in headings else _section_of(headings, j)
        shown.append((j + 1, section, _clip(lines[j])))
    return shown


def search_pages(root, terms: list, k: int):
    entries = wiki_index.scan_pages(root)
    scanned = []
    df = [0] * len(terms)
    for entry in entries:
        lines, start, per_line, page_terms = _scan_page(root, entry, terms)
        for i in page_terms:
            df[i] += 1
        if page_terms:
            scanned.append((entry, lines, start, per_line, page_terms))
    total_pages = len(entries)
    ranked = []
    for entry, lines, start, per_line, page_terms in scanned:
        score = round(
            sum(math.log(1 + total_pages / df[i]) for i in sorted(page_terms)), 9)
        ranked.append((-score, -len(per_line), entry.rel_path,
                       entry, lines, start, per_line, page_terms))
    ranked.sort(key=lambda item: item[:3])
    hits = []
    for _, _, _, entry, lines, start, per_line, page_terms in ranked[:max(k, 1)]:
        hits.append(Hit(
            tier=entry.tier, rel_path=entry.rel_path,
            matched=[terms[i].text for i in sorted(page_terms)],
            shown=_shown_lines(lines, start, per_line)))
    return len(ranked), hits


def describe_ranked(root, pages: list, terms: list) -> list:
    hits = []
    for tier, rel_path in pages:
        entry = wiki_index.PageEntry(rel_path=rel_path, tier=tier)
        lines, start, per_line, page_terms = _scan_page(root, entry, terms)
        if page_terms:
            hits.append(Hit(
                tier=tier, rel_path=rel_path,
                matched=[terms[i].text for i in sorted(page_terms)],
                shown=_shown_lines(lines, start, per_line), by_qmd=True))
            continue
        first = None
        headings = _headings(lines, start)
        if headings:
            j = next(iter(headings))
            first = (j + 1, None, _clip(lines[j]))
        else:
            for j in range(start, len(lines)):
                if lines[j].strip():
                    first = (j + 1, None, _clip(lines[j]))
                    break
        hits.append(Hit(tier=tier, rel_path=rel_path,
                        shown=[first] if first else [], by_qmd=True))
    return hits


def format_hit(hit: Hit, n_terms: int) -> str:
    out = [f"{hit.tier} {hit.rel_path}"]
    if hit.matched:
        out.append(f"  matched {len(hit.matched)}/{n_terms}: {', '.join(hit.matched)}")
    else:
        out.append(f"  matched 0/{n_terms} (ranked by qmd)")
    for number, section, text in hit.shown:
        label = f" [{section}]" if section else ""
        out.append(f"  L{number}{label}: {text}")
    return "\n".join(out)
