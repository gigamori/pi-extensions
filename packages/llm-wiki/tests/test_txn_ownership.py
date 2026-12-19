import io
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

from llmwiki import cli
from llmwiki.ingest import ingest_driver as drv
from llmwiki.write import transaction as tx
from txn_support import stage1_file

_PKG_ROOT = Path(__file__).resolve().parent.parent
_DEAD_PID = 2**31 - 1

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

_VERBS = ["plan-fanout", "ingest-apply", "apply-finish", "finish-success", "finish-fail"]


def _init_wiki(root):
    root.mkdir(parents=True, exist_ok=True)
    (root / ".llmwiki").write_text("version: 1\nschema: SCHEMA.md\n", encoding="utf-8")
    (root / "SCHEMA.md").write_text(_SCHEMA, encoding="utf-8")
    (root / "index.md").write_text("# Index\n", encoding="utf-8")
    (root / "log.md").write_text("# Log\n", encoding="utf-8")
    return root


def _source(tmp_path, name, body):
    src = tmp_path / "sources" / name
    src.parent.mkdir(parents=True, exist_ok=True)
    src.write_text(body, encoding="utf-8")
    return src


def _snapshot(root):
    return {p.relative_to(root).as_posix(): p.read_bytes()
            for p in root.rglob("*") if p.is_file()}


def _open(tmp_path, planned=True, body="content owned by A"):
    root = _init_wiki(tmp_path / "wiki")
    drv.begin(str(root), str(_source(tmp_path, "a.txt", body)), kind="fe_b")
    txn = json.loads((root / drv.SIDECAR_NAME).read_text(encoding="utf-8"))["lock_token"]
    if planned:
        assert drv.main(["plan-fanout", str(root), stage1_file(str(root), []), f"--txn={txn}"]) == 0
    return root, txn


def _proc(*args):
    env = dict(os.environ, PYTHONPATH=str(_PKG_ROOT), PYTHONUTF8="1")
    return subprocess.run(
        [sys.executable, "-c",
         "import sys; from llmwiki.ingest.ingest_driver import main; sys.exit(main())",
         *[str(a) for a in args]],
        capture_output=True, text=True, encoding="utf-8", env=env, timeout=120)


def _invoke(verb, root, txn_args, monkeypatch):
    if verb == "ingest-apply":
        monkeypatch.setattr(sys, "stdin", io.StringIO("[]"))
        return cli._ingest_apply([str(root), "fe_b", *txn_args, "0"])
    if verb == "plan-fanout":
        return drv.main(["plan-fanout", str(root), stage1_file(str(root), []), *txn_args])
    if verb == "apply-finish":
        from llmwiki.ingest import apply_finish as af
        return af.run_apply_finish_cli([str(root), "fe_b", *txn_args])
    outcome = "success" if verb == "finish-success" else "fail"
    return drv.main(["finish", str(root), outcome, *txn_args])


def _residue(root):
    state_names = {tx.LOCK_NAME, tx.SIDECAR_NAME, tx.JOURNAL_DIR}
    return sorted(p.name for p in root.iterdir() if p.name in state_names)


def test_begin_returns_the_token_that_the_sidecar_and_the_lock_carry(tmp_path):
    root, txn = _open(tmp_path, planned=False)
    state = json.loads((root / drv.SIDECAR_NAME).read_text(encoding="utf-8"))
    assert state["lock_token"] == txn == tx.read_lock_token(root)
    assert state["source"].endswith("a.txt") and state["started_at"]
    drv.finish(str(root), "fail", txn=txn)


def test_dedup_noop_begin_returns_no_token(tmp_path):
    root, txn = _open(tmp_path, planned=False, body="stable content")
    drv.finish(str(root), "success", txn=txn)
    again = drv.begin(str(root), str(_source(tmp_path, "a.txt", "stable content")), kind="fe_b")
    assert again["txn"] is None and again["auto_closed"] is True, (
        "a begin that closed itself has no open transaction to hand a token for")


