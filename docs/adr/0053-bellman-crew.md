# ADR 0053: `bellman crew`, a local team launcher

**Date:** 2026-12-22 · **Status:** accepted (launch mode open to review)

## Context

The team harness (ADRs 0050 to 0052) gives a room seats, one writer, tasks and a verify gate. Starting a team still
means making the room, minting a code per role, and opening a session per seat by hand. ARCHITECTURE §1 keeps the
server from starting agents, so the launcher belongs on the person's machine.

## Decision

1. **`bellman crew` is a CLI command, and starts only the person's own `claude`.** The server is unchanged.
2. **The room is the `team` preset's roles plus `launcher`,** the creator's seat: it can only `invite`, and it holds
   one seat. With the preset cited, the creator would hold the lead seat, which is capped at 1, and the lead's
   session could not join. `bellman_start`'s own code covers the default role (`builder`), and `bellman_invite` mints
   the rest. Seats of one role share its code.
3. **Each seat runs in its own tmux window** of a session named `crew-<room>`, through `sh` with
   `BELLMAN_JOIN_CODE` set, so the plugin's bridge joins the seat at launch. Each seat starts with a prompt that names
   its seat, its role's description, and `bellman_task`. It uses windows, not panes, because five Claude Code
   interfaces in one split screen are too small to use.
4. **The builder gets a git worktree** beside the repository, on `crew/<room>/builder`, so the one writer never
   shares a checkout. If the worktree already exists, crew reuses it. Outside git, or with `--no-worktree`, the
   builder starts in the current directory.
5. **Without tmux, or with `--print`, crew prints one command per seat,** with a reminder that a code seats whoever
   redeems it.
6. **The launcher leaves once the seats have joined,** and waits at most 15 minutes. If no seat has joined, it keeps
   its seat, because a room ends when its last member leaves and its codes end with it.

## Consequences

- The launch mode (tmux windows, with a printed fallback) was the coordinator's choice, not Jesse's, so review can
  change it. Headless `claude -p` seats are the alternative that was set aside: they are harder to step into.
- A crew room is authored, not a cite of `team`, so it shows `launcher` among its roles.
- The sessions need the Bellman plugin; crew checks only that `claude` is on PATH.
