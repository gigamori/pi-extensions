# /// script
# requires-python = ">=3.11"
# dependencies = ["duckdb"]
# ///
"""sweep — the `sweep-start` / `sweep-next` verbs (S1).

A sweep ingests a SET of items (every session of a scope, or every file of a
glob) one transaction each. The control flow of that loop — the item order, the
route taken on each failure, the counters, the summary, which question is asked
and when — is decided here, in code, and kept in a state file. The LLM that runs
the skill only carries out the one action the code returns (start a subagent,
ask a question, show lines) and calls `sweep-next` again.

Both verbs compose existing verbs inside one process (`session_plan`,
`project_batch`, `enumerate_files`, `begin`, `plan_fanout`,
`apply_finish.apply_finish`, `finish`); no new transaction primitive exists and
the one-transaction-per-item invariant is the driver's, unchanged. The verbs
never start a subagent: they return an action that says which one.

  sweep-start <root> --sid=<sid> --items=sessions|docs [flags]
  sweep-next  <root> --sid=<sid> [--answer=<symbol>] [--pending] [--cancel]

stdout is one JSON object:
  {"action": "dispatch|ask|done|stopped", "report": [<line>...],
   "dispatch": [{"subagent_type", "description", "prompt", "run_in_background"}],
   "ask": {"question", "options": [{"label", "answer"}], "no_tool", "cancel_answer"}}

Exit codes: 0 = an action was returned (dispatch / ask / done); 2 = a state
notice (stopped on transaction residue or on "not a wiki root", an unfinished
sweep exists, no such sweep); 3 = operational failure (state file unreadable);
64 = usage error.

State lives in one directory under the system temp dir (`SWEEP_DIR_PREFIX`),
keyed by the wiki root and the session id; every temp file of the sweep (state,
turn files, per-item blob/catalog/manifests, capture registrations) is inside
it, and the whole directory is removed when the sweep ends.

Stage replies are saved by the plugin's PostToolUse capture hook
(`hooks/wiki_sweep_capture.py`) to the path the code registered for that
dispatch; this module reads those files, it never receives a reply as text.
"""

from __future__ import annotations

import contextlib
import hashlib
import io
import json
import os
import re
import shutil
import sys
import tempfile
import time
from pathlib import Path

from llmwiki.core import config_resolver
from llmwiki.core import marker
from llmwiki.ingest import apply_finish as apply_finish_mod
from llmwiki.ingest import ingest_driver as drv
from llmwiki.write import transaction


SWEEP_DIR_PREFIX = drv.SWEEP_DIR_PREFIX
STATE_NAME = "state.json"
CAPTURE_MARK = "llmwiki-capture:"
EX_USAGE = drv.EX_USAGE

STAGE1_AGENT = "llm-wiki:wiki-ingest-extract"
STAGE2_AGENT = "llm-wiki:wiki-ingest-apply"

_DERIVED_ORIGINS = ("fe_b_prime", "fe_pi_log")

_SESSION_WARNING = (
    "No save target named.",
    "All {n} sessions will be distilled without a focus: any approved decision "
    "or verified finding in them may be filed.",
    "Every turn of a processed session is recorded as filed whatever the focus, "
    "so running again later with another focus finds nothing new in that session "
    "unless you add --refile, which shows those turns to Stage1 again.",
    'To limit what is filed, run again with --focus "<subject or kind>"; '
    'to go ahead without a target, choose "Proceed without a target".',
)
_LEDGER_SENTENCE = _SESSION_WARNING[2]
_REREAD_SENTENCE = ("Before returning, reread each proposed line as a reader who "
                    "has not seen this conversation.")

_SESSIONS_FLAGS_VALUE = frozenset({
    "sid", "items", "pj", "scope", "focus", "doc_type", "write_mode",
    "apply_fanout_k"})
_SESSIONS_FLAGS_BARE = frozenset({
    "workspace", "refile", "no-focus", "no-question-tool"})
_DOCS_FLAGS_VALUE = frozenset({
    "sid", "items", "source", "doc_type", "external", "write_mode",
    "apply_fanout_k"})
_DOCS_FLAGS_BARE = frozenset({"no-question-tool"})
_NEXT_FLAGS_VALUE = frozenset({"sid", "answer"})
_NEXT_FLAGS_BARE = frozenset({"pending", "cancel"})

_CARRIED_PREFIX = "CARRIED history "
_WRITE_MODE_LINE = re.compile(r"^\[wiki\] write_mode = (\S+)")


class _Stop(Exception):
    """Internal: end the sweep with a `stopped` action."""

    def __init__(self, lines: "list[str]", stderr_lines: "list[str]"):
        super().__init__("; ".join(lines))
        self.lines = lines
        self.stderr_lines = stderr_lines


# --------------------------------------------------------------------------- #
# argument parsing
# --------------------------------------------------------------------------- #
def _parse(verb: str, argv: "list[str]", value: frozenset, bare: frozenset
           ) -> "tuple[list[str], dict[str, str]]":
    pos: list[str] = []
    opts: dict[str, str] = {}
    for tok in argv:
        if not tok.startswith("--"):
            pos.append(tok)
            continue
        key, eq, val = tok[2:].partition("=")
        if key not in value and key not in bare:
            raise drv.DriverUsageError(f"{verb}: unknown flag --{key}")
        if key in bare and (eq or val):
            raise drv.DriverUsageError(f"{verb}: --{key} takes no value")
        if key in value and not val:
            raise drv.DriverUsageError(
                f"{verb}: --{key} needs a value in --{key}=<value> form")
        opts[key] = val
    if len(pos) != 1:
        raise drv.DriverUsageError(
            f"{verb} requires exactly the positional arg <root>, got {len(pos)}")
    return pos, opts


