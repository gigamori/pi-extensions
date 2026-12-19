import contextlib
import io
import json
import os
import sys
import tempfile
import time
from pathlib import Path

import pytest

from llmwiki import cli

_VIOLATION = {"span": "Bob: I think Friday could maybe work.", "speaker": "Bob"}
_ADMISSIBLE = {"span": "Bob: approved, we ship Friday.", "speaker": "Bob"}
_CANDIDATES = json.dumps([_VIOLATION, _ADMISSIBLE])
_PREFIX = "llmwiki-floor-"


def _run(argv, stdin=""):
    out, err = io.StringIO(), io.StringIO()
    old_stdin = sys.stdin
    sys.stdin = io.StringIO(stdin)
    try:
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            rc = cli.main(argv)
    finally:
        sys.stdin = old_stdin
    return rc, out.getvalue(), err.getvalue()


def _issue():
    rc, out, err = _run(["floor-check", "--new-candidates-file"])
    assert rc == 0, f"issuing a path must succeed: rc={rc} err={err!r}"
    lines = out.splitlines()
    assert len(lines) == 1, f"exactly one path line expected: {out!r}"
    return Path(lines[0])


def _violation_lines(out):
    return [line for line in out.splitlines() if line.startswith("FLOOR-VIOLATION")]


def test_new_candidates_file_prints_one_absolute_path_in_a_fresh_floor_dir():
    path = _issue()
    temp = Path(tempfile.gettempdir()).resolve()
    assert path.is_absolute()
    assert path.name == "candidates.json"
    assert path.parent.name.startswith(_PREFIX), path
    assert path.parent.resolve().parent == temp, (path, temp)
    assert path.parent.is_dir(), "the issued directory must exist"
    assert not path.exists(), "the file itself must not be created by the verb"


def test_new_candidates_file_issues_a_different_directory_each_call():
    first, second = _issue(), _issue()
    assert first != second, "two issues must not share a path"
    assert first.parent.is_dir() and second.parent.is_dir()


def test_candidates_file_output_matches_the_stdin_form_and_is_not_empty():
    _, stdin_out, _ = _run(["floor-check"], stdin=_CANDIDATES)
    assert len(_violation_lines(stdin_out)) == 1, f"control: {stdin_out!r}"
    path = _issue()
    path.write_text(_CANDIDATES, encoding="utf-8")
    rc, file_out, err = _run(["floor-check", "--candidates-file", str(path)])
    assert rc == 0, err
    assert len(_violation_lines(file_out)) == 1, file_out
    assert file_out == stdin_out


def test_candidates_file_equals_form_is_accepted():
    path = _issue()
    path.write_text(_CANDIDATES, encoding="utf-8")
    rc, out, err = _run(["floor-check", f"--candidates-file={path}"])
    assert rc == 0, err
    assert len(_violation_lines(out)) == 1, out


def test_candidates_file_is_read_as_utf_8():
    path = _issue()
    span = "Bob: 木曜に出すのはどうかな、たぶん。"
    path.write_text(json.dumps([{"span": span, "speaker": "Bob"}],
                               ensure_ascii=False), encoding="utf-8")
    rc, out, err = _run(["floor-check", "--candidates-file", str(path)])
    assert rc == 0, err
    assert span in out, out


def test_candidates_file_and_its_directory_are_gone_after_one_use():
    path = _issue()
    path.write_text(_CANDIDATES, encoding="utf-8")
    assert path.parent.is_dir(), "control: the directory exists before the read"
    rc, _, _ = _run(["floor-check", "--candidates-file", str(path)])
    assert rc == 0
    assert not path.exists()
    assert not path.parent.exists()


def test_issued_path_without_a_written_file_is_rc2_and_removes_the_directory():
    path = _issue()
    assert path.parent.is_dir(), "control: the directory exists before the read"
    rc, out, err = _run(["floor-check", "--candidates-file", str(path)])
    assert rc == 2 and "NO-CANDIDATES-FILE" in err, (rc, err)
    assert out == ""
    assert not path.parent.exists()


def test_reusing_a_consumed_path_is_rc2():
    path = _issue()
    path.write_text(_CANDIDATES, encoding="utf-8")
    assert _run(["floor-check", "--candidates-file", str(path)])[0] == 0
    rc, _, err = _run(["floor-check", "--candidates-file", str(path)])
    assert rc == 2 and "NO-CANDIDATES-FILE" in err, (rc, err)