def test_loser_of_a_lock_held_begin_cannot_close_or_roll_back_the_winner(tmp_path):
    root = _init_wiki(tmp_path / "wiki")
    a = _proc("begin", root, _source(tmp_path, "inA.txt", "session A"), "--kind=fe_b")
    assert a.returncode == 0, a.stderr
    token_a = json.loads(a.stdout).get("txn")
    b = _proc("begin", root, _source(tmp_path, "inB.txt", "session B"), "--kind=fe_b")
    assert b.returncode == 2 and "already held" in b.stderr
    before = _snapshot(root)
    fail = _proc("finish", root, "fail")
    assert fail.returncode == drv.EX_USAGE, (
        "finish without the token begin returned must not act on the open transaction")
    bare_abort = _proc("abort", root)
    assert bare_abort.returncode == 2
    assert _snapshot(root) == before, (
        "neither call may change a byte of the winner's lock, sidecar, journal or raw")
    nxt = _proc("plan-fanout", root, stage1_file(str(root), []), f"--txn={token_a}")
    assert nxt.returncode == 0, nxt.stderr
    done = _proc("finish", root, "success", f"--txn={token_a}")
    assert done.returncode == 0, done.stderr
    assert _residue(root) == []


@pytest.mark.parametrize("verb", _VERBS)
def test_verb_without_a_token_is_a_usage_error_and_changes_nothing(
        tmp_path, monkeypatch, capsys, verb):
    root, _ = _open(tmp_path)
    before = _snapshot(root)
    assert _invoke(verb, root, [], monkeypatch) == drv.EX_USAGE
    assert "--txn" in capsys.readouterr().err
    assert _snapshot(root) == before


@pytest.mark.parametrize("verb", _VERBS)
def test_verb_with_another_transactions_token_is_refused_and_changes_nothing(
        tmp_path, monkeypatch, capsys, verb):
    root, _ = _open(tmp_path)
    before = _snapshot(root)
    rc = _invoke(verb, root, ["--txn=" + "0" * 32], monkeypatch)
    assert rc == 2
    assert "lock ownership mismatch" in capsys.readouterr().err
    assert _snapshot(root) == before


@pytest.mark.parametrize("verb", _VERBS)
def test_verb_with_the_token_begin_returned_does_its_work(
        tmp_path, monkeypatch, capsys, verb):
    root, txn = _open(tmp_path)
    assert _invoke(verb, root, [f"--txn={txn}"], monkeypatch) == 0, capsys.readouterr().err
    if verb in ("finish-success", "finish-fail", "apply-finish"):
        assert _residue(root) == []
    else:
        assert (root / drv.SIDECAR_NAME).is_file()
        assert list((root / tx.JOURNAL_DIR).glob("active-*")) == [], (
            "a finished verb must take its own in-progress mark down")


@pytest.mark.parametrize("verb", ["plan-fanout", "finish-fail", "apply-finish"])
def test_verb_without_a_sidecar_keeps_the_no_sidecar_sentinel(
        tmp_path, monkeypatch, capsys, verb):
    root = _init_wiki(tmp_path / "wiki")
    assert _invoke(verb, root, ["--txn=anything"], monkeypatch) == 2
    assert "no .llmwiki.txn sidecar" in capsys.readouterr().err


def test_plan_fanout_leaves_an_in_progress_mark_while_it_runs(tmp_path, monkeypatch):
    root, txn = _open(tmp_path, planned=False)
    seen = {}
    real = drv._load_touched

    def spy(proposal):
        seen["marks"] = sorted(p.name for p in (root / tx.JOURNAL_DIR).glob("active-*"))
        return real(proposal)

    monkeypatch.setattr(drv, "_load_touched", spy)
    drv.plan_fanout(str(root), stage1_file(str(root), []), txn=txn)
    assert seen["marks"] == [f"active-{os.getpid()}"]


def test_abort_without_a_token_prints_the_transactions_facts_and_changes_nothing(
        tmp_path, capsys):
    root, txn = _open(tmp_path)
    state = json.loads((root / drv.SIDECAR_NAME).read_text(encoding="utf-8"))
    before = _snapshot(root)
    assert drv.main(["abort", str(root)]) == 2
    err = capsys.readouterr().err
    assert txn in err and state["started_at"] in err and state["source"] in err
    assert "fe_b" in err and "last_recorded_stage_at" in err
    assert _snapshot(root) == before


def test_abort_with_another_token_is_refused_and_changes_nothing(tmp_path, capsys):
    root, _ = _open(tmp_path)
    before = _snapshot(root)
    assert drv.main(["abort", str(root), "--txn=" + "f" * 32]) == 2
    assert "lock ownership mismatch" in capsys.readouterr().err
    assert _snapshot(root) == before


