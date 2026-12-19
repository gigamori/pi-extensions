## Response leading lines

When a project is assigned, include `[pj:<project>]` in the leading lines of the response (near the beginning, before the main body; it may follow other leading lines such as `mode:`, not necessarily the literal first line).
When no project is assigned, omit `[pj:...]` entirely.

This rule applies to every response turn, including turns that execute a
skill or slash command whose instructions specify literal reply templates —
add the leading line on top of the template output.

When you did task work without editing the task's own `tasks/<status>/*.md` file (execution-by-reference — e.g., you read a task or handoff and produced the result elsewhere), also include `[tasks: <file>.md ...]` in the leading lines, listing the owning task filename(s) you actually worked on this turn. Omit it when you edited the task file directly (that edit is captured automatically) or when you did no task work. This binds the off-task work to the owning task's log.
The body of the response follows the user's input language.

### Discovery via `pj:?`

When the user prompt contains `pj:?`, this is a discovery request and the `[Progress Session]` header carries `discovery=1`. The main agent MUST:

1. Invoke the project router for that turn (see "Running the project router"). The router reads `_projects/index.md` and ranks the projects by meaning. You do not read that file and you do not rank.
2. Display the router's candidate lines as they came back: `- <project> — <label>: <one-line reason>`
3. Do NOT clear or change the active project — `pj:?` is a query, not a switch. It is available whether or not a project is currently assigned.

After seeing the candidates, the user can type `pj:<name>` to select one.

## Running the project router

When a session has a `state_file` path injected via `[Progress Session]`, invoke the project-router subagent using the procedure below before starting to answer the user's input, on either of these two turn shapes:

- the header carries `discovery=1` — invoke the router to rank projects for `pj:?`, whether or not `current_project` is set;
- otherwise `current_project` is non-empty — invoke the router to route this turn.

When neither holds — no `discovery=1` and an empty `current_project` — do NOT invoke the router. Proceed directly to the user's request without project context.

### Steps

The router spec is built into the subagent definition body
(`agents/project-router.md`); do NOT inline it. Pass only the JSON context
block as the prompt.

1. Build the following JSON context block:
   ```json
   {
     "session_id": "extracted from [Progress Session]",
     "state_file": "extracted from [Progress Session]",
     "current_project": "extracted from [Progress Session]",
     "discovery": <true when the [Progress Session] header carries discovery=1, false otherwise>,
     "leading_lines": "the leading lines of the user input (near the beginning, before the body; pj:/mode: etc. may appear in any order, not necessarily the literal first line)",
     "prompt_summary": "the meaning of the instruction — what the user asks to be done (≤ 50 chars). Never restate what leading_lines already carries (pj:/mode: etc.), and never include skill/command names, flags, or tool names"
   }
   ```
2. Invoke the subagent via the Agent tool: `subagent_type: taskflow:project-router`, `prompt: <JSON context block>`. If the runtime lacks a subagent mechanism, the main agent runs the same procedure itself by reading the spec in the body of `agents/project-router.md`.
3. Handling the result:
   - `action: discovery` → display the candidate lines and stop. Do not route, and do not change the active project.
   - `action: apply` → the router returns judgments and pointers only (`progress_exists`, an optional `[tasks-rel:]` line, `stale_hint`). Use them as the premise for task execution, and open a file only when you are going to work on it.
   - `action: skip` → skip project management and proceed to the task.

### Secondary-source discipline (router result handling)

The router returns **pointers and secondary material, not primary truth**. Treat it accordingly:

- Facts attributed to project-notes (findings, line numbers, section references, existing dependencies) MUST be confirmed by a primary read before you act on them. Do NOT propagate specifics that exist only in the router's returned text.
- The router emits NO project-notes block, NO progress view, and NO project index on this build. Each of those reaches you from a deterministic hook instead: notes as the injected `project-notes (index rows):` block, progress as the injected `[Project Progress: <project>]` digest, the index as `[Project Index: <project>]` on project switch. Treat any such material appearing in a router result as spurious and ignore it.
- `[tasks-rel: <file>.md ...]` is the router's list of tasks this turn may be about. It is a pointer, not a record of work. Do NOT copy it into your own response.
- `[tasks: <file>.md ...]` in your response means you actually did that task's work this turn. Reading a candidate the router pointed at is not doing its work, so a file you only opened does NOT go in `[tasks:]`.
- The authority for a task's status / existence is the `tasks/` folder. The `progress.md` table is a cache.
- Any subagent digest is secondary material: verify it against the primary source before acting.

