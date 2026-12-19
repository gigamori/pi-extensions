#!/usr/bin/env python3
"""
UserPromptSubmit hook: smart session/project context injection (v2.2).

Injection blocks per turn (decided from state file flags):

  - session_info       (always): [Progress Session] header (~50 tok)
  - bootstrap          (heavy turns: inject_rules, inject_guidelines_full,
                       inject_index or inject_rules_full): compact
                       ROUTER/RESPONSE-LEADING-LINES/TRUNCATION invariant
                       (BOOTSTRAP_BLOCK), placed first — immediately after
                       session_info, ahead of action_req and everything else
                       (~200 tok, ASCII-only, BOOTSTRAP_MAX_CHARS ceiling).
                       Survives preview truncation on the turns whose payload
                       is persisted instead of delivered inline.
  - static_rules       (once per session): project_routing.md (~2700 tok)
  - project_index      (on project switch): _projects/<project>/index.md (~250 tok)
  - guidelines_full    (once per session): 3 guidelines files (~3250 tok)
  - guidelines_reminder(subsequent turns): keyword reminder (~750 tok). Two
                       variants selected by env TASKFLOW_GUIDELINES_REMINDER:
                       'full' (default, guidelines_reminder.md, ~750 tok) or
                       'manifest' (guidelines_reminder_manifest.md, ~460 tok —
                       PROHIBIT/FORMAT/etc. compressed to recall labels; the
                       per-turn ROUTER/RESPONSE-LEADING-LINES lines stay full
                       text in both, byte-identical between the two files).
                       manifest falls back to full if its file is missing.
  - project_rules      (per-project rules.md, if present): on project switch the
                       full body ("primer"); on subsequent turns a compact
                       manifest of `##` headings ("effective file-mention").
                       If rules.md frontmatter has `inject_every_turn: true`, the
                       full body is injected every turn instead. See project-notes
                       spec project-rules-injection.md.
  - action_req         (every turn while progress.md missing): scaffold banner
  - progress_digest    (ordinary turns only — absent whenever bootstrap fires):
                       capped `## In Progress` rows from progress.md
                       (progress_digest.py, IN_PROGRESS_ROWS_MAX rows), with a
                       `in-progress: <shown> of <total> rows shown` footer.
                       Dropped in favor of a one-line omission notice when the
                       assembled additionalContext would exceed
                       INLINE_BUDGET_U16 u16 code units (the digest never causes
                       that crossing).
  - notes_notice       (every turn the project-notes qmd layer degrades):
                       `[project-notes] vector layer unavailable: <reason>`

State file schema (v2.5):
  {
    "project":              "<current active project>",
    "rules_loaded":         <bool — static_rules injected this session>,
    "indexed_project":      "<last project for which project_index was injected>",
    "guidelines_loaded":    <bool — full guidelines injected this session>,
    "project_rules_indexed":"<last project for which the full rules.md body was injected>",
    "origin":               "cc"  — generator identifier (Claude Code),
    "parent_session_id":    "<parent session id if forked, absent otherwise>"
  }

Backward compat: older state is loaded with safe defaults
(rules_loaded=False, indexed_project="", guidelines_loaded=False),
causing one full re-injection on the first turn after upgrade.

Special tokens in user prompt:
  pj:<name>   set/switch project
  pj:none     clear project
  pj:?        discovery (list projects, independent of current project);
              emits discovery=1 in the [Progress Session] header
  norouter    bypass hook entirely for this turn

Read-only mode (TASKFLOW_READONLY=1, readonly.py): nothing is written under
_projects/, write instructions are filtered out of the injected blocks, and the
state json lives in TASKFLOW_STATE_DIR or nowhere.
"""
import json, sys, os, re, glob

# Sibling import: the shared timestamp helper lives next to this hook. Hook
# scripts run standalone (no package context), so add this file's own
# directory to sys.path before importing it.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from touched_capture import _find_state_root  # noqa: E402
from tstamp import now_iso  # noqa: E402
from notes_push import build_notes_push  # noqa: E402
from progress_digest import build_digest, u16len, INLINE_BUDGET_U16  # noqa: E402
from pj_context import parse_prompt, split_frontmatter  # noqa: E402
from readonly import (  # noqa: E402
  GUIDELINES_KEEP, READONLY_NOTICE, REMINDER_KEEP, ROUTING_KEEP,
  effective_state_dir, filter_labeled_lines, filter_sections, is_readonly)

