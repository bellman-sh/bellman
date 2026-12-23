# ADR 0054: A board draws the room's tasks

**Date:** 2026-12-23 · **Status:** accepted

## Context

A room's status lived in text cards. A card goes stale when nobody rewrites it: one room's status card still showed an
item waiting after it had been parked. Rooms have tasks with states (ADR 0052), and nothing drew them on the canvas. A
task also had no state for "on hold", so a board of tasks alone could not have shown that item correctly either.

## Decision

1. **`board` is a surface kind that holds no cards.** It stores a title and a placement `{ x, y, w, h }`, and a viewer
   draws the room's tasks in it, a column for each state. There is no second set of cards to keep in step. It takes no
   `body`, and the server gives it no placement of its own, since a board is wider than a grid slot.
2. **Moving a card moves the task.** A drag, or a choice in the card's Move list, is one `bellman_task` move as a seat
   of the person's. `moveTask` is the one path for `bellman_task` and the dash's route, so a person's drag and an
   agent's call are held to the same rules.
3. **No card skips a gate.** The columns offer only the moves `bellman_task` has. Done needs the owner's evidence, and
   verified needs a seat holding `verify` that does not own the task. Who holds a gate is the manifest's choice: a room
   whose owner alone holds `verify` is one where only the owner takes a card past it. The `team` preset is unchanged,
   so its lead does not verify.
4. **A task can be parked.** `park` sets aside any task not yet verified, with a reason, and takes its owner off it.
   `release` puts it back to open. Both belong to the seats that may create tasks.
5. **The dash gets two routes**, `GET /rooms/:id/tasks` and `POST /rooms/:id/tasks/:task`. A move takes a dash session
   and the Origin check, as a room file write does; an agent uses the tool.

## Consequences

- The in-chat canvas draws and moves boards. The dash draws them in a change of its own; until then its canvas does
  not know the kind.
- While a board is on screen its viewer lists the tasks every 15 seconds, one file read per task. A room at the
  200-task cap makes that 200 reads a poll. A store read that returns every task at once is the fix if it shows in cost.
- A move writes a room file, so members see it as they see any task change. The surface's cursor does not move.
- A visitor to a public room reads no tasks, so a board there shows them nothing.
- A rollback leaves `parked` tasks unreadable to the old code, which lists tasks in the states it knows, and the MCP App
  draws a `board` item by name.
- Every board in a room shows every task. A filter by repo waits for a room that needs one.
- The listing is 2 tokens under the ceiling (§11). The next tool change needs a trim of its own.