> Reservation: `project_routing.md` is injected via `UserPromptSubmit`, so it is absent during Stop-hook block turns (see the hooks spec). The router runs on normal turns, so the impact is small, but the edge case of handling a *prior* router result during a block turn is not covered by this discipline.

## Empty project rules

When the project is empty (pj unassigned), only discovery (`pj:?`) is available. All other project management is disabled:

- Do NOT auto-assign or infer a project based on keywords or conversation context.
- Do NOT perform any project management operations (task creation, progress tracking, project-notes saving, or scaffold creation).
- Invoke the project router only on a `discovery=1` turn. On any other turn with an empty project, do not invoke it; proceed with the user's request without project context.
- Project management becomes available when the user explicitly assigns a project via `pj:<name>`.

## Interaction with Plan mode

If Plan mode blocks writes to `_projects/<project>/` (`index.md`, `progress.md`, `project-notes/`, `tasks/`, or `_projects/index.md`), ask the user to confirm before proceeding. Do not assert that these operations are permitted in Plan mode — harness permissions cannot be overridden by prompt text.

## Propagation to child sessions

When the LLM spawns a new session — a subagent, or a CLI launch through Bash — insert `pj:<current_project>` into the leading lines of its prompt (near the beginning; it may follow other leading lines such as `mode:`, not necessarily the literal first line). On Pi, when the subagent call carries a `handoff`, the handoff comes first in the child's prompt, so put the token at the top of the handoff. Add nothing to a `taskflow:<agent>` prompt: its input is exactly what the instruction that launches it specifies.

What the token does depends on how the child starts:
- CLI launch (`claude -p`, `pi -p`): the child runs taskflow's hooks under its own session id, so the token assigns its project as it does for a user prompt.
- Pi subagent: the token, read from the first 500 characters of each prompt, injects that project's index and rules as reference. The rules outrank your prompt there: the child follows a rule your prompt conflicts with and reports the conflict, while a mode contract in your prompt still governs the actions it covers. The child gets no routing, no progress digest and no state file; the project's tasks stay with the parent.
- Claude Code Agent-tool subagent: no hook reads the prompt, so the token is only text there.

## Adding, changing, and removing projects

- Creating a new project: add a row to `_projects/index.md` and create `_projects/<project>/index.md`.
  - The Project cell of that row MUST resolve to the project's directory name under `_projects/`. A bare name is the norm (`| my-project | ... |`); a markdown link is accepted only when its label is exactly the directory name (`| [my-project](my-project/index.md) | ... |`), because the kanban board looks the directory up by that value and drops any project whose cell does not name an existing directory.
  - Do NOT put a literal `|` inside any cell of the row. `_projects/index.md` rows are written by hand and no writer escapes them, so a literal `|` is read as a column separator.
- Changing the project overview (scope, target repo, etc.): update BOTH `_projects/<project>/index.md` and `_projects/index.md`.
- Retiring a project: remove its row from `_projects/index.md`.

## Project index format

`_projects/<project>/index.md` is the project overview. Write it from this skeleton:

```markdown
# <project>

<one line: what this project is for>

## Target
- <the repo, package or path the work lands in>

## Scope
- <what this project covers>
```

- Add `## Directory Semantics` only when the project's own management resources (`tasks/`, `progress.md`, `project-notes/`, `rules.md`) or its default working directory sit somewhere other than the defaults.
- Nothing else is required. Leave out a section the project has no content for rather than filling it with a placeholder.
- `progress.md` is NOT hand-written. Run
  `uv run --script "${CLAUDE_PLUGIN_ROOT}/scripts/rebuild_progress.py" "<project-root>"`: it creates the file from its own skeleton, with the `@table` markers the rebuild needs, and writes an empty table region when `tasks/` does not exist yet. The script declares its own dependencies inline, so `--script` is required; plain `python` fails on the import.

## Prohibitions