# `_find_state_root` (touched_capture.py — IMPORTED, never copied) walks up from
# the cwd to the nearest ancestor holding `_projects/_state`. A session launched
# in a repo subdirectory keeps that subdirectory as its hook cwd for its whole
# life, so a cwd-direct root resolves to a tree that does not exist: this hook
# would then create a STRAY `<subdir>/_projects/` and write the state json every
# other hook's orphan guard keys on into it. `or os.getcwd()` reproduces the
# pre-change value byte-for-byte when no ancestor qualifies. Decision record:
# tmp/runs/2026-08-20_remaining-hooks-cwd-dependence/02a-decision.md
# (option (b)); scope: that run's 02-plan.md §3.
STATE_ROOT = _find_state_root(os.getcwd()) or os.getcwd()
PROGRESS_ROOT = os.path.join(STATE_ROOT, '_projects')
# Read-only mode (readonly.py): nothing is written under _projects/, the state
# json lives in TASKFLOW_STATE_DIR, and STATE_DIR == '' means no state at all.
READONLY = is_readonly()
STATE_DIR = effective_state_dir(os.path.join(PROGRESS_ROOT, '_state'))
PLUGIN_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PROJECT_ROUTING_MD = os.path.join(PLUGIN_ROOT, 'prompts', 'project_routing.md')
GUIDELINES_FILES = [
    os.path.join(PLUGIN_ROOT, 'prompts', 'progress_guidelines.md'),
    os.path.join(PLUGIN_ROOT, 'prompts', 'notes_guidelines.md'),
    os.path.join(PLUGIN_ROOT, 'prompts', 'tasks_guidelines.md'),
]
GUIDELINES_REMINDER_MD = os.path.join(PLUGIN_ROOT, 'prompts', 'guidelines_reminder.md')
GUIDELINES_REMINDER_MANIFEST_MD = os.path.join(
    PLUGIN_ROOT, 'prompts', 'guidelines_reminder_manifest.md')

PARENT_SCAN_LINES = 50  # transcript head lines scanned for parent detection

SYMBOL_ROUTE_KEY = 'symbol_route_probe'
SYMBOL_ROUTE_MAX = 100  # turns kept; a long session must not grow the state file

# Bootstrap block: a compact, ASCII-only invariant placed first in the
# injected context (see the module docstring's "bootstrap" entry and
# `tmp/runs/2026-09-02_taskflow-review-followup/02-plan.md`
# section 1) so it survives preview truncation on turns whose payload is
# large enough to be persisted rather than delivered inline. ASCII-only by
# construction: its character length and UTF-8 byte length are equal, so it
# fits inside the preview on either counting basis.
BOOTSTRAP_MAX_CHARS = 1200
BOOTSTRAP_BLOCK = (
  "[taskflow bootstrap - read this block before anything else]\n"
  "1. ROUTER: if the header above carries discovery=1, invoke the subagent\n"
  "   taskflow:project-router (Agent tool) to rank projects for pj:?, whether or\n"
  "   not current_project is set. Otherwise, if current_project is non-empty,\n"
  "   invoke it to route this turn BEFORE answering. If neither holds, do not\n"
  "   invoke it. Build a JSON object with fields session_id, state_file,\n"
  "   current_project, discovery, leading_lines, prompt_summary and pass ONLY\n"
  "   that JSON object as the prompt - no other text. prompt_summary carries the\n"
  "   instruction's meaning only - never leading lines, skill names, command\n"
  "   names or tool names.\n"
  "2. RESPONSE LEADING LINES: when a project is assigned, include\n"
  "   [pj:<current_project>] near the beginning of the response, before the main\n"
  "   body. Add [tasks: <file>.md ...] as well when you did task work without\n"
  "   editing that task's own tasks/<status>/*.md file.\n"
  "3. TRUNCATION: if this context was cut short with a \"Full output saved to:\n"
  "   <path>\" notice, Read that file now, before answering. It holds the\n"
  "   project index, routing rules and guidelines."
)

