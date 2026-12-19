#!/usr/bin/env python3
"""readonly.py — read-only mode switch shared by the taskflow hooks.

`TASKFLOW_READONLY=1` puts every hook in hooks.json into read-only mode: no
hook writes under any `_projects/` tree, and the injected context drops every
instruction that asks the model to write there. Any other value, or no value,
leaves every hook exactly as it was.

State in read-only mode. The normal-mode state dir is `<root>/_projects/_state`,
resolved by `_find_state_root` with no env override (`e2e_state_dir_sandbox`).
Read-only mode cannot write there, so it takes its state dir from
`TASKFLOW_STATE_DIR` instead — honored ONLY in read-only mode, so the
normal-mode resolution is unchanged. The host passes a directory of its own.
When the variable is unset, or names a path with a `_projects` component, the
session keeps no state: the project comes from `pj:` on each turn and every
turn is injected as a first turn.

stdlib only: hooks run under `uv run --no-project`.
"""
import os
import re

READONLY_ENV = 'TASKFLOW_READONLY'
STATE_DIR_ENV = 'TASKFLOW_STATE_DIR'

READONLY_NOTICE = (
    '[taskflow read-only] This session cannot change tasks, progress.md, '
    'project-notes or project rules: create, edit, move or delete nothing under '
    '_projects/. Where work would advance a task or record a note, propose it in '
    'the chat instead; the project owner applies it.'
)

# `##` sections of each injected prompt file that carry only read-side
# guidance. Everything else in those files instructs a write (task and note
# authoring, /progress, /pj-rules, scaffold creation) and is dropped in
# read-only mode. Matched against the exact heading text.
ROUTING_KEEP = (
    'Response leading lines',
    'Running the project router',
    'Empty project rules',
    'Propagation to child sessions',
    'Prohibitions',
    'Directory layout (v0.2.2)',
)
GUIDELINES_KEEP = {
    'progress_guidelines.md': ('Loading',),
    'notes_guidelines.md': ('Loading',),
    'tasks_guidelines.md': ('Overview',),
}
# Line labels of the per-turn reminder (guidelines_reminder*.md) kept in
# read-only mode. PROHIBIT / FORMAT / NOTES / AUTOSAVE / TASK WRITE carry
# write instructions.
REMINDER_KEEP = ('ROUTER', 'RESPONSE LEADING LINES', 'AUTHORITY')

_HEADING_RE = re.compile(r'^(#{1,6})\s+(\S.*?)\s*$')
_FENCE_PREFIXES = ('```', '~~~')


def is_readonly(env=None) -> bool:
    env = os.environ if env is None else env
    return env.get(READONLY_ENV, '').strip() == '1'


def readonly_state_dir(env=None) -> str:
    """The read-only state dir: TASKFLOW_STATE_DIR as an absolute path, or ''
    when it is unset or lies under a `_projects` directory."""
    env = os.environ if env is None else env
    raw = env.get(STATE_DIR_ENV, '').strip()
    if not raw:
        return ''
    path = os.path.abspath(raw)
    parts = re.split(r'[\\/]+', os.path.normcase(path))
    if '_projects' in parts:
        return ''
    return path


def effective_state_dir(default: str, env=None) -> str:
    """`default` in normal mode; in read-only mode the read-only state dir,
    which is '' when the session keeps no state."""
    if not is_readonly(env):
        return default
    return readonly_state_dir(env)


def filter_sections(text: str, keep) -> str:
    """Keep only the `##` sections whose heading text is in `keep`, each with
    its deeper subsections, in file order. Text before the first `##` heading
    is dropped. Lines inside ``` / ~~~ fences are never read as headings."""
    out = []
    keeping = False
    in_fence = False
    for line in text.split('\n'):
        stripped = line.strip()
        if stripped.startswith(_FENCE_PREFIXES):
            in_fence = not in_fence
        elif not in_fence:
            m = _HEADING_RE.match(line)
            if m and len(m.group(1)) <= 2:
                keeping = len(m.group(1)) == 2 and m.group(2) in keep
        if keeping:
            out.append(line)
    return '\n'.join(out).strip('\n')


def filter_labeled_lines(text: str, keep) -> str:
    """Keep the reminder's bracketed header line and the `LABEL:` lines whose
    label is in `keep`."""
    out = []
    for line in text.split('\n'):
        if line.startswith('[') and line.rstrip().endswith(']'):
            out.append(line)
            continue
        label, sep, _ = line.partition(':')
        if sep and label in keep:
            out.append(line)
    return '\n'.join(out)
