"""Pure projection-page preparation; no ingest-driver or runtime dependencies."""

from __future__ import annotations

import re


_AXES = ("provenance", "derived_origin", "doc_type")
_ORIGINS = {"fe_b_prime": "cc-log", "fe_pi_log": "pi-log"}
_FENCE = re.compile(r"^[ \t]*(---|\.\.\.)([ \t].*)?$")
_KEY = re.compile(r"([A-Za-z_][A-Za-z0-9_.-]*):(?=[ \t]|$)")
_LINES = re.compile(r"[^\r\n]*(?:\r\n|\r|\n|$)")
_CONTROLS = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\x85\u2028\u2029]")
_ESCAPES = {"0": "\0", "a": "\a", "b": "\b", "t": "\t", "n": "\n",
            "v": "\v", "f": "\f", "r": "\r", "e": "\x1b", " ": " ",
            '"': '"', "/": "/", "\\": "\\", "N": "\x85", "_": "\xa0",
            "L": "\u2028", "P": "\u2029"}


class PagePreparationRejected(Exception):
    def __init__(self, gate: str, reason: str):
        super().__init__(f"{gate} {reason}")
        self.gate = gate
        self.reason = reason


def resolve_page_axes(state: dict, cli_origin: str) -> str | None:
    origin = state.get("origin")
    reason = None
    if origin is None:
        reason = "origin_missing"
    elif not isinstance(origin, str) or origin not in ("fe_b", *_ORIGINS):
        reason = "origin_invalid"
    elif cli_origin != origin:
        reason = "origin_mismatch"
    elif origin in _ORIGINS and state.get("doc_type") != "transcript":
        reason = "doc_type_mismatch"
    if reason:
        raise PagePreparationRejected("transaction_metadata", f"transaction {reason}")
    return _ORIGINS.get(origin)


def _reject(line: int, reason: str) -> None:
    raise PagePreparationRejected("page_frontmatter", f"{line} {reason}") from None


def _physical_lines(content: str) -> list[tuple[str, str, str]]:
    lines = []
    for match in _LINES.finditer(content):
        raw = match.group()
        if not raw:
            continue
        eol = "\r\n" if raw.endswith("\r\n") else raw[-1:] if raw.endswith(("\r", "\n")) else ""
        lines.append((raw, raw[:-len(eol)] if eol else raw, eol))
    return lines


def _quoted(text: str) -> tuple[str, int] | None:
    """Return a one-line YAML quoted token and its end offset."""
    quote = text[0]
    decoded = []
    i = 1
    while i < len(text):
        char = text[i]
        if char == quote:
            if quote == "'" and text[i:i + 2] == "''":
                decoded.append("'")
                i += 2
                continue
            return "".join(decoded), i + 1
        if quote == '"' and char == "\\":
            i += 1
            if i >= len(text):
                return None
            escape = text[i]
            if escape in "xuU":
                width = {"x": 2, "u": 4, "U": 8}[escape]
                digits = text[i + 1:i + 1 + width]
                if len(digits) != width or not re.fullmatch(r"[0-9a-fA-F]+", digits):
                    return None
                try:
                    decoded.append(chr(int(digits, 16)))
                except ValueError:
                    return None
                i += width
            elif escape in _ESCAPES:
                decoded.append(_ESCAPES[escape])
            else:
                return None
        else:
            decoded.append(char)
        i += 1
    return None


def _scalar(value: str) -> bool:
    value = value.lstrip(" \t")
    if not value or value.startswith("#"):
        return True
    if value[0] in "'\"":
        quoted = _quoted(value)
        if quoted is None:
            return False
        decoded, end = quoted
        try:
            decoded.encode("utf-8")
        except UnicodeError:
            return False
        tail = value[end:]
        return not tail or (tail[0] in " \t" and (not tail.strip(" \t") or tail.lstrip(" \t").startswith("#")))
    return value[0] not in "[{&*!|>%@`"