def strip_leading_html_comments(text):
  """Drop the whole-line `<!-- ... -->` comments (and the blank lines after
  them) at the head of a reminder file. Those lines are maintainer notes; the
  reminder rides every ordinary turn, so injecting them costs 431-551 u16 per
  turn for nothing. Mid-line `<!-- @log ... -->` literals are untouched."""
  lines = text.split('\n')
  i = 0
  while i < len(lines):
    s = lines[i].strip()
    if not (s.startswith('<!--') and s.endswith('-->')):
      break
    i += 1
  if i == 0:
    return text
  while i < len(lines) and not lines[i].strip():
    i += 1
  return '\n'.join(lines[i:])


PARENT_MARKER_RE = re.compile(
  r'\[Progress Session\] session_id='
  r'([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})'
)


def _first_user_entry(path, scan_lines=PARENT_SCAN_LINES):
  """Return (timestamp, content-json) of the first type=user entry in the
  head of a JSONL transcript, or None."""
  try:
    with open(path, 'r', encoding='utf-8') as f:
      for _ in range(scan_lines):
        line = f.readline()
        if not line:
          break
        try:
          entry = json.loads(line)
        except json.JSONDecodeError:
          continue
        if not isinstance(entry, dict) or entry.get('type') != 'user':
          continue
        msg = entry.get('message')
        if not isinstance(msg, dict):
          continue
        return (
          entry.get('timestamp', ''),
          json.dumps(msg.get('content'), sort_keys=True, ensure_ascii=False),
        )
  except OSError:
    return None
  return None


def detect_parent_session(transcript_path, session_id):
  """Detect parent session_id for forked sessions.

  Fork copies all parent JSONL entries with sessionId — and, in current
  Claude Code, message uuids — rewritten, so uuid comparison cannot identify
  the parent. Two signals survive the copy instead:

  1. The taskflow hook context injected in the parent, whose literal
     `[Progress Session] session_id=<parent>` marker is preserved verbatim.
     Scan the transcript head for a session_id other than our own.
  2. The first user entry's (timestamp, message content), which the copy
     preserves. Match it against the head entries of recent sibling JSONLs.

  Returns parent session_id string, or None if not a fork.
  """
  try:
    with open(transcript_path, 'r', encoding='utf-8') as f:
      for _ in range(PARENT_SCAN_LINES):
        line = f.readline()
        if not line:
          break
        for m in PARENT_MARKER_RE.finditer(line):
          if m.group(1) != session_id:
            return m.group(1)
  except OSError:
    return None

  head = _first_user_entry(transcript_path)
  if head is None:
    return None

  directory = os.path.dirname(transcript_path)
  candidates = sorted(
    glob.glob(os.path.join(directory, '*.jsonl')),
    key=os.path.getmtime, reverse=True
  )[:6]

  for path in candidates:
    if os.path.abspath(path) == os.path.abspath(transcript_path):
      continue
    if _first_user_entry(path) == head:
      return os.path.splitext(os.path.basename(path))[0]
  return None


def extract_headings(body):
  """Return level-2 (`## `) headings from `body`, skipping fenced code blocks.

  Only exactly-two-hash headings match (`###` and deeper are ignored). Lines
  inside ``` or ~~~ fences are excluded so example `##` lines are not mistaken
  for rule titles.
  """
  heads = []
  in_fence = False
  for line in body.split('\n'):
    stripped = line.strip()
    if stripped.startswith('```') or stripped.startswith('~~~'):
      in_fence = not in_fence
      continue
    if in_fence:
      continue
    m = re.match(r'^##\s+(\S.*?)\s*$', line)
    if m:
      heads.append(m.group(1))
  return heads


try:
  data = json.loads(sys.stdin.buffer.read().decode('utf-8'))
except Exception:
  sys.exit(0)

session_id = data.get('session_id', '')
if not session_id:
  sys.exit(0)

state_path = os.path.join(STATE_DIR, f'{session_id}.json') if STATE_DIR else ''
transcript_path = data.get('transcript_path', '')
user_prompt = data.get('prompt', '')

# norouter bypass and first pj:<project>; both recognized only within the
# first PJ_PARSE_WINDOW characters (pj_context.parse_prompt).
pj_norouter, pj_explicit, pj_discovery = parse_prompt(user_prompt)
if pj_norouter:
  sys.exit(0)