def test_abort_with_the_named_token_rolls_the_transaction_back(tmp_path, capsys):
    root, txn = _open(tmp_path)
    raw = next((root / "raw").iterdir())
    assert drv.main(["abort", str(root), f"--txn={txn}"]) == 0
    assert json.loads(capsys.readouterr().out.strip().splitlines()[-1])["aborted"] is True
    assert _residue(root) == [] and not raw.exists()


@pytest.mark.parametrize("flag", ["--txn=", "--not-running=abc", "--not-running="])
def test_abort_flag_without_a_usable_value_is_a_usage_error(tmp_path, flag):
    root, txn = _open(tmp_path)
    assert drv.main(["abort", str(root), flag]) == drv.EX_USAGE
    assert (root / drv.SIDECAR_NAME).is_file()


def test_abort_refuses_while_a_live_pid_holds_an_in_progress_mark(tmp_path, capsys):
    root, txn = _open(tmp_path)
    (root / tx.JOURNAL_DIR / f"active-{os.getpid()}").write_text("", encoding="utf-8")
    before = _snapshot(root)
    assert drv.main(["abort", str(root), f"--txn={txn}"]) == 2
    assert str(os.getpid()) in capsys.readouterr().err
    assert _snapshot(root) == before, "the claimed sidecar must come back byte for byte"
    assert (root / tx.LOCK_NAME).is_file()


def test_abort_ignores_an_in_progress_mark_of_a_dead_pid(tmp_path, capsys):
    root, txn = _open(tmp_path)
    (root / tx.JOURNAL_DIR / f"active-{_DEAD_PID}").write_text("", encoding="utf-8")
    assert drv.main(["abort", str(root), f"--txn={txn}"]) == 0
    assert _residue(root) == []


def test_abort_not_running_removes_only_the_named_pid_from_the_check(tmp_path, capsys):
    root, txn = _open(tmp_path)
    (root / tx.JOURNAL_DIR / f"active-{os.getpid()}").write_text("", encoding="utf-8")
    assert drv.main(["abort", str(root), f"--txn={txn}",
                     f"--not-running={_DEAD_PID}"]) == 2
    assert drv.main(["abort", str(root), f"--txn={txn}",
                     f"--not-running={os.getpid()}"]) == 0
    assert _residue(root) == []


def test_abort_in_another_process_refuses_while_an_in_process_transaction_is_open(tmp_path):
    root = _init_wiki(tmp_path / "wiki")
    with tx.transaction(str(root), "held by this process") as _:
        tx.journal_before_write(str(root), ["wiki/held.md"])
        (root / "wiki").mkdir(exist_ok=True)
        (root / "wiki" / "held.md").write_text("in flight", encoding="utf-8")
        before = _snapshot(root)
        res = _proc("abort", root)
        assert res.returncode == 2, res.stdout + res.stderr
        assert _snapshot(root) == before, "the holder's lock and journal must survive"
        assert (root / tx.LOCK_NAME).is_file()


def test_abort_of_a_crashed_begin_without_a_sidecar_needs_no_token(tmp_path, capsys):
    root = _init_wiki(tmp_path / "wiki")
    handle = tx.acquire_lock(str(root))
    (root / tx.LOCK_NAME).write_text(
        json.dumps({"pid": _DEAD_PID, "token": handle.token}), encoding="utf-8")
    tx.checkpoint(str(root))
    tx.journal_before_write(str(root), ["raw/orphan.txt"])
    (root / "raw").mkdir(exist_ok=True)
    (root / "raw" / "orphan.txt").write_text("orphan", encoding="utf-8")
    assert drv.main(["abort", str(root)]) == 0
    assert not (root / "raw" / "orphan.txt").exists() and _residue(root) == []


def test_abort_with_nothing_to_abort_keeps_the_message(tmp_path, capsys):
    root = _init_wiki(tmp_path / "wiki")
    assert drv.main(["abort", str(root)]) == 0
    assert json.loads(capsys.readouterr().out.strip().splitlines()[-1])["aborted"] is False