def normalize_projection_frontmatter(content: str, derived_origin: str, *,
                                     doc_type: str = "transcript") -> str:
    try:
        content.encode("utf-8")
    except UnicodeError:
        _reject(1, "invalid_text")
    if content.startswith("\ufeff"):
        _reject(1, "bom")
    lines = _physical_lines(content)
    if lines and lines[0][1] != "---" and _FENCE.fullmatch(lines[0][1]):
        _reject(1, "fence")
    if not lines or lines[0][1] != "---":
        first_lf = re.search(r"\r?\n", content)
        eol = first_lf.group() if first_lf else "\n"
        axes = eol.join(f"{key}: {value}" for key, value in zip(
            _AXES, ("derived", derived_origin, doc_type))) + eol
        return "---" + eol + axes + "---" + (eol + content if content else "")

    eol = lines[0][2]
    if eol == "\r":
        _reject(1, "header_newline")
    close = None
    for index, (_, text, ending) in enumerate(lines[1:], 1):
        if ending and (ending == "\r" or ending != eol):
            _reject(index + 1, "header_newline")
        if text == "---":
            close = index
            break
        if _FENCE.fullmatch(text) and not text.startswith("..."):
            _reject(index + 1, "fence")
    if close is None:
        _reject(1, "unclosed_header")
    for index, (_, text, _) in enumerate(lines[1:close], 2):
        if _CONTROLS.search(text):
            _reject(index, "header_character")

    retained = []
    seen = set()
    owner = None
    empty_value = False
    for index, (raw, text, _) in enumerate(lines[1:close], 2):
        if text.startswith("\t"):
            _reject(index, "structure")
        if not text.strip(" \t") or text.lstrip(" \t").startswith("#"):
            retained.append(raw)
            continue
        if _FENCE.fullmatch(text):
            _reject(index, "unsupported_yaml" if text == "..." else "fence")
        sequence = text == "-" or text.startswith("- ")
        if text.startswith(" ") or sequence:
            if owner is None:
                _reject(index, "structure")
            if owner in _AXES:
                _reject(index, "axis_value_shape")
            if sequence and not empty_value:
                _reject(index, "structure")
            retained.append(raw)
            continue
        if text.startswith("%"):
            _reject(index, "unsupported_yaml")
        match = _KEY.match(text)
        if match:
            key, end = match.group(1), match.end()
        elif text.startswith(("'", '"')):
            quoted = _quoted(text)
            if quoted is None:
                _reject(index, "quoted_key")
            key, end = quoted
            if key in _AXES:
                _reject(index, "quoted_key")
            if text[end:end + 1] != ":" or (text[end + 1:] and text[end + 1] not in " \t"):
                _reject(index, "structure")
            end += 1
        else:
            _reject(index, "structure")
        if key in seen:
            _reject(index, "duplicate_key")
        seen.add(key)
        owner = key
        value = text[end:]
        empty_value = not value.strip(" \t") or value.lstrip(" \t").startswith("#")
        if key in _AXES:
            if not _scalar(value):
                _reject(index, "axis_value_shape")
        else:
            retained.append(raw)

    axes = eol.join(f"{key}: {value}" for key, value in zip(
        _AXES, ("derived", derived_origin, doc_type))) + eol
    return lines[0][0] + axes + "".join(retained) + "".join(raw for raw, _, _ in lines[close:])


def prepare_page_manifest(entries: list[dict], axes: str | None, *,
                          ordinal: int | None = None) -> list[dict]:
    candidates = []
    for index, entry in enumerate(entries):
        candidate = dict(entry)
        if axes is not None:
            try:
                candidate["content"] = normalize_projection_frontmatter(entry["content"], axes)
            except PagePreparationRejected as exc:
                line, reason = exc.reason.split(" ", 1)
                label = "manifest" if ordinal is None else f"manifest[{ordinal}]"
                raise PagePreparationRejected(exc.gate,
                    f"{label} entry[{index}] {entry['rel_path']}:{line} {reason}") from exc
        candidates.append(candidate)
    return candidates