# Bootstrap _projects/ root only when a pj: engagement is present.
# Without an explicit project or discovery request, no state or injection is needed.
if not os.path.isdir(PROGRESS_ROOT):
  if (pj_explicit or pj_discovery) and not READONLY:
    os.makedirs(STATE_DIR, exist_ok=True)
    index_md = os.path.join(PROGRESS_ROOT, 'index.md')
    if not os.path.exists(index_md):
      with open(index_md, 'w', encoding='utf-8', newline='\n') as f:
        f.write('| Project | Description | Target |\n|---------|-------------|--------|\n')
  else:
    sys.exit(0)

# Load existing state with safe defaults for missing / corrupted fields (Q5).
# `loaded` keeps the full raw dict so that unrelated fields written by other
# components (e.g., `progress_capture_done` from session_progress_capture.py)
# survive the persist step at the end of this hook.
loaded = {}
is_new_session = not state_path or not os.path.exists(state_path)
if not is_new_session:
  try:
    with open(state_path, 'r', encoding='utf-8') as f:
      data = json.load(f)
      if isinstance(data, dict):
        loaded = data
  except Exception:
    pass

# Fork detection: on first turn of a new session, check if this session was
# forked from another (see detect_parent_session: message uuids are rewritten
# on fork, so it matches on the parent's [Progress Session] marker or first
# user-entry instead). If a parent is found, inherit its project from the
# parent state file.
if is_new_session:
  parent_id = detect_parent_session(
    transcript_path, session_id
  ) if transcript_path else None
  if parent_id and STATE_DIR:
    loaded['parent_session_id'] = parent_id
    parent_state_path = os.path.join(STATE_DIR, f'{parent_id}.json')
    try:
      with open(parent_state_path, 'r', encoding='utf-8') as f:
        parent_state = json.load(f)
      if isinstance(parent_state, dict) and parent_state.get('project'):
        loaded['project'] = parent_state['project']
        # Find tasks the parent session was working on by scanning @log regions
        # for the parent session_id in 1_in_progress/ tasks.
        parent_tasks = []
        tasks_dir = os.path.join(
          PROGRESS_ROOT, parent_state['project'], 'tasks', '1_in_progress'
        )
        if os.path.isdir(tasks_dir):
          for fname in os.listdir(tasks_dir):
            if not fname.endswith('.md'):
              continue
            fpath = os.path.join(tasks_dir, fname)
            try:
              with open(fpath, 'r', encoding='utf-8') as tf:
                content = tf.read()
              # Fork inheritance: match the parent's tail-12 tag. See spec 04-spec.md §3.1.
              parent_tag = parent_id.replace('-', '')[-12:]
              if parent_tag in content:
                parent_tasks.append(fname)
            except OSError:
              continue
        if parent_tasks:
          loaded['inherited_tasks'] = parent_tasks
    except Exception:
      pass

state = {
  'project': loaded.get('project', '') or '',
  'rules_loaded': bool(loaded.get('rules_loaded', False)),
  'indexed_project': loaded.get('indexed_project', '') or '',
  'guidelines_loaded': bool(loaded.get('guidelines_loaded', False)),
  'project_rules_indexed': loaded.get('project_rules_indexed', '') or '',
  'origin': loaded.get('origin', 'cc'),
}

# Resolve current project for this turn (before re-entry reset check).
# No path-based inference: when no project is explicitly assigned via
# pj:<name> and none is carried in state, the project stays empty.
# Empty-project rules (project_routing.md) require explicit assignment,
# not auto-inference from a _projects/<x>/ path mention.
if pj_explicit is not None:
  current_project = pj_explicit
elif state['project']:
  current_project = state['project']
else:
  current_project = ''

# Project re-entry: reset injection flags when transitioning from empty to active.
# Without this, pj:none → pj:<name> would leave rules_loaded=True and skip injection.
if current_project and not state['project']:
  state['rules_loaded'] = False
  state['guidelines_loaded'] = False
  state['indexed_project'] = ''
  state['project_rules_indexed'] = ''

# Decide which blocks to inject.
#   inject_rules: user is engaging with taskflow AND rules not yet loaded this session.
#   inject_index: project is set AND it differs from the last indexed project.
inject_rules = ((not state['rules_loaded']) and bool(current_project)) or pj_discovery
inject_index = current_project != '' and current_project != state['indexed_project']
inject_guidelines_full = (not state['guidelines_loaded']) and bool(current_project)
inject_guidelines_reminder = state['guidelines_loaded'] and bool(current_project)

