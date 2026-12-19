import json
import os
import time
from pathlib import Path

import pytest

from llmwiki.core import note_offer, wiki_toggle

_ON_WINDOWS = os.name == "nt"


def _make_wiki(path: Path):
    path.mkdir(parents=True, exist_ok=True)
    (path / ".llmwiki").write_text("version: 1\nschema: SCHEMA.md\n", encoding="utf-8")


def _write_state(cwd: Path, project: str, name: str):
    state_dir = cwd / "_projects" / "_state"
    state_dir.mkdir(parents=True, exist_ok=True)
    (state_dir / name).write_text(json.dumps({"project": project}), encoding="utf-8")


def _note(path: Path) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("# note\n", encoding="utf-8")
    return path


class _Fixture:
    def __init__(self, tmp_path: Path, monkeypatch):
        self.cwd = tmp_path
        self.proot = tmp_path / "roots"
        self.wiki = self.proot / "myproj" / "wiki"
        self.notes = self.proot / "myproj" / "project-notes"
        _make_wiki(self.wiki)
        _write_state(tmp_path, "myproj", "sid-a.json")
        _write_state(tmp_path, "myproj", "sid-b.json")
        monkeypatch.setenv("TASKFLOW_PROJECT_ROOTS", str(self.proot))

    def data(self, note, **over):
        data = {
            "tool_name": "Write",
            "tool_input": {"file_path": str(note)},
            "cwd": str(self.cwd),
            "session_id": "sid-a",
        }
        data.update(over)
        return data


@pytest.fixture
def fx(tmp_path, monkeypatch):
    return _Fixture(tmp_path, monkeypatch)


@pytest.mark.parametrize("category", ["specs", "investigations"])
def test_offer_for_a_pj_scope_note_in_an_offered_category(fx, category):
    note = _note(fx.notes / category / "foo.md")
    cue = note_offer.check(fx.data(note))
    assert cue is not None, f"a note saved in {category}/ of the pj project must be offered"
    assert cue.startswith("[wiki-offer] You saved ")
    assert f"{category}/foo.md" in cue
    assert "`/wiki-file`" in cue


def test_cue_text_is_the_agreed_template_with_the_relative_path(fx):
    note = _note(fx.notes / "specs" / "foo.md")
    assert note_offer.check(fx.data(note)) == (
        "[wiki-offer] You saved specs/foo.md to this project's notes. At the end of "
        "your reply to the user, offer `/wiki-file` in one line (with `--last=<N>` when "
        "the work the note records spans more than the last exchange), so the "
        "conversation that produced it can be filed into the wiki as an article. "
        "Only the user can run it."
    )


@pytest.mark.parametrize("relative", [
    "specs/index.md",
    "investigations/index.md",
    "backlog/item.md",
    "checks/list.md",
    "procedures/howto.md",
    "specs/sub/deep.md",
    "specs/data.json",
    "foo.md",
])
def test_no_offer_outside_the_offered_notes(fx, relative):
    note = _note(fx.notes / relative)
    assert note_offer.check(fx.data(note)) is None, (
        f"{relative} is not a note directly in specs/ or investigations/ (index.md excluded)")


def test_no_offer_for_another_projects_notes(fx):
    other = _note(fx.proot / "other" / "project-notes" / "specs" / "foo.md")
    assert note_offer.check(fx.data(other)) is None, (
        "a note of a project other than the session's project must not be offered")


def test_no_offer_for_a_file_that_only_looks_like_the_notes_path(fx, tmp_path):
    stray = _note(tmp_path / "elsewhere" / "project-notes" / "specs" / "foo.md")
    assert note_offer.check(fx.data(stray)) is None, (
        "the note must lie under the resolved wiki's own project, not under any "
        "directory named project-notes")


def test_no_offer_in_the_cwd_scope(tmp_path, monkeypatch):
    monkeypatch.delenv("TASKFLOW_PROJECT_ROOTS", raising=False)
    wiki = tmp_path / "standalone"
    _make_wiki(wiki)
    note = _note(tmp_path / "project-notes" / "specs" / "foo.md")
    data = {
        "tool_input": {"file_path": str(note)},
        "cwd": str(wiki),
        "session_id": "sid-a",
    }
    assert note_offer.check(data) is None, "only the pj scope offers; the cwd scope never does"