def test_malformed_json_in_the_file_is_ex_usage_and_removes_the_directory():
    path = _issue()
    path.write_text("{not json", encoding="utf-8")
    assert path.parent.is_dir(), "control: the directory exists before the read"
    rc, out, err = _run(["floor-check", "--candidates-file", str(path)])
    assert rc == cli.EX_USAGE and "malformed candidates JSON" in err, (rc, err)
    assert out == ""
    assert not path.parent.exists()


def test_non_utf8_bytes_in_the_file_are_ex_usage():
    path = _issue()
    path.write_bytes(b"\xff\xfe\x00[")
    rc, out, err = _run(["floor-check", "--candidates-file", str(path)])
    assert rc == cli.EX_USAGE and "malformed candidates JSON" in err, (rc, err)
    assert out == ""


def _refused(argv):
    rc, out, err = _run(argv, stdin=_CANDIDATES)
    assert rc == cli.EX_USAGE, f"expected EX_USAGE: rc={rc} out={out!r} err={err!r}"
    assert out == "", f"a refused call must not print a violation: {out!r}"
    return err


def test_a_floor_dir_without_the_prefix_directly_under_temp_is_refused():
    other = Path(tempfile.gettempdir()) / "other-dir"
    other.mkdir()
    target = other / "candidates.json"
    target.write_text(_CANDIDATES, encoding="utf-8")
    _refused(["floor-check", "--candidates-file", str(target)])
    assert target.exists(), "a refused path must not be deleted"


def test_a_prefixed_dir_that_is_not_directly_under_temp_is_refused():
    nested = Path(tempfile.gettempdir()) / "parent" / (_PREFIX + "x")
    nested.mkdir(parents=True)
    target = nested / "candidates.json"
    target.write_text(_CANDIDATES, encoding="utf-8")
    _refused(["floor-check", "--candidates-file", str(target)])
    assert target.exists(), "a refused path must not be deleted"


def test_a_file_not_named_candidates_json_is_refused():
    path = _issue()
    wrong = path.parent / "other.json"
    wrong.write_text(_CANDIDATES, encoding="utf-8")
    _refused(["floor-check", "--candidates-file", str(wrong)])
    assert wrong.exists(), "a refused path must not be deleted"
    assert path.parent.is_dir(), "a refused path must not remove the directory"


def test_a_dotdot_path_that_climbs_out_of_the_floor_dir_is_refused():
    path = _issue()
    outside = path.parent.parent / "candidates.json"
    outside.write_text(_CANDIDATES, encoding="utf-8")
    climbing = path.parent / ".." / "candidates.json"
    _refused(["floor-check", "--candidates-file", str(climbing)])
    assert outside.exists(), "a refused path must not be deleted"
    assert path.parent.is_dir()


@pytest.mark.parametrize("argv", [
    ["floor-check", "--candidates-file"],
    ["floor-check", "--candidates-file", ""],
    ["floor-check", "--candidates-file="],
    ["floor-check", "--new-candidates-file", "--candidates-file", "x"],
    ["floor-check", "--candidates-file", "x", "--new-candidates-file"],
    ["floor-check", "--new-candidates-file", "extra"],
    ["floor-check", "--candidates-file", "x", "extra"],
    ["floor-check", "extra"],
    ["floor-check", "--unknown"],
])
def test_wrong_arguments_are_ex_usage_and_never_fall_back_to_stdin(argv):
    _refused(argv)


def test_no_arguments_still_reads_stdin_and_reports_the_violation():
    rc, out, err = _run(["floor-check"], stdin=_CANDIDATES)
    assert rc == 0, err
    assert len(_violation_lines(out)) == 1, out


def _make_floor_dir(name, age_hours):
    d = Path(tempfile.gettempdir()) / name
    d.mkdir()
    (d / "candidates.json").write_text("[]", encoding="utf-8")
    stamp = time.time() - age_hours * 3600
    os.utime(d, (stamp, stamp))
    return d


def test_issuing_removes_only_stale_floor_dirs():
    stale = _make_floor_dir(_PREFIX + "stale", 25)
    fresh = _make_floor_dir(_PREFIX + "fresh", 1)
    unrelated = _make_floor_dir("unrelated-old", 25)
    assert stale.is_dir() and fresh.is_dir() and unrelated.is_dir(), "control: all exist before issuing"
    _issue()
    assert not stale.exists(), "a floor dir older than 24 hours is removed"
    assert fresh.is_dir(), "a recent floor dir stays"
    assert unrelated.is_dir(), "a dir without the floor prefix stays"