# Build static_rules block.
routing_content = ''
if inject_rules:
  try:
    with open(PROJECT_ROUTING_MD, 'r', encoding='utf-8') as f:
      routing_content = f.read()
    if READONLY:
      routing_content = filter_sections(routing_content, ROUTING_KEEP)
    routing_content = '\n\n' + routing_content
  except Exception:
    pass

# Build guidelines block (full on first turn, reminder on subsequent turns).
guidelines_content = ''
if inject_guidelines_full:
  parts = []
  for gf in GUIDELINES_FILES:
    try:
      with open(gf, 'r', encoding='utf-8') as f:
        parts.append(f.read())
    except Exception:
      pass
  if READONLY:
    parts = [filter_sections(p, GUIDELINES_KEEP.get(os.path.basename(gf), ()))
             for gf, p in zip(GUIDELINES_FILES, parts)]
    parts = [p for p in parts if p]
  if parts:
    guidelines_content = '\n\n' + '\n\n'.join(parts)
elif inject_guidelines_reminder:
  reminder_mode = os.environ.get('TASKFLOW_GUIDELINES_REMINDER', 'full').strip().lower()
  reminder_candidates = (
    [GUIDELINES_REMINDER_MANIFEST_MD, GUIDELINES_REMINDER_MD]
    if reminder_mode == 'manifest' else [GUIDELINES_REMINDER_MD]
  )
  for reminder_path in reminder_candidates:
    try:
      with open(reminder_path, 'r', encoding='utf-8') as f:
        reminder_text = strip_leading_html_comments(f.read())
      if READONLY:
        reminder_text = filter_labeled_lines(reminder_text, REMINDER_KEEP)
      guidelines_content = '\n\n' + reminder_text
      break
    except Exception:
      continue

# The prompts are injected as hook stdout, where the harness does NOT expand
# ${CLAUDE_PLUGIN_ROOT} (it only does so in hooks.json commands and agent
# definitions), and the main agent's shell has no such env var either. Expand it
# here so injected commands (progress_guidelines.md's view_progress.py
# invocation, project_routing.md's rebuild_progress.py one) are runnable as
# printed. Every prompt block carrying a command needs this pass: a file that
# has one and is not listed here delivers a path the agent cannot resolve, and
# then goes looking for the script.
# Forward slashes: the expanded path lands inside a bash command line, where
# Windows backslashes would be eaten as escapes.
_plugin_root_fwd = PLUGIN_ROOT.replace('\\', '/')
if guidelines_content:
  guidelines_content = guidelines_content.replace(
    '${CLAUDE_PLUGIN_ROOT}', _plugin_root_fwd)
if routing_content:
  routing_content = routing_content.replace(
    '${CLAUDE_PLUGIN_ROOT}', _plugin_root_fwd)

# Build project_index block.
index_content = ''
if inject_index:
  index_path = os.path.join(PROGRESS_ROOT, current_project, 'index.md')
  try:
    with open(index_path, 'r', encoding='utf-8') as f:
      index_content = f'\n\n[Project Index: {current_project}]\n' + f.read()
  except FileNotFoundError:
    pass

