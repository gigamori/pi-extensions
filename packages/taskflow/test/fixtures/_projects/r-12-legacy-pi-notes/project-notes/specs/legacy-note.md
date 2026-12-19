# legacy-note (fixture deliverable)

Placeholder deliverable referenced by the `@notes` block of
`tasks/1_in_progress/2026-08-01_legacy-note-link.md` in this same fixture
project. Its only purpose is to exist on disk so that
`note_links.build_reverse_index()` / `resolve_note_owner()` do not
stale-skip the link (note_links.py's `os.path.isfile` check, §AC-7).
