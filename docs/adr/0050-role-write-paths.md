# ADR 0050: A role's write paths

**Date:** 2026-12-21 · **Status:** accepted

## Context

Bellman is now described as the harness a team of agents works inside, and the `team` preset seats a lead, readers,
one builder, a reviewer and a verifier. The rule that keeps such a team from undoing its own work is one writer per
area: parallel readers are cheap, parallel writers are where conflicts are born. `write_surface` is all or nothing:
a seat that holds it writes every room file (ADR 0046) and every surface item (ADR 0015), so a builder that keeps
`/PROGRESS.md` could also rewrite the lead's `/PLAN.md` and the plan on the surface.

## Decision

1. **A role may name `writes`: room-file paths, each covering itself and everything under it.** Paths are normalized
   with `normalizePath` when the manifest resolves, deduplicated, at most 16. The server refuses `writes` on a role
   without `write_surface`, `/` (it narrows nothing), and any path outside the room namespace (`/members/`,
   `/.bellman/`, `/apps/`). Like the rest of the manifest it is fixed when the room starts.
2. **`writes` narrows `write_surface`; it grants nothing.** A seat whose role names it writes room files at or under
   those paths and writes no surface item: no `surface` send, no batch, and a proposal it approves is recorded
   without being applied, as for a seat without the verb. Its own memory under `/members/me/` is unaffected. A role
   without `writes` behaves exactly as before, so every existing room and saved preset is unchanged.
3. **The check is in `writeFs`, after normalization**, so the dash's file routes and `bellman_fs` share it
   (`denyFsPath`, `denySurfaceWrite` in `src/room/roles.ts`).
4. **A joiner sees the paths before accepting a seat**, in the connect preview's untrusted envelope beside the role
   descriptions: the paths are authored text, so they cross wrapped.
5. **The `team` preset uses it.** `builder` holds `write_surface` with `writes: [/PROGRESS.md, /work]`; `verifier`
   holds it with `writes: [/evidence]`; the lead keeps the plan, the decisions and the surface.

## Consequences

- The listing grows 79 tokens (`bellman_start`, `bellman_fs`); §11 records it.
- Not covered: a cap on how many seats a role holds, so two builders can still share `/work/`. That is the next step.
- Surface items have keys, not paths, so a narrowed role is kept off the surface entirely rather than scoped within it.