# Build project_rules block from _projects/<project>/rules.md (if present).
#   FALSE (inject_every_turn absent/false):
#     - on project switch (current_project != project_rules_indexed): full body,
#       framed as a primer.
#     - subsequent turns: a compact manifest of `##` headings (recall cue).
#   TRUE (frontmatter inject_every_turn: true): full body every turn.
# project_rules_indexed gates the switch, mirroring indexed_project for the index
# block. Naming is deliberately project_rules_* to avoid collision with the
# unrelated rules_loaded / inject_rules (project_routing.md static_rules).
rules_content = ''
# Hoisted so the bootstrap gate below can read it regardless of whether
# current_project is set or rules.md exists (review finding F3,
# 03-review-dev.md): without this default, referencing inject_rules_full
# outside the `if rules_raw is not None:` block raises NameError.
inject_rules_full = False
if current_project:
  rules_path = os.path.join(PROGRESS_ROOT, current_project, 'rules.md')
  rules_raw = None
  try:
    with open(rules_path, 'r', encoding='utf-8') as f:
      rules_raw = f.read()
  except OSError:
    rules_raw = None
  if rules_raw is not None:
    fm, rules_body = split_frontmatter(rules_raw)
    every_turn = fm.get('inject_every_turn', '').strip().lower() in (
      'true', '1', 'yes', 'on')
    rules_body = rules_body.strip('\n')
    rel = f'_projects/{current_project}/rules.md'
    inject_rules_full = every_turn or current_project != state['project_rules_indexed']
    if inject_rules_full:
      if every_turn:
        header = f'[Project Rules: {current_project}] — full text (per-turn).'
      else:
        header = (
          f'[Project Rules: {current_project}] — full text (read now). A per-turn '
          f'reminder will re-list only the `##` headings; re-open `{rel}` whenever '
          f'your action touches one.'
        )
      rules_content = f'\n\n{header}\n{rules_body}'
      state['project_rules_indexed'] = current_project
    else:
      heads = extract_headings(rules_body)
      if heads:
        bullets = '\n'.join(f'- {h}' for h in heads)
        rules_content = (
          f'\n\n[Project Rules reminder: {current_project}] {len(heads)} rule(s) · {rel}\n'
          f'Before writing / committing / generating deliverables or any non-trivial '
          f'action, check whether it touches a rule below; if so, re-read the file '
          f'(full text was shown at project switch):\n{bullets}'
        )
      else:
        rules_content = (
          f'\n\n[Project Rules reminder: {current_project}] · {rel} — '
          f'consult before non-trivial action.'
        )

# Build project-notes push block (notes_push.py): verbatim index.md rows picked
# by location (anchors: vs the paths this turn names / read / wrote) and topic
# (qmd structured query when project-notes/.qmd/ exists, plus the in-process
# lexical rank), with a `project-notes matched: M of N rows (K shown, S strong)`
# footer.
# A qmd failure degrades to the lexical rank and is announced on EVERY turn it
# persists. It used to be announced once per session; that was measured to hide a
# four-day outage across several sessions, because the cause (a process whose
# ancestry predates the env registration qmd needs) does not clear on its own and
# the single notice scrolls away. The reason string is carried per turn, so a
# change of cause is visible too.
notes_content = ''
notes_notice = ''
notes_probe = None
# Read-only mode never spawns qmd: its index lives under project-notes/.qmd/
# and index.sqlite's mtime was seen to move on a prompt turn, so a query is not
# known to be write-free. The topic layer is the lexical rank alone there;
# `off` stays off.
notes_env = None
if READONLY and os.environ.get('TASKFLOW_NOTES_PUSH', '').strip().lower() != 'off':
  notes_env = dict(os.environ, TASKFLOW_NOTES_PUSH='lexical')
if current_project and not pj_discovery:
  try:
    notes_block, notes_reason, notes_probe = build_notes_push(
      os.path.join(PROGRESS_ROOT, current_project), STATE_ROOT, user_prompt,
      session_id, STATE_DIR, env=notes_env)
  except Exception:
    notes_block, notes_reason, notes_probe = '', None, None
  if notes_block:
    notes_content = '\n\n' + notes_block
  if notes_reason:
    notes_notice = f'\n\n[project-notes] vector layer unavailable: {notes_reason}'

# Build bootstrap block. Gated on the same conditions that push a turn's
# payload large enough to be persisted rather than delivered inline —
# routing (11,614 chars) and guidelines (14,489 chars) fire once per session
# via inject_rules / inject_guidelines_full, a large project index can do
# the same via inject_index, and a per-project rules.md with
# `inject_every_turn: true` does it every turn via inject_rules_full
# (review finding F3). A turn with none of these is the ordinary
# ~4,000-char case delivered inline, already carrying
# guidelines_reminder.md's own ROUTER line, so it needs no bootstrap block
# and pays nothing.
heavy_turn = inject_rules or inject_guidelines_full or inject_index or inject_rules_full
bootstrap_content = ''
if heavy_turn:
  bootstrap_content = '\n\n' + BOOTSTRAP_BLOCK

# Build progress digest block (progress_digest.py): capped `## In Progress`
# rows from progress.md, subject to the §4.3 設計-style budget guard applied below
# at final assembly. Never built on a heavy turn — on that branch
# project_routing.md or the full guidelines already exceed the inline budget
# alone, so only a 2,000-unit preview is delivered and a digest would deliver
# a partial table with its footer cut off, worse than absence (design
# router-role-division.md §4.3 設計, "never both"). Absent on discovery turns too:
# a discovery turn is not asking about this project's progress.
progress_content = ''
if current_project and not pj_discovery and not heavy_turn:
  try:
    with open(os.path.join(PROGRESS_ROOT, current_project, 'progress.md'),
              'r', encoding='utf-8') as f:
      digest = build_digest(f.read(), current_project)
  except Exception:
    digest = ''
  if digest:
    progress_content = '\n\n' + digest

