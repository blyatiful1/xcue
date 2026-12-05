# Naming docs

A pointer carries only the location, so the folder and file name are what Claude decides on. Recommended, not
enforced:

`KIND-TOPIC[-PART][-QUALIFIER][-YYYY-MM-DD].md`, upper case, with hyphens.

- KIND: SPEC, DESIGN, PLAN, CHECK (a review of another doc), FACTS, RULINGS (decisions), BUILD (a build log),
  RESULT, HOWTO, NOTES, LOG.
- TOPIC: 1 to 4 words naming the subject. PART: the number in a series. QUALIFIER: a version or a scope. The date
  when the doc is a dated snapshot. A review names what it reviews.
- Examples: `SPEC-SEARCH-ENGINE-2026-12-02.md`, `CHECK-SPEC-SEARCH-ENGINE-2026-12-02.md`, `RULINGS-0.9.0.md`,
  `FACTS-RUNTIME.md`, `PLAN-RELEASE-1.4.md`.
- A generic name in a telling folder is fine (`skills/deploy/SKILL.md`, `api/README.md`).
- A doc replaced by a newer one says so in its front matter (`superseded_by: <path>` or `status: superseded`) and
  is ranked after current docs. It is never deleted.

`xcue doctor --names` lists weak names: a generic file name (notes, todo, log, draft, untitled, misc, temp,
scratch, new, index, readme) in a generic folder, or a name that is only a date. It never renames anything.