def test_no_offer_when_no_wiki_resolves(tmp_path, monkeypatch):
    monkeypatch.delenv("TASKFLOW_PROJECT_ROOTS", raising=False)
    note = _note(tmp_path / "project-notes" / "specs" / "foo.md")
    data = {
        "tool_input": {"file_path": str(note)},
        "cwd": str(tmp_path),
        "session_id": "sid-a",
    }
    assert note_offer.check(data) is None


def test_no_offer_without_a_state_file_for_the_session(fx):
    note = _note(fx.notes / "specs" / "foo.md")
    assert note_offer.check(fx.data(note, session_id="sid-unknown")) is None, (
        "a session without its own taskflow state file skips the pj scope, so no offer")


def test_no_offer_while_the_wiki_is_off_for_the_session(fx):
    note = _note(fx.notes / "specs" / "foo.md")
    wiki_toggle.set_state(fx.wiki, "sid-a", on=False)
    assert note_offer.check(fx.data(note)) is None, "wiki:off silences the offer"
    assert note_offer.check(fx.data(note, session_id="sid-b")) is not None, (
        "the off state belongs to one session only")


def test_no_offer_inside_a_subagent(fx):
    note = _note(fx.notes / "specs" / "foo.md")
    assert note_offer.check(fx.data(note, agent_id="agent-1")) is None, (
        "a payload with agent_id comes from a subagent; the offer is for the main thread")
    assert not (fx.wiki / note_offer.OFFER_DIRNAME).exists(), (
        "a refused subagent payload must not leave offer state behind")


def test_no_offer_without_a_session_id(fx):
    note = _note(fx.notes / "specs" / "foo.md")
    data = fx.data(note)
    del data["session_id"]
    assert note_offer.check(data) is None, "once per session needs a session_id"
    assert note_offer.check(fx.data(note, session_id="")) is None


@pytest.mark.parametrize("session_id", ["..", ".", "a/b", "a\\b"])
def test_no_offer_for_a_session_id_that_is_not_a_plain_name(fx, session_id):
    note = _note(fx.notes / "specs" / "foo.md")
    assert note_offer.check(fx.data(note, session_id=session_id)) is None, (
        "the session id names a state file and must not be able to leave its directory")


@pytest.mark.parametrize("tool_input", [None, {}, {"file_path": ""}, {"file_path": 7}, "x"])
def test_no_offer_without_a_usable_file_path(fx, tool_input):
    data = fx.data(fx.notes / "specs" / "foo.md", tool_input=tool_input)
    assert note_offer.check(data) is None


def test_no_offer_for_a_payload_that_is_not_a_dict():
    assert note_offer.check(None) is None
    assert note_offer.check([]) is None


def test_second_write_of_the_same_note_in_the_same_session_is_silent(fx):
    note = _note(fx.notes / "investigations" / "probe.md")
    assert note_offer.check(fx.data(note)) is not None
    assert note_offer.check(fx.data(note, tool_name="Edit")) is None, (
        "a note is offered once per session, however often it is edited")


def test_a_new_session_offers_the_same_note_again(fx):
    note = _note(fx.notes / "specs" / "foo.md")
    assert note_offer.check(fx.data(note)) is not None
    assert note_offer.check(fx.data(note, session_id="sid-b")) is not None, (
        "the once-only record is per session")


def test_a_different_note_in_the_same_session_is_offered(fx):
    first = _note(fx.notes / "specs" / "foo.md")
    second = _note(fx.notes / "specs" / "bar.md")
    assert note_offer.check(fx.data(first)) is not None
    assert note_offer.check(fx.data(second)) is not None


def test_offered_notes_are_recorded_relative_to_project_notes_one_per_line(fx):
    note_offer.check(fx.data(_note(fx.notes / "specs" / "foo.md")))
    note_offer.check(fx.data(_note(fx.notes / "investigations" / "bar.md")))
    state = fx.wiki / note_offer.OFFER_DIRNAME / "sid-a"
    assert state.read_text(encoding="utf-8").splitlines() == [
        "specs/foo.md", "investigations/bar.md"]