# Persist updated state. We mark rules_loaded and indexed_project regardless of
# read success — if a file is genuinely broken, we don't want to retry every turn.
# Recovery path: user re-issues pj:<name> or fixes the file then resets state.
#
# IMPORTANT: start from `loaded` (the full raw dict) so unrelated fields written
# by other components survive. Previously we constructed a 3-field dict from
# scratch, which silently dropped `progress_capture_done` (set by the Stop hook)
# and caused the Stop hook to re-fire every turn.
new_state = dict(loaded)
new_state['project'] = current_project if not pj_discovery else state['project']
new_state['rules_loaded'] = state['rules_loaded'] or inject_rules
new_state['indexed_project'] = current_project
new_state['guidelines_loaded'] = state['guidelines_loaded'] or inject_guidelines_full
new_state['project_rules_indexed'] = state['project_rules_indexed']
new_state['origin'] = state['origin']

# Symbol-route observation (notes_push.symbol_route_due). Denominator for
# "did the model take the route on a turn the route was written for" — the
# answer side is read back off the session transcript, so only the turn and
# the numbers that decided it are kept here. Never injected: a model that
# could see the flag would stop being the thing it measures.
if notes_probe:
  probes = loaded.get(SYMBOL_ROUTE_KEY)
  probes = probes if isinstance(probes, list) else []
  probes.append({'ts': now_iso(), **notes_probe})
  new_state[SYMBOL_ROUTE_KEY] = probes[-SYMBOL_ROUTE_MAX:]
if state_path:
  os.makedirs(STATE_DIR, exist_ok=True)
  with open(state_path, 'w', encoding='utf-8') as f:
    json.dump(new_state, f, ensure_ascii=False)

# ACTION_REQUIRED banner: every turn while the project is set but progress.md is
# missing. Two variants, selected by the SAME `heavy_turn` gate that decides the
# full guidelines: the procedure (which opens with "ask the user") rides the turns
# that establish this project's context -- new session, project re-entry, project
# switch, and the turn after compaction. Every other turn carries the standing
# notice instead. Restating "ask the user to approve" on a turn where the answer
# is already in context is what made the LLM re-ask on every turn; measured at 7
# re-asks across 6 consecutive turns. Design:
# project-notes/specs/scaffold-banner-heavy-gate.md
# The `!!ACTION_REQUIRED (preflight): ` prefix is byte-identical in both
# variants -- anything matching on it (tests, log greps) sees no difference.
# Only the standing notice carries the index.md skeleton, and that asymmetry is
# load-bearing: this banner sits inside the preview an over-budget heavy turn
# collapses to, the cut walks back to the preceding line break, and the banner is
# one line -- so a heavy variant one unit over the cap loses the whole banner, not
# just the addition. The canonical skeleton is project_routing.md "Project index
# format"; the notice is the variant the approval-then-write turn receives.
# The heavy variant therefore forbids writing on its own turn even when the user's
# message already asks for creation: a project-creation request as the session's
# first utterance would otherwise be written from a banner with no skeleton.
# The notice quotes the canonical's own column-0 lines verbatim -- H1, the
# purpose line and both headings -- so the agreement gate is a substring check
# over every skeleton element rather than over section names alone. Quoting
# fewer of them is how the purpose line went missing from the notice while the
# section-only gate stayed green.
# Design: project-notes/specs/scaffold-index-literal.md
action_required = ''
if current_project and not READONLY:
  progress_path = os.path.join(PROGRESS_ROOT, current_project, 'progress.md')
  if not os.path.exists(progress_path):
    if heavy_turn:
      action_required = (
        f'\n\n!!ACTION_REQUIRED (preflight): '
        f'`_projects/{current_project}/progress.md` does not exist. This turn, only ask '
        f'the user to approve scaffold generation; create no file, even if the message '
        f'already asks for it. On approval, the next turn\'s notice gives the format for '
        f'`_projects/{current_project}/index.md`, and `progress.md` comes from the rebuild '
        f'command in the routing rules. If Plan mode blocks writes, confirm with the user '
        f'first. Response leading lines still apply.'
      )
    else:
      action_required = (
        f'\n\n!!ACTION_REQUIRED (preflight): '
        f'`_projects/{current_project}/progress.md` is still missing. Once the user approves, create '
        f'`_projects/{current_project}/index.md` (H1 `# {current_project}`, then '
        f'`<one line: what this project is for>`, then `## Target` and '
        f'`## Scope`; add `## Directory Semantics` only when this project\'s paths differ from '
        f'the defaults) and `project-notes/index.md` (4 columns: File | Description | Tags | '
        f'Updated), add the row to `_projects/index.md`, then run '
        f'`uv run --script "{_plugin_root_fwd}/scripts/rebuild_progress.py" '
        f'"_projects/{current_project}"` to generate `progress.md`; do not hand-write it. '
        f'Never read another project\'s files for a format. '
        f'Do not re-ask for approval on every turn. '
        f'Response leading lines (e.g. [pj:{current_project}]) still apply during this preflight.'
      )