def _interrupt_after_claim(monkeypatch, action):
    seen = {}
    real = tx.live_pids

    def wrapper(wiki_root, **kwargs):
        seen["claimed"] = (Path(wiki_root) / tx.JOURNAL_DIR / tx.CLAIMED_SIDECAR).is_file()
        seen["sidecar_gone"] = not (Path(wiki_root) / drv.SIDECAR_NAME).exists()
        seen["result"] = action(Path(wiki_root))
        return real(wiki_root, **kwargs)

    monkeypatch.setattr(tx, "live_pids", wrapper)
    return seen


def test_abort_backs_off_when_the_lock_vanished_between_claim_and_check(
        tmp_path, monkeypatch, capsys):
    root, txn = _open(tmp_path)
    seen = _interrupt_after_claim(
        monkeypatch, lambda r: (r / tx.LOCK_NAME).unlink())
    assert drv.main(["abort", str(root), f"--txn={txn}"]) == 0
    assert seen["claimed"] and seen["sidecar_gone"], "the interruption must land after the claim"
    assert json.loads(capsys.readouterr().out.strip().splitlines()[-1])["aborted"] is False
    assert (root / tx.JOURNAL_DIR).is_dir(), "a closed transaction's journal is not abort's to replay"
    assert not (root / drv.SIDECAR_NAME).exists()
    assert not (root / tx.JOURNAL_DIR / tx.CLAIMED_SIDECAR).exists()


def test_abort_leaves_a_newer_transactions_lock_and_sidecar_alone(
        tmp_path, monkeypatch, capsys):
    root, txn = _open(tmp_path)
    newer = json.dumps({"lock_token": "newer-token", "origin": "fe_b"})

    def start_newer_begin(r):
        (r / tx.LOCK_NAME).write_text(
            json.dumps({"pid": _DEAD_PID, "token": "newer-token"}), encoding="utf-8")
        (r / drv.SIDECAR_NAME).write_text(newer, encoding="utf-8")
        return tx.read_lock_token(r)

    seen = _interrupt_after_claim(monkeypatch, start_newer_begin)
    assert drv.main(["abort", str(root), f"--txn={txn}"]) == 0
    assert seen["result"] == "newer-token" and seen["claimed"]
    assert tx.read_lock_token(root) == "newer-token"
    assert (root / drv.SIDECAR_NAME).read_text(encoding="utf-8") == newer
    assert (root / tx.JOURNAL_DIR).is_dir()


def test_abort_removes_a_sidecar_a_verb_wrote_back_after_the_claim(
        tmp_path, monkeypatch, capsys):
    root, txn = _open(tmp_path)
    claimed_copy = (root / drv.SIDECAR_NAME).read_text(encoding="utf-8")

    def write_back(r):
        (r / drv.SIDECAR_NAME).write_text(claimed_copy, encoding="utf-8")
        return True

    seen = _interrupt_after_claim(monkeypatch, write_back)
    assert drv.main(["abort", str(root), f"--txn={txn}"]) == 0
    assert seen["result"] is True and seen["claimed"]
    assert _residue(root) == [], "the written-back sidecar of the rolled-back transaction must not survive"


def test_a_verb_started_after_the_claim_finds_no_sidecar(tmp_path, monkeypatch, capsys):
    root, txn = _open(tmp_path)

    def late_verb(r):
        return drv.main(["plan-fanout", str(r), stage1_file(str(r), []), f"--txn={txn}"])

    seen = _interrupt_after_claim(monkeypatch, late_verb)
    assert drv.main(["abort", str(root), f"--txn={txn}"]) == 0
    assert seen["claimed"] and seen["sidecar_gone"]
    assert seen["result"] == 2
    assert "no .llmwiki.txn sidecar" in capsys.readouterr().err
    assert _residue(root) == []


def test_abort_restores_the_sidecar_when_the_lock_cannot_be_taken(tmp_path, monkeypatch):
    root, txn = _open(tmp_path)
    (root / tx.LOCK_NAME).unlink()
    before = _snapshot(root)

    def held(_root):
        raise tx.LockHeld("held by a new begin")

    monkeypatch.setattr(tx, "acquire_lock", held)
    with pytest.raises(tx.LockHeld):
        drv.abort(str(root), txn=txn)
    assert _snapshot(root) == before


def test_abort_of_a_sidecar_with_no_lock_takes_the_lock_itself_and_cleans_up(
        tmp_path, capsys):
    root, txn = _open(tmp_path)
    (root / tx.LOCK_NAME).unlink()
    assert drv.main(["abort", str(root), f"--txn={txn}"]) == 0
    assert _residue(root) == []