def test_a_relative_file_path_is_taken_against_the_hook_cwd(fx):
    _note(fx.notes / "specs" / "foo.md")
    relative = os.path.join("roots", "myproj", "project-notes", "specs", "foo.md")
    data = {
        "tool_input": {"file_path": relative},
        "cwd": str(fx.cwd),
        "session_id": "sid-a",
    }
    assert note_offer.check(data) is not None


def test_state_files_older_than_the_toggle_window_are_pruned_when_an_offer_is_recorded(fx):
    state_dir = fx.wiki / note_offer.OFFER_DIRNAME
    state_dir.mkdir()
    stale = state_dir / "sid-old"
    stale.write_text("specs/x.md\n", encoding="utf-8")
    old = time.time() - wiki_toggle.PRUNE_AGE_SEC - 3600
    os.utime(stale, (old, old))
    fresh = state_dir / "sid-fresh"
    fresh.write_text("specs/y.md\n", encoding="utf-8")
    assert note_offer.check(fx.data(_note(fx.notes / "specs" / "foo.md"))) is not None
    assert not stale.exists(), "a state file older than the toggle prune window must be removed"
    assert fresh.exists(), "a recent state file must be kept"


def test_an_unwritable_state_location_means_no_offer_and_no_error(fx):
    (fx.wiki / note_offer.OFFER_DIRNAME).write_text("not a directory", encoding="utf-8")
    note = _note(fx.notes / "specs" / "foo.md")
    assert note_offer.check(fx.data(note)) is None, (
        "when the offer cannot be remembered nothing is offered, so it cannot repeat")


def test_with_several_project_roots_the_note_must_sit_in_the_wiki_projects_root(
        tmp_path, monkeypatch):
    first = tmp_path / "rootA"
    second = tmp_path / "rootB"
    first.mkdir()
    _make_wiki(second / "myproj" / "wiki")
    _write_state(tmp_path, "myproj", "sid-a.json")
    monkeypatch.setenv("TASKFLOW_PROJECT_ROOTS", f"{first};{second}")
    inside = _note(second / "myproj" / "project-notes" / "specs" / "foo.md")
    sibling_root = _note(first / "myproj" / "project-notes" / "specs" / "foo.md")

    def data(note):
        return {
            "tool_input": {"file_path": str(note)},
            "cwd": str(tmp_path),
            "session_id": "sid-a",
        }

    assert note_offer.check(data(sibling_root)) is None, (
        "a same-named project under another listed root is not the wiki's project")
    assert note_offer.check(data(inside)) is not None, (
        "the project root that holds the wiki is found even when it is not the first listed")


@pytest.mark.skipif(not _ON_WINDOWS, reason="backslash paths exist only on Windows")
def test_forward_and_back_slash_forms_of_one_note_share_one_offer(fx):
    note = _note(fx.notes / "specs" / "foo.md")
    back = str(note)
    forward = back.replace("\\", "/")
    assert "\\" in back
    assert note_offer.check(fx.data(note, tool_input={"file_path": back})) is not None
    assert note_offer.check(fx.data(note, tool_input={"file_path": forward})) is None, (
        "both spellings name the same note, so the second must not be offered again")


@pytest.mark.skipif(not _ON_WINDOWS, reason="drive letters exist only on Windows")
@pytest.mark.parametrize("flip", [str.upper, str.lower])
def test_drive_letter_case_does_not_hide_the_note(fx, flip):
    note = _note(fx.notes / "specs" / "foo.md")
    text = str(note)
    assert text[1] == ":", "the fixture path must carry a drive letter"
    flipped = flip(text[0]) + text[1:]
    assert note_offer.check(fx.data(note, tool_input={"file_path": flipped})) is not None, (
        "paths differing only in drive-letter case name the same note")


@pytest.mark.skipif(not _ON_WINDOWS, reason="case-insensitive paths are a Windows property")
def test_a_note_path_spelled_in_other_case_still_counts_as_the_note(fx):
    note = _note(fx.notes / "specs" / "foo.md")
    shouted = str(note).upper()
    cue = note_offer.check(fx.data(note, tool_input={"file_path": shouted}))
    assert cue is not None, (
        "paths differing only in case name the same note on a case-insensitive filesystem")
    assert "specs/foo.md" in cue