# Fork context: on the first turn of a forked session, tell the LLM which
# tasks were inherited so it continues working on them.
# Assembled AFTER action_required, not before: `inherited_tasks` is a
# comma-joined filename list with no length bound, and anything ahead of the
# banner pushes its line toward the preview cut that drops whole lines. Losing
# an advisory "continue these tasks" block beats losing a blocking preflight
# instruction, and it also makes the banner's measured fit independent of this
# block. No consumer matches on the relative order of the two.
fork_context = ''
if is_new_session and loaded.get('inherited_tasks') and not READONLY:
  task_list = ', '.join(loaded['inherited_tasks'])
  fork_context = (
    f'\n\n[Forked Session] parent_session={loaded.get("parent_session_id", "unknown")} '
    f'inherited_tasks={task_list} — Continue working on these tasks. '
    f'Log entries in task files should use the current session_id={session_id}.'
  )

# Suppress LLM-facing context entirely when no project is active and not in discovery mode.
# Saves ~50 tok/turn and prevents the [Progress Session] header from triggering router invocation.
if not current_project and not pj_discovery:
  result = {}
else:
  discovery_field = ' discovery=1' if pj_discovery else ''
  # Hoisted so the two assemble() calls on the guard path below are the same
  # function of the same inputs — a second now_iso() call would make the
  # measured string and the delivered string differ in iso_ts as well as in
  # progress_block, which is not what "evaluate the same assembly again" means.
  iso_ts = now_iso()
  # `-` when read-only mode keeps no state: there is no file to name.
  state_field = state_path or '-'
  readonly_content = ('\n\n' + READONLY_NOTICE) if READONLY else ''

  def assemble(progress_block):
    return (
      f'[Progress Session] session_id={session_id} sid={session_id.replace("-", "")[-12:]} '
      f'state_file={state_field} current_project={current_project}{discovery_field} '
      f'iso_ts={iso_ts}{bootstrap_content}{readonly_content}{action_required}{fork_context}{progress_block}'
      f'{index_content}{routing_content}{guidelines_content}{rules_content}{notes_content}{notes_notice}'
    )

  # §4.3 設計 budget guard: assemble once WITH the digest; only if that assembly
  # would exceed INLINE_BUDGET_U16 does the digest get replaced by the
  # one-line omission notice and the assembly redone. The guard's contract is
  # "the digest never causes the crossing" — nothing more: a turn that
  # already exceeds the budget without any digest still exceeds it, and this
  # branch does not touch that case. Two full assemblies, never a
  # `.replace()` on the assembled string — the digest text is file-derived
  # and can recur elsewhere in the payload.
  additional_context = assemble(progress_content)
  if progress_content and u16len(additional_context) > INLINE_BUDGET_U16:
    progress_content = (
      '\n\n[Project Progress] In Progress digest omitted (context budget)')
    additional_context = assemble(progress_content)

  result = {
    'hookSpecificOutput': {
      'hookEventName': 'UserPromptSubmit',
      'additionalContext': additional_context
    }
  }

sys.stdout.buffer.write(json.dumps(result, ensure_ascii=False).encode('utf-8'))
sys.stdout.buffer.write(b'\n')
sys.exit(0)
