import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

_PKG_ROOT = Path(__file__).resolve().parents[1]
_HOOK = _PKG_ROOT / "hooks" / "wiki_note_offer.py"

if not _HOOK.exists():
    pytest.skip(
        "hooks/wiki_note_offer.py is CC-only; not present in this harness",
        allow_module_level=True,
    )


def _make_wiki(path: Path):
    path.mkdir(parents=True, exist_ok=True)
    (path / ".llmwiki").write_text("version: 1\nschema: SCHEMA.md\n", encoding="utf-8")


def _write_state(cwd: Path, project: str, name: str):
    state_dir = cwd / "_projects" / "_state"
    state_dir.mkdir(parents=True, exist_ok=True)
    (state_dir / name).write_text(json.dumps({"project": project}), encoding="utf-8")


def _run_raw(stdin_text: str, env=None):
    return subprocess.run(
        [sys.executable, str(_HOOK)],
        input=stdin_text, capture_output=True, text=True,
        encoding="utf-8", timeout=30, env=env,
    )


class _Fixture:
    def __init__(self, tmp_path: Path):
        self.cwd = tmp_path
        proot = tmp_path / "roots"
        self.notes = proot / "myproj" / "project-notes"
        self.wiki = proot / "myproj" / "wiki"
        _make_wiki(self.wiki)
        _write_state(tmp_path, "myproj", "sid-a.json")
        self.env = dict(os.environ, TASKFLOW_PROJECT_ROOTS=str(proot))

    def note(self, relative: str) -> Path:
        path = self.notes / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("# note\n", encoding="utf-8")
        return path

    def run(self, note: Path, **over):
        payload = {
            "hook_event_name": "PostToolUse",
            "tool_name": "Write",
            "tool_input": {"file_path": str(note)},
            "cwd": str(self.cwd),
            "session_id": "sid-a",
        }
        payload.update(over)
        return _run_raw(json.dumps(payload), env=self.env)


@pytest.fixture
def fx(tmp_path):
    return _Fixture(tmp_path)


@pytest.mark.parametrize("category", ["specs", "investigations"])
def test_hook_prints_the_post_tool_use_cue_for_a_saved_note(fx, category):
    r = fx.run(fx.note(f"{category}/foo.md"))
    assert r.returncode == 0, r.stderr
    out = json.loads(r.stdout)["hookSpecificOutput"]
    assert out["hookEventName"] == "PostToolUse"
    assert out["additionalContext"].startswith("[wiki-offer] You saved ")
    assert f"{category}/foo.md" in out["additionalContext"]


def test_hook_is_silent_for_a_note_outside_the_offered_categories(fx):
    r = fx.run(fx.note("backlog/item.md"))
    assert r.returncode == 0, r.stderr
    assert r.stdout == "", "no cue may be printed for a note that is not offered"


def test_hook_is_silent_for_the_second_write_of_the_same_note(fx):
    note = fx.note("specs/foo.md")
    assert fx.run(note).stdout != ""
    r = fx.run(note, tool_name="Edit")
    assert r.returncode == 0, r.stderr
    assert r.stdout == "", "a note is offered once per session"


def test_hook_is_silent_for_a_subagent_payload(fx):
    r = fx.run(fx.note("specs/foo.md"), agent_id="agent-1")
    assert r.returncode == 0, r.stderr
    assert r.stdout == ""


@pytest.mark.parametrize("stdin_text", ["", "not json", "[]", "null", "{}"])
def test_hook_exits_zero_and_silent_on_a_broken_payload(stdin_text):
    r = _run_raw(stdin_text)
    assert r.returncode == 0, r.stderr
    assert r.stdout == ""


def test_hooks_json_registers_the_note_offer_for_write_and_edit_fail_open():
    with open(_PKG_ROOT / "hooks" / "hooks.json", encoding="utf-8") as f:
        hooks = json.load(f)["hooks"]
    registered = []
    for entry in hooks.get("PostToolUse", []):
        if entry.get("matcher") != "Write|Edit":
            continue
        for hook in entry.get("hooks", []):
            command = hook.get("command", "")
            if "hooks/wiki_note_offer.py" in command and command.rstrip().endswith("|| true"):
                registered.append(command)
    assert registered, (
        "a launcher failure must not surface on every Write or Edit: the offer needs a "
        "PostToolUse entry with matcher Write|Edit whose command ends in || true")
    assert "UserPromptSubmit" in hooks, "the prompt-injection hook must stay registered"
    assert "PreToolUse" in hooks, "the read guard must stay registered"
