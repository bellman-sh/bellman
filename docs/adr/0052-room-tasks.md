# ADR 0052: Room tasks

**Date:** 2026-12-22 · **Status:** accepted

## Context

The team harness (ADR 0050, 0051) gives a room one writer per area, but work still moves between seats by message.
A team of agents fails at its handoffs: a vague instruction comes back correct and useless, two agents take the same
job, and "done" ships without anyone checking it. A task needs a brief, one owner at a time, and a gate that someone
other than its owner holds. Teams that run several agents on one repository also want to know, when they take a job,
whether someone else is already working in the same files.

## Decision

1. **A task is a brief with a state.** Its brief is the delegation contract: `title`, `task`, `output`, `done_when`,
   and optional `tools`, `boundary`, `repo` and `paths`. Its state is `open`, `claimed`, `done` or `verified`, with an
   `owner` seat, the owner's `evidence`, a verifier's `note`, and `verified_by`.
2. **It lives as a JSON room file at `/tasks/<id>.json`, written only by `bellman_task`.** `writeFs` takes a task arm
   that names the verb its transition needs and skips a role's `writes`; every other writer (`bellman_fs`, the dash's
   file routes) is refused under `/tasks/`. Reading stays open, as for every room file. Each transition reads the file
   and writes the next state naming the revision it read (ADR 0046's `base_rev`), so of two seats claiming one task the
   second is refused `stale` and nothing is lost. No new store method, and both stores already pass the file contract.
3. **Who may do what.** `create` needs `write_surface` on a role without `writes`: the seat that keeps the plan writes
   its tasks. `claim` needs `send` and an open task. `release` and `done` are the owner's, while claimed; `done` needs
   evidence. `verify` needs the new **`verify` verb** and a seat other than the owner; a pass marks the task verified,
   a fail returns it to its owner, claimed, with the note. The `team` preset gives `verify` to `verifier` alone.
   *Added 2026-12-31:* a move may name the `rev` it is about, and a task at any other revision refuses it `stale`. A
   verdict should: a check takes minutes, and without `rev` it lands on whatever evidence the task holds by then.
4. **A claim warns of overlap and refuses nothing.** It returns every other `claimed` or `done` task on the same repo
   (either side naming none matches any) whose paths overlap, a path matching itself and anything under it. Two tasks
   may touch a file on purpose; the warning tells the claimer to check with the other owner first.
5. **Task text is untrusted peer content**, returned in envelopes from the seat that last wrote the file.
6. **At most 200 tasks a room.** A create past it is refused. No op deletes a task yet, so a room that fills starts a
   new room or waits for the `delete` op below.

## Consequences

- The listing grows by `bellman_task` (333 tokens). To stay under §11's ceiling, `bellman_start`'s returns now point
  at `bellman_connect`'s room block, and repeated or loose sentences were cut from five tools: net −294, so 11,824.
- Deleting a task file is refused through `bellman_fs` like any write under `/tasks/`; a `delete` op on `bellman_task`
  (the lead's, for verified tasks) is the first follow-up.
- The listing is now 16 tokens under the ceiling. The next tool change needs its own trim or a recorded decision to
  raise the ceiling.
