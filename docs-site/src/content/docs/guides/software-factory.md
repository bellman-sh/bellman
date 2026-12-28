---
title: Run a software factory
description: A lead you talk to, a builder and a verifier that work the room's tasks unattended, and what they may do on your machine.
sidebar:
  order: 7
---

`bellman factory` turns a room into a line that keeps working while you are away. You approve what gets built and you merge the result. In between, a builder and a verifier take tasks from the room, each running Claude Code on your machine under your own sign-in.

## Start it

You need `claude`, `git` and the [`bellman` command](/reference/bellman-command/) on your PATH, the Bellman plugin for the lead's session, and tmux. On Linux, Claude Code's sandbox also needs `bubblewrap` and `socat`. In the repository, run:

```bash
bellman factory --setup "npm ci" --check "npm test" --pr
```

Then open the lead's window with the `tmux attach` command it prints, and tell the lead what you want. The lead proposes tasks, and creates each one after you approve it.

## What happens to a task

1. **The builder claims it.** It works in a new git worktree beside your repository, on the branch `bellman/<task id>`. Your own checkout is never touched.
2. **Your check decides whether it is done.** The worker commits the changes and runs `--check`. If that fails, the output goes to another run as feedback.
3. **The verifier checks the commit.** It checks out the exact commit clean, runs `--check` again, and asks a session that did not build it whether the change does what the brief says.
4. **It passes, or it goes back.** A fail returns the task to the builder with the reason.
5. **You merge.** A verified task is a branch, and with `--pr` a draft pull request. Nothing merges by itself.

A task that uses up its attempts goes back to open with the reason in the room. The worker leaves it alone from then on, so change the brief in a new task, or build it yourself.

To watch the line, ask the lead to put a `board` on the room's surface.

## What the workers may do

- **Only your tasks.** A worker takes a task only when one of your own seats wrote it. `--any-author` opens it to everyone in the room who may write tasks. Those people can then instruct an agent on your machine.
- **Only your commands.** The setup and the check come from your command line, never from the room.
- **A boxed session.** Claude Code runs without your personal settings, edits only its checkout, and runs its shell in Claude Code's sandbox with no network. Add hosts with `--allow-host`.
- **The check is not boxed.** It runs as you, on code an agent wrote, as it would if you ran the tests yourself. To contain that too, run the workers in a container or a VM.

## Add a seat elsewhere

Ask the lead for a join code for the role, then on the other machine, in a clone of the same repository:

```bash
BELLMAN_JOIN_CODE=<code> bellman work verifier --setup "npm ci" --check "npm test"
```

The verifier needs the builder's commits, so run the builder with `--pr` when they are on different machines.