# --------------------------------------------------------------------------- #
# state directory
# --------------------------------------------------------------------------- #
def _key(root: str, sid: str) -> str:
    resolved = str(Path(root).resolve())
    return hashlib.sha256(f"{resolved}\n{sid}".encode("utf-8")).hexdigest()[:12]


def _find_dirs(root: str, sid: str) -> "list[Path]":
    tmp = Path(tempfile.gettempdir())
    want_root = str(Path(root).resolve())
    found: list[tuple[float, Path]] = []
    for d in tmp.glob(f"{SWEEP_DIR_PREFIX}{_key(root, sid)}-*"):
        state = d / STATE_NAME
        try:
            data = json.loads(state.read_text(encoding="utf-8"))
            if data.get("root") == want_root and data.get("sid") == sid:
                found.append((state.stat().st_mtime, d))
        except (OSError, ValueError):
            continue
    return [d for _, d in sorted(found, reverse=True)]


def _load(d: Path) -> dict:
    try:
        return json.loads((d / STATE_NAME).read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise drv.DriverOpError(f"sweep state unreadable: {d / STATE_NAME}") from exc


def _save(d: Path, st: dict) -> None:
    tmp = d / (STATE_NAME + ".tmp")
    tmp.write_bytes(json.dumps(st, ensure_ascii=False, indent=1).encode("utf-8"))
    os.replace(tmp, d / STATE_NAME)


def _residue(root: Path) -> "list[str]":
    return [n for n in (transaction.LOCK_NAME, drv.SIDECAR_NAME,
                        transaction.JOURNAL_DIR) if (root / n).exists()]


def _posix(p: "str | Path") -> str:
    return Path(p).as_posix()


# --------------------------------------------------------------------------- #
# the sweep
# --------------------------------------------------------------------------- #
class _Sweep:
    def __init__(self, d: Path, st: dict):
        self.d = d
        self.st = st
        self.root = st["root"]
        self.report: list[str] = []

    # ---- labels ---------------------------------------------------------- #
    @property
    def sessions(self) -> bool:
        return self.st["kind"] == "sessions"

    @property
    def unit(self) -> str:
        return "sid" if self.sessions else "file"

    def _label(self) -> str:
        st = self.st
        return f"{self.unit} {st['pos'] + 1}/{len(st['items'])} {st['items'][st['pos']]}"

    # ---- summary --------------------------------------------------------- #
    def _processed(self) -> int:
        c = self.st["counters"]
        return (c["succeeded"] + c["failed"] + c["dedup_skipped"]
                + len(self.st["skipped"]) + (1 if self.st.get("stopped_at") else 0))

    def _summary(self) -> "list[str]":
        st, c = self.st, self.st["counters"]
        n = len(st["items"])
        lines = [f"{n} total / {c['succeeded']} succeeded / {c['failed']} failed / "
                 f"{c['dedup_skipped']} dedup-skipped"]
        if self.sessions:
            lines.append(f"resolved sessions: {n} (scope: {st['scope']})")
            lines.append(f"ledger-skipped turns: {c['ledger_skipped_turns']}")
            if st["refile"]:
                lines.append(f"refiled turns: {c['refiled_turns']}")
            lines.append(f"focus: {st['focus'] or 'none'}")
        else:
            parts = []
            if st["skipped"]:
                parts.append(f"skipped by you: {len(st['skipped'])}")
            if st.get("stopped_at"):
                parts.append(f"stopped at: {st['stopped_at']}")
            not_started = n - self._processed()
            if (st["skipped"] or st.get("stopped_at")) and not_started:
                parts.append(f"not started: {not_started}")
            if parts:
                lines.append(" / ".join(parts))
        return lines

    # ---- end states ------------------------------------------------------ #
    def _cleanup_line(self) -> str:
        shutil.rmtree(self.d, ignore_errors=True)
        return f"cleaned up {_posix(self.d)}"

    def _done(self, lines: "list[str]") -> tuple:
        self.report.extend(lines)
        self.report.append(self._cleanup_line())
        return {"action": "done", "report": self.report}, 0, []

    def _stopped(self, exc: _Stop) -> tuple:
        n = len(self.st["items"])
        self.report.append(f"stopped: {' '.join(exc.lines)}")
        self.report.append(f"wiki root: {self.root}")
        if self.sessions or n > 1:
            self.report.extend(self._summary())
            self.report.append(
                f"{n - self._processed()} {self.unit}(s) left untouched")
        self.report.append(self._cleanup_line())
        return ({"action": "stopped", "report": self.report}, 2,
                list(exc.stderr_lines))

    def _residue_stop(self, stderr_lines: "list[str]") -> _Stop:
        return _Stop(["transaction residue (this is not a failure of one item; "
                      "the operator recovers it)"] + stderr_lines, stderr_lines)

    def _check_residue_after_close(self) -> None:
        left = _residue(Path(self.root))
        if left:
            line = (f"transaction residue remains in the wiki root after an item "
                    f"was closed: {', '.join(left)}")
            raise self._residue_stop([line])

    # ---- action emit ----------------------------------------------------- #
    def _emit(self, action: dict) -> tuple:
        action["report"] = self.report
        self.st["pending_action"] = action
        _save(self.d, self.st)
        return action, 0, []

    def _ask(self, spec: dict, kind: str) -> tuple:
        self.st["phase"] = "await_answer"
        self.st["pending_question"] = spec
        self.st["pending_kind"] = kind
        return self._emit({"action": "ask", "ask": spec})

    # ---- registration + dispatch ---------------------------------------- #
    def _register(self, subagent_type: str, description: str, body: str,
                  out_path: str) -> dict:
        st = self.st
        st["seq"] += 1
        reg = self.d / f"reg-{st['seq']}.json"
        prompt = f"{body}\n{CAPTURE_MARK} {_posix(reg)}"
        reg.write_bytes(json.dumps({
            "session_id": st["sid"],
            "subagent_type": subagent_type,
            "prompt_sha256": hashlib.sha256(prompt.encode("utf-8")).hexdigest(),
            "out": _posix(out_path),
        }, ensure_ascii=False).encode("utf-8"))
        st["regs"].append({"reg": _posix(reg), "out": _posix(out_path)})
        return {"subagent_type": subagent_type, "description": description,
                "prompt": prompt, "run_in_background": False}

    def _collect(self) -> "tuple[list[str], list[str]]":
        """Read the outputs of the registered dispatch -> (paths, problems)."""
        paths, problems = [], []
        for reg in self.st["regs"]:
            out = Path(reg["out"])
            text = None
            try:
                text = out.read_text(encoding="utf-8")
            except (OSError, UnicodeError):
                pass
            if text is not None and text.strip():
                paths.append(reg["out"])
                continue
            reason = ""
            try:
                reason = Path(reg["reg"]).with_suffix(".reason").read_text(
                    encoding="utf-8").strip()
            except (OSError, UnicodeError):
                pass
            problems.append(
                f"no reply saved at {reg['out']}"
                + (f" ({reason})" if reason else
                   " (the capture hook did not save a reply)"))
        return paths, problems

    # ---- per-item bookkeeping ------------------------------------------- #
    def _item_dir(self) -> Path:
        d = self.d / f"item-{self.st['pos'] + 1}"
        d.mkdir(parents=True, exist_ok=True)
        return d

    def _close_item(self) -> None:
        self.st["open_txn"] = None
        self.st["cur"] = {}
        self.st["regs"] = []
        self.st["pos"] += 1
        self.st["phase"] = "item_begin"

    def _fail_item(self, why: str, *, finish_fail: bool) -> None:
        if finish_fail:
            self._finish_fail()
        self.st["counters"]["failed"] += 1
        self.report.append(f"{self._label()}: failed - {why}")
        self._close_item()
        self._check_residue_after_close()

    def _txn(self) -> "str | None":
        return (self.st.get("open_txn") or {}).get("lock_token")

    def _finish_fail(self) -> None:
        try:
            drv.finish(self.root, "fail", txn=self._txn())
        except (drv.DriverUsageError, drv.DriverOpError):
            raise
        except (drv.DriverError, transaction.LockHeld) as exc:
            raise self._residue_stop([str(exc)])

    # ---- begin ----------------------------------------------------------- #
    def _begin_current(self) -> None:
        st = self.st
        item = st["items"][st["pos"]]
        ov = st["overrides"]
        buf = io.StringIO()
        try:
            with contextlib.redirect_stderr(buf):
                if self.sessions:
                    out = drv.begin(
                        self.root, item, kind="fe_b_prime",
                        turns=st["turns"][item], out_dir=str(self._item_dir()),
                        refile=st["refile"], doc_type=ov.get("doc_type"),
                        write_mode=ov.get("write_mode"),
                        apply_fanout_k=ov.get("apply_fanout_k"))
                else:
                    out = drv.begin(
                        self.root, item, out_dir=str(self._item_dir()),
                        doc_type=ov.get("doc_type"), external=ov.get("external"),
                        write_mode=ov.get("write_mode"),
                        apply_fanout_k=ov.get("apply_fanout_k"))
        except transaction.LockHeld as exc:
            raise self._residue_stop([str(exc)])
        except transaction.StaleJournal as exc:
            raise self._residue_stop([f"stale-journal: {exc}"])
        except config_resolver.ConfigInconsistency as exc:
            self._fail_item(f"config-inconsistency: {exc}", finish_fail=False)
            return
        except drv._PROJECTION_ERRORS as exc:
            self._fail_item(f"extract: {exc}", finish_fail=False)
            return
        except drv.DriverError as exc:
            if "not a wiki root" in str(exc):
                raise _Stop([str(exc)], [str(exc)])
            self._fail_item(str(exc), finish_fail=False)
            return
        c = st["counters"]
        c["ledger_skipped_turns"] += int(out.get("ledger_skipped", 0))
        c["refiled_turns"] += int(out.get("refiled", 0))
        self._echo_declaration(out)
        for flag in out.get("redaction_flags", []):
            self.report.append(f"{self._label()}: redaction flag: "
                               f"{json.dumps(flag, ensure_ascii=False)}")
        if out.get("dedup_noop"):
            c["dedup_skipped"] += 1
            self.report.append(
                f"{self._label()}: already ingested (content-hash dedup no-op)")
            self._close_item()
            self._check_residue_after_close()
            return
        st["open_txn"] = {"item": item, "lock_token": out.get("txn")}
        st["cur"] = {
            "raw_rel_path": out["raw_rel_path"],
            "stage1_blob_path": out["stage1_blob_path"],
            "catalog_path": out["catalog_path"],
            "origin": out["origin"],
            "doc_type": out.get("doc_type", ""),
            "reused_raw": bool(out.get("reused_raw")),
            "refiled": int(out.get("refiled", 0)),
            "write_mode": _declared_write_mode(out.get("declaration", [])),
        }
        st["phase"] = "stage1_dispatch"

    def _echo_declaration(self, out: dict) -> None:
        st = self.st
        lines = out.get("declaration", [])
        dh = out.get("declaration_hash")
        first = st["decl_hash"] is None
        if first:
            st["decl_hash"] = dh
            self.report.extend(lines)
            if _declared_write_mode(lines) == "implicit":
                self.report.append(
                    "write_mode is implicit: per-apply confirmation is skipped "
                    "for every item of this run")
        elif dh == st["decl_hash"]:
            self.report.append(f"declaration unchanged (= {self.unit} 1)")
        else:
            self.report.extend(lines)
            self.report.append(
                f"WARNING: the resolved config changed for {self._label()}")

    # ---- Stage1 ---------------------------------------------------------- #
    def _stage1_prompt(self) -> str:
        st, cur = self.st, self.st["cur"]
        derived = cur["origin"] in _DERIVED_ORIGINS
        lines = [
            "Stage1 EXTRACT of the llm-wiki ingest core, for one source.",
            f"WIKI_ROOT: {self.root}",
            f"Read the raw artifact at {self.root}/{cur['raw_rel_path']} "
            f"(raw_rel_path: {cur['raw_rel_path']}).",
        ]
        if self.sessions:
            lines.append("doc_type: transcript (pinned by the front end: honor it "
                         "and skip classification).")
        else:
            lines.append(f"doc_type hint: {cur['doc_type'] or '(none)'}; classify "
                         "the document yourself (unmatched -> default).")
        lines.append(f"catalog_path: {cur['catalog_path']}")
        if st.get("focus"):
            lines.append("Context for what matters (your distillation rules "
                         f"still apply and a focus never overrides them): {st['focus']}")
        if derived:
            lines.append("Tier: origin " + cur["origin"] + " is the derived tier; "
                         "propose every affected page's rel_path under "
                         "wiki/derived/.")
        else:
            lines.append("Tier: origin " + cur["origin"] + " is the source tier; "
                         "propose every affected page's rel_path under wiki/ "
                         "(not wiki/derived/).")
        lines.append("Return the single JSON object of your Step 3 contract and "
                     "nothing else.")
        if self.sessions:
            lines.append(_REREAD_SENTENCE)
        return "\n".join(lines)

    def _dispatch_stage1(self) -> tuple:
        cur = self.st["cur"]
        self.st["regs"] = []
        entry = self._register(
            STAGE1_AGENT, f"Stage1 {self._label()}"[:60],
            self._stage1_prompt(), cur["stage1_blob_path"])
        self.st["phase"] = "await_stage1"
        return self._emit({"action": "dispatch", "dispatch": [entry]})

    def _collect_stage1(self) -> None:
        paths, problems = self._collect()
        if problems:
            self._fail_item("Stage1 " + "; ".join(problems), finish_fail=True)
            return
        cur = self.st["cur"]
        try:
            plan = drv.plan_fanout(self.root, cur["stage1_blob_path"],
                                   txn=self._txn())
        except drv.DriverUsageError as exc:
            self._fail_item(f"plan-fanout: {exc}", finish_fail=True)
            return
        except drv.DriverError as exc:
            if str(exc).startswith("budget overflow"):
                self._fail_item(f"plan-fanout: {exc}", finish_fail=True)
                return
            raise self._residue_stop([str(exc)])
        cur["clusters"] = plan["clusters"]
        cur["manifest_paths"] = plan["manifest_paths"]
        cur["preview"] = plan["preview"]
        self.st["phase"] = "after_plan"

    def _after_plan(self) -> "tuple | None":
        st, cur = self.st, self.st["cur"]
        if cur["clusters"] and self._asks_3a():
            return self._ask(self._question_3a(), "3a")
        st["phase"] = "stage2_dispatch" if cur["clusters"] else "apply"
        return None

    # ---- Step 3a (docs) -------------------------------------------------- #
    def _asks_3a(self) -> bool:
        st = self.st
        if self.sessions:
            return False
        if st["cur"]["write_mode"] == "implicit":
            return False
        if st["mode"] == "glob" and not st["show_pages"]:
            return False
        return True

    def _question_3a(self) -> dict:
        st, cur = self.st, self.st["cur"]
        glob = st["mode"] == "glob"
        lines = []
        if glob:
            lines.append(f"file {st['pos'] + 1} of {len(st['items'])}: "
                         f"{st['items'][st['pos']]}")
        lines.append("Pages Stage1 proposes for this file (nothing is written "
                     "until you approve):")
        for p in cur["preview"]:
            kind = "overwrites an existing page" if p["exists"] else "NEW"
            lines.append(f"- {kind}: {p['rel_path']} | title: "
                         f"{p['title'] or '(none)'} | summary: "
                         f"{p['summary'] or '(none)'}")
        if glob:
            options = [
                {"label": "Yes, write these pages", "answer": "write"},
                {"label": "Skip this file", "answer": "skip"},
                {"label": "Stop the sweep", "answer": "stop"}]
            cancel = "stop"
        else:
            options = [
                {"label": "Yes, write these pages", "answer": "write"},
                {"label": "No, cancel", "answer": "cancel"}]
            cancel = "cancel"
        return {"question": "\n".join(lines), "options": options,
                "no_tool": "cancel", "cancel_answer": cancel}

    def _answer_3a(self, answer: str) -> None:
        st = self.st
        cur = st["cur"]
        if answer == "write":
            st["phase"] = "stage2_dispatch" if cur["clusters"] else "apply"
            return
        label = self._label()
        self._finish_fail()
        if answer == "skip":
            st["skipped"].append(st["items"][st["pos"]])
            self.report.append(f"{label}: skipped by you (rolled back)")
        elif answer == "stop":
            st["stopped_at"] = st["items"][st["pos"]]
            self.report.append(f"{label}: sweep stopped by you (rolled back)")
            st["stopped_flag"] = True
        else:
            st["cancelled"] = st["items"][st["pos"]]
            self.report.append(f"{label}: cancelled by you (rolled back)")
            st["stopped_flag"] = True
        self._close_item()
        self._check_residue_after_close()
        if st.get("stopped_flag"):
            st["pos"] = len(st["items"])

    # ---- Stage2 ---------------------------------------------------------- #
    def _stage2_prompt(self, ordinal: int) -> str:
        cur = self.st["cur"]
        tier = "derived" if cur["origin"] in _DERIVED_ORIGINS else "source"
        paths = "\n".join(f"- {p}" for p in cur["clusters"][ordinal])
        return "\n".join([
            f"Stage2 APPLY of the llm-wiki ingest core, cluster {ordinal}.",
            f"WIKI_ROOT: {self.root}",
            f"Stage1 blob path (Read it): {cur['stage1_blob_path']}",
            f"origin: {cur['origin']} ({tier} tier)",
            "Your cluster's rel_path list:",
            paths,
            "Read the existing page at <WIKI_ROOT>/<rel_path> for each rel_path "
            "of your cluster - only the pages of your own cluster, nothing else "
            "under the wiki root. Author each page from the blob's edits entries "
            "whose rel_path is in your cluster. Reply with the manifest JSON "
            "array only: one object for every rel_path of your cluster that has "
            "an edits entry, and no other rel_path. Never leave out a rel_path "
            "of your cluster that has an edits entry and never author a page "
            "that has no edits entry - leave that one out; the engine then "
            "rejects the run and writes nothing.",
        ])

    def _dispatch_stage2(self) -> tuple:
        cur = self.st["cur"]
        self.st["regs"] = []
        entries = [
            self._register(STAGE2_AGENT,
                           f"Stage2 {self._label()} cluster {i}"[:60],
                           self._stage2_prompt(i), cur["manifest_paths"][i])
            for i in range(len(cur["clusters"]))]
        self.st["phase"] = "await_stage2"
        return self._emit({"action": "dispatch", "dispatch": entries})

    def _collect_stage2(self) -> None:
        paths, problems = self._collect()
        if problems:
            self._fail_item("Stage2 " + "; ".join(problems), finish_fail=True)
            return
        self.st["phase"] = "apply"

    # ---- apply ----------------------------------------------------------- #
    def _apply(self) -> None:
        st, cur = self.st, self.st["cur"]
        manifests = list(cur.get("manifest_paths", [])) if cur["clusters"] else []
        buf = io.StringIO()
        try:
            with contextlib.redirect_stderr(buf):
                result = apply_finish_mod.apply_finish(
                    self.root, cur["origin"], manifests, txn=self._txn())
        except apply_finish_mod.ApplyFinishRejected as exc:
            self._fail_item(f"REJECTED {exc.gate} {exc.reason}",
                            finish_fail=False)
            return
        except (drv.DriverUsageError, drv.DriverOpError) as exc:
            self._fail_item(str(exc), finish_fail=False)
            return
        except (drv.DriverError, transaction.LockHeld) as exc:
            raise self._residue_stop([str(exc)])
        pages = [p for c in result.get("clusters", []) for p in c["written"]]
        st["counters"]["succeeded"] += 1
        label = self._label()
        reused = (f"; refiled {cur['refiled']} turns on the existing raw"
                  if cur["reused_raw"] else "")
        if pages:
            self.report.append(f"{label}: {len(pages)} page(s) written{reused}")
            if not self.sessions and not self._asks_3a():
                exists = {p["rel_path"]: p["exists"] for p in cur["preview"]}
                for rel in pages:
                    kind = ("overwrites an existing page" if exists.get(rel)
                            else "NEW")
                    self.report.append(f"  {kind}: {rel}")
        elif self.sessions:
            self.report.append(
                f"{label}: 0 pages (turns recorded as filed){reused}")
        else:
            self.report.append(
                f"{label}: 0 pages (raw kept; re-ingesting identical content is "
                "a dedup no-op)")
        for line in buf.getvalue().splitlines():
            if line.startswith(_CARRIED_PREFIX):
                self.report.append(f"  {line}")
        self._close_item()
        self._check_residue_after_close()

    # ---- questions ------------------------------------------------------- #
    def _next_question(self) -> "tuple | None":
        st = self.st
        if st["qpos"] >= len(st["questions"]):
            st["phase"] = "item_begin"
            return None
        q = st["questions"][st["qpos"]]
        self.report.extend(q.get("lines", []))
        return self._ask(q["spec"], "pre")

    def _answer_pre(self, answer: str) -> "tuple | None":
        st = self.st
        spec = st["pending_question"]
        qid = st["questions"][st["qpos"]]["id"]
        st["pending_question"] = None
        st["qpos"] += 1
        if answer == spec["cancel_answer"]:
            self.report.append("cancelled by you: nothing was locked or written")
            return self._done([])
        if qid == "head_docs":
            st["show_pages"] = answer == "show"
        st["phase"] = "questions"
        return None

    # ---- the loop -------------------------------------------------------- #
    def run(self) -> tuple:
        st = self.st
        try:
            while True:
                ph = st["phase"]
                if ph == "questions":
                    r = self._next_question()
                    if r is not None:
                        return r
                elif ph == "item_begin":
                    if st["pos"] >= len(st["items"]):
                        return self._finish_sweep()
                    self._begin_current()
                elif ph == "stage1_dispatch":
                    return self._dispatch_stage1()
                elif ph == "after_plan":
                    r = self._after_plan()
                    if r is not None:
                        return r
                elif ph == "stage2_dispatch":
                    return self._dispatch_stage2()
                elif ph == "apply":
                    self._apply()
                else:
                    raise drv.DriverOpError(f"sweep state has unknown phase {ph!r}")
        except _Stop as exc:
            return self._stopped(exc)

    def _finish_sweep(self) -> tuple:
        st = self.st
        if self.sessions or st["mode"] == "glob":
            lines = self._summary()
        else:
            lines = []
        return self._done(lines)

    def resume(self, answer: "str | None") -> tuple:
        st = self.st
        ph = st["phase"]
        try:
            if answer is not None:
                if ph != "await_answer":
                    raise drv.DriverUsageError(
                        "sweep-next: no question is pending, so --answer was "
                        "not applied")
                options = [o["answer"] for o in st["pending_question"]["options"]]
                if answer not in options:
                    raise drv.DriverUsageError(
                        f"sweep-next: --answer must be one of {options}, "
                        f"got {answer!r}")
                if st["pending_kind"] == "3a":
                    st["pending_question"] = None
                    self._answer_3a(answer)
                else:
                    r = self._answer_pre(answer)
                    if r is not None:
                        return r
                return self.run()
            if ph == "await_answer":
                raise drv.DriverUsageError(
                    "sweep-next: a question is pending; answer it with "
                    "--answer=<symbol>, or use --pending to see it again")
            if ph == "await_stage1":
                self._collect_stage1()
            elif ph == "await_stage2":
                self._collect_stage2()
            else:
                raise drv.DriverOpError(f"sweep state has unexpected phase {ph!r}")
            return self.run()
        except _Stop as exc:
            return self._stopped(exc)

    def cancel(self) -> tuple:
        st = self.st
        open_txn = st.get("open_txn")
        if open_txn:
            sidecar = drv._read_sidecar(Path(self.root))
            if sidecar is not None and open_txn.get("lock_token") \
                    and sidecar.get("lock_token") == open_txn["lock_token"]:
                try:
                    drv.finish(self.root, "fail", txn=open_txn["lock_token"])
                    self.report.append(
                        f"rolled back the open transaction of {open_txn['item']}")
                except (drv.DriverError, transaction.LockHeld) as exc:
                    self.report.append(f"could not roll back: {exc}")
            else:
                self.report.append(
                    "the open transaction is not this sweep's; left untouched")
        self.report.append("sweep cancelled")
        left = _residue(Path(self.root))
        if left:
            self.report.append(
                f"transaction residue remains in the wiki root: {', '.join(left)}")
        lines = self._summary() if (self.sessions or st["mode"] == "glob") else []
        return self._done(lines)


def _declared_write_mode(declaration: "list[str]") -> "str | None":
    for line in declaration:
        m = _WRITE_MODE_LINE.match(line)
        if m:
            return m.group(1)
    return None


# --------------------------------------------------------------------------- #
# questions built at sweep-start
# --------------------------------------------------------------------------- #
def _sessions_questions(st: dict, turns_total: int) -> "list[dict]":
    n = len(st["items"])
    confirm = st["write_mode"] != "implicit"
    served = False
    qs: list[dict] = []
    warning = [s.format(n=n) if "{n}" in s else s for s in _SESSION_WARNING]
    where = (f"scope: {st['scope']}; pattern: {st['pattern']}; sessions: {n}")
    if st["focus"]:
        focus_lines = [f"focus: {st['focus']}", _LEDGER_SENTENCE]
        focus_tail = f"focus: {st['focus']}. {_LEDGER_SENTENCE}"
    elif st["no_focus"]:
        focus_lines = [" ".join(warning[:3])]
        focus_tail = ""
    else:
        focus_lines = []
        focus_tail = ""
        question = " ".join(warning)
        if confirm:
            question += f"\n{where}"
            served = True
        qs.append({"id": "target", "lines": [], "spec": {
            "question": question,
            "options": [{"label": "Proceed without a target", "answer": "proceed"},
                        {"label": "Cancel", "answer": "cancel"}],
            "no_tool": "chat", "cancel_answer": "cancel"}})
    if st["refile"]:
        question = (
            "A refile shows Stage1 again the turns of the sessions in the scope "
            "that are already filed. "
            f"Sessions: {n}. Projected turns: {turns_total} (the turns before the "
            "ledger diff; a turn another session owns is still skipped). "
            "The run costs one Stage1 and one Stage2 run per session that has "
            "anything to show.")
        if confirm and not served:
            question += f"\n{where}" + (f"\n{focus_tail}" if focus_tail else "")
            served = True
        qs.append({"id": "refile", "lines": [], "spec": {
            "question": question,
            "options": [{"label": "Yes, show them again", "answer": "yes"},
                        {"label": "No, cancel", "answer": "cancel"}],
            "no_tool": "chat", "cancel_answer": "cancel"}})
    if confirm and not served:
        question = f"Run the sweep? {where}"
        if focus_tail:
            question += f"\n{focus_tail}"
        qs.append({"id": "head", "lines": [], "spec": {
            "question": question,
            "options": [{"label": "Yes, run the sweep", "answer": "yes"},
                        {"label": "No, cancel", "answer": "cancel"}],
            "no_tool": "chat", "cancel_answer": "cancel"}})
    if qs:
        qs[0]["lines"] = focus_lines + qs[0]["lines"]
    elif focus_lines:
        st["intro_lines"] = focus_lines
    return qs


def _docs_questions(st: dict, enum: dict) -> "list[dict]":
    files = enum["files"]
    question = (
        f"Ingest {len(files)} file(s) from base {enum['base']} "
        f"(pattern {enum['pattern']}, {enum['excluded']} excluded)?\n"
        + "\n".join(f"- {f}" for f in files))
    return [{"id": "head_docs", "lines": [], "spec": {
        "question": question,
        "options": [
            {"label": "Yes, show each file's pages before writing",
             "answer": "show"},
            {"label": "Yes, write without showing pages", "answer": "write"},
            {"label": "No, cancel", "answer": "cancel"}],
        "no_tool": "cancel", "cancel_answer": "cancel"}}]


# --------------------------------------------------------------------------- #
# verbs
# --------------------------------------------------------------------------- #
def _is_glob_token(token: str) -> bool:
    if any(c in token for c in "*?["):
        return True
    if token.endswith(("/", "\\")):
        return True
    return Path(token).is_dir()


def _new_state(root: str, sid: str, kind: str) -> dict:
    return {
        "version": 1, "kind": kind, "root": str(Path(root).resolve()),
        "sid": sid, "items": [], "pos": 0, "phase": "questions", "seq": 0,
        "counters": {"succeeded": 0, "failed": 0, "dedup_skipped": 0,
                     "ledger_skipped_turns": 0, "refiled_turns": 0},
        "skipped": [], "stopped_at": None, "decl_hash": None,
        "focus": None, "no_focus": False, "refile": False,
        "overrides": {}, "scope": None, "pattern": None, "mode": None,
        "show_pages": None, "turns": {}, "write_mode": None,
        "questions": [], "qpos": 0, "pending_question": None,
        "pending_kind": None,
        "pending_kind": None,
        "pending_action": None, "open_txn": None, "cur": {}, "regs": [],
    }


def sweep_start(root: str, opts: dict) -> tuple:
    sid = opts["sid"]
    kind = opts["items"]
    if kind not in ("sessions", "docs"):
        raise drv.DriverUsageError("sweep-start: --items must be sessions|docs")
    if _find_dirs(root, sid):
        raise drv.DriverError(
            "an unfinished sweep exists for this wiki root and session; "
            "continue it with `sweep-next --pending`, or end it with "
            "`sweep-next --cancel`")
    rootp = Path(root)
    mk = marker.detect(rootp)
    if mk is None:
        raise drv.DriverError(f"no .llmwiki marker at {root} (not a wiki root)")
    left = _residue(rootp)
    if left:
        line = ("transaction residue in the wiki root before the sweep started: "
                + ", ".join(left))
        return ({"action": "stopped", "report": [
            f"stopped: {line}", f"wiki root: {root}"]}, 2, [line])

    st = _new_state(root, sid, kind)
    st["overrides"] = {k: opts[k] for k in
                       ("doc_type", "write_mode", "apply_fanout_k", "external")
                       if k in opts}
    d = Path(tempfile.mkdtemp(prefix=f"{SWEEP_DIR_PREFIX}{_key(root, sid)}-"))
    try:
        if kind == "sessions":
            return _start_sessions(root, opts, st, d)
        return _start_docs(root, opts, st, d, mk)
    except BaseException:
        shutil.rmtree(d, ignore_errors=True)
        raise


def _start_sessions(root: str, opts: dict, st: dict, d: Path) -> tuple:
    drv._prune_stale_batch_dirs()
    plan = drv.session_plan(
        root, pj=opts.get("pj"), sid=opts["sid"],
        workspace="workspace" in opts, scope=opts.get("scope"),
        _narrow_scan=True)
    sids = plan["sids"]
    batch = drv.project_batch(root, sids, _dest_dir=d / "turns",
                              _narrow_scan=True)
    st["items"] = list(sids)
    st["turns"] = batch["turns"]
    st["scope"] = plan["scope"]
    st["pattern"] = plan["pattern"]
    st["mode"] = "sessions"
    st["write_mode"] = st["overrides"].get("write_mode") or plan["write_mode"]
    st["focus"] = opts.get("focus")
    st["no_focus"] = "no-focus" in opts
    st["refile"] = "refile" in opts
    st["questions"] = _sessions_questions(st, batch["turns_total"])
    sw = _Sweep(d, st)
    sw.report.append(f"active wiki: {root} (scope: {plan['scope']})")
    sw.report.append(f"resolved sessions: {len(sids)} (scope: {plan['scope']}, "
                     f"pattern: {plan['pattern']})")
    sw.report.extend(st.pop("intro_lines", []))
    if st["questions"] and st["write_mode"] != "implicit" \
            and "no-question-tool" in opts and False:
        pass
    return sw.run()


def _start_docs(root: str, opts: dict, st: dict, d: Path, mk) -> tuple:
    token = opts.get("source")
    if not token:
        raise drv.DriverUsageError("sweep-start --items=docs needs --source=<token>")
    try:
        wiki_config = config_resolver.load_config(mk.schema_path)
    except (OSError, UnicodeError) as exc:
        raise drv.DriverOpError(
            f"sweep-start: schema not readable (I/O or UTF-8): {mk.schema_path}"
        ) from exc
    write_mode = config_resolver.resolve(
        "write_mode", prompt_value=st["overrides"].get("write_mode"),
        wiki_config=wiki_config).value
    st["write_mode"] = write_mode
    asks = write_mode != "implicit"
    if asks and "no-question-tool" in opts:
        line = ("this run asks the user and has no tool for asking: it needs an "
                "interactive session or a deliberate write_mode=implicit; "
                "nothing was locked and nothing was written")
        shutil.rmtree(d, ignore_errors=True)
        return ({"action": "stopped", "report": [f"stopped: {line}"]}, 2, [line])
    glob = _is_glob_token(token)
    st["mode"] = "glob" if glob else "single"
    sw_lines = [f"active wiki: {root}"]
    if glob:
        enum = drv.enumerate_files(root, token)
        st["items"] = list(enum["files"])
        st["pattern"] = enum["pattern"]
        sw_lines.append(f"pattern: {enum['pattern']} (base: {enum['base']}, "
                        f"{len(enum['files'])} file(s), {enum['excluded']} excluded)")
        if asks:
            st["questions"] = _docs_questions(st, enum)
        st["show_pages"] = False
    else:
        st["items"] = [token]
        st["show_pages"] = False
    sw = _Sweep(d, st)
    sw.report.extend(sw_lines)
    return sw.run()


def sweep_next(root: str, opts: dict) -> tuple:
    sid = opts["sid"]
    dirs = _find_dirs(root, sid)
    if not dirs:
        raise drv.DriverError(
            "no sweep is in progress for this wiki root and session "
            "(finished, cancelled, or never started)")
    d = dirs[0]
    st = _load(d)
    sw = _Sweep(d, st)
    if "pending" in opts:
        action = st.get("pending_action")
        if action is None:
            raise drv.DriverOpError("sweep has no pending action recorded")
        return action, 0, []
    if "cancel" in opts:
        return sw.cancel()
    return sw.resume(opts.get("answer"))


# --------------------------------------------------------------------------- #
# CLI
# --------------------------------------------------------------------------- #
def run_sweep_cli(verb: str, argv: "list[str]") -> int:
    try:
        if verb == "sweep-start":
            items = next((t[len("--items="):] for t in argv
                          if t.startswith("--items=")), None)
            if items == "docs":
                value, bare = _DOCS_FLAGS_VALUE, _DOCS_FLAGS_BARE
            else:
                value, bare = _SESSIONS_FLAGS_VALUE, _SESSIONS_FLAGS_BARE
            pos, opts = _parse(verb, argv, value, bare)
            if "sid" not in opts or "items" not in opts:
                raise drv.DriverUsageError(
                    "sweep-start requires --sid=<sid> and --items=sessions|docs")
            action, rc, stderr_lines = sweep_start(pos[0], opts)
        else:
            pos, opts = _parse(verb, argv, _NEXT_FLAGS_VALUE, _NEXT_FLAGS_BARE)
            if "sid" not in opts:
                raise drv.DriverUsageError("sweep-next requires --sid=<sid>")
            chosen = [k for k in ("answer", "pending", "cancel") if k in opts]
            if len(chosen) > 1:
                raise drv.DriverUsageError(
                    "sweep-next: use at most one of --answer, --pending, --cancel")
            action, rc, stderr_lines = sweep_next(pos[0], opts)
    except drv.DriverUsageError as exc:
        print(str(exc), file=sys.stderr)
        return EX_USAGE
    except drv.DriverOpError as exc:
        print(str(exc), file=sys.stderr)
        return 3
    except drv._PROJECTION_ERRORS as exc:
        print(f"extract: {exc}", file=sys.stderr)
        return 3
    except (drv.DriverError, transaction.LockHeld) as exc:
        print(str(exc), file=sys.stderr)
        return 2
    for line in stderr_lines:
        print(line, file=sys.stderr)
    print(json.dumps(action, ensure_ascii=False))
    return rc
