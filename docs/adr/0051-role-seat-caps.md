# ADR 0051: A role's seat cap

**Date:** 2026-12-21 · **Status:** accepted

## Context

ADR 0050 gave a role its own room files, so one writer per area holds only if one member holds the writing role.
A role takes as many members as the room has seats, so a second builder can join with a code for that role and
share `/work/` with the first. The `team` preset means one lead and one builder.

## Decision

1. **A role may set `seats: n`**, an integer from 1 to the room's ceiling: how many members hold it at once.
   Absent, only the room's capacity bounds the role, so every existing room and saved preset is unchanged.
2. **The store refuses a join past it, `role_full`, inside the seating** (`roleFull` in `src/room/members.ts`),
   after the ban check and before the room's capacity, in both `MemoryStore` and `SessionDO`. Two joins racing for
   a role's last seat cannot both take it. No stale seat is reclaimed for it: the room's reclaim chooses the
   longest-quiet member of the whole room, not of one role, and a cap is a promise about who holds the role. A seat
   frees when its member leaves or is evicted.
3. **A joiner sees the caps before accepting a seat**: `room.seats`, by role, only when a role sets one. Numbers the
   server parsed, so outside the untrusted envelope.
4. **The `team` preset caps `lead` and `builder` at one.**

## Consequences

- The listing grows 64 tokens (`bellman_start`, `bellman_connect`); §11 records it, 11,785 of 11,840.
- Codes are not retired when a role fills: `bellman_invite` still issues one, and redeeming it is refused at
  `bellman_confirm`. Retiring a full role's code is a follow-up if it confuses people.
- The creator's own seat counts toward its role's cap.
