# ADR 0056: A software factory on a room, worked from the person's machines

**Date:** 2026-12-28 · **Status:** accepted

## Context

The team harness gives a room roles, tasks with a verify gate, a board and a launcher (ADRs 0050 to 0054). Every seat
is still a session someone watches, so work stops when nobody is there. A software factory needs the queue worked
unattended, and needs each step decided by evidence, because nobody reads every diff on the way through.

Jesse chose where the agents run (2026-12-28): on the person's own machines and cloud sessions, under their own Claude
sign-in. The server still starts no agents (ARCHITECTURE §1).

## Decision

1. **`bellman work <builder|verifier> --check <command>` holds one unattended seat.** It takes the room's tasks one at a
   time and runs a headless `claude -p` for each. The room needs no new store or tool: a task, its claim and its verdict
   are ADR 0052's.
2. **The worker decides, never the agent.** The builder's worker commits what the session left, runs the check, and only
   on exit 0 reports `done`, with the commit, base and branch as evidence. The verifier's worker checks that commit out
   clean, runs the check again, and only then asks a fresh session for a verdict on the brief. A failed check there is a
   fail with no session run.
3. **A room cannot make a machine run a command.** `--check` and `--setup` come from the command line alone. A task is
   worked only when a seat of the same account wrote it, and a commit is verified only when such a seat built it.
   `--any-author` lifts both. A task therefore keeps `created_by`, the seat that wrote its brief, which the server
   writes. **This is where unattended work departs from "action requests are approved by the receiving human":** the
   approval is the person starting a worker on tasks from their own seats, and `--any-author` extends it to everyone in
   the room who may write a task.
4. **The session is boxed.** `--restricted` drops the person's own settings, hooks and plugins; `dontAsk` refuses what is
   not granted; file edits are held to the checkout; the shell runs only in Claude Code's sandbox, which fails closed,
   cannot write the repository's git directory, and reaches no host but those in `--allow-host`. Bellman's, GitHub's and
   npm's tokens are left out of the environment of the session, the setup and the check. `--no-sandbox` is for a
   container or VM the person can lose.
5. **Each task gets a worktree and a branch, `bellman/<task id>`,** beside the repository. Git runs with the
   repository's hooks off. The person's own checkout is never touched.
6. **Failure is bounded.** A task has `--attempts` runs, counted across reworks and restarts; then it goes back to open
   with the reason in the room, and that worker leaves it alone. Each run has a dollar cap and a time limit. When Claude
   Code itself cannot run (sign-in, rate limit, no sandbox), the worker stops, so one outage does not spend the queue.
7. **A result is told until the room answers.** *Added 2026-12-31.* The worker keeps the move a run ended on beside its
   seat, and tells it again after a dropped connection or a restart, so neither costs a second run. The move names the
   revision the run was on, so a verdict lands only on the commit it judged. `tla/factory` models this.
8. **People hold both ends.** In `bellman factory`, the lead is an interactive session told to create a task only once
   its human approves it. Nothing merges: `--pr` pushes a branch and opens a *draft* pull request.
9. **`bellman factory --check <command>` starts it:** crew's room and launcher (ADR 0053), with an interactive lead, and
   a builder and a verifier that are workers.

## Consequences

- **The check runs outside the sandbox,** as the person, on agent-written code, as it would if they ran the tests
  themselves. Someone who does not accept that runs the worker in a container or VM.
- A worker's seat is saved in the git directory (`bellman/work-<role>.json`), so it takes up its seat and any task it
  held after a restart. A worker that never comes back leaves its task claimed until the lead parks and releases it.
  Claims that expire are the next step.
- One builder at a time: the `team` preset caps the seat at 1. More builders means a room whose preset allows them.
- A worker needs a server that writes `created_by`. Against an older one it works no task and says why.
- The verifier needs the builder's commit: the same repository on one machine, or `--pr` and a shared `origin`.
- The tool listing does not change: `created_by` is inside a task, which the description does not enumerate.
