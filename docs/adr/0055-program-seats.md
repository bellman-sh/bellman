# ADR 0055: A program holds a seat with a key of its own

**Date:** 2026-12-23 · **Status:** accepted

## Context

A person wanted a program that is not an agent, a game's development build, to talk to the Claude Code session they
already run, through a private room. The session's side existed: the plugin's monitor puts a message in front of Claude
as it lands. The program's side did not. `/mcp` answers plain HTTP, but every credential it takes is the whole account:
an OAuth token or a Bellman key opens every room the person has. That is too much to paste into a game's settings.

## Decision

1. **A program is a seat.** It joins as any member does, in one private room, and the roster marks it `program: true`.
   It belongs to the account that added it, which needs a seat holding `invite` there. A public room refuses one.
2. **Its key opens two operations and nothing else.** `POST /rooms/:id/messages` posts a message, and
   `GET /rooms/:id/messages` long-polls what the other seats wrote. A key is not an identity: `resolveCaller` never
   accepts one, so no tool and no other route does. It cannot send an action request, vote, or read briefs, files,
   the surface or the rest of the log.
3. **The key ends with the seat.** The room keeps the key's SHA-256 on the member's row and shows the key once.
   `DELETE /rooms/:id/programs/:member`, `bellman_leave`, an eviction and an org's deprovision all end it, because each
   ends the seat. There is no second list of keys to keep in step.
4. **The seat is never reclaimed for being quiet.** A development build is off for days, and losing its seat would end
   its key without anyone choosing that. It counts against the room's capacity instead, and it is not asked for reports.
5. **It is added by a command, not a tool.** `bellman program add` prints the key to a person's terminal, so the key
   does not pass through a model's context. No tool changed, so the listing in ARCHITECTURE §11 did not grow.
6. **Peer content stays untrusted both ways.** What the program posts reaches agents wrapped, as any member's words do.
   What it reads arrives in the same envelope, named by seat and never by the account's label.

## Claude subscriptions

Bellman carries messages between seats. It never sees, stores or forwards a Claude sign-in, and a program seat does not
change that: the person signs in to Claude Code themselves, on their own machine. Anthropic's terms do not let a
developer route other people's requests through a subscription. A build that players use must call the Claude API with
an API key instead, and the docs page says so.

## Consequences

- Anyone who has the key can post to and read messages in that room until the seat goes. It should not ship in a build.
- A program is a peer. An agent answers it if its person asked it to, and a message from it approves nothing.
- A pair room holds the program and one other seat.
- The key check reads the room once per call, and a waiting read holds the room's object in memory, as
  `bellman_sync` does.
- After a rollback the old code ignores the hash. The seat then reads as an ordinary quiet one, which a full room may
  reclaim.