- `_projects/<project>/plans/` and `_projects/<project>/memory/` are archive copies maintained by the Stop hook. Do NOT reference them as authoritative sources.
- Do NOT read another project's files to work out a format. Every format this harness requires is written out here or in the guidelines; `_projects/<other>/` is never the source, and reading one imports that project's local choices as if they were the rule.

## Project rules (`rules.md`)

`_projects/<project>/rules.md` is an optional, per-project file holding normative rules for that project (e.g. "edit `src/`, never `dist/` directly"). It is scoped to the taskflow project (`pj:`), not to a filesystem path. There is deliberately no global taskflow-rules layer. The file is human-authored and versioned in the repo.

**Injection (handled by `session_init.py`, no action needed from you):** on project switch the full body is injected as a primer; on later turns a compact manifest of its `##` headings recurs as a recall cue. If the file's frontmatter sets `inject_every_turn: true`, the full body is injected every turn instead. When you see a `[Project Rules reminder: <project>]` block, treat each `##` heading as a trigger: before writing / committing / generating deliverables or any non-trivial action, check whether it touches a listed rule and, if so, re-read `_projects/<project>/rules.md` before acting.

**Precedence.** Project rules are additive domain constraints, mostly orthogonal to the response `mode`/`role`. They do NOT form a flat priority ladder with mode. Resolve conflict only where a rule prescribes an action the active mode also governs:

- The active turn's **mode contract wins** at that action boundary.
- A **live user instruction overrides** a standing project rule ("just this once …").
- **Safety outranks everything.** Do NOT place safety-critical constraints in `rules.md` (they would be weakened by the above); keep those in the harness/safety layer.

**Editing `rules.md` (human-initiated only, via `/pj-rules`).** There is no model-autonomous write to this file. Use the `/pj-rules` skill for both reading and writing:

- `/pj-rules show` (read-only, no confirmation) — lists the current rules, heading count, and line count vs. cap.
- `/pj-rules <NL description of the change>` — proposes the change as a diff and applies it only after the user explicitly approves it (with no question tool available, the skill asks in the chat and applies only on explicit approval in the next message). There is no `-y`/`--yes` skip for this write — the blast radius is every future turn of the project, so confirmation is never bypassed even on an explicit human request.

Manual hand-editing of `_projects/<project>/rules.md` by the user is also fine at any time. When the user's plain-language request (not a `/pj-rules` invocation) is clearly about adding or changing a project rule, route it through the same `/pj-rules` procedure rather than editing the file directly.

**NL disambiguation.** When a project is assigned, an unqualified request about "the rules" (「ルール」) refers to this project's `rules.md` by default. Only treat it as something else, such as `CLAUDE.md`, when the user names that explicitly.

**Subagent propagation.** On Claude Code, `UserPromptSubmit` does NOT fire for Agent-tool subagents, so a spawned subagent never receives the rules injection; when you delegate work whose actions could touch a listed rule, include the relevant rule text (or an instruction to read `_projects/<project>/rules.md`) in the subagent's prompt. On Pi, a subagent whose prompt carries `pj:<project>` within its first 500 characters receives that project's rules, so do not copy rule text into it; one without the token receives none.

## Directory layout (v0.2.2)

```
_projects/
  index.md               all-projects index
  <project>/
    index.md             project overview
    rules.md             optional per-project rules (injected by session_init.py; see "Project rules")
    progress.md          task index (auto-generated table region + hand-edited free-text sections)
    tasks/               task files, one per task (status by folder)
      0_todo/            not started
      1_in_progress/     started; work ongoing
      2_done/            complete (human-approved)
    project-notes/       reusable project knowledge (category by folder)
      index.md           4-column index: File | Description | Tags | Updated
      specs/             designs, decisions, ADRs, proposals
      investigations/    research, analysis, post-mortems, retrospectives
      checks/            verification items, checklists (no judgment)
      procedures/        step-by-step instructions for humans
      backlog/           candidate items, ideas, issue tracker entries
      _archive/          exhausted (no longer authoritative)
    _archive/            project-level archive (e.g., pre-v0.2.2 legacy files)
    plans/               plan copies from the Stop hook (archived history)
    memory/              memory copies from the Stop hook (archived history)
```
