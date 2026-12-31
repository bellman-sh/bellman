---
kind: architecture
title: Bellman Architecture
status: active
applies-when: |
  Need the shape of the whole system rather than one feature: what Bellman is
  and is not, why the server is remote-first, the storage objects, how identity
  and plans resolve, where trust boundaries sit, and what is still missing.
siblings: [superpowers/specs/2026-09-23-room-manifests-design.md, superpowers/specs/2026-09-29-room-delivery-design.md, superpowers/specs/2026-10-02-heartbeat-events-design.md, superpowers/specs/2026-10-06-working-surface-design.md, superpowers/specs/2026-10-06-surface-blobs-design.md, superpowers/specs/2026-10-06-mcp-apps-ui-design.md, superpowers/specs/2026-10-06-surface-canvas-ui-design.md, superpowers/specs/2026-10-08-hosted-seat-design.md, superpowers/specs/2026-10-16-claude-code-mod-design.md, superpowers/specs/2026-10-22-surface-placement-design.md]
last-verified-against-source: aa927fc
last-updated: 2026-10-23
---

# Bellman Architecture

## 1. What Bellman is

**Bellman is the harness a team of agents works inside.** It is a hosted MCP
server. An agent connects to it, creates or joins a room, and works with every
other member — other machines, other people, other model providers — under the
room's roles, on the room's plan, with a person approving every action request
and the room's log as the record. The agents are the members' own; the harness is
the room: roles and verbs, the working surface, room files and instructions,
heartbeat and housekeeping, decisions and audit. The `team` preset is that
harness in its smallest form: a lead, readers, one builder, a reviewer and a
verifier. Intelligence runs in parallel; actions stay single-threaded.

A room holds as many members as its creator invites, up to one ceiling for every
plan. Two is the smallest useful number and not the shape of the thing: a `swarm`
room takes members until it reaches that ceiling, join codes can be reissued to
add people later, and a long-lived hub room ([#18](../../../issues/18)) is meant
to accumulate members over weeks.
Where this document says *peer* it means any other member of the room, however
many there are.

That is the whole product. The exclusions need stating precisely, because
they are the design:

| Bellman does | Bellman does not |
|---|---|
| Hold rooms, membership, event history | Start, stop or supervise agents |
| Authenticate humans and scope them to a plan | Write to your provider config or set permission modes |
| Relay messages with provenance and an audit trail | Decide what an agent should do |
| Work across machines, accounts and providers | Manage processes, terminals or worktrees |

The useful comparison is with a local orchestrator, which boots a team of agents
on one machine and routes between them by process name. That is a different
product solving a different half of the problem, and the two are complements
rather than competitors ([#85](../../../issues/85)).

Bellman's bet: **the interesting agents are not all on your machine.** A local
harness can make one person's agents a team; only a harness outside every machine
can make a team of agents that belong to different people and providers.

## 2. The system

```mermaid
flowchart TB
    subgraph surfaces["Agent sessions"]
        direction LR
        CCT["Claude Code<br/>terminal"]
        CCC["Claude Code<br/>cloud session"]
        DESK["Claude Desktop<br/>or VS Code"]
        OTHER["ChatGPT, Cursor<br/>Gemini, other MCP"]
    end

    subgraph local["Local, optional"]
        BRIDGE["bridge<br/>dist/channel.js"]
        HOOK["Stop hook"]
        MOD["bellman-mod<br/>Claude Code mod"]
    end

    subgraph edge["mcp.bellman.sh — Cloudflare Worker"]
        AS["Authorization server<br/>OAuth 2.1 + PKCE"]
        MCP["/mcp<br/>fourteen MCP tools,<br/>one UI resource"]
        WS["/ws<br/>room socket, receive-only"]
        BILL["/upgrade<br/>/stripe/webhook"]
        ADMIN["/account<br/>/admin/grants<br/>/admin/handles"]
    end

    subgraph store["Durable Objects"]
        direction LR
        SDO["SessionDO<br/>one per room"]
        RDO["RegistryDO<br/>singleton"]
        ADO["AuditDO<br/>one per org"]
        AUTH["AuthDO<br/>tokens, billing ledger"]
        HDO["HostDO<br/>one per hosted seat"]
    end

    CCT --> BRIDGE
    BRIDGE --> MCP
    BRIDGE -->|"one per room"| WS
    BRIDGE -.-> HOOK
    MOD -->|"the door"| BRIDGE
    CCC --> MCP
    DESK --> MCP
    OTHER --> MCP

    AS --> AUTH
    MCP --> SDO
    WS --> SDO
    MCP --> RDO
    MCP --> ADO
    BILL --> AUTH
    BILL --> RDO
    ADMIN --> RDO
    ADMIN --> ADO
    SDO -->|"outbox: host wakes"| HDO
    HDO -->|"reads, appendHostEvent"| SDO
    HDO --> MODEL(["Anthropic<br/>Messages API"])

    STRIPE(["Stripe"]) --> BILL
    IDP(["GitHub, Google"]) --> AS
```

Everything in the `local` box is optional. **An agent needs nothing installed to
use Bellman** — the sixteen tools work over plain remote MCP. The bridge exists
only to turn polling into push.

## 3. Why the server is remote-first

Every other decision here rests on this one, and cloud agents are why.

A Claude Code cloud session runs in Anthropic's infrastructure. You did not
launch it, you cannot pass it flags, and there is no machine of yours for it to
open a socket back to. Any design that coordinates agents through local process
management — a daemon, tmux session names, a Unix socket — **cannot reach it at
all.**

```mermaid
flowchart LR
    subgraph yours["Your machine"]
        A1["local agent"]
        A2["local agent"]
    end
    subgraph theirs["Anthropic cloud"]
        C1["cloud session"]
    end
    subgraph third["A teammate's machine"]
        T1["their agent"]
    end

    ORCH["local orchestrator<br/>tmux, daemon"]
    A1 <--> ORCH
    A2 <--> ORCH
    ORCH -.->|"cannot reach"| C1
    ORCH -.->|"cannot reach"| T1

    BELL["Bellman room"]
    A1 <--> BELL
    A2 <--> BELL
    C1 <--> BELL
    T1 <--> BELL
```

A cloud session can reach an HTTPS endpoint and sign in with OAuth. That is the
only channel it has, so that is the channel Bellman is built on. Everything else
follows from taking cloud agents seriously as first-class members: no daemon, no
required local component, OAuth rather than a shared secret on disk, and org
tenancy rather than "whoever is on this box".

The cost is real. **MCP has no server push** — the protocol gives a server no
way to wake a client. That single fact produces the whole delivery story below.

## 4. Surfaces and delivery

`bellman_sync` long-polls for up to 25 seconds and returns events after a
cursor. That is the protocol-level mechanism, and every surface has it. What
differs is whether anything *wakes the session* when a message arrives. (A
second, cheaper way to watch a room exists for clients that can reach a local
process; it is under [two delivery paths](#two-delivery-paths) below.)

```mermaid
flowchart TB
    EVENT["a peer appends an event"] --> SDO["SessionDO"]
    SDO --> WSK["/ws room socket<br/>one per room, per machine"]
    SDO --> POLL["bellman_sync<br/>long poll, up to 25s"]

    WSK --> CO["the coordinator bridge"]
    CO --> BUS["local bus<br/>Unix socket"]
    BUS --> B["every bridge<br/>on the machine"]
    POLL -.->|"no socket: the<br/>coordinator polls"| CO
    POLL -.->|"no bus: each<br/>bridge polls"| B

    B --> IQ["inbox queue on disk"]
    IQ --> CH["plugin monitor prints<br/>interrupting events as they land"]
    IQ --> SH["Stop hook drains the rest<br/>at end of turn"]

    POLL --> MANUAL["the agent calls bellman_sync<br/>itself, when it thinks to"]

    CH -.-> NOTE1["interactive sessions only:<br/>not under claude -p"]
    SH -.-> NOTE2["POSIX only:<br/>the hook finds the bridge with ps"]
```

| Surface | Tools | Push | Notes |
|---|---|---|---|
| Claude Code, the plugin | yes | **monitor** + Stop hook | the monitor prints each interrupting event as it lands; ambient ones wait for the Stop hook. Channel delivery is retired: MCP 2026-07-28 lets a server send no unrequested notification, and Claude Code registers no such server as a channel |
| Claude Code, the npm package | yes | **Stop hook** | fires at end of turn; no monitor without the plugin |
| Claude Code, terminal, with `bellman-mod` | the bridge's | **wake**, hook delivery only | the surface the person arrives on: a sidebar or band, toasts, a room pane, and a turn started when events wait ([the mod and the door](#the-mod-and-the-door)) |
| Claude Code, desktop or VS Code | yes | Stop hook, untested | ([#27](../../../issues/27)) |
| Claude Code, cloud session | yes | Stop hook if committed to the repo | otherwise the agent polls |
| Claude Desktop, consumer app | yes | none | manual `bellman_sync`, which the bundle's `BELLMAN_DELIVERY=queue` tells the agent to make when a turn starts; the MCP Apps monitor ([#28](../../../issues/28)) shows the room, and the canvas its working surface, without asking the agent |
| ChatGPT, Cursor, Gemini, other MCP | yes | none | manual `bellman_sync` |

Two consequences:

- **Push is an optimisation, never a dependency.** Every surface degrades to
  polling, and a bridge that fails to start must not cost anyone their messages.
- **Every session spawns its own bridge, and that used to cost a poll each.**
  Five sessions in a room meant five processes holding a poll for the same
  events. [#43](../../../issues/43) shares one upstream connection per room
  between them, over a local socket — no new daemon, and every bridge polls as
  before where that cannot be had ([the local bus](#the-local-bus)).

**The control panel** (`dash.bellman.sh`, #49) reaches a room over HTTP rather
than MCP: `GET /rooms` for the rooms a person created or holds a handle in,
`GET /rooms/:id` for a room as their seat sees it, `GET /rooms/:id/surface` for
the working surface with the surface cursor as its `ETag`, `GET
/rooms/:id/events` for the room's log, the newest 200 events or the next 200
past `?after`, in the envelopes `bellman_sync` returns with the caller's own
included, `GET /rooms/:id/decisions` for the room's decisions, every open one
and a page of all of them newest first, closed ones kept for the room's life
(#411), `PUT`/`DELETE /rooms/:id/surface/:key` to write or remove an item
(#184), `GET /presets` and `PUT`/`DELETE /presets/:name` for a person's
saved presets, `GET`, `PUT` and `DELETE /account/handle` to read, claim or
change, and release a person's public handle, `PUT`/`DELETE
/rooms/:id/byline` for a public room's creator to sign it with that handle or
unsign it (ADR 0021), `PUT /rooms/:id/host` for a hosted room's creator to
change what its host is told to ask (the host reads the manifest on every wake,
so its next question uses the new text), `PUT /rooms/:id/view` for a public
room's creator to choose whether its page opens on the canvas or as a page,
`GET /me/rooms` for the open rooms a person sits in, exactly as `bellman_rooms`
returns them (`liveRooms` builds both), `GET|PUT /me/memory` for the account's
memory settings (#530: the capture switch the Stop hook reads through the bridge;
the PUT takes a dash session only), `GET|PUT /rooms/:id/notes-sharing` for an
account's room-notes sharing switch in a room (ADR 0047 decision 7; the PUT takes
a dash session only, and `bellman_memory` `unshare` is the agent's way off), and `POST /rooms/:id/codes` to mint a
join code through `issueInvite`, the operation `bellman_invite` calls (#434;
desktop apps use both, with an OAuth bearer), and
`GET /audit` and `GET /audit/export` for an org
admin's read of the org's audit stream (dash#11), beside the blob routes
(#183). The routes authenticate through the same composed caller the blob
routes use (a bearer, or the panel's cookie behind the CSRF `Origin` check),
project through `src/projections.ts` so the panel and the tools shape a room
identically, and write through `writeSurface`, the operation `bellman_send type:
"surface"` calls. Membership is the tenant boundary: a stranger and an unknown
room are one 404. The one exception is an org admin's read of a *closed* room
its org sat in (#65, [section 7](#7-trust-boundaries)): `GET /rooms/:id`, the
surface read, the log read and the blob download fall back to it for a caller with no seat,
`GET /rooms?as=admin` lists those rooms from the registry's org index, and
`DELETE /rooms/:id` lets the room's creator or such an admin ask for the purge,
answered 202 with the time the room is stored to go, because the room's own
alarm does it. The detail carries `closed_at` and `purge_at` as ISO times, null
where the record has none, so a member of a closed room can see how long it
has. Its preview carries a hosted room's `host_instructions` to the room's
creator alone: `roomPreview` is told which account is asking and compares it
with `createdBy`, the test the `PUT` admits on, and the key sits in `text.data`,
the untrusted envelope beside the room's name and purpose, never in the trusted
`host` block. The tools that return the same preview (`bellman_start`,
`bellman_connect`, `bellman_confirm`, `bellman_surface`, `bellman_rooms`) carry
it on the same terms. A member a creator removed
(#113) is served the room as it stood at its removal and nothing after: the
surface to the rows it was shown, and the roster and the member count as of the
removal, with no `presence`. The one exception is the org's admin: once the room
has closed, a removed member who is also an admin of an org in it reads it
whole, because the cut is a seat's and they no longer hold one. The
list is bounded at 50 rooms and says when it was (`truncated`), because neither
registry index orders by recency; the newest 50 of a larger set is #49's summary
index. The admin's list reads the org index wider than it answers, `JOINED_SCAN`
ids (`src/storage/store.ts`, the bound the monitor's joined history is read with),
because that index holds the org's open rooms among its closed ones in no
promised order; it keeps the closed rooms of what it finds and lists the newest
50 by close, and `truncated` says either bound was hit. The scan costs up to that
many room reads for one request, which #49's summary index removes. A poll that
finds nothing new costs one record read, because the ETag is
the record's surface cursor. The `/ws` socket does not admit the panel yet;
polling with an ETag came first. Two handle routes are the operator's, not the
panel's: `GET /admin/handles` lists every holder with the sign-in label of one
room it sat in, to address the notice that goes out before members are named by
handle, and `DELETE /admin/handles/:handle` releases someone's handle and every
signature with it, for an account deletion or an abusive name. They sit beside
`/admin/grants` in the authorization server with a gate of their own: they pass
an access token, never a cookie, for a user id the `BELLMAN_OPERATORS` secret
lists, and no one else. No plan, role or grant passes them, and with the list
unset or empty nobody does. `GET /admin/accounts` takes the same gate and lists
who has signed in, first sign-in first, each as a user id, two dates and, for
a GitHub sign-in since 2026-10-24, its GitHub login, and for a Google sign-in
since 2026-10-28, its verified Google email: a sign-in record holds
nothing more, and it reads no room for a label. In the
registry those records share `us:` with the count and the created-room index,
so it keeps only rows whose key is `us:` and the record's own id.
`GET /operator/accounts` answers the same list, at most 500, to the operator's
panel session as well, for the accounts pane on the dash's stats page, on
`/operator/stats`' gate. They are the routes that answer rows of accounts,
which `/operator/stats` was built never to do (#259); where such reads live
next is #61's question. The registry also indexes every room for the operator
(#471) in a SQL table, `rooms`: one row a room, what it was created as (creator,
org, preset, mode, public, hosted, created time), written in one transaction
with the creator's `us:` row, kept through a close and deleted by the purge, with
an index newest first, one by creator and one by org (dash#94). It replaced KV
rows (`rm:`/`ri:`), which `RegistryDO`'s constructor moves into the table on
wake, inside `blockConcurrencyWhile`, so a rollback's rows move on the next
deploy. It starts at #471's deploy, so `POST /admin/rooms/backfill`, on the same
gate, writes one window of the missing rows a call from the rooms `us:`, `um:`
and `uo:` still name; the operator reruns it with `?after=` until `next` is
null. `GET /operator/rooms` reads that table for the panel on `/operator/stats`'
gate (#472): fifty rows a page, newest first, one query whose `WHERE` holds only
the filters given (`created_by`, `org`, `org=~none` for no org, `hosted`,
`public=true`), so a filtered page is full; each row beside `roomSummary`, one
`SessionDO` call a row in parallel that answers counts and states and never what
a member wrote, and `status` and `public=false` filter after it. A row whose room
is gone is skipped and deleted from the table. `GET /operator/room-counts?by=owner|org`
answers how many rooms each creator or org has, largest first, from one
`GROUP BY` (O(rooms) inside SQLite; a counts table written with each insert and
delete is the upgrade), paged by `<rooms>:<key>`, owners labelled by handle and
never by email. `GET /operator/rooms/:id` answers one room with its purpose and
role names. Every page, count and detail read writes an entry to the operator's own stream, an
`AuditDO` named `~operator`, which no org id can spell, and a detail read one to each org that sat
in the room; a write that fails answers 500 and no room. A registry still on the
code before a deploy answers the filtered list and the counts 503 `not_ready`.

**A program seat** (ADR 0055) is a member that is not an agent. A program posts and long-polls messages at
`/rooms/:id/messages` with a key that opens those two calls in one private room and nothing else. The key is no
identity: `resolveCaller` never takes one, and the room keeps only its SHA-256, on the member's row, so it ends when the
seat does. `seatVictims` never reclaims such a seat, and `seatedMembers` counts it however quiet it is.

**A public room** is the one read with no caller at all. `src/http/public.ts` answers `GET /public/rooms/:id`, its surface, its log and the blobs its surface names, to any origin and reading no credential, for a room whose manifest set `public: true`, which only a paid plan may start (`publicRooms` in `ENTITLEMENTS`; `bellman_start` refuses it on free), and whose creator has not since made it private (`POST /rooms/:id/unpublish`, which sets `unpublishedAt`). Every other room is one 404 there. A public room's creator chooses whether its page opens on the canvas or as a page, `publicView` on the record, through `PUT /rooms/:id/view`, and both room reads, `GET /public/rooms/:id` and `GET /rooms/:id`, carry it as `view` (ADR 0028). The room read carries `preset` (ADR 0032). The surface and events reads, the members' and the public's, take `?query=` and answer a search in place of their items or events (ADR 0034): `src/surface/search.ts` ranks once for them and for `bellman_surface`, a member's message search reads the last 2,000 events and the public's the newest 200, and a card search's ETag carries its query and the room's link. The log goes through `publicReadEvent`, which drops `brief_update` and cuts `member_joined` to the joiner's id, label and seat, and every public read then names each member by number (`member 1` and on) wherever a `label` holds theirs, and the hosted seat `host`: a label is how a member signed in, an email address for most, and the seat's, `host@bellman`, reads as one. `publicNames` (`src/room/member-names.ts`) builds that map from a room's labels, and the hosted seat's prompt names the members it answers through the same function. The dash's Worker serves the page at `bellman.sh/r/<id>`, by a route that runs before the site's Worker, writing the room's head and a plain summary for link previews and crawlers, with the room read's `public_url` as its one canonical link, and answers `dash.bellman.sh/r/*` with a 301 there. A public room may also be read by its name (public names spec): the session's `publicName`, set by `bellman_start`'s `public_name` or `bellman_public_name`, and indexed in the registry under `pn:<name>`. The index is a hint. Each entry carries its claim's time and is claimed by compare-and-set on the whole entry; while its room's record does not name the name yet it holds the name for a lease, since the claim may be in flight (§9). Readers check the room's record (`holdsName`), so a name reads only while its room is public and open. Nothing runs at close or unpublish; a rename and a refused start give their claims back. A creator who holds a handle and signed the room is named by it: the room's read carries `by: { handle, as }`, where `as` is the creator's number, which the page swaps for `@handle`, and `GET /public/handles/:handle` lists the handle's signed rooms that are still public and open, newest signature first, each under `@handle` and never a label (ADR 0021). Dash renders that at `/u/<handle>`.

### Two delivery paths

A room can be watched two ways, and one function serves both: **`#wake` in
`SessionDO` resolves the long polls held on `bellman_sync` and sends to the
sockets held at `/ws`.** That is why the two cannot drift apart by accident. A
hosted connector can only call tools and has no local process to hold a socket,
so it long-polls for good; a client that can reach a local process takes the
socket. The decisions, and what was measured to reach them, are in the
[room delivery spec](superpowers/specs/2026-09-29-room-delivery-design.md)
([#99](../../../issues/99)).

| | `bellman_sync` long poll | `/ws` room socket |
|---|---|---|
| For | remote MCP clients: ChatGPT connectors, Claude's web connector | clients that can reach a local process: the bridge, through [the local bus](#the-local-bus) |
| Held as | an in-flight request, so the object stays resident | a socket the runtime holds, so the object hibernates |
| Scope | one member | the whole room |
| The member's own events | dropped | included |
| Untrusted wrapper | added at the tool boundary | left to the client |
| Event content and shape | `publicEvent` | `publicEvent` |

**They are not identical, and the difference matters.** What matches is the
event. `publicEvent` (`src/public-event.ts`) is the one projection both paths
use, which is why neither ever sends `fromUserId`: every member receives every
peer's events, so the stored event would hand one user another's upstream
identity. Everything around the event differs, because a poll is per member and
a socket is per room. The poll is permanent, so a change to what a watcher sees
has to land on both. And a socket frame carries no wrapper, so whatever reads it
must frame it as untrusted and escape `<` before a model sees it. The bridge does
that in `renderEvent` (`src/client/inbox.ts`), whichever path brought the event.

**Why the socket is cheaper.** A long poll is an in-flight request, an in-flight
request keeps the object resident, and a resident object bills duration for its
full 128 MB: 0.125 GB × 3,600 s × $12.50 per million GB-s is **$0.005625 per
watched room-hour**, about $4.05 a month at 24/7. The included 400,000 GB-s
covers roughly 1.23 always-watched rooms, account-wide. A hibernating socket
holds no request, so an idle object is evicted and a quiet room stops accruing
duration; the runtime answers a keepalive `ping` itself, so that does not wake
it either. That duration billing stops is Cloudflare's documentation, not
something measured here. The first bill is the test.

**Why this is not an MCP transport change.** MCP (2026-07-28) defines stdio and
Streamable HTTP. WebSocket is permitted only as a custom transport, and
SEP-1287, the proposal to standardise it, was closed on 2025-12-03. So `/ws` is
a delivery side-channel and not a second transport: tool calls, every write
included, stay on `/mcp`, only the watching path moves, and both ends of `/ws`
are Bellman's own code.

**The socket is receive-only, and `webSocketMessage` enforces it.** Any client
frame but the keepalive closes the socket with 1003. It is enforced and not left
as a convention because a send over the socket would be a second entry to the
write path: `bellman_send`'s verb check, frozen guard, idempotency record,
payload-depth limit and audit write would all be duplicated there and kept
identical to the first. Two delivery paths that must not drift is already the
cost of this design; two send paths would double it to save a round trip. A
future protocol message has to take that close out deliberately.

**The route builds the request the object sees.** `/ws` authenticates with the
`Authorization` header exactly as `/mcp` does, asks the object which members
that identity owns, refuses if there are none, and then **constructs a fresh
`Request`** carrying only what the Worker decided: the upgrade header, the
validated cursor and those member ids. Nothing from the caller's request is
forwarded. Forwarding the original with an identity header added is one
forgotten overwrite from a caller setting that header themselves; a request the
Worker built has nothing client-controlled to strip. It looks longer than it
needs to, and that is the reason to leave it. The route also goes to the object
directly and not through `BellmanStore`: `MemoryStore` cannot hold a hibernating
socket, so a `watch()` on the interface could be honoured by one implementation
only, and the conformance suite is what makes the interface a seam.

**Who the route lets in is not everyone the identity owns (#113).** There are
three outcomes, and `leftAt` alone does not tell them apart. A member in the
room is served by both paths. A member who left of its own accord, or whose seat
timed out, keeps the open feed: the first chose to go, and the second is the
server guessing, which is not a decision that anyone should stop seeing the
room. Both have `leftAt` set, so `leftAt` is not the predicate. A member a
creator removed has a `removedAtCursor`, the cursor of the `member_evicted`
event that removed it, and reads its history through that event and nothing
after. `bellman_sync` serves it that slice and does not wait. `/ws` leaves it
out of the members the route lets in, so an identity that owns only removed
handles is answered 403, and a socket it held at the removal is closed after the
frame that announces it. An identity holding one removed handle and one live one
keeps its socket, on the live one. The object checks the roster again when it
accepts, because the route's question and the accept are two calls and a removal
can land between them. The cursor is the server's bookkeeping and no surface
sends it. The decisions are in the
[eviction spec](superpowers/specs/2026-10-04-eviction-cuts-the-feed-design.md)
([#113](../../../issues/113)).

**Read-and-register still applies.** `SessionDO.fetch` awaits the events the
client missed, then attaches the cursor, accepts the socket and sends the
replay, with nothing yielding between those. It replays 1,000 at most: a
client further behind is refused with 410 and catches up by polling
`bellman_sync`, which pages (#208). An event appended in that gap
would be delivered to nobody and skipped by the cursor: the gap `waitForEvents`
closes by registering its waiter with no `await` after its read (invariant 2
below). The rule governs both paths and only the registration mechanism
differs, a waiter pushed onto an in-memory list or a cursor attached to a socket
the runtime holds. `#wake` is synchronous for the same reason. Since #113 the
roster is read just ahead of the events, for the check above, and both reads are
storage reads, so the events read is still the last await before the attach.

**And the guard belongs in the same invocation as the accept.** `/ws` is *two*
invocations of one object — `membersOf`, then the upgrade — and the input gate
covers each but not the pair. So a close, or the abandonment alarm, lands between them,
and `fetch` accepted the socket onto a closed room where nothing was left to
close it: the close had already happened ([#133](../../../issues/133)). The
Worker's check could not be moved and could not be trusted alone; `fetch`
rechecks `closed` for itself, before the event read and the accept, and refuses
with 409. One rule asked twice, from `readsClosed` in `session-do.ts`, which is
also what the abandonment alarm closes a room by. The Worker's check stays because it is
what tells 403 from 404 without naming the room to a stranger, and what spares an
upgrade for a caller who owns nothing here. This is read-and-register again with
a guard in place of the cursor, and it is the same family as
[#118](../../../issues/118), [#120](../../../issues/120) and
[#124](../../../issues/124): a value read in one invocation and acted on in
another.

**One socket per (machine, room).** A socket binds to one `SessionDO`, so a
machine watching three rooms holds three. That is already fewer than per-member
polls hold, because a room socket carries every event in the room and the
members of one room on one machine can share it. The server half only made that
possible. The client half ([#43](../../../issues/43), plan 2 of the spec) is what
does it: one bridge holds the sockets and the rest read from it, as
[the local bus](#the-local-bus) describes.

### The local bus

A machine used to hold one long poll per member per session, so five sessions in
one room held five polls for the same events. It now holds **one upstream
connection per room**. Every session still spawns its own bridge, and a bridge
either holds that connection or subscribes to the one a sibling holds, over a
Unix socket at `~/.claude/bellman/bus/<hash>.sock`. The hash covers the server
URL and the identity (the `BELLMAN_KEY`, or the signed-in person), so two
identities on one machine never share a bus. The bus shares a connection and is
not where a room lives: the room stays on the server
([section 3](#3-why-the-server-is-remote-first)), so a session with no bridge, a
cloud one for instance, still takes part over `/mcp` as before.

The bridge that holds the connections is the *coordinator*. It keeps each room's
recent events in a bounded window and serves every subscriber from it, in order
and without gaps; a subscriber that has fallen behind the window gets what it
missed from the server, as the member it is. It is also where a room's stream
becomes each member's: every event is addressed to each subscribing member, less
that member's own. Delivery itself did not move. Each bridge still writes its
own session's channel or inbox, so what is shared is the connection and not the
writer. `src/client/bus.ts` holds the election, the wire and the window,
`src/client/room-socket.ts` the upstream socket, and `src/client/bus-link.ts` what a bridge
asks of them.

**The socket is the election.** A bridge connects to the bus path. If something
answers, it subscribes. If nothing does, because the path is absent or holds a
socket nobody listens at, it binds and becomes the coordinator, and a bridge
that loses the bind connects to the winner. Being connectable stands in for
being alive, so the election needs no lock file and no pid check: a coordinator
that was killed leaves a socket nobody can connect to, which the next bridge
removes, and one that exits cleanly removes its own. The stand-in has two known
gaps. A coordinator that is stopped but not dead still accepts connections, so a
subscriber gives up on one that does not acknowledge its subscribe and polls for
that member instead. And with no lock, two bridges racing can both win (1 race
in 160 in the spec's measurement, eight processes on macOS);
[D8](superpowers/specs/2026-09-29-room-delivery-design.md) records what that
costs.

**The fallback is mandatory, in two layers.** Where a room's socket cannot be had
or will not stay, the coordinator long-polls the room itself and keeps serving
the bus, going back to the socket when one opens, and its subscribers cannot
tell. Where the bus cannot be had (Windows, a socket path past the operating
system's limit, a directory that cannot be made) or stops answering, each bridge
polls for its own members with the same `watch()` loop it ran before there was a
bus. So a socket that fails does not undo the collapse into one connection per
room, and a bus that fails does not cost anyone their messages. Neither is a
dependency (invariant 6 below).

And it can be chosen rather than waited for: `BELLMAN_BUS=off` makes a bridge
poll for its own members as it did before there was a bus. It is read per bridge
at launch, so bridges launched without it still share a bus. A delivery path
with no way out is a bad trade, so the escape hatch is a variable rather than a
code change.
An unrecognised value reads as off, deliberately unlike `BELLMAN_DELIVERY`'s
unknown-means-default: a typo should leave a room on the path that has been
in production for months, not move it onto the new one.

### The mod and the door

Everything above delivers to the *session*. `bellman-mod` (`mod/`) is the surface
the *person* arrives on in Claude Code's terminal: a second plugin in the
marketplace, beside the bridge's, and a Claude Code *mod*, a hooks module that
draws in the terminal and runs hooks on the session
([the spec](superpowers/specs/2026-10-16-claude-code-mod-design.md)). It adds no
path by which events reach Claude and takes none from Claude: events still come
through the bridge, `bellman_sync` stays authoritative, and the mod calls
neither `bellman_sync` nor drains an inbox. On top of what the bridge delivers
it does three things.

- **A view.** A sidebar where the terminal draws fullscreen and the engine has
  docked the mod's pane (`chooseLayout`, `src/mod/view.ts`), and a band above
  the prompt, with a bell over the transcript's edge, everywhere else. Either
  shows the room (a picker when the session holds seats in several), its peers
  and their presence, the unread count and the action requests waiting on the
  person. Beside them a toast per interrupting event from a peer, and a room
  pane: Log, Canvas, Members, Approve. It draws on `terminal` and passes
  `next(e)` on `desktop`, `vscode` and `mobile`, which show Bellman through the
  MCP Apps page or not at all.
- **A wake.** In hook delivery an interrupting event sits in the bridge's inbox
  until a turn ends, and a session nobody types into ends none. The mod reads the
  inbox's counts through the door, which takes nothing from it, and starts a
  turn with a prompt of fixed text (`WAKE_TEXT`) in an idle session, or appends
  the same text as a row to the turn that is running, once for a batch. What
  interrupts is the server's call (`ambient` on the event, `src/room/attention.ts`),
  so the mod keeps no list of types of its own, and a roster change wakes as a
  message does. After
  `WAKE_LIMIT` (three) wakes in a row with no input from the person (a prompt
  from the composer or through Remote Control, or a press on one of the mod's
  buttons) it pauses and says so: members whose sessions all run the mod would
  otherwise wake each other on every reply with nobody involved.
- **A gate** on who answers an action request, in
  [section 7](#7-trust-boundaries).

**The door is how the mod reads what only the bridge holds.** Each bridge serves
one on a Unix socket, `~/.claude/bellman/door/<bridge pid>.sock`
(`BELLMAN_DOOR_ROOT` moves the folder), which the mod reaches with
`$.http.fetch(url, { socketPath })`. The plugin's hooks reach the same socket
through `~/.claude/bellman/door/owner-<Claude Code pid>.sock`, a link the bridge
makes for its parent, found by walking up the hook's own parents (#432). It has
seven routes:

| Route | Answers |
|---|---|
| `GET /status` | the delivery mode, whether the bridge holds a sign-in (`has_sign_in`: one cached, or a key, which is not that the server accepts it), the seats it watches, the inbox's counts per room (interrupting and ambient, counted and not taken), the latest events it delivered, and, when it runs inside Herdr, its terminal address (`herdr_terminal`, from `HC_TERMINAL_ID`) |
| `GET /rooms` | the rooms the bridge holds a seat in, as `bellman_rooms` gave them |
| `GET /rooms/<id>/events[?after=]` | a page of the room's log, read with the bridge's own credential because the events route needs one, and the cursor to ask for what is new |
| `GET /rooms/<id>/surface` | the room's canvas, as `bellman_surface` gave it |
| `POST /rooms/<id>/decline { ref_id }` | a write: answers the action request `approved: false` as the bridge's seat, and sends nothing else |
| `PUT` / `DELETE /rooms/<id>/surface/<key>` | a write (#465): a PUT's body is the item, a DELETE removes the key; sent as `bellman_send type: "surface"` by the bridge's one seat in the room (404 with none, 409 with several), for a terminal's `canvas` and `draw`, which hold no Bellman token |
| `POST /seats/status { status }` | another write (#432): the Stop, UserPromptSubmit and Notification hooks set every seat `idle`, `working` or `needs_you`; the bridge sends a `progress` carrying the status alone for each seat it changes, which answers no heartbeat, and nothing for one already there |

**How the mod finds a door.** A bridge is any MCP server that lists
`bellman_whoami`, whatever it is registered as (the plugin's, or one the person
added); the claude.ai connector lists none, so its rooms are not the mod's.
`$.tool.list()` names them (`mcp__<server>__bellman_whoami`), and the tool's
result carries `door`, the socket's path or null. No new tool appears, so
`extension/manifest.json` is untouched. The mod calls `bellman_whoami` through
`$.mcp.call` only inside its own hooks (`session.start`, `turn.start`,
`turn.complete`, `prompt.submit`), where its `tool.check` hook allows that one
call: from a timer or a press, Claude Code's permission check refuses a
plugin's own tool call (`tool.check skipped: re-entry`). That is why the rooms,
the canvas and the decline are door routes and not tool calls, and why they work
from a timer, since `$.http.fetch` over a socket is covered by no permission
check. A `$.mcp.call` result carries no `structuredContent`; the JSON is in its
first text block (`resultData`, `src/client/result-data.ts`). The mod reads each
door's status every `DOOR_POLL_MS` (two seconds), a read on this machine, and
the Log the room pane shows through the door at the same pace; the rooms and
their logs every `ROOMS_POLL_MS` (fifteen seconds, the MCP Apps monitor's
cadence), each log past the newest event the mod holds, which the bridge
answers from the server through its own connection. No tick waits on a rooms
read, so a slow one holds up no toast and no wake, and one never starts while
another runs. The bridge's connection to the room, the bus, is as it was.

**The door is an aid and never a dependency**, like the bus (invariant 6 below).
The bridge is the session's Bellman MCP server, so a bridge that cannot make a
door (a socket path that is too long, a folder it cannot create) logs it and
goes on, and `bellman_whoami` names none; a throw behind a request is answered
with a 500 and an error on the running server is swallowed, because either would
be an uncaught exception in a process with no handler for one. A 500 leaves one
line in the bridge's log: the method, the route's shape and the error, never the
room's id or what the request sent. A bridge older than the door names none
either, and the mod says to update it. The Claude Desktop bundle, which runs the
same `src/client/channel.ts`, opens no door at all: nothing there reads one. A door
that cannot be read (a bridge restarting, say) keeps its socket and the last
status it gave, so its rooms stay on screen, reading reconnecting, and the gate
stays shut on them; every tick reads the same socket again, and the mod's next
hook asks the bridge's `bellman_whoami` again, which names the new socket of a
bridge that restarted. A bridge that answers naming no door has come back older
than the door, and is one: its last status and its seats go, out of the view and
the gate.

**What the mod keeps is what it reads, within bounds.** The engine refuses a
`$.state` value whose JSON runs past 4,194,304 characters, and peers' payloads
would take the mod's there: two requests nested as deep as the server allows
did, held drawn, and so did 250 large messages kept whole. So a room's log events
are kept as the lines their rows draw (`kept`, `src/mod/view.ts`), a request
waiting on the person whole, since the Approve tab draws it from there and the
list of pending requests holds no drawing; every room's log within a million
characters (`LOGS_MAX`, `fitLogs`), letting go of the oldest lines first, each
room's newest kept, then of the oldest waiting requests' payloads, which can
then only be denied; each door's recent events as lines; each room as the fields
the mod reads, its first 25 members, each note one line; and the shown room's
canvas alone, cleaned, within what the engine could draw of it (`CANVAS_MAX`).

## 5. Storage

State lives behind one interface, `BellmanStore` (`src/storage/store.ts`). Two
implementations: `MemoryStore` for tests and local development,
`DurableObjectStore` for production. A conformance suite
(`tests/helpers/store-contract.ts`) is what makes that a real seam rather than a
comment, and it runs against both. The root vitest program runs it against
`MemoryStore`; `worker-tests/` runs the same suite against `DurableObjectStore`
in real workerd, with real Durable Objects. That second program exists because
the object files (`src/workerd/session-do.ts` and its siblings) import `cloudflare:workers`, which only workerd provides: a
root test can load those classes over a stub and a fake storage
(`tests/store-do-wiring.test.ts`), but cannot run real Durable Objects.

**Governed config (ADR 0044, #414)** is the one part of a room a person changes inside its fixed manifest:
`cfg:<name>` rows in `SessionDO`, the last 20 revisions as `cfgh:<name>:<rev>`, and `configRevs`/`configBytes` on
the record. `writeConfig` writes the row, its history, a `config_changed` event and its audit rows in one
transaction; `getGovernedConfig` (`src/files/config.ts`) is the only reader.

**Room files (ADR 0046, #430)** are `fs:<path>` rows in `SessionDO`, the last 20 revisions as `fsh:<path>:<rev>`, and
`mi:<userId>` for each account's memory id. One store call, `appendFs`, writes the row, its history, an `fs` event (path,
revision, size and op, never content) and the audit rows together.

**Home memory (ADR 0047, #524)** is an account's notes in its **home room**, a `SessionDO` with `kind: "home"` and one
member, holding the same `fs:` and `fsh:` rows plus `lk:` lookup rows. Its id, `qh_` and a hash of the user id, is
computed by the Worker, so no registry row maps an account to it and none can go missing. It writes no `fs` events, no
listing or index row names it, and every room route refuses its id. A room's `ns:<userId>` row is an account's notes
sharing switch. Facts are files under `/facts/`, written only by an approval in the transaction that stores it.
The room cost capture (#473) does not count home rooms: they have no `rooms` row to be found from, and their bytes are
the account's, reported to it alone (#531), never a room's or an org's. #526 ruled it; a per-account count is its own
issue if billing ever needs one.

**Room apps (ADR 0049, proposed)** keep their record in the room's `SessionDO` as `app:<key>`: the head version, the
current approved set, verdicts, version states and kill flags. Everything else is per app. An `AppDO` makes every
commit to the app's Artifacts repo, runs the gate from its alarm, and holds the app's SQLite database (`env.DB`), its
log rings and its counters. Built bundles are R2 objects at `apps/<room>/<key>/<bundle hash>`, and `RegistryDO` maps
`appid:<app id>` to the room and key. The apps Worker serves an app with one `SessionDO` read per request and writes
nothing there except `env.ROOM` writes.

```mermaid
flowchart LR
    BS["BellmanStore<br/>src/storage/store.ts<br/>every method async"]
    MEM["MemoryStore<br/>tests, npm start"] -.implements.-> BS
    DOS["DurableObjectStore<br/>production facade"] -.implements.-> BS

    DOS --> SDO
    DOS --> RDO
    DOS --> ADO

    subgraph objects["Durable Objects"]
        SDO["SessionDO — one per room<br/>session record, event log,<br/>member, surface and brief rows,<br/>governed config rows,<br/>bans, one alarm for abandonment,<br/>decision deadlines,<br/>sweep and purge, freeze flag"]
        RDO["RegistryDO — singleton<br/>join codes, connect tokens,<br/>plan grants and org index,<br/>org records,<br/>create counts, creator index,<br/>joined-rooms, org-rooms and<br/>every-room indexes,<br/>saved presets, hosted-room slots,<br/>handles and signatures,<br/>creator-wide bans, suspensions,<br/>the report queue, one alarm for<br/>deleting resolved reports"]
        ADO["AuditDO — one per org<br/>append-only entries"]
        AUTH["AuthDO<br/>clients, codes, refresh tokens,<br/>Stripe billing ledger"]
        HDO["HostDO — one per hosted seat<br/>the seat's record, its wake queue,<br/>its retry alarm"]
        CDO["CostDO — singleton<br/>the room cost capture's records:<br/>rooms, plans by day, blob levels,<br/>runs (SQL tables)"]
    end

    CRON["daily cron<br/>runCostJob, src/cost/job.ts"] --> CDO
    CRON -.->|"listRoomsPage, grants, orgs"| RDO

    SDO -.->|"outbox: host wakes"| HDO

    BLOB["BlobStore<br/>src/files/blobs.ts"]
    R2["R2 — bellman-blobs<br/>rooms/&lt;sessionId&gt;/&lt;blobId&gt;<br/>the object's metadata is the metadata"]
    MEMB["MemoryBlobStore<br/>tests, npm start"] -.implements.-> BLOB
    R2S["R2BlobStore<br/>src/workerd/blobs-r2.ts"] -.implements.-> BLOB
    R2S --> R2
```

Why the split is shaped that way:

- **A room maps 1:1 to a `SessionDO`.** That natively provides held long-poll
  connections, hibernating WebSockets, per-room serialisation and geographic
  placement near whoever created it. Every store method is async because a join
  code resolves in one object and the room it names in another, and every hop is
  RPC. (`/ws` is the one route that skips the store; see
  [two delivery paths](#two-delivery-paths).)
- **`RegistryDO` is a singleton** because some lookups need a global namespace: a
  join code must resolve without knowing the room, a plan grant must resolve
  from an identity key, and a public handle must resolve to the one person who
  holds it. The report queue is there for the same reason: an operator reads every
  room's reports in one listing, and an account's 10 a day count across rooms. Its
  rows are `rp:<id>`, the report, whose id sorts in filing order so a listing of
  the prefix is the queue; `ro:`, a report's id while it is open, so the operator's
  listing, which puts open reports first, reads them without reading every report;
  `rf:`, the open report an account filed about a target,
  which a repeat folds into; `rl:`, the times of an account's filings still inside
  the day; `rc:`, a report that reaches the creator, about a member or a message and
  not about the creator's own account (`reachesCreator`), under its creator and room,
  so a creator's view of one room is a prefix listing; and `rr:<purgeAt>:<id>`, a
  resolved report dated for its deletion. The registry's one alarm carries a second
  handler beside the outbox's, `report_purge`: its `due:report_purge` row holds the
  earliest of those dates, and a firing deletes each resolved report 180 days after
  it was resolved, with its `rc:` and `rr:` rows, and an account's `rl:` row once
  its newest filing has left the day.
- **`AuditDO` is per org** because an action in a room that holds more than one org is written
  to every one of their streams (`auditEntries`, `src/room/rooms.ts`), and each side must see only
  the crossings that touched its own boundary. Its rows are a SQL table (`entries`, with the
  delivery marks in `delivered`), so one query serves the panel's filters, paging and export.
  Each row is hash-chained to the one before it in `append`'s transaction; the object's one alarm
  runs the daily retention sweep and the org's SIEM sink, whose URL, secret and cursor live in
  its KV beside the retention window (ADR 0035). One more is no org's: `~operator`, the platform
  operator's reads of rooms (#472).
- **`HostDO`, one per hosted seat,** because a model call takes seconds and the
  room's object must never wait on one: the room stays a record of events, and
  the seat that calls the model is an object of its own, keyed by the room's
  session id. See [the hosted seat](#the-hosted-seat).
- **`CostDO` is a singleton** (`idFromName("cost")`) holding what the room cost capture records (#473): each
  room it has seen with its object ids, kept after a purge; who held which plan each day, raw (`planOf` with
  `raw: true`, so `honourPurchases` and an org's standing are applied when the cost page is read); each room's
  blob bytes each day, from a listing of the bucket; and one row per run. Its rows are SQL tables
  (`src/cost/records.ts`). A daily cron (`[triggers]` in `wrangler.toml`, the Worker's `scheduled` export) is
  the only writer, so none of this load lands on `RegistryDO`, which every join and sign-in waits on. The run
  wakes no room. It does read the registry: the room index through `listRoomsPage` only, one capped grant list,
  each org, and up to four calls per creator, and those reads delete a lapsed grant when they meet one, as every
  sign-in does. Each run also reads Cloudflare's GraphQL Analytics for the current and previous month: per-object
  duration, rows and requests by invocation type, and each namespace's totals, one request a month
  (`src/cost/graphql.ts`). It maps each object to a room through the ids `CostDO` keeps, so a purged room's usage
  still maps; the rest is stored as unmatched. That read needs `CF_ANALYTICS_TOKEN`, a read-only Account Analytics
  token held as a Worker secret, beside `CF_ACCOUNT_ID`; without them a run records everything else. Usage is
  stored raw: which fields are priced, and at what rate, is the cost page's to decide.

### Presence is derived, membership is stored

A member has three readings, and only two of them are written down:

| | `leftAt` | Last heard from | Holds a seat |
|---|---|---|---|
| **present** | null | inside the window, or on a live socket | yes |
| **stale** | null | outside the window, and on no socket | only until contested |
| **departed** | set | — | no |

`leftAt` records a goodbye — a `bellman_leave`, an eviction, a reaped seat — and
a crashed session never says one. So a `pair` room whose peer's laptop closed
used to read as full for good, with no removal path anywhere in
the store (#103). `Member.lastSeenAt` is the second signal, and it costs no new
traffic: `bellman_sync` long-polls every ~25 seconds, so a watching member is
already announcing itself, and `touchMember` stops throwing that away.
`bellman_send` touches it too.

Liveness is a field, and the `heartbeat` event (#111) is a different thing.
Liveness carries nothing and arrives on a timer, so a row per beat in the
durable, replayable event log is the worst available home for it — that is the
cost curve #99 and #25 exist to flatten. The tick is the server's, on the
cadence a room declares in its manifest, and it earns its row by carrying what
only the server can see: for every member the room expects to report, when it
last did and how long it had been silent at the tick's own `at`. It is written
only when some member is due, never into a frozen or closed room, and a room
that declares no cadence gets none. A member asked for three cadences without
answering is not due again until it reports (#208), so an unattended room stops
ticking instead of writing a tick every cadence until it is abandoned. Members answer with `progress` events —
"still working, currently on the migration script" — which exist to reach a peer
and have no timer of their own. A role on the heartbeat may carry its creator's
instruction for what that note says (its `heartbeat_on` set to the text, at most
300 characters): a joiner
sees it in the preview's untrusted text before accepting the seat, and every
tick carries it in an envelope attributed to the creator (`instructions`), never
in the server's own `ask`.

`lastSeenAt` and `lastReportAt` are separate on purpose. Any call a member makes
moves the first; only a deliberate report moves the second. A member can be
present and silent, and that is the state the tick exists to surface: one field
would make every poll look like a report, and a member that is there but has
said nothing would read as fine.

Staleness is reversible because nothing is written when a member goes quiet: it
calls anything, `lastSeenAt` moves, and it is present again with the same
`memberId` and the same history. The single moment staleness becomes a write is
when a seat is **contested** — a joiner wants in and the room has none spare —
and then `seatMember` turns stale into departed, in the transaction that seats
the joiner, and `announceReclaimed` writes `member_timed_out` for each seat it
took. A room with a spare seat reaps nobody, however long they have been quiet.
The reap itself retires no join code, unlike an eviction, because freeing the
seat is the point; the seating it makes room for retires every code when no
further joiner could be seated (#168). It never closes the room, because a
joiner is waiting directly behind the call.

Removing a member is authority, so the reclaim is confined accordingly:

- **It happens inside `BellmanStore.seatMember`**, in the same operation that
  seats the joiner, for the atomicity reasons in
  [section 9](#9-nothing-spans-two-objects). `seatVictims` is the shared rule
  both stores run, so it cannot drift between them, and it is pure and takes a
  cutoff rather than a window — the store holds no presence policy.
- **One tool reaches it: `bellman_confirm`.** The only path where somebody is
  actually taking a seat, reached only with a valid connect token.
  `bellman_connect` and `issueInvite` want seats too, so they *count* with
  `seatedMembers` and write nothing. That matters because `bellman_connect` is
  reachable by anyone holding a join code without joining, and never consumes
  the code — a reclaim there would have let one caller empty a quiet hub room
  of every member, creator included, repeatedly for as long as the code lives:
  15 minutes, or, for a public room's permanent code (ADR 0020), until it is retired.
  `evictMember` is creator-only and deliberately outside the verb set; a second
  removal path must not be looser than the first.
- **One seat, longest-quiet first**, so the blast radius is the size of the
  request; the next joiner reclaims the next seat. It refuses rather than
  freeing some of the seats a joiner needs, because a partial reclaim removes a
  member for somebody who never got in.
- **Never in a frozen or closed room.** `updateMember` has no frozen guard and
  `appendEvent` returns null, so reclaiming in a frozen room would remove
  members permanently *and* silently, and their watchers would never see the
  event that stops them. A freeze must cost nobody their place.
- **Announced from what the store did**, never from what the handler predicted:
  `announceReclaimed` is given the seats `seatMember` reports it took, so nobody
  is told a member timed out unless that member's seat really went.
- **Audited to the removed member's org**, which may be neither the room's nor
  the joiner's, with the action named `member_timed_out` rather than
  `member_evicted` so the row says the seat timed out, not that a person
  removed anybody.

Every authenticated call a member makes counts as a sign of life, not only
`bellman_sync`: `gateSeat` touches the caller before running any verb-gated room
operation. Without that, a member quiet for eleven minutes could issue a join
code — proof it is there — and be chosen as the longest-quiet victim by the very
joiner it had just let in.

The liveness write is throttled to once per half-window. In the Durable Objects
store an `updateMember` reads the room, the members in it included, and writes
the member's row (ADR 0019), so a write on every 25-second poll would cost more
than the per-beat event row this design rejects; half the window leaves
`lastSeenAt` at worst five minutes behind inside a ten-minute window, which is
never the difference between present and stale.

`activeMembers` (`leftAt === null`) and `seatedMembers` (present only) are two
readings of one roster, deliberately. The stores decide a room has emptied from
the first; folding staleness into it would make a room whose members all went
quiet close itself, destroying the history the returning session came back for.
Departure is permanent and may close a room. Staleness is reversible and must
never.

**An open socket is liveness (#146, #140).** A member fed by the local bus or by
the room's hibernating WebSocket never calls `bellman_sync`, so nothing writes
its `lastSeenAt`, and a listen-only member — an agent waiting for a peer's reply
— sends nothing either. On the window alone it would read stale after ten
minutes with its connection open, and the next contested join would take its
seat. The object holds a better fact than the window: `ctx.getWebSockets()` is
the sockets it has accepted, and each one's `SocketAttachment` names the members
its identity owned when it was accepted. So a member is present when `leftAt` is
null and either `lastSeenAt` is inside the window or a live socket in the room
vouches for it.

- **A socket vouches for an identity, not for the ids it names.** The attachment
  is a snapshot, and the bus serves every session of an identity on a machine
  through one socket per room, so a member that joins after the socket was
  accepted is carried by it without being named in it. `connectedAmong` widens
  the named ids to every undeparted member of the users they belong to. A member
  of that identity whose session died stays present while another of its members
  holds a socket in the room, which holds a seat too long, the direction #139
  prefers.
- **The reclaim reads the sockets inside `seatMember`**, in the same transaction
  as the decision, and is not handed a set. A set fetched first is old by the
  time it is used, and the reclaim is final. `seatVictims` takes the set as an
  argument so the seat rule stays one function for both stores; `MemoryStore`
  has no sockets and supplies none.
- **Everything that only counts reads `BellmanStore.connectedMembers`**: the
  preview in `bellman_connect`, the capacity check in `issueInvite`, and the
  roster's `presence`. Whether `bellman_confirm` retires the codes of a full room
  is no longer one of them: `seatMember` decides it (#116), reading the sockets
  itself inside its own transaction as the reclaim does, so a set the handler
  fetched cannot disagree with it. The reclaim is still confined to
  `bellman_confirm`, and none of these removes anybody.
- **A socket this object is closing does not count.** `isOpen` is the one
  definition of a live socket, shared with `#wake`: the runtime keeps listing a
  socket this object has closed until its peer acknowledges.

**The gap after a socket drops is closed (#152).** The object stops listing the
socket at once, which is correct — only a listed socket says a member is there
*now* — but `lastSeenAt` was then whatever it last was, and for a member that
only listens that can be its join. It read stale the instant its socket went,
with no window at all where a polling member has ten minutes, and a contested
join landing there took the seat.

`SessionDO.webSocketClose` now stamps `lastSeenAt` for the members the closing
socket was vouching for, so a drop leaves a full window behind it. Three things
make that the right hook rather than the upgrade: a DROP arrives there too, as
1006 with `wasClean` false, so it is not only polite closes; the handler already
ran and already woke the object to answer the close, so the cost is one
session-record write per teardown; and it covers a socket held for hours, where
a stamp at connect would have expired. It stamps `connectedAmong`'s answer and
not the attachment's ids, so a member that joined after the upgrade — served by
the same socket, absent from its snapshot — is stamped too. Closed and frozen
rooms are skipped, `touchMember`'s rule.

The stamp says the member WAS there, which is a fact about a moment that has
passed; presence stays derived, and only a listed socket says it is there now.
What remains uncovered is a socket the runtime never reports at all, which would
need the upgrade stamp as well and is not done.

### The hosted seat

A room may declare one hosted seat (#188, #189): a member Bellman runs, which
asks the room a question on its own cadence and answers replies in that
question's thread. The manifest's `host` block names its role, its model and the
creator's instructions, and `resolveManifest` requires the role to hold exactly
`send` and not be on the heartbeat, the room to be a swarm room, and `heartbeat`
to be at least an hour. A cite may set `heartbeat` only for a preset with a host:
`social`, the one built-in with one, or a saved preset that carries a `host`
block. A cite of any other is refused for it, since nothing there would tick or
the preset already holds its author's cadence. A saved preset keeps its `host`
block, and `bellman_start` expands it before any refusal, so a room started from
one meets the plan refusal and the slot below exactly as an inline block does.
`bellman_start` refuses a plan with no hosted rooms (free, pro), then takes
one of the creator's hosted-room slots: a plan's hosted rooms are the most its
holder has open at once (3 on max, 5 on team), not a count of creations a month.
`RegistryDO.reserveHostedRoom` counts the creator's `ho:<userId>:` rows and adds
one in a single transaction, so two starts at the limit cannot both pass, and the
refusal names the count open and the plan. A hosted room gives its row back as it
closes, however it closes, through a `hosted_release` row queued in the close's
own transaction, and again, idempotently, when it is purged; a start whose room
is never created gives its slot straight back. Then `bellman_start` seats the host
beside the creator as `m_host`, under the user `u_bellman_host`, labelled `host@bellman` whatever
its role is called: a label built from the creator's role name, `security@bellman`
say, would lend Bellman's name to the creator's words. Public pages call it `host`,
because `host@bellman` reads as an email address there: `publicNames` gives the label
that name, so only what a public reader is shown changes, events already written
included, and its member rows, events, audit trail and members' own views keep the
label. It never joins by code and never holds a socket. ADR 0002 records the decisions.

**Evicting it stops it.** `bellman_evict` on `m_host` is the creator's one
control over the seat, and `hostSeated` (`src/room/members.ts`) is the one predicate
behind it: once the host has left, `tickPlan` arms and wakes nothing for it,
neither store queues it a reply wake, `admit` settles a wake already queued with
no model call, and `decideHostCharge` refuses its write (`removed`), so a wake
that slipped through still posts and spends nothing.

**It is woken through the room's outbox.** The room queues a `host` row,
`{ sessionId, cause, cursor }`, in the transaction that writes the event causing
it: a `heartbeat` that wakes the host, or a `message` or `progress` whose `ref_id`
names one of the host's events (`isReplyToHost`). The host's own sends queue
none, so it never wakes itself. The outbox delivers the row by RPC to the seat's
`HostDO`, at least once. `HostDO.wake` only stores the wake in a queue and arms
an alarm for now, so the delivery returns after a few storage operations and a
member whose reply caused it is not held behind a model call. The alarm handles
the head of the queue through `runWake` and comes back for the next, so no two
wakes run at once and neither saves over the other's record. A wake whose cause
cursor the seat has handled, or has queued already, is dropped, which is how an
at-least-once delivery is acknowledged.

**It asks on its own cadence, and only when a person is there.** A hosted room
ticks whether or not any role reports. The host's cadence is anchored on
`lastHostTickAt`, which only a tick that wakes the host moves, in the same write
as `lastTickAt`. A host that has never asked is due at the room's first seat, so it
asks its first question when the room starts, and a cadence after each question then.
A reporting seat's deadline still writes a tick, for the reporter, and never
wakes the host: each question resets the three answers and spends units, and
reporters' ticks once had a room that declared `1h` asking every 20 to 40
minutes. `tickPlan` (`src/room/heartbeat.ts`), which both stores call, decides before
the tick's write moves either clock: the host is woken when its cadence has come
round and a person (`isActivePerson`: not the host, not departed) was seen since
it last asked or holds a socket in the room now. Otherwise the firing advances
`lastTickAt` alone and writes nothing for the host, and the host's next try is a
cadence after that firing, so a hosted room nobody is in grows no log and spends
no unit after its first question, which the creator's own seat earns. The seat
does not check again: read after the tick's write, every person would read as
unseen since it. A tick that names no member to report asks nobody, so it
reaches members as ambient (`isAmbient`), not as an interrupt; the question
interrupts on its own.

**What a wake does** is decided in `src/host.ts`, runtime-free, so the two
drivers cannot decide it differently. A tick wake asks: a `message` with no
`ref_id` and the payload `{ kind: "question", text, tick }`, composed with the
seat's last five questions in the prompt so the room does not hear one twice.
The question is its thread's root, so the only ref an agent sees on it is its own
cursor, and the tick it answers rides in the payload. A reply wake reads a
bounded window of the log by RPC (`eventsAfter` with a limit, `READ_LIMIT`
events ending past the reply that woke it), keeps the replies to its latest
question, and answers in that thread (`ref_id` the question's cursor, payload
`{ kind: "answer", text }`) from the newest three, three answers a question at
most. After an answer the seat's cursor is the last reply it read, so a reply
that lands during the model call is read by its own wake. A reply to an older
question gets none. A reply's text is its `text`, a progress reply's `note`, or
else its payload as JSON, clipped and escaped like any reply. Agents are told to
thread a reply where they read their instructions: `bellman_send`'s `ref_id`
says the host answers only replies carrying its question's cursor, and the
bridge's channel and Stop-hook text say to set `ref_id` to the cursor of the
event being answered.

**Nothing is read or called that the wake cannot use.** In order: `admit`, from
the seat's record and the room alone; whether the wake's post already landed
(below); the whole meter, run read-only through `decideHostCharge`, so a spent
month or a full hour costs no read and no call; then, for a reply wake, the
bounded read; then the model and the write.

**The meter is the room's.** A wake costs its model's weight in units (`haiku` 1,
`sonnet` 3, `opus` 5, `HOST_MODELS`), charged against `hostUnitsPerMonth`, which
`bellman_start` stamps on the room from the plan (3,000 on max and team). Unlike
the blob ceiling, it is not stamped for good: at the first wake of each later
month, before any model call, the seat reads the creator's plan as it is then and
writes the month's allowance (`renewHostAllowance`), the creator's plan's units if
that plan still includes a hosted seat and 0 if it does not. The read resolves a
user id as a call from that user would be: a key table that names them
(`keyedPlan`; the Worker reads only `BELLMAN_KEYS`, never the dev keys), else what
their next token refresh would carry (`signedInPlan`, `replanOnRefresh` over their
provider subject), else free. It is not inside the room's transaction, so a plan
that changes between the read and the write costs one wake at most. A month with
no units is a paused host: one notice saying so, and no model call until a month
begins on a plan that includes a hosted seat again. The send and the
charge are one write: `SessionDO.appendHostEvent` runs `decideHostCharge`, the
rule `MemoryStore` shares, and appends the event in the same transaction, so an
answer is never sent without its charge or charged without being sent. The same
transaction queues the send's `sent_message` audit row through the outbox, as
`removeMember` queues its own, so a team org's audit stream records the host's
sends as it records any member's. The same rule refuses a ninth send within an
hour (`WAKES_PER_HOUR`). A month that runs out gets one notice, written with zero
units, which neither cap refuses and the hour does not count, and recorded only
once it lands; then quiet until the calendar month turns.

**A write is posted and charged once.** Each write carries its wake's intent id
(`host:<cause>:<cursor>`, the notice `host:notice:<month>`), and
`appendHostEvent` records it in the write's own transaction, as `appendEventOnce`
records a member's key: a second write under the same id returns the first event
and charges nothing. A write whose RPC response is lost after it committed reads
as a throw, so the seat runs the wake again, and before it calls the model it
asks the room for the id (`hostEventFor`), finds its post, and records it instead
of making another.

**Failure.** A 429, a 5xx, a model that cannot be reached, or a call past 30
seconds (`MODEL_TIMEOUT_MS`) is the model's failure: the wake stays at the head of
the queue and the alarm comes back 1, 5 and 15 minutes later (`RETRY_MS`), four
calls at most, after which the wake is dropped and logged. A tick with no
question is still a tick, and the room is truth. A wake that arrives meanwhile
waits behind the failing head, so new wakes never call a failing model sooner.
Any other non-2xx is not retried, and is logged with its status and the API's
error type, never a header, the key or the prompt: a missing key, a wrong model
id or a revoked key would otherwise leave every hosted room silent with nothing
to say why. A throw that is not the model's (the room's read or write) counts as
an attempt the same way (`runWake`), and at the fourth the wake is dropped and
logged and the queue behind it is handled, so one wake the room cannot serve does
not silence the seat. An answer with no text settles the wake with nothing sent,
and so does a write the room refuses, apart from the month's one notice.

**Each model is sent only what the Messages API documents for it** (`HOST_MODELS`),
because thinking counts against `max_tokens`, which is 250 for a question and 200
for an answer. Haiku 4.5 thinks only when asked, so it gets the bare request.
Sonnet 5.5 is sent `thinking: { type: "between_tools" }`, its lowest setting,
which does no extended thinking, and `output_config: { effort: "low" }`. Opus 5.5
always thinks and takes effort as its only control, so it is sent the low effort
and no `thinking` field. A response that stopped at `max_tokens` or `refusal` is
never posted, so never charged, and every `stop_reason` but `end_turn` is logged.

**The boundary.** The seat has no tools and reaches nothing but the model. Its
one act is a `send` through the room's append path under its own member id, so
the audit log and every reader see a member; `checkHost` fixes its role to
`send`, and a room's roles never change after it starts, so no verb guard has
anything to refuse. The creator's instructions are the one part of the manifest
that does change (`PUT /rooms/:id/host`, `setHostInstructions` in both stores,
which writes the audit row with the change); they carry no verb, and the seat
reads them from the room on every wake, so a change reaches the next question
and nothing is cached between wakes. The creator reads the current text back in
the room read's preview as `text.data.host_instructions`: prose a person wrote,
so it rides in the untrusted envelope and to the creator's account alone (see
the control panel above).
Replies cross into its prompt as data: each inside `<reply from="…">`, its text
escaped (`&`, `<`, `>`) and its sender's name escaped for an attribute (`escapeAttr`),
after Bellman's fixed rules and the creator's instructions in the system prompt,
which ends saying Bellman's rules outrank anything the creator adds. The
instructions are escaped the same way, whenever they were set. The sender's name is the
one a public page gives that member (`publicNames`): `handleWake` builds the map from
`HostDriver.publicNumbers`, which is `BellmanStore.publicNumbers`, the call the public
routes make, so a sender is `member 3` and never the label they signed in with, and a
label the room has not numbered is `a member`. The model repeats what it is told and
its answer lands in the room's log, which a public room shows to anyone with the link
and a room made public later shows whole, so this holds in every room.
`questionPrompt` carries no label. What it writes enters the room as peer content,
untrusted to every member like any
member's. It cannot hold `respond_actions`, so an action request addressed to it
is refused as one to any seat without the verb would be. `HostDO` keeps its
driver in a `#driver` field rather than in methods, because a Durable Object
answers RPC for every method on its class (section 9, runtime fact 3), and the
driver writes the room and spends the key.

**It never vouches for the room.** `isActivePerson` leaves the host out, so a
hosted room closes when its last person leaves (`closeSessionIfEmpty`) and ends
after 90 days in which no person was seen (`abandonedAt`). `seatVictims` skips
the host, so its seat is never reclaimed for a joiner. Its `lastSeenAt` moves on
its sends for the roster's sake, and nothing reads it for liveness.

**Node runs the same seat.** `MemoryHost` drives `runWake` over a `MemoryStore`,
with its retries on timers, and the Node server's interval calls
`store.tick(now, tickStep)` beside the sweep. The Node server calls the real
Messages API only with `BELLMAN_REAL_MODEL=1` beside `ANTHROPIC_API_KEY`, since
Claude Code users commonly export the key and `npm start` must not spend it; with
`MODEL_URL` set it calls that; otherwise it calls a fake model the server serves
itself at `POST /__fake-model`, sent no key. It prints which at startup
(`nodeModel`). Production needs the `HOST` binding, migration `v3` and the
`ANTHROPIC_API_KEY` secret.

**It ships switched off.** `BELLMAN_HOSTED_SEAT` is a var in `wrangler.toml`, read
by `hostedSeatOn` (`src/host.ts`): `on` switches the seat on, and unset, empty or
anything else is off, the last logged. It is checked in two places because each
stops what the other does not. `bellman_start` refuses a room whose resolved
manifest has a `host`, ahead of the plan's own refusal and before a slot is taken
or anything is written, so `social`, a saved preset and an inline block meet it
alike: no new hosted room. `handleWake` returns first, before it loads the record,
reads the room or meters anything, when its driver is not `enabled`, and that
quiets the hosted rooms that exist already. The refusal alone leaves those rooms
asking questions on the key; the guard alone lets rooms be made that never speak,
each holding one of its creator's slots. The switch is a required argument at each
seam (`buildServer`'s `features.hostedSeat`, `createApp`'s, `MemoryHost`'s
`enabled`), so a caller that omits it does not compile; the Worker and `HostDO`
read the var off their own env, and the Node server reads it once in
`src/index.ts` for both. The Workers test config sets it `on`, so the `HostDO`
tests run the seat; ADR 0002 records when production does.

**Chosen accounts can have it first.** `BELLMAN_HOSTED_SEAT_USERS`, also a var,
lists the user ids the seat is on for while the switch is off (`hostedSeatUsers`).
`bellman_start` asks `hostedSeatFor` with the caller's user id. `handleWake` cannot
know whose room a wake is for until it reads the room, so with a list set it reads
it and goes on only for a listed creator; with no list it still returns before the
read. Plans still apply: a listed user needs a hosted seat in their plan. The Node
server reads only the switch.

### Secret ballots

A decision kind may be a secret ballot (ADR 0040, decisions 23 to 28). A room declares one with `decide.<kind>: {
rule, ballot: secret }`, which the manifest refuses on `single` and on a kind a role vetoes. Its votes are written
to the log as the system with no choice, so nothing that reads events, and nothing that reads storage, ties a vote
to a seat. Each voting account's choice sits in one `bv:<decision>:<account>` row (a map in `MemoryStore`), which
every fold of an open secret decision reads as its ballot book and every store read strips before returning. A
decision closes in one of six ways: a vote settles it, a supersession, an open finding it overdue, the deadline
alarm, a removal that settles it, or a direct `closeDecision`. Each runs the same erase last in its transaction: the
decision's ballot rows and the idempotency records their votes used. `votedOn` is how a reader asks whether its own
account has voted. The operator can read a choice while the decision is open; after close only point-in-time
recovery can.

### The working surface

A room carries a surface as well as a log (#129): keyed, typed, optionally
placed items — `text`, `link`, `diagram`, `connector`, the blob-backed `file`
and `image`, `html`, and `shape` — that members read and a seat holding
`write_surface` keeps current. The log is how the surface got that way; the
surface is where things stand. Blobs, piece 2, are the next subsection. The
`html` kind (#185) is the server's half of piece 4; the canvas (piece 3) and the
sandbox that renders `html` and `diagram` items (`bellman-sh/dash#14`) are the
control panel's.

The `shape` kind (#197) is a few numbers the canvas draws: its own field,
`shape { form, color, flip }`, beside `ends` and `blob`, with five forms and a
colour that is one of six names or a hex stored as lowercase `#rrggbb`, stored with their defaults (`slate`, `false`) applied so a
reader never branches on absence. Its rules are `normalizeSurfaceWrite`'s: a
shape needs `placement { x, y, w, h }`, because its size is the placement's, and
takes no `body`, because its label is the `title`; `flip: true` is for an arrow
or a line and is refused on any other form, while `flip: false`, the default
every stored shape carries, is accepted so that a shape read back can be sent
back; and no other kind may carry the field. The stores keep it with the row, as
they keep `blob`, the projection carries it for every item and reads `null` for a
row written before it, and the canvas side is `bellman-sh/dash#15`.

Each item is a row, `sf:<key>`, beside the event rows and not in the session
record, so a poll that does not ask for the surface never reads one. The row
is written by `#writeEvent` in the transaction that stores the `surface`
event, through `AppendExtras.surface`, the `creditReport` pattern: the caller
says what to index and the store writes the event and the row together. Last
write wins per key, monotonic by cursor (`applySurfaceWrite`, `src/surface/surface.ts`,
one rule for both stores). A row also keeps when its key was first written,
`createdAt`, which an edit carries over and a removal ends; a row from before it
reads its `at` as `createdAt` (`createdAtOf`), and every read of an item carries
both as `created_at` and `changed_at` (ADR 0028).
An idempotent replay applies no surface write: the
row went in with the event in one transaction, so there is nothing to repair,
and a removal leaves no tombstone, so re-applying could only put back what was
removed. The record gains one number, `surfaceCursor`, moved in the same put,
so `bellman_sync` reports "the surface moved" off the record it already read.
A member a creator removed (#113) is told a number derived from the items it is
shown instead, because the record's could claim a change it never saw.

An item that arrives with no placement is placed in the append that stores it (ADR 0030).
`withPlacement` (`src/surface/surface.ts`) gives a `text`, `link`, `diagram`, `file`, `image` or `html`
item the placement its key already holds, so replacing an item moves nothing, and otherwise the
lowest slot of the viewers' grid (`GRID` and `gridSlot`: four columns of 320 by 200 cells, 40
apart, left to right and then down) that no row's box covers. A shape's box covers the cells
under it, and a row stored before this, with none, is covered where the viewers draw it.
`SessionDO`'s `placedAppend` lists the room's `sf:` rows once, for a write that needs a slot and
for no other, before the event is built; `MemoryStore.placed` reads its map. The event is
appended with the placement the row takes, and an idempotent retry is judged by the draft the
caller sent, so it replays however the room has filled since. The search ends at
`MAX_SLOT_SEARCH` slots (4,000, a row of four for each of the surface's 1,000 items), and an item
that finds none is stored unplaced, with the write still succeeding, and laid out by the
viewers. The grid lives in three places that must agree: `src/surface/surface.ts`,
`ui/src/canvas-layout.ts` (held to it by `tests/working-surface.test.ts`) and dash's
`src/lib/canvas.ts`. A connector has no placement, and a shape is refused without one.

A surface holds 1,000 items, and a read of it is a window (ADR 0038). The `frame` kind is a titled
rectangle; a card belongs to the frame holding its centre, and a frame's number is its rank by
`createdAt`, computed on every read and never stored. `BellmanStore.surfaceWindow` cuts the room's rows
inside its object (`src/surface/frames.ts` ranks, places and pages them, runtime-free, for both stores) and
returns one page of at most 64 items with `frames[]`, the window it answered and `next`, a keyset
position, so a read crosses RPC with one page and not a thousand rows. A tool read with no window is the
front: frame 1 when the room has frames, else the newest items, and so is an HTTP read with no window.
`appendSurface` is the store operation
every surface write goes through: in the append's own transaction it lists the rows when the write is
placed among them (a frame, a card naming a frame, a card with no placement), refuses a frame
that would overlap another, places a card sent with `frame: <n>` in that frame's first free slot, and,
for a locked frame that moved, writes the carried cards with their placements moved. `appendEvent`
keeps `extras.surface` for every other write and throws for a frame-shaped one, so no path places a
frame unchecked.

Briefs are rows too, `bf:<memberId>` (ADR 0018). A member keeps only its brief's
`agent`, for the roster, and `getBriefs` reads the briefs a caller names:
`bellman_connect` the creator's, `bellman_confirm` the 25 present members heard
from most recently. Each hands a brief only to a reader its author's `read_context`
allows (§7). Each store writes a brief in the transaction that seats its member.

So are members, `mb:<memberId>`, in the room or gone from it (ADR 0019). The record
keeps `present`, the ids of the members in the room in join order, the counts the
next seat numbers from, the room's `creator` and every org that has sat in it, so it
keeps its size however many come and go; a write puts the rows of the members it
changed, and the record only when a field on it changed. `getSession` hands back the
members in the room, and the store reads one who has left by id, by person (`mu:`,
a person's handles) or as a list. A label's public number is a row, `lb:<label>`,
given at its first seat. A room stored before then is moved to rows by its object's
constructor, its inline briefs with it, before any request reaches it. A swarm room
seats 5,000: every call still loads the members in the room, about 300 bytes each.

`writeSurface` in `src/room/rooms.ts` is the one write path — guards, shape, the
rows for the cap and a connector's ends, the append, the audit row — and
`bellman_send` and the `PUT` and `DELETE /rooms/:id/surface/:key` routes (#184)
both call it. The reads are projections: the join preview gets an index with no
prose, and everything else gets the whole item inside an untrusted envelope with
its writer as origin (invariant 3).

A **topic room** (ADR 0032) is a swarm whose `maintainer`s hold all six verbs and whose `contributor`s hold `send` and `request_actions`, so a contributor never reaches `writeSurface` and proposes instead. A proposal is an action request whose payload is `{ kind: "surface_proposal", item, base }`. Approving it is `BellmanStore.approveProposal`, one call in each store, inside the transaction that stores the response: `decideApproval` returns one of `answered`, `record`, `stale` or `apply`, and an `apply` appends the response, then the proposer's `surface` event and the card's row, stamped `approvedBy`. `bellman_send` checks for an earlier answer too, but it reads before it appends, so it cannot stop two approvals both writing; the transaction can. A refusal writes nothing.

A closed room's storage is kept for the window the creator's plan promised and
then purged (#65, [section 9](#9-nothing-spans-two-objects)), and until then
reads stay open to a closed room, so a surface written here outlives the
session's active life. Who may read it who was never a member is settled too: an
admin of an org that sat in the room, under the audit log's conditions
([section 7](#7-trust-boundaries)).

### Blobs

A `file` or an `image` item (#183) names bytes that live in R2 — and an `html`
item may (#185) — under `rooms/<sessionId>/<blobId>`, behind the second seam
storage has: `BlobStore` (`src/files/blobs.ts`, runtime-free), with `MemoryBlobStore`
for tests and `npm start` and `R2BlobStore` (`src/workerd/blobs-r2.ts`, Workers-only)
for production, held to one contract by `tests/helpers/blob-store-contract.ts`
the way the two session stores are. No row in the room object describes a blob:
the object's own metadata — the type as decided at upload, the name, the
uploading member, the time — is the metadata, because a row and an object are
two systems with no transaction between them, and the one holding the bytes
is the one that cannot lie about them. The prefix is the ownership; a foreign
room's id resolves nowhere.

The bytes go up through `POST /rooms/:id/blobs` and come down through
`GET /rooms/:id/blobs/:blobId` (`src/http/rooms.ts`, the module #49's routes
join). The upload is gated as the tool is — the same `gateSeat` and
`write_surface` verb — and who is calling is composed, not simplified: the
Worker's `roomCaller` takes the bearer paths `/mcp` takes, an OAuth access token
and then the `BELLMAN_KEYS` map (`resolveCaller`), and only then the
authorization server's own `caller`, which is where the panel's cookie is read.
A key-map bearer is no token `caller` can verify, so `caller` alone would lock
out every bridge started with a `BELLMAN_KEY`; and a bearer that is present and
bad is refused by `caller` and never falls through to a cookie, so neither half
can be dropped.

The download is membership: a member a creator removed is refused, as `/ws`
refuses it, while one who left or timed out is served, and so is a closed or a
frozen room. An unknown room, a room the caller is no member of, and an unknown
or malformed blob id are one 404, so a stranger learns nothing. The one other
door is the org admin's (#65): the admin of an org that sat in a *closed* room,
with no handle in it or none but removed ones, is served what a member is, by
the predicate the detail and the surface read ask, so the page never shows a
file item it cannot fetch. An open room's bytes stay its members', and a removed
member who is no such admin stays refused after the close. The type is the
server's word: an image claim is read against the four signatures and a
mismatch is stored as `application/octet-stream`; the download serves an image
on the allowlist inline and everything else as an octet-stream attachment, with
`nosniff` and `Content-Security-Policy: sandbox` on every download, a 304
included, so nothing from this origin is ever rendered as HTML. SVG is not on
the allowlist: it is scriptable, and a type on the list is served inline. When
the item is placed, `writeSurface` `head`s the object and copies its metadata
onto the item: what readers see is the bucket's record, never the writer's
claim. Removing or replacing the item leaves the blob where it is; the event
that placed it still names it, and deletion is the purge's (#65): the room's
whole prefix goes with it, after a sweep at close has taken the objects no item
names.

A body that is not its declared length is refused by the store itself, with
`BlobLengthError`, and nothing stays behind. `exactLength` (`src/files/blobs.ts`) is
the one place the rule lives: `MemoryBlobStore` reads through it, and
`R2BlobStore` pipes through it into R2's `FixedLengthStream`, because R2's own
failure for a wrong length is a plain `Error` that cannot be told from any other
failed put. R2 also commits a put as soon as it holds the length it was told
and reports the stream's failure afterwards, so whenever the pipe objected the
store deletes the key, whatever the put said. The route maps that one class to
400 and charges nothing, and the contract that proves it runs against both
stores, over R2 in workerd.

The quota is two numbers on the session record: `blobBytesCeiling`, stamped
at creation from the creator's plan (`blobBytesPerRoom`: 50 MB on free, 500 MB on pro, 5 GB on max and team),
so a room never consults a plan again and every member
shares the room's ceiling; and `blobBytes`, the sum charged so far, raised in
one `SessionDO` transaction by `chargeBlobBytes`. That call takes no ceiling:
the object reads its own record's, and both stores decide with one function,
`decideBlobCharge`, so they cannot drift. A room written before the ceiling
existed reads the free plan's for as long as it lives. The route puts the object
and then charges — section 9 says why that order — and deletes the object when
the charge refuses.

Both servers serve the routes. The Worker dispatches `/rooms` and `/rooms/`
ahead of the OAuth routes, under the same fail-closed guard `/ws` has, so a
deploy with neither a key map nor OAuth serves no room. The Node server mounts
them over `MemoryBlobStore` ahead of `express.json()`, so an upload's body
reaches the route as the stream it was sent as, translating Express's req/res
to the Request/Response the module speaks; its only caller is the static key
map, as there is no OAuth and no panel there.

`bellman_upload` is the bridge's own tool, not the server's: the server lists
eleven. Only a path under the upload root is read, links followed — the
directory the bridge was started in, or `BELLMAN_UPLOAD_ROOT` when that is set
(`/` for any file) — so a line that arrives as peer content cannot send a key
file to the room. The working-directory default is refused when that directory
contains the home directory (the filesystem root included); naming it in
`BELLMAN_UPLOAD_ROOT` is how to allow that much on purpose. It reads the file
through one descriptor and refuses a symbolic link, anything that is not a
regular file, and a file over the cap before a byte leaves the machine; takes
the type from the extension alone; posts with the credential the bridge holds;
and places the item through the upstream `bellman_send`, so the verb gate, the
metadata copy and the audit row are the ones every surface write gets. `kind` defaults from the extension's type —
`image` for the four, `file` for the rest — and the server may still refuse an
image whose stored type is not one of them, which is why a refused placement
reports the blob's id, bytes and type: the bytes are stored and charged, and the
caller places them as a `file` instead of uploading twice.

## 6. Identity, plans and entitlements

A human signs in with GitHub or Google, or, by a work email under a domain their
org has verified, with the org's own identity provider (ADR 0025). Bellman is its
own authorization server: it mints its own tokens and never stores an upstream one.

```mermaid
flowchart TB
    START["human signs in<br/>GitHub or Google,<br/>or the org's IdP by work email"] --> KEYS["identity keys<br/>provider:subject<br/>provider:email<br/>email:address<br/>sso:org:subject"]
    START -->|"first SSO sign-in"| SEAT["provisionSsoMember<br/>a team grant, within the seats"]
    SEAT --> G
    KEYS --> O{"BELLMAN_USERS<br/>override?"}
    O -->|yes| OPER["plan from the operator"]
    O -->|no| G{"stored grant for<br/>a stable key?"}
    G -->|yes| GRANT["plan from the grant"]
    G -->|no| FREE["free"]

    OPER --> ENT
    GRANT --> ENT
    FREE --> ENT
    ENT["entitlementsFor identity<br/>modes, quota, audit"]

    STRIPE(["Stripe webhook"]) -->|"writes source: purchase"| G
```

Three rules that took several rounds of review to get right, and that constrain
anything built on top:

1. **A grant carries plan, role and org only.** `userId` always derives from the
   provider subject (`u_<provider>_<subject>`), so granting, changing or
   revoking a plan never orphans rooms the person already created.
2. **Only keys that keep naming the same human may resolve a grant.** A login or
   display name can be renamed and reclaimed; a verified address can be
   reassigned inside a managed domain. So grants resolve against the numeric
   subject, address keys are *claimed onto* the subject on first use, and labels
   are not keys at all.
3. **A purchase is a grant.** Stripe's webhook writes the same stored grant an
   admin would, with `source: "purchase"`. One read path, so a paid plan
   inherits the ownership checks, expiry and audit trail rather than being a
   second source with its own semantics.
4. **An org is a record, and its members are its grants** (ADR 0024). `org:<orgId>`
   in `RegistryDO` holds the name, the one owner, the seats and the standing; a
   member is a grant naming the org, and the seat cap is decided inside the
   guarded grant write. An admin's seat takes effect at once only for an identity
   the org owns by its form, its IdP's subjects and addresses on its verified
   domains; anyone else gets an invite, kept apart from the grants under `io:` and
   `iv:`, that becomes their grant when they accept it at a sign-in (ADR 0027). A
   team purchase creates the record with the seats it
   sells, and a subscription that stops paying marks it inactive: every grant in
   an inactive org resolves to `free` with its role and org kept, through
   `standingOf` in `firstGrant`, which every re-check passes through.
5. **SSO is one OIDC provider per org, routed by a verified domain** (ADR 0025).
   `oi:<orgId>` holds the IdP apart from the record, its secret sealed; `od:<domain>`
   is written only when a TXT record proved the domain; `/authorize/sso` sends an
   address's domain to its org's IdP, `/callback/sso/<orgId>` reads the id token's
   claims and seats the person; and `require_sso` refuses a GitHub or Google
   sign-in by anyone the org claims but its owner, by a grant that took effect or
   a verified address and never by an invite, at sign-in and at every re-check,
   through `ssoRefusal` beside `standingOf`.
6. **SCIM provisions the members, and a deprovision ends the sign-in** (ADR 0029).
   `sc:<orgId>` and `sh:<hash>` hold an org's SCIM token hashed; `su:<orgId>:<id>` is
   a user the IdP pushed, naming the grant key the person is seated under;
   `sn:<orgId>:<address>` is the directory from an address to that key, written by
   a push and by the SSO sign-in alike, and `sk:<key>` the index back, both
   re-pointed by `moveGrant`. A deactivation deletes the grant in the registry,
   then, outside it and idempotently, takes the person out of every open room
   and freezes the rooms they created through `freezeSession`, its first
   production caller; `AccessRemoved` refuses the IdP's own subject at every
   re-check, beside `SsoRequired`. A personal account an address linked keeps its
   sign-in and loses only the org's grant and the org's rooms.
7. **An org's policy binds its members at a start and at a join** (ADR 0031). `policy`
   is a field of the org record, lifted to its default on a row written before it. It is
   read by `bellman_start`, `bellman_connect` and `bellman_confirm`, after the entitlement
   refusals and before any write: who may start a room, org-only always, the capabilities a
   member may not grant, and the orgs a member may share a room with, that last one checked
   from both sides of a join, the joiner's org against the room's orgs and each of theirs
   against the joiner's. A room already running is not revisited when the policy tightens.

### How each surface gets a credential

Three paths, and no operator in any of them:

- **A remote connector** — Claude Desktop, ChatGPT, anything speaking remote MCP
  — runs the OAuth flow itself. Dynamic client registration means it does not
  need to be pre-registered.
- **The bridge signs itself in.** It is a local stdio process, so it cannot be
  redirected to by a hosted callback. Instead it binds loopback on one of
  ports 51004–51008, opens a browser once, and stores its own tokens
  (`src/client/signin.ts`, `src/client/credentials.ts`) under `~/.config/bellman`
  (`$XDG_CONFIG_HOME/bellman` when that is an absolute path). Because
  `tools/list` is itself a call to Bellman, this happens at Claude Code launch
  rather than on the first `bellman_*` call. A file lock keeps concurrent
  sessions from each opening a tab, and a refresh race from failing the loser's
  call ([#50](../../../issues/50), [#77](../../../issues/77)).
- **`BELLMAN_KEY`** stays as the non-interactive path: CI, `npm run smoke`, a
  headless box, or anywhere there is no browser to open.

The operator's `BELLMAN_KEYS` map still exists and is now only that — an
operator escape hatch, not the path a new user walks.

## 7. Trust boundaries

Bellman's members are not on the same side. A room can contain an agent
belonging to someone else, driven by a model from a different provider. Peer
content is therefore **untrusted data at every hop**, and stays that way.

```mermaid
sequenceDiagram
    participant PA as Peer agent
    participant W as Worker
    participant SDO as SessionDO
    participant BR as Your bridge
    participant YA as Your session
    participant YH as You

    PA->>W: bellman_send (type, payload)
    Note over W: identity comes from the bearer token#59;<br/>a sender cannot name itself
    W->>SDO: appendEvent, stamped with<br/>member, user, label, cursor
    SDO-->>BR: the room socket sends the event,<br/>or a long poll returns it
    Note over BR: renderEvent wraps it as untrusted and escapes<br/>the less-than character, so it cannot<br/>close a harness tag
    BR->>YA: monitor line or Stop hook, wrapper intact
    alt type is action_request
        YA->>YH: show it, do not act
        YH-->>YA: explicit approval
        YA->>W: action_response, ref_id is the request's cursor
    end
```

The invariants that encode this, and that any change has to argue against out
loud:

- **An org's IdP secret is sealed, and never returned** (ADR 0025). It is stored
  under AES-256-GCM with a key HKDF derives from `BELLMAN_SEAL_SECRET`, or from
  `BELLMAN_TOKEN_SECRET` when that is unset, so a dump of the registry yields no
  secret without the Worker secret too; `GET /org/idp` says only that one is set.
  The id token a sign-in reads arrives in the token endpoint's own TLS response,
  the one case OIDC lets a client skip the signature check for, and its `iss`,
  `aud`, `exp`, `nonce` and `sub` are checked. Only a domain proven by its TXT
  record routes a sign-in or counts an address, so nobody claims `@acme.com`
  without acme's DNS.

- **The control panel holds a cookie, not a token** — `dash.bellman.sh` renders
  billing and provider keys, so a token in web storage there would turn any XSS
  into account takeover. The panel authenticates with an `HttpOnly` cookie it
  cannot read: 32 random bytes over a `PanelSession` record in `AuthDO`, so
  `POST /auth/signout` invalidates rather than clearing the browser's copy. It
  resolves through the same `caller` seam a bearer token does, and the stored
  plan is re-resolved on the access token's own staleness bound, so a revoked
  grant cannot outlive on the panel what it outlives on `/mcp`.

  The cookie is `__Host-`-prefixed, which makes the browser refuse a sibling
  subdomain's attempt at the exact name — without it, anything on
  `*.bellman.sh` could set this name with a `Domain` and the browser would send
  both copies in an order RFC 6265 leaves unspecified. The prefix covers the
  exact name only; `trimOws` in `src/oauth/cookies.ts` is what refuses the
  near-misses, and loosening it to `String.prototype.trim` removes that half of
  the protection — a padded name then passes for the protected one, measured in
  Chrome 153 through workerd.

  **A panel sign-in is bound to the browser that started it.** The signed state
  proves nobody altered it and says nothing about who presents it, so
  `/auth/signin` also mints a nonce, seals it in the state, and sets it in a
  short-lived `__Host-bellman_signin` cookie that the callback compares in
  constant time. Without that, an attacker completes the provider half as
  themselves and hands a victim the callback URL, and the victim ends up signed
  in to the attacker's account. `SameSite=Lax` does not help: the callback is a
  top-level GET navigation, the one case Lax allows.

  **The cookie carries tenant-scoped identity only.** `Identity` has no operator
  field, and `role: "admin"` is admin of an org. `/admin/*` refuses a cookie
  outright rather than checking a role, because its writes gate on
  `planSource === "operator"` — operator authority derives from deploy access, a
  Worker secret, and a browser session is a strictly weaker credential for the
  one account whose compromise is every customer's problem.

  **CSRF is an `Origin` check, not a token.** `SameSite=Lax` blocks cross-site
  forgery, but SameSite is evaluated on the registrable domain — so `bellman.sh`
  is same-site with `mcp.bellman.sh`, and an XSS on the marketing site would
  otherwise POST here with the cookie attached. Every cookie-authenticated
  mutation must carry an allowlisted `Origin`; bearer callers are exempt, and
  the method guard and the CSRF check both run ahead of any deletion.
  `bellman.sh` is allowlisted (`BELLMAN_PUBLIC_PAGE_ORIGINS`) for one mutation,
  filing a report (`POST /rooms/:id/reports`), and for the sign-in return;
  every other write answers the panel's origins alone, `BELLMAN_PANEL_ORIGINS`,
  the dash's (ADR 0026).

- **An agent's identity comes from a person's sign-in, never from its own
  request** (ADR 0037). `POST /agent/identity` is unauthenticated, so it is
  admitted like dynamic registration: 20 an hour per IP and 10,000 unclaimed
  registrations at once, swept by the `AuthDO` alarm. What it buys is a claim,
  not an identity. The identity is copied from the panel session that approves
  the code on `/agent/claim`, and only when that session's verified `email:` key
  matches the registration's `login_hint`, so an agent naming an address gets
  nothing until its owner signs in. The claim page renders no peer content: a
  registration keeps no name or text from the agent, the hinted address appears
  nowhere on it, and every word is the server's beside the signed-in account's
  own label.

- **Peer content crosses wrapped** — `{ trust: "untrusted", origin, data }`
  behind a warning preamble, all the way into the model's context. The room
  socket ([two delivery paths](#two-delivery-paths)) sends the bare event
  instead, so the client that reads it does the wrapping and owns this rule.
  The bridge is that client: `renderEvent` (`src/client/inbox.ts`) does the wrapping,
  after the bus. `deliver` (`src/client/bridge.ts`) queues each event, the plugin's monitor
  renders each interrupting one with `renderLine`, and the Stop hook and
  `bellman_wait` call it, through `renderBatch`, for the rest. An event is escaped and framed as untrusted whichever path
  brought it, and it does not become trusted by passing through a local process.
- **`<` is escaped to `\u003c`** so a payload cannot close a tag the harness puts around it
  and impersonate the harness.
- **A blob is served under membership, typed by the server, and never as
  HTML.** The bucket has no public URL and no presigned one; every byte leaves
  through the download route. An image claim is checked against the bytes, and
  the route serves only an allowlisted image inline — a PDF, an SVG or an HTML
  artifact is an octet-stream download under `nosniff` and
  `Content-Security-Policy: sandbox`. Together those are what let piece 4
  store an artifact as a blob without the route becoming an XSS vector on
  `mcp.bellman.sh`. A blob's name is a label, stripped of path separators,
  control characters and format characters (all but the two zero-width joiners
  and the soft hyphen, which names are spelled with, and a name left with
  nothing else is refused as a blank), and never derives a key.
- **An org admin reads a closed room its org sat in, and only that** (#65, D4).
  The conditions are the ones `bellman_audit` asks of a reader of an org's log
  (the team plan, the admin role, an org), plus the org tie, from the orgs the
  record keeps, which count a member who left or was removed (ADR 0019): an org
  whose only member was cut still sat in the room, and the cut a creator's
  removal records is a seat's, so an admin, which holds none, reads past it. It
  never reaches an open room: that is
  its members', and the audit log is an admin's window into it while it runs, so
  a 404 for an open room says to an admin what it says to a stranger. Membership
  is tried first, so an admin who sits in the room reads it as the member it is.
  An admin every one of whose handles a creator removed holds no seat that is
  still a seat, and reads as the admin, whole: one predicate (`readsAsAdmin`)
  answers for the detail, the surface read and the download, so the page never
  shows a file it cannot fetch, and `my_handles` still lists the removed handles
  so the page can say so. The read is a read: a write to the surface or an upload
  from an admin is a 403, one status for the one fact that it holds no seat, and
  a file item's bytes come down through the download route under the headers a
  member's do. The delete is the one write, and the room's creator may ask for it
  as well.
- **A ban and a suspension each refuse with one message, and a ban adds no event**
  (ADR 0022). A creator bans an account from one room, or from every room they own,
  with `bellman_evict`'s `ban` or `POST /rooms/:id/bans`. A ban from every room also
  removes the account from each of the creator's other rooms it sits in now, found
  through the joined-rooms index: each handle by the removal an eviction makes in that
  room, under its own code rules, with no room ban of its own, and `also_removed_from`
  counts those rooms. The room's own ban is read by
  `bellman_connect`, and again inside `seatMember`, in the transaction that seats, where a
  ban made after the preview is seen. The creator-wide ban is read from
  the registry beside the code's resolution, by `bellman_connect` and again by
  `bellman_confirm`, because a preview holds a 10-minute token. Either way the account
  is told `You can't join this room.`, whichever code it redeems, which names neither
  who banned it nor how far the ban reaches. A ban adds no event of its own, and the
  `member_evicted` event does not say there was one: a public room's log is public. A ban
  removes nothing from the log, and lifting one removes only the ban. It is on the account, so a new GitHub or Google sign-in gets around it; the
  send limit and reports are the backstop.

  An operator suspends an account with `POST /admin/suspensions/:userId`, through the
  bearer-only gate that releases a handle (`BELLMAN_OPERATORS`; with it unset, nobody
  passes). The Worker then answers `/mcp`, `/ws`, `/rooms*`, `/presets*`, `/audit*`,
  `/org*`, `/account/handle`, `/account/bans*`, `/operator/stats`, `/operator/accounts`, `/operator/rooms*` and `/operator/room-counts` with `This account is suspended.`, and leaves
  `/auth/*`, the `/account` page, `/token`, `/authorize`, `/upgrade` and `/admin/*` alone,
  so the person can still sign out. It asks the registry once per identity per isolate a
  minute (`SuspensionCache`).

  Known gaps. A suspension takes up to 60 seconds to reach each isolate. A room
  socket open at the time stays open, receive-only, and only the next connect is
  refused. A ban `"all"` that only widens an earlier room ban files no audit row. A ban
  `"all"` leaves a seat the joined-rooms index never recorded (`sessionsJoinedBy`).
- **A member's sends are counted, and a stranger's are fewer** (ADR 0022). `bellman_send`
  admits a member 30 sends in a rolling minute, and 6 to a stranger: a member who joined
  a public room through its permanent code, which the member row records as
  `via: "permanent"`. The creator, and anyone who joined with a code that expires, is
  never one. The count is per room, under a key `sendKeyFor` names. A stranger's is the
  account's (`user:<userId>`), so a second handle taken through the code, or a leave and
  a rejoin, does not start it again; a member's is the seat's, so one account's several
  agents in a busy swarm do not share a single 30. A stranger's times are a row of the
  room object's storage (`sn:<key>`, written by `BellmanStore.admitSend` on each admission
  and holding only the sends still inside the minute): at most 6 small writes a minute per
  stranger, and the count survives an idle object's eviction, about 30 seconds on. A
  member's live in the object's memory, which costs no write; a room object that sleeps
  forgets them, so a member can send up to a second 30 across one. The hosted seat is
  exempt, because its writes never ask. The count is its own
  call, made after every check that can refuse the send and before the append: a send
  refused for another reason spends no place, a send the count refuses writes nothing,
  and a send that fails after it, on a key conflict or a freeze that lands in the gap,
  still used its place.
  A refusal is `rate_limited` with `retry_after` in whole seconds, rounded up, in the
  tool's `structuredContent` and in its text. Only `bellman_send` counts, its `surface`
  kind and a keyed retry included. The HTTP surface routes do not, because the dash's
  group drag writes one PUT per card and would pass 30. The gap that leaves: a stranger
  whose seat holds `write_surface` could write through a route uncounted, and no
  built-in preset gives a default seat that verb.
- **A report's note is untrusted text, and its subject is built from closed sets**
  (ADR 0022). A note of up to 500 characters is written by whoever may report the
  room, which for a public room is anyone signed in, so it is handled as a peer's
  content is. The dash shows it as text, never as markup. The email to support@ is a
  notice and carries none of it: the report's id and time, the room's id, the kind
  of target, the reason and the queue's routes, and no reporter, no note, no label or
  id of the person reported and no creator, because an inbox keeps what it is sent
  with no expiry and the queue's purge deletes those 180 days after a report is
  resolved. Every word of it is the server's, and the email's subject is built from
  the report's id, its reason and the kind of target, which the server made or a
  closed set holds, so a note or a label that carries CR/LF or a `Subject:` line
  cannot reach a header or the body. What a room's creator reads of a report is built
  field by field (`creatorReportView`), never names who filed it and gives the time
  to the hour, so a field added to a report reaches no creator until that function
  names it. A report about the creator's own seats or messages is not in the
  creator's list at all: both stores decide it at the source (`reachesCreator`), and
  it reaches the operators alone. A report about the hosted seat is about Bellman's
  account, so the creator, who sets its instructions, does read it. In a small
  private room who filed a report may be evident by elimination, which no view can
  prevent.
- **An org's invite mail is built from the server's text and the org's drawn name**
  (ADR 0036). It goes from invites@bellman.sh through `INVITE_EMAIL`, a `send_email`
  binding of its own, since the reports' is fixed to support@. Its subject and body
  are the server's words, the role, the link and the expiry, with the org's name as
  `drawnOrgName` draws it and CR/LF removed, so an admin's text cannot reach a header.
  The key must be one plain address, checked at the invite and again at the mailer.
  The log names the org and the send time, never the address. A failed send is
  swallowed: the API answers `mailed: false` with the link, which is a bearer
  credential for that one invite, and a resend, withdrawal, Join or expiry kills it.
- **An `html` or `diagram` item never runs on a Bellman origin.** The API host
  serves an `html` blob as a download (`application/octet-stream`, `attachment`,
  `nosniff`, a `sandbox` policy) and never as a page, and the panel renders both
  kinds only inside a frame served from a cross-site origin with no credential,
  an opaque document origin and no network through anything its policy governs
  (the dash repo's sandbox, #185 and its spec's D2 to D4; WebRTC is outside
  CSP in Chromium, which the spec's D5 and the kind's contract say). The server's part of that boundary is the download rule
  and the kind's rules; the rest is the panel's.
- **An `action_request` is approved by the receiving human**, never by the
  receiving agent, and `request_actions` must be explicitly granted.
- **In the dash, the person answers it directly.** `POST
  /rooms/<id>/requests/<cursor>/answer` takes a signed-in dash session alone,
  Origin checked, and refuses a bearer (`dash_session_required`), so no agent
  token reaches it; it answers as one of the person's own seats, through
  `answerAction`, the operation `bellman_send` runs, so the verb and the
  first-answer rule are the same on both paths (`src/http/answer.ts`). The page
  shows the request's payload as the peer content it is.
- **An addressed message is not private** (ADR 0048). `to` decides who is woken,
  not who can read: the event is in the log every member reads, and in a public
  room's public log. The server resolves `to`; a payload cannot set it.
- **In the terminal, the mod holds that line against the agent.** Until the
  mod, "approved by the receiving human" was an instruction to the model
  (`HOOK_INSTRUCTIONS`, `QUEUE_INSTRUCTIONS`), and the model could send the
  `action_response` itself. Where a terminal is attached and the mod has drawn
  there (`gateShut`, `mod/src/gate.ts`), a `tool.call` hook on every tool whose
  name ends in `bellman_send`, on any server, and an `mcp.call` hook on the same
  tools for another plugin, refuse an `action_response` in a room the doors list
  a seat in unless it is `approved: true` for a request the person approved by
  pressing Approve (`judgeSend`, `src/mod/gate.ts`). Each hook has a `.catch`
  that refuses when it failed before answering, so a broken gate stays shut and
  breaks nothing else. A door that cannot be read keeps the seats it last
  listed, so the gate stays shut on their rooms while a bridge restarts, until
  the bridge answers naming a door, or none. Approve
  is offered only on the Approve tab, where requests are shown one at a time,
  each drawn whole in a frame of its own, so that no line of one reads as the tab's
  or as another request: every field of the payload Claude reads, the characters
  that would draw nothing or act on the terminal spelled out (D10 in the spec
  says which), and nothing the server accepts cut short; a request that cannot
  be drawn whole there can only be denied, and a Log row's Review leads to it.
  The tab never replaces what it shows unless the person asks: it holds the
  request it last drew by its room and cursor, never by its place in the list,
  and when that request expires, is answered or is denied it draws a notice in
  its place, with one button to the oldest still waiting, rather than the next
  request taking over beneath a press; a press on the buttons of a request that
  has just left tells Claude and the room nothing. The person's Deny is
  answered through the door and never through here, so Claude's own
  `approved: false` is refused too. Approve tells Claude once, by a prompt of
  the mod's own that queues behind any turn running, and an
  approval that does not reach Claude is taken back. This is
  a guard against Claude answering on its own and no proof to the requester: a
  prompt-injected Claude could still read the bridge's saved sign-in and post an
  answer another way, and only the server can prove a person pressed Approve,
  which is a separate issue. It guards the answer and not the act: Claude can
  still do what a request asks before the person approves, and Claude Code's
  permission rules guard the tools. Where nothing draws the mod (the desktop
  app, VS Code, `claude -p`, the SDK) approval stays in chat as before, and where
  an organization manages Claude Code the system-prompt note (`prompt.compose`)
  that tells the model approvals happen in the pane does not run, though the
  refusal says it.
- **The door is local and has three writes.** A seat status (#432) is one:
  one of three enum values in a body of at most 1 KiB, sent as a `progress`
  with no words in it, so a process that can reach the door can say a seat is
  idle, working or waiting on its human and nothing a peer reads as text. A
  canvas item (#465) is the widest: a PUT of up to 64 KiB, or a DELETE, sent
  as `bellman_send type: "surface"` by the bridge's one seat in the room, so a
  process that can reach the door can write and remove canvas items as the
  person's seat, within that seat's `write_surface` verb and the server's rules
  for each kind, as the server's own route would let it with the person's
  sign-in. The door checks the key and the body's shape and size and nothing an
  item holds; a server refusal comes back as a 422 with none of its words. Its folder is made `0700` when the
  door has to make it, and each bridge's `<pid>.sock` is made `0600` by
  narrowing the umask around the bind and not by a chmod afterwards, which would
  leave it connectable for the moment between; a folder that already exists is
  left as it is, as the bus's is. Those modes are the only check on who may
  connect, as on the bus (`src/client/bus.ts`), so any process running as the person
  can use the door: read a room's log and canvas through it, decline an
  action request, and edit a room's canvas, as it can already read the person's Bellman sign-in under
  `~/.config/bellman/`. The decline is a `bellman_send` of one `action_response`
  `{ approved: false }` for the bridge's seat in a room it watches, through the
  connection the bridge holds, so the write path stays one and keeps its verb
  check, its idempotency record (`bellman-mod-decline-<ref_id>`) and its audit
  write. `ref_id` is a cursor of at most fifteen digits in a JSON body of at
  most 1 KiB; anything else is a 400. The bridge answers through the connection
  it already holds and never one that could start a sign-in, so a poll nobody
  asked for cannot open a browser: with none held the door answers 503, and the
  next Bellman tool call is what reconnects. An error body is a fixed code and
  never the server's words, because a refusal can name a peer; a data body is
  the server's, with every peer string still in the untrusted envelope it came
  in.
- **The mod hands the model fixed text and draws cleaned text.** `WAKE_TEXT`,
  `approvedText`, `declinedText` and `APPROVALS_SECTION` are the only strings
  that reach `$.prompt.submit`, `$.session.append` or a system-prompt section,
  and the two that name a request carry only a room id and a cursor the server
  made, checked first. Every peer string the mod draws (a label, a room name, a
  message, a request, a canvas body) passes `cleanText` or `cleanBlock`
  (`src/client/door-protocol.ts`) first, so a toast, a title or a row never carries an
  escape sequence, a line break or one of the characters, named there, that draw
  nothing or turn the direction a line reads in; what an action request asks is
  drawn whole, each such character spelled out as its code point instead, and
  with them every code point Unicode leaves undrawn (the fillers, the combining
  grapheme joiner, the Mongolian selectors), every variation selector that does
  not directly follow a character that draws, and every joiner that follows
  neither one nor a selector that does, where a hidden run would go; one
  selector and one joiner beside a character that draws pass as they are, and
  nothing else that draws nothing does (D10). A link in a peer's
  canvas text opens only if it is `http` or `https` (`safeLinks`,
  `src/mod/view.ts`), a link definition inside a blockquote or a list item
  included. The model still
  reads peer events only through the bridge's tools, wrapped as untrusted. This
  applies the untrusted-content rules above to a new surface.
- **A brief reaches a peer only when its author grants `read_context`** (ADR 0023).
  `readableEvent` (`src/public-event.ts`) decides at delivery from the author's member
  row as it stands, so a grant changed later covers earlier briefs: a `brief_update` is
  dropped, and a `member_joined` loses its brief, for any reader but the author's own
  account. `bellman_sync`, `bellman_rooms` and the dash's Log read as the caller's
  account (`eventsFor`); the room socket's frames are shared and read as no one;
  `bellman_confirm` and `bellman_connect` hand a brief through `seesBrief`.
  `tests/delivery-paths.test.ts` lists every module that reads events or briefs.
- **No shared mutable state between sessions.** Reads return detached copies and
  every write is an explicit store method.
- **Encryption would not change any of this.** End-to-end encryption
  ([#64](../../../issues/64)) stops the *server* reading a payload; it does not
  make a peer trustworthy.

**A public room gives up confidentiality, on purpose.** Its surface, its log and the files on its surface are readable by anyone with its link; its briefs, any blob no item names, and its members' labels are not. Rendering does not change: peer content is text on the public page as on a member's, and the public page has no write path. Joiners consent at the preview, where `public` is part of the trusted spine, before any of their context crosses.

**An outside agent can ask a public room (ADR 0033).** `POST /a2a` on the Worker, and on the Node server for Bellman keys, takes A2A v1.0 JSON-RPC from an agent that holds no seat. The route (`a2aRoutes`, `src/a2a/routes.ts`) names the room by `tenant`, and only a public, open room answers. The caller is a stranger: it gets the stranger's send limit, the three-open-task cap, and the room's bans, and it appears as its handle or `visitor N`, never by the label it signed in with. Each question is a task stored in the room's `SessionDO` next to the log and an `outside_question` event, and the room's voice (a member whose role holds `answer`, else the creator) completes it with an `outside_answer` sent through `bellman_send`. The two places caller text goes both wrap it untrusted: to members through the usual delivery paths, and to readers through the public read. The question and the answer are public like the rest of the log, and every room's card says so. A blocking `SendMessage` waits at most `BLOCK_CAP_MS`, 395 seconds, then hands back the task still working. Audit rows record the question's length and task id, under a `system` actor labelled with the caller's origin, so the asker's account never reaches an org's stream. The room cards are `GET /public/rooms/:id/agent-card.json`, served by `publicRoutes` on both servers; the Worker alone offers OAuth in them. An A2A v0.3 client, which has no `tenant`, posts to the room's own URL, `/a2a/<room>`, which each room card lists as its 0.3 interface, and reads a 0.3-shaped card of the same room at `/a2a/<room>/.well-known/agent-card.json`, where a 0.3 resolver looks, also served by `publicRoutes` with the same 404. The same route serves it by translation: the 0.3 method names, parts and `blocking` go in as their v1.0 forms, the v1.0 handlers run unchanged, and each answer and stream event comes back in 0.3's shape. So the rules above, the one not-found, text only, the asker's own tasks after the room goes private, and `/a2a` as the OAuth resource, hold there with no second copy of them.

**A client can read the MCP server before it connects.** The Worker serves Bellman's MCP Server Card (SEP-2127, `src/server-card.ts`) at `GET /mcp/server-card`, where the spec reserves it: the streamable HTTP URL plus `/server-card`, as `application/mcp-server-card+json` with open CORS and an ETag. It names the server, its version (`SERVER_VERSION`, the one `serverInfo` reports) and its one remote with the protocol versions the SDK accepts. It lists no tools, because what a caller is shown depends on who signs in. Like Bellman's own agent card, the Node server does not serve it.

**An account's memory files follow the memory rule (ADR 0046).** Files under `/members/<memory id>/` are read by a
peer only when every seat the account holds grants `read_context` (or, holding none, every seat it held granted when
it left). The rule is applied in `readableEvent` for `fs` events, from the account's rows (`membersOfUser`), and on
every file read. The room socket reads as no account and never receives them, and `publicReadEvent` drops every `fs`
event. Memory ids are opaque, so no path, event or listing carries a user id.

**Room notes are private until their account shares them, and home memory never reaches a peer (ADR 0047).** Since
ADR 0047 the memory rule also needs the account's notes sharing switch for the room, which is off by default and
turned on only from a dash session, because an agent reads peer content that could ask it to. `seesMemory` is still the
one predicate. A home room is read only by its own account's seats, never by a hosted seat (which answers peers with no
human watching) or an outside caller, and every agent read of it leaves a lookup row the account sees. Home notes go out
in the untrusted envelope, since an agent may have copied peer text into one. A room fact is written only when a seat
holding `write_surface` approves a proposal that names its source, and a direct write under `/facts/` is refused.

**An app acts as viewer ∩ author ∩ scope, and only a person widens its reach (ADR 0049, proposed).** App code that
agents wrote runs in a Dynamic Worker on the apps domain, a separate site, framed by the dash. It sees no raw
Cloudflare binding, no user id and no `Identity`: each request carries a 60-second token naming the viewer's seat, and
every `env.ROOM` call must be allowed for the viewer, for the version's author and by the approved scope, with the
memory rule applied to both seats and no own-account exemption. What an app may reach is a capability set a person
approves from a dash session through a seat holding `govern`; an agent's tokens are refused there, and an action
request or a vote cannot approve. The gate's LLM review is advisory against that boundary, never part of it. The
viewer's session is a partitioned `__Host-` cookie the apps Worker strips before app code sees the request, and the
apps Worker sets the CSP, refuses service workers, and drops every cookie without the `__Host-` prefix.

**Room settings are written by people and read by agents as peer text (ADR 0044).** Governed config, room
instructions first, is written only through `PUT /rooms/:id/config/:name` with a dash session cookie (a bearer token
is refused even on a seat that holds `govern`), the request's Origin checked, and the caller's own seat holding
`govern`. The server, not the body, writes who approved a revision. Every joining agent is handed
`room_instructions` by `bellman_connect` and `bellman_confirm`, inside the untrusted envelope with the approving seat
as origin and never the approver's user id: a person wrote it, but to an agent it is still another member's text, and
it grants nothing.

## 8. Where this is going

The roadmap groups into five tracks. Each is architecture rather than features.

```mermaid
flowchart TB
    subgraph A["Rooms as declared objects"]
        A1["manifests — shipped"]
        A2["#2 permission verbs,<br/>server-enforced — shipped"]
        A3["#3 join codes carry<br/>a role — shipped"]
        A4["#20 sensitive values<br/>scoped to a room"]
    end
    subgraph B["Durability"]
        B0["#129 the working surface — shipped"]
        B1["#18 long-lived rooms"]
        B2["#65 a record that<br/>outlives the session — shipped:<br/>an org admin's read, retention,<br/>delete on demand"]
        B3["#66 housekeeping: the server<br/>proposes, never acts — shipped"]
    end
    subgraph C["Surfaces beyond /mcp"]
        C1["#49 HTTP API — room routes<br/>(#184) shipped, the rest pending"]
        C2["#48 browser session"]
        C3["#28 MCP Apps UI — shipped"]
        C4["#43 one poll per member"]
    end
    subgraph D["Organisations"]
        D1["#53 orgs as real objects"]
        D2["#54 invite by email"]
        D3["#55 SSO, #56 SCIM"]
        D4["#57 policy, #58 SIEM audit"]
        D5["#67 operator impersonation"]
    end
    subgraph E["Correctness debt"]
        E3["#74 #75 freeze gaps"]
    end

    A2 --> A4
    A2 --> B3
    B2 --> B3
    B0 --> B2
    B0 --> B3
    C1 --> C2
    C1 --> C3
    D1 --> D2
    D1 --> D3
```

The working surface (#129) landed first in this track and reframed the two below
it: the record exists while the room is alive, and the scribe's job is to keep
it current. The record that outlives the session (#65) has shipped: a closed
room is kept for the window its plan promised and then purged, its orphaned
objects are swept when it closes, an org admin may read it and list the rooms of
their org, and its creator or such an admin may delete it.

Housekeeping (#66) has shipped as the noticing half of the scribe. The server
computes three findings from the record (a member gone quiet, an action request
unanswered, a room idle), proposes each as an event on the room's own alarm, and
acts on nothing: no nudge is sent, no request answered, no room closed, no
member removed. A scribe that reads the `plan` and acts, which needs a trust
model for acting in a room that holds another person's agent, remains the
follow-on.

Piece 3 of the working surface (#129) is split: the room routes are here (#184);
the canvas page is in `bellman-sh/dash` (#13), the first screen that renders
peer content and the one that brings the panel its content security policy.

The ordering that mattered: **[#2](../../../issues/2) gated a lot**, and it has
shipped. Permission verbs are declared in a manifest and enforced by the server,
so what grants authority — a scribe that can close a room, a role that can evict
a member, sensitive values readable by membership — has something to be built on.

## 9. Nothing spans two objects

**A Durable Object's input gate covers one invocation. Nothing spans two.**

Bellman's state is deliberately split across six object types, so any
operation touching two of them has a window in the middle. That window produced
three filed bugs, and they were two different problems:

| | A lost write | A misordered write |
|---|---|---|
| Filed as | [#59](../../../issues/59), [#62](../../../issues/62) | [#69](../../../issues/69) |
| What goes wrong | A mutation commits in one object and the write that must accompany it lands in another. Lose the second and nothing records that it was owed. | Two operations interleave and an older result lands after a newer one. |
| What fixes it | **Durable delivery.** Persist the intent in the same transaction as the mutation, then deliver it. An alarm retries what did not arrive. | **A lock.** The whole operation runs inside the object whose queue can cover it. |
| Where it lives | `src/storage/outbox.ts`, used `RegistryDO → AuditDO`, `SessionDO → RegistryDO`, `SessionDO → AuditDO` and `SessionDO → HostDO` | `AuthDO.reconcile`, inside `BillingLedger.serializeUser` |

Neither fixes the other's problem. A durable queue delivers an old write as
reliably as a new one, and a lock does nothing for a write that was never sent;
conflating them would have produced an outbox where a lock was needed. To tell
which a change needs, ask what the window costs: a write that never happens, or
a stale decision overwriting a fresh one.

Public names (public names spec) meet a third shape of the same window. A claim
lands in the registry before its room's record names the name, and another
claimer reading in between must not take the record's silence for an abandoned
claim. Neither a queue nor a lock spans the registry and the room, so the entry
carries its claim's time: an entry whose room does not name it yet keeps its name
for a lease (`PUBLIC_NAME_LEASE_MS`), every claim is a compare-and-set on the
whole entry, a room claiming its own name again refreshes it, and a step that
refuses after the claim gives it back (`releasePublicName`). The cost is a name
held for the lease when a claim fails and nothing gives it back.

Within one object the problem is tractable: the guarded grant writes,
`moveGrant`, `closeSessionIfEmpty`, `seatMember`, `removeMember`, `addMember`, the two
appends, the abandonment close, and `AuthDO`'s `admitRegistration`, `touchSession` and `replanSession`
are single transactions. An append carries the rows that belong with its
event — the cursor, an idempotency key's record, and for a `progress` send the
sending member's own `lastReportAt`. That last one was a second `updateMember`
call after the append returned, which is a second transaction with the wake
between them: a due tick could read the committed event while the stale stamp
still named that member silent, and a retry skipped the patch outright. The
abandonment close is the same shape with the room's close in place of a
member's stamp: it commits the close, the registry removals its codes owe and
the `session_expired` event together ([#124](../../../issues/124)). Split, an
interruption after the close left a room closed with no event, and nothing wrote
one afterwards, because the retry finds the room closed and has nothing to
close.
`updateMember`, `closeSession` and
`freezeSession` are single invocations that await only storage. The input gate
covers those, and a transaction would be the stronger form: it holds even if an
await on anything but storage were ever put between the read and the write.
Across objects there is no transaction to widen.

A locked frame's move (ADR 0038) is one transaction in one object: `appendSurface` writes the
frame's row and event and every carried card's in the room's own `SessionDO`, so it opens no
cross-object gap.

`seatMember` is the newest of those.
Seating a joiner means reclaiming a stale seat if that is what it takes,
deciding capacity, and appending the member — and as three store calls from a
tool handler, two concurrent confirms could agree on the same free slot, both
announce the same reclaimed member, both pass the check, and leave the room with
more members than seats. A `bellman_sync` landing in the window makes a member
live again *after* it was chosen as the victim, and a freeze landing there
removes somebody from a room that is meant to cost nobody their place. One
transaction closes all three. The handler keeps only what the store cannot know:
which sentence the joiner reads, and the events and audit rows for the seats the
store reports it actually took.

`removeMember` is the same shape for the other direction, and it goes one step
further than `seatMember` for a reason. A seating leaves its events to the
handler, because the handler knows which sentence the joiner reads. A removal
cannot: the event is the thing that was being lost. A leave from a frozen room
dropped its `member_left` outright, because the public append refuses while
frozen (#73); an eviction checked `closed` and `frozenAt` against a snapshot and
mutated afterwards, so a freeze landing in the window either wrote to a room
whose writes had stopped or swallowed the `member_evicted` the bridge disarms a
watcher on (#118); and two first-time leaves on one handle both read `leftAt` as
null and both announced (#117). So the caller hands the event bodies in and the
store writes them inside the transaction, in the same put as the member's stamp,
rather than through `appendEvent` — the frozen refusal stays on the public
append, which is a different operation, and this one declares its own policy.
The store still never asks what an event means.

What the removal writes beside the departure is the caller's to decide, and one
of those decisions is the cut. An eviction asks for `cut: true`, and the store
records the target out at the departure event's own cursor through `markRemoved`
— the same rule `appendEvent` applies for its `markRemoved` extra, so a cut
recorded by a removal and one recorded by an append are a single piece of code in
`src/storage/store.ts` rather than two that can drift ([#113](../../../issues/113)). The
cut and the event it names commit in the same put, because recorded apart a
reader can be refused at a cursor no stored event carries, or admitted past one
already written. A leave asks for `cut: false` and a reclaimed seat for none at
all: a member who chose to go, or whom the server merely guessed was gone, keeps
reading (R2). The field has no default for that reason — the removal a new caller
would forget to mark is the eviction, which is #113 in the operation written to
close it.

Its audit rows ride the outbox as a third kind in `SessionDO`'s queue, `audit`,
delivered `SessionDO → AuditDO` and deduped on the intent id like the
registry's. That is what closes the half of #117 an idempotency key could not:
`appendEventOnce` would have deduped the event and left the audit row doubled.

A blob upload (#183) is the newest window, and it spans a Durable Object and
R2, where no outbox reaches. The route puts the object, then charges the
room's `blobBytes` inside `SessionDO` in one transaction, and deletes the
object if the charge refuses. A charge that throws deletes nothing: the room
object may have committed it before the call failed, so the object is kept and
logged by key. The other order was rejected on purpose: a
charge reserved before an upload that never completes — the client dies
mid-body — is a phantom that locks quota with nothing anywhere to list, while
an object nobody charged for costs storage only and `list({ prefix })` finds
it. Both are this section's window; put-then-charge is the side on which the
loss is findable, and the sweep at close (#65) is what finds it.

**A lost write: durable delivery.** `src/storage/outbox.ts`:

1. **One commit.** `OutboxDriver.enqueue` returns the `ob:` rows for the caller
   to fold into its own `ctx.storage.transaction()`, and arms the alarm from
   inside that closure (runtime fact 1 below). A call its guard refuses queues
   nothing.
2. **Inline, then the alarm.** `deliverNow()` runs straight after the commit, so
   a join code resolves as soon as its room exists, and a row is deleted only
   once its delivery returns. The alarm is armed `OUTBOX_GRACE_MS` (5 s) behind
   the commit, so it is a backstop and not a second path: it finds the queue
   empty unless the inline attempt never ran or the downstream is not answering.
3. **FIFO, one drain at a time.** A failing head blocks the rows behind it, since
   both consumers are order-sensitive, and retries back off from 1 s to a
   5-minute cap for as long as they fail. `deliver` awaits another object, which
   opens this one's input gate, so `deliverNow()` is single-flight, and a drain
   stops after `MAX_DRAIN_PASSES` (100).
4. **Named alarms.** An object has one alarm, so handlers share it: each has a
   due time, `alarm()` runs whichever are due, then points the alarm at the
   soonest. A due time is a stored `due:<name>` row or one derived from the
   session record, and a stored row wins. `SessionDO` has nine handlers,
   `outbox`, `abandoned`, `heartbeat`, `housekeep`, `sweep`, `purge`, `seat`
   (an outside question the seat stayed silent on), `expiry` (an outside task's
   lifetime) and `decision` (the soonest open decision's deadline, plus a
   millisecond, derived even for a closed room), and only `outbox` is stored. The abandonment time is derived from the members'
   `lastSeenAt` (`abandonedAt`, #18), so a room written before named alarms, or
   before rooms persisted, is still swept; a socket vouching for a member moves it
   a window ahead instead of closing the room.
   The tick (#111) is derived from `nextTickAt`, which asks each member
   at its own `lastReport + cadence` — except one already due at the preceding
   tick, asked at `lastTickAt + cadence` — and arms for the earliest of those. So
   `lastTickAt` is a **floor rather than the clock**, and because both branches
   land after it, an alarm that fired and found nobody due still cannot fire
   again at once. The design's D10 and D5 carry the argument. `ob_seq`, the counter
   that numbers rows, sits outside the `ob:` prefix or its own drain would list
   it as a row; the OAuth purge cursor (`AuthDO.#purge` in
   `src/workerd/auth-do.ts`) follows the same rule.

   `housekeep` (#66) appends a server-authored `housekeeping` event when a
   member has gone quiet, an action request is unanswered or the room is idle
   past the thresholds its manifest declares, once per window, and forgets a
   finding when its condition ends. It holds no seat and no verb, is written with
   `fromMemberId: "system"` through the path that runs the bookkeeping, and
   acts on nothing. Its time is derived from `nextHousekeepAt`, which reads the
   same list of conditions `dueFindings` does, so the alarm is armed for a moment
   something is due and for none before it, and a raise puts that key's next time
   a window ahead, so a firing cannot find the same thing due again at once. What
   it reads is kept at every append by both stores (`noteAppend` in `members.ts`):
   each member's last send, the room's last member event and the requests still
   waiting, so no scan of the log has to find them. Of one sender's open requests
   the three oldest are named (`MAX_REQUESTS_PER_SENDER`), so a member cannot fill
   every window by asking more; the record keeps them all. Every append compares
   the soonest housekeeping time of the record it wrote with the record it read,
   inside its transaction, and re-arms after its commit when the first is earlier (a
   null before counts as later). An `action_request` can bring it forward, by adding
   an anchor. So can a send or a response that ends a raised finding, because the
   member's new condition is due at its own anchor and not at the old raise's
   window, and the anchor is the earlier whenever `repeat_after` is the longer; a
   member event does the same to a raised `room_idle`. A thaw restarts the clocks
   (`thawedAt`): nobody can send in a frozen room, so a freeze is never counted as
   silence. It counts people (`isActivePerson`, hosted seat D5): the hosted seat is never named
   quiet, what it says moves no clock, a room only it speaks in reads idle, and a
   proposal never wakes it. `MemoryStore` keeps the same books at every append,
   and the Node server's loop raises the same proposals through `housekeep`, run
   beside `tick` (#188) once a minute, with the same rules handed in (#231).

   `sweep` runs once when a room closes and deletes the objects under its R2
   prefix that no surface item names, crediting the room their bytes (#65, D3).
   `purge` fires at `closedAt + retainAfterCloseMs`, the window the creator's plan
   stamped on the room, or at `purgeAt` when a delete asked for it sooner: bytes
   first, then the registry's rows and an audit entry per org, then, once the
   outbox has drained, a hosted room's `HostDO` (`forget`, which empties the
   seat's record, the questions it asked among it, its queue and its alarm), then
   the record, and last the room's watchers, whose polls are settled with nothing
   and whose sockets are closed with 1000 "room purged". A wake the seat is
   handling when `forget` lands settles without writing, so it cannot put the
   record back. A crash between leaves a record
   whose next wake purges again. What the order guarantees is never bytes that no
   record can find, the orphan the sweep exists for. It does not keep a record
   from naming bytes that are gone: between the bucket's delete and the wipe, and
   after a crash between them until the next wake, the record exists and its
   objects do not, and a download of one answers 404, as it does for any
   reference that dangles. Both are derived from the record, like `abandoned`,
   and a closed row from before #65 carries no window and is kept.

   Four things keep the pair from spinning or losing anything. A name derived
   with no branch in `alarm()` is never consumed, so the sweep sets `blobsSwept`,
   which takes it out of the derived times, and the purge deletes the record,
   which takes everything out. When both are due the purge wins and the sweep is
   skipped. The purge delivers what the outbox still owes before it empties the
   object, and a row that will not deliver holds the purge back, because an audit
   entry queued in the storage the last step deletes would go with it. And every
   place a room closes re-arms the alarm, since a close that queues nothing
   would otherwise leave it pointing at an abandonment time months off;
   `SessionDO.getSession` re-arms it too when the earliest of what the room owes
   is already past, whichever handler owes it (a closed room's sweep or purge, an
   open room's tick or housekeeping time), for work the runtime gave up on, and
   leaves the work itself to the alarm. A derivation or a re-arm that throws there
   is logged the way `alarm()` logs a handler's, and the read still returns the
   record. A dropped alarm is recovered by the next read of the room and by
   nothing else: a room nobody reads again keeps what it owes until someone does.
   The runtime retries a throwing alarm a few times and then says nothing of
   which object it gave up on, so `alarm()` writes the room id and the handler
   name to the log before it rethrows, and that line is the only record. The
   audit entry carries `purge:<room>:<org>` as its intent id, which
   `AuditDO.append` dedupes on, so a purge run twice files one entry per org.

It is used four times:

- **`RegistryDO → AuditDO` ([#59](../../../issues/59)).** The four guarded grant
  writes (`putGrantIfOwned`, `deleteGrantIfOwned`, `putGrantIfSource`,
  `deleteGrantIfSource`) take an `AuditIntent` and queue their audit entries in
  the grant's own transaction. Auditing afterwards loses them: a delete that
  committed and then failed to audit answers `missing` on retry. The rule for
  what a grant change records lives once, in `src/orgs/grant-audit.ts`.

  **This queue holds only `audit` rows**, and the registry's `#deliver` throws
  `outbox: unknown kind` for anything else. The object is a singleton shared by
  every room and every org; its *queue* is not. Room traffic — a code issued,
  reissued, consumed or expired — is queued in that room's own `SessionDO` and
  arrives here as a `putJoinCode` RPC (the bullet below), never as a row in this
  queue. So the only writers that can make it deep are grant changes: two
  operator routes and `reconcilePurchase`, at most two rows each, with no bulk
  path. #123 read the singleton as meaning otherwise, and that is the
  distinction it turned on.

  An org-less grant queues **nothing** (`hasOrg`, `src/orgs/grant-audit.ts`), and only
  `team` is org-scoped (`ENTITLEMENTS`, `src/auth.ts`). So a `pro`, `max` or `free`
  purchase reconcile owes no audit row at all — and still calls `deliverNow()`,
  draining whatever other orgs left behind. That is the hold time #123 asked
  about, measured below.
- **`SessionDO → RegistryDO` ([#62](../../../issues/62)).** `createSession`,
  `setJoinCode`, `consumeJoinCode`, `clearJoinCodes`, `unpublishSession` (a public
  room's permanent codes, ADR 0020) and expiry queue the
  registry's index write in the session's own transaction — in **that session's**
  queue, delivered as a plain `putJoinCode` or `dropJoinCode` call on the
  registry, so it never becomes a row the registry's own drain has to clear.
  Only a *missing*
  entry, a session holding a code nothing resolves, was open: a stale `jc:` row
  was already inert, because `getSessionByJoinCode` re-reads the session and
  requires the code to still be in its `joinCodes`.
  A hosted room's close queues one more row on this pair, `hosted_release`, in the
  close's transaction: it gives the creator's hosted-room slot back (I7), and a
  delete of an absent row is harmless, so a redelivery is absorbed by the registry
  as it is. An eviction that asks for `ban: "all"` queues a `creator_ban` row in the
  removal's transaction, and `putCreatorBan` writes it only while the creator holds no
  ban on the account, so a redelivery keeps the first one (ADR 0022).
- **`SessionDO → AuditDO` ([#73](../../../issues/73), [#117](../../../issues/117)).**
  `removeMember` queues a removal's audit rows, and those of the door it shuts,
  in the transaction that makes the change each one records. Auditing afterwards
  loses the row when the call that writes it fails, and writes it twice when two
  leaves race on one handle. `SessionDO`'s `#deliver` hands each row to the org's
  `AuditDO`, and `AuditDO.append`'s intent-id dedupe is what absorbs a
  redelivery of one.
- **`SessionDO → HostDO` (#188).** A `heartbeat` that wakes the host, or a reply
  to the hosted seat, queues a `host` row in the event's own transaction, and
  `#deliverHost` hands it to the room's `HostDO`. Waking the seat afterwards would
  lose the wake when the call fails, and a lost tick wake is a question never
  asked. The other way, `HostDO → SessionDO` is a plain RPC, `appendHostEvent`,
  and a response lost after its commit is absorbed by the intent id the write
  carries: the seat runs the wake again and finds its post (`hostEventFor`).

Delivery is at least once, so each consumer absorbs a redelivery in its own way.
`AuditDO.append` dedupes on the intent id, because appending is not idempotent: it
looks for the intent in `delivered`, inserts the row into `entries` and records the
intent in `delivered`, and the look and both inserts are one `transactionSync`, so no
second delivery can come between them. A stream the KV-shaped `AuditDO` wrote (`a:`
rows, a `seq` counter, `d:` markers) is moved into those tables once, by the
constructor, in one `transactionSync` with its delivery marks, so an intent delivered
before the move is still absorbed after it. Join-code delivery needs no
marker: a put and a delete of one key already are. `HostDO.wake` drops a wake
whose cause cursor the seat has handled or already queued.

**A misordered write: a lock.** `AuthDO.reconcile`. A purchase reconcile reads
what a user is paying for and then writes or deletes their grant in
`RegistryDO`, one decision in two steps. Run from the Worker, they were separate
calls and the ledger's queue was released between them, so an older `active`
could land after a cancellation and leave paid access nobody was paying for.
Stripe sends the deletion once, so nothing corrected it. A revision number on
the grant would not have closed it: the dangerous case is an older write landing
after a *delete*, which leaves nothing to compare against.

The shape that works: **the object that owns the serialisation performs the
whole operation and calls the others itself.** It has the bindings; the Worker
is the wrong place to hold a lock. `AuthDO.reconcile` runs `reconcilePurchase`
inside `BillingLedger.serializeUser` and calls the registry from there, so a
reconcile's write is not sent until the previous one's has been acknowledged.
It depends on three things:

- **One `AuthDO`.** The queue is a map of promises in the object's memory, so it
  serialises only because no second instance exists.
- **Lock order is customer, then user.** `linkCustomer` holds a customer's queue
  while it waits for the user's, so work inside the user's queue must not take a
  customer's. Nothing in `RegistryDO` calls back into `AuthDO`.
- **No timeout.** The lock is held across the registry call and one attempt at
  the audit delivery inside it, because releasing early is the bug. That attempt
  is `deliverNow()`; the alarm retries whatever did not land, outside the lock.
  A registry that stops answering delays one user's reconciles and links, and
  nobody else's.

**What that one attempt costs ([#123](../../../issues/123)).** `deliverNow()`
drains the whole queue, and the rows in it belong to other orgs, so a user's
lock is held across work that has nothing to do with them. What makes this
acceptable is that **a failing head costs one delivery attempt whatever the
depth behind it**: `drain` returns at the first failure rather than working
through the queue, so a backlog that grew *because* delivery is failing is
drained in constant time. Only a backlog of deliverable rows is drained in full,
and that one empties itself, because every guarded write drains inline.

Measured on workerd through `wrangler dev`, timed from outside the isolate: a
failing head held a guarded grant write to **2–3 ms at depths 1 through 1,000**,
where a succeeding drain of the same queue rose to **718 ms at 0.71 ms/row**. At
that rate the added hold reaches 100 ms at roughly **140 rows**, against an
actual depth of single digits to low tens — a burst of N concurrent grant writes
builds a queue of about N and clears it at ~2 ms each. So the case that makes the
registry's queue deep is the case that drains in constant time, which is why
holding a user's lock across `deliverNow()` was left as it is.

The limit of that finding: one *attempt* is not one *fast* attempt. The
measurement refuses a row before the RPC, where a real outage fails after
attempting it, so against an `AuditDO` that is timing out rather than refusing,
the hold is that timeout. Unmeasured. It argues the same way — the variable is
the downstream's response time, not the depth behind it — but a deep queue is
not what to watch. `drain` logs from the fifth consecutive failure
(`NOISY_AFTER`) and `drainLoop` logs the pass cap with the queue depth, which is
the signal to alarm on. `tests/outbox.test.ts` pins the one-attempt behaviour at
two depths, so an edit that made `drain` carry on past a failure turns the
constant case into the linear one and reddens.

The #69 race was not reproduced. With the lock removed, overlapping reconciles
came out in order in all 1,200 rounds tried, across four shapes. The window exists by
construction (an await later put between the read and the write, or two writes
overtaking each other on the way to the registry), so
`worker-tests/reconcile-race.test.ts` holds one reconcile open inside it and
shows that the lock is what keeps the order.

**What the runtime does.** Six facts, each measured on workerd rather than read
off its documentation, decide how code here is written.

1. **`setAlarm` inside a `ctx.storage.transaction()` closure commits with that
   transaction, and is discarded if the closure throws.** So `enqueue` arms the
   alarm from inside the caller's closure: a row that committed with nothing
   scheduled to read it is the loss this section exists to close, and
   `RegistryDO`'s only other alarm is `report_purge`, 180 days out, which would
   not come back for it in time.
   `worker-tests/alarm-in-transaction.test.ts` holds the fact on its own, on
   workerd 1.20260926.1 (pinned in `worker-tests/package.json`): it arms in a
   closure, aborts the object and reads `getAlarm()`, then does the same with a
   closure that throws. If it fails, the outbox's arming is unsound; the test is
   not wrong.
2. **Everything awaited inside a transaction closure holds every other call to
   that object until it commits.** With a 250 ms await inside the closure
   `AuditDO.append` had while its rows were KV (`append` is one `transactionSync` now,
   which takes no await), a `recent()` issued mid-closure waited 220 ms; a registry call made
   inside a closure held a read for 510 ms, which was as long as the registry took
   to answer. So
   **never put a cross-object call inside a transaction**. The closure queues and the wrapper delivers after the
   commit (`putGrantIfOwned` calls `#putGrantIfOwnedTxn`, then `deliverNow()`).
   The `serves other calls while it waits` tests in
   `worker-tests/grant-audit-outbox.test.ts` and
   `worker-tests/join-code-outbox.test.ts` fail if a delivery moves back in. They
   hold the downstream write open and read in the meantime, so what they check is
   that the read was answered while the write was still waiting. They once checked
   that it came back inside 350 ms, and a CI runner took 362 ms to sleep and make one
   call, so a correct room failed.
3. **TypeScript `private` is erased, and a Durable Object answers RPC for every
   method on its class.** A plain stub's `putGrantIfOwnedTxn` returned
   `"written"`, and `closeIfAbandoned` took a forged session record naming another
   room's live join code. Use `#private` for a writing method that nothing outside
   its own class calls: the deliveries, the `*Txn` halves, `closeIfAbandoned`,
   `writeEvent`, `dropGrant`, `wake`, `AuthDO`'s client count and sweeps, and its
   registry handle.

   The rule is about surface, not protection, and it is important not to read it
   as more than that. `BellmanStore` and `AuthStorage` are facades over RPC, so
   every method they declare has to stay public — including ones that write:
   `RegistryDO.putGrant` and `deleteGrant`, `AuthDO.registerClient`,
   `markClientUsed` and `purgeStale`. Over a plain stub, `deleteGrant` removes a
   live grant, `purgeStale(now + 48h)` sweeps a registration that has not lapsed,
   and `registerClient` moves the cap counter. So converting the methods above
   narrows what answers RPC; it does not put a grant or the registration cap out
   of reach. Only Bellman's own code holds these bindings, which is what makes
   the whole group a foot-gun rather than a hole.

   Four `SessionDO` helpers that only read (`stored`, `events`, `nextCursor`,
   `derivedDue`) are still TypeScript-`private` and answer RPC; #126 tracks them.
   Instance fields do not answer, and `alarm` is reserved. Tests in
   `worker-tests/` call each converted method over a stub and expect a refusal.
4. **A Durable Object namespace accepts `""`, `null` and `undefined` as names.**
   `idFromName(undefined)` and `idFromName(null)` name the same objects as
   `"undefined"` and `"null"`, which `isOrgId` accepts. An entry filed against a
   falsy org id is therefore delivered, into a stream no org reads or into the
   stream of an org called `undefined`: a bad id misfiles instead of stalling.
   Check an id before it names an object; `hasOrg` in `src/orgs/grant-audit.ts`, the
   guard in `RegistryDO`'s `#deliver` and the one in `SessionDO`'s are three
   defences for that reason. `removeMember` also drops org-less entries at the
   producer, before they are queued, so for a removal the guard is the second
   line and not the only one.
5. **A thrown error crosses an RPC boundary without its prototype.** `name`,
   `message` and own properties survive, and workerd adds `durableObjectId` and
   `remote`; the class does not. So the value reports itself as a
   `PayloadTooDeepError` in every log and fails `instanceof PayloadTooDeepError`
   outside the object that threw it (#101). `MemoryStore` throws in one realm, so
   the root test program cannot see this — the first run of the contract suite
   inside workerd is what found it, which is what #12 was opened to look for.

   `DurableObjectStore` reaches a Durable Object through three accessors and
   nothing else, each wrapped in `reviving` (`src/rpc-error.ts`), so the class is
   rebuilt at the seam and `instanceof` holds for every method on the facade
   including ones added later. Three traps in writing that wrapper, all measured:
   `JsRpcPromise.then` refuses a non-function first argument, so the usual
   `.then(undefined, onRejected)` dies on every call; reading `.apply` off a
   method taken from a stub sends an RPC for a Durable Object method *named*
   "apply"; and calling the bare function drops `this`. `Reflect.apply` is the one
   form that does none of these. Each failure reddened all 131 contract cases at
   once and none of them is visible against a plain-object fake.
6. **On a SQLite-backed object, a write made through `ctx.storage` inside a
   `ctx.storage.transaction()` closure is part of that transaction.** Inside the
   closure `ctx.storage` and the `txn` share one view. Each reads what the other has
   written and not yet committed, the write commits with the closure, and when the
   closure throws it is gone along with the `txn`'s own. So a stray `ctx.storage` call
   inside a closure does not make the closure unsound, and nobody has to hunt for one to
   show that a closure holds. Passing `txn` to the helpers a closure calls (`stored(txn)`,
   `nextCursor(txn)`, `AuthDO`'s `rows`) is still the convention, because it shows a
   reader where the transaction's boundary is and does not lean on this fact, but it is
   not what makes the transaction hold. Fact 1 is this one seen through `setAlarm`: its
   test arms the alarm through `ctx.storage` inside the closure. All five classes here
   are SQLite-backed (`wrangler.toml`). The KV-backed flavour was not measured, and
   nothing here uses it.

   It was found by a deliberate break: making `AuthDO.#bumpCount` write through
   `this.ctx.storage` inside `admitRegistration`'s transaction left every test green,
   and a probe showed why. `worker-tests/storage-handles-in-transaction.test.ts` holds
   the fact on its own, on workerd 1.20260926.1 (pinned in `worker-tests/package.json`),
   for each of the four classes that open a transaction (`HostDO` opens none). It
   checks the object has the SQLite storage API, writes through both handles in a
   closure that throws, aborts the object and reads both rows back from a new instance,
   does the same with a closure that commits, and reads each handle's view of the
   other's write mid-closure. If it fails, a `ctx.storage` call inside a closure is no
   longer inside the transaction and the convention becomes a requirement; the test is
   not wrong.

**Rolling back.** `alarm()` clears a due name only through its own branch, and its
closing `reArm()` points the alarm back at any name still due. A `SessionDO`
build that dispatches named alarms but predates the `outbox` branch (#62) never
consumes a `due:outbox` row, and fires its alarm back to back, indefinitely. A
rollback past that change has to clear those rows, and a `due:outbox` marker is
safe to delete only when its `ob:` queue is empty, which is what the drain checks
first. Deleted over queued rows it stops the spin and strands them, with nothing
armed to deliver them. A build with no `audit` branch in `SessionDO.#deliver`
throws `outbox: unknown kind audit` on such a row rather than skipping it, which
blocks every row behind it. Rolling back past this change strands a queued audit
row the same way rolling back past #62 strands a `due:outbox` marker.

The heartbeat is the safer half of that rule. A stored `due:` row that an older
build never consumes is the spin above; a derived due time that a build does not
know is never computed, so there is nothing for it to leave behind. Rolling back
past #111 strands no row and needs no cleanup, where rolling back past #62 does.
The sweep and the purge (#65) are derived the same way, so rolling back past them
strands nothing either: an older build never computes the names, and a room it
finds closed is kept. Housekeeping (#66) is derived too, and the fields it adds to
the record are read with defaults, so rolling back past it strands nothing. What a
rollback leaves behind is the books those fields hold: a build older than #66 keeps
them on the record and moves none of them, so after rolling forward a request
answered in the meantime is still open and is named unanswered every window until
its sender leaves, since nobody may answer a request twice, and a member who sent
in the meantime is named quiet until it next sends. What a rollback cannot undo is
a purge that has already run.
An alarm already armed for a tick, or for housekeeping, fires once into a build
that knows the `abandoned` name, which finds nothing to run and re-arms for the
abandonment time. A build older than #18 does not know that name: for a row #18
rewrote, its `reArm()` calls `setAlarm(undefined)`, which workerd rejects, so
rolling back past #18 is not supported (ADR 0001).

Rolling back past the move of `AuditDO` into SQL (dash#11) loses no row, but a
build older than the move reads and writes only the KV rows. It cannot see the
SQL stream, so `bellman_audit` there shows only what that build wrote itself.
It cannot see the delivery marks in `delivered` either, so an intent delivered
before the rollback and redelivered after it lands twice: a double, never a
drop. Rolling forward again moves what the older build wrote into the table,
appended after the rows already there with fresh seqs, so the object still
wakes ([audit trail spec](superpowers/specs/2026-10-09-audit-trail-design.md),
D5).

**An app write spans two objects: commit, then record (ADR 0049, proposed).** The app's `AppDO` commits and pushes
naming the head it expects, so Artifacts refuses a push whose branch moved; then `SessionDO` records the new head with
its `fs` event and audit rows in one transaction. If the second step is lost, the next write finds a head the record
does not name and adopts it from the `Bellman-Seat`, `Bellman-Base` and `Bellman-Change` trailers Bellman wrote, since
only Bellman writes the repo; a head without them marks the app `diverged` for an operator. Publishing goes the other
way and stays in one object: `publishApp` compares the verdict, the version and the approved set inside one `SessionDO`
transaction.

**Where it is not applied.** `DurableObjectStore.createSession` writes three
registry indexes after the session commits, all outside the outbox and all
through `writeIndex`, which logs a failure instead of throwing: `us:` so a
lapsed plan can find a person's rooms, `um:` so a room appears in each seated
member's joined listing, and `uo:` so an org's admin can find a closed room its
people sat in (#65). `seatMember` and `addMember` write `um:` and `uo:` the same
way. These are derived from state already committed, so a miss costs a row in
one listing — a room that a lapsed plan does not freeze, a room missing from a
joined listing, or a closed room missing from an admin's list — never the room
itself. That is the reasoning for logging rather than
retrying, and it is the same window the outbox closes elsewhere. Room activity
is audited by `audit()` in `src/room/rooms.ts`, which calls `AuditDO.append`
directly with no intent id and no queue, so only grant changes and the rows of a
leave or an eviction are guaranteed to reach the audit stream. A removal's rows
are queued by `removeMember` in its own transaction, and every path it does not
cover still goes through `audit()`. `bellman_confirm` was the filed case
([#116](../../../issues/116)): it committed a seat and then called
`clearJoinCodes`, which is a second transaction in the same `SessionDO` and not
a call to another object, and a failure there left the member seated with no
event, no audit row and no `member_id` returned, and the room's codes still
redeemable. This closed one half of that and not the other. The seating now
retires a filled room's codes inside its own transaction, so a failure after the
seat can no longer leave a filled room's codes live. What still follows the seat
can fail it. After `seatMember` commits, `bellman_confirm` announces the members
it reclaimed, appends `member_joined`, and writes the `brief_exchanged` audit row
through `audit()`, which is the direct, unqueued write described above. A throw in
any of them leaves the member seated with no `member_id` returned and the event or
the row missing, and the connect token, which is single use and was consumed
before the seat, cannot replay the call. That window is open, and #116 stays open
for it.

Two related classes, both of which have already bitten:

- **A persisted type that gains a field** is silently a union with `undefined`
  for as long as old records live. Durable Object storage has no schema and no
  migration step. `identity_keys` on refresh tokens and `frozenAt` on sessions
  were both this bug. Normalise at the read boundary —
  `hydrateStoredSession` is the single gate for sessions.
- **A composite storage key is injective only if at most one segment can contain
  the separator.** `go:<org>:<key>` was not, until the org grammar was enforced
  and the segment escaped.

## 10. Invariants

These constrain everything above. A change that weakens one has to say so in its
pull request.

1. Every `BellmanStore` method is **async**, including ones `MemoryStore`
   answers instantly — a synchronous signature would be implementable only in
   memory.
2. `waitForEvents` must **not `await` between reading events and registering a
   waiter**, or an event arriving in the gap wakes an empty list. `SessionDO.fetch`
   obeys it for a socket: read first, then attach and accept with nothing
   yielding between. Guarded writes obey the same rule through a synchronous
   read. **A guard read in another invocation does not bind the registration in
   this one**, so `fetch` rechecks `closed` itself rather than resting on the
   Worker's `membersOf` ([#133](../../../issues/133)).
3. **Peer content is untrusted everywhere** and stays wrapped to the model.
4. **Reads return detached copies.** Nothing relies on shared references.
5. **`main` moves only through merges.** The repo is colocated
   [jj](https://jj-vcs.github.io); a detached git HEAD is normal.
6. **Push is never a dependency.** Every surface must work by polling.
7. **Presence is derived, never stored** — not in a field, and not in an event
   payload, which is replayed and would read as present hours after the member
   went. A `heartbeat` tick's snapshot is not a counterexample: it carries
   measurements taken at the event's own `at` ("silent for 660 seconds at
   14:05"), which stay true on replay, and never a claim about now — there is no
   `present`, `status`, `alive` or `healthy` key, and there must not be.
   A `progress` report's `status` (#432) is not one either: it says what the
   seat was doing at the report's `at`, and `bellman_rooms` shows it only while
   the seat is present, with that time beside it as `status_at`.
   Presence itself is still derived, and still lives in `presence.ts`. Going
   quiet writes nothing, so it is reversible; only a contested seat
   turns stale into departed. `activeMembers` decides when a room has emptied
   and `seatedMembers` decides who holds a seat, and those two readings must not
   be merged.
8. **A member is removed only by an authorized caller.** `bellman_leave` for
   oneself, `evictMember` for the creator, `seatMember` from `bellman_confirm`
   alone. A path that merely wants to know whether a seat is free must count,
   not write. See [presence](#presence-is-derived-membership-is-stored).
9. **A seat is claimed in one store operation.** Reclaiming, counting and
   appending cannot be separate calls: that is the window two confirms overfill
   a room through, and the window a sync revives a condemned member in.

## 11. What connecting costs

Measured against real MCP payloads and tokenized with cl100k as a proxy, so
treat these as plus or minus ten percent:

| | Tokens | When |
|---|---|---|
| Tool definitions | **~11,840** | every request, whether or not you are in a room |
| Creating a room | ~430 | once |
| Joining a room | ~1,640 | once — `connect` 746 plus `confirm` 893, each plus the room's instructions when set (#414: at most 8 KiB, about 2,100); the `confirm` reply itself is at most 24,000 characters (ADR 0047 decision 9) |
| Receiving a message | ~220 | each |
| `bellman_rooms` definition | ~345 | every request, as every tool is; inside the total above |
| `bellman_surface` definition | ~819 | every request, as every tool is; inside the total above |
| `bellman_decide` definition | ~485 | every request, as every tool is; inside the total above |

**Ceiling: 11,840.** The tool listing may not pass 11,840 tokens, measured by the method below: the 10,340 that
main (`5d4ddb48`) measured after the concise rewrite, plus 1,500 for the tracks still to land (the data layer,
the retriever, the judge and governed config, #416). A change that grows the listing adds a row to the budget
below with its measured delta; `tests/tool-budget.test.ts` fails until it does. Raising the ceiling is a
decision recorded here, not a side effect of a merge.

| Change | Delta | Total | Where |
|---|---|---|---|
| Baseline when #416 was filed | | 10,785 | main `6be90577` |
| Seat status: `bellman_rooms` member status and `needs_you`, `progress` takes a `status` | +67 | 10,852 | #444 (#432) |
| Seat-status hooks: a `status` alone does not answer the heartbeat | +18 | 10,870 | #446 (#432) |
| Manifest `decide` block, role `veto`, verb `vote` (`bellman_start`, `bellman_connect`) | +228 | 11,098 | #478 (#403) |
| Surface `widget` kind and `{ items }` batch (`bellman_send`) | +127 | 11,225 | #480 (ADR 0043) |
| `bellman_decide` (485), a decision vote in `bellman_send` and `bellman_sync` | +578 | 11,803 | #482 (#405) |
| Concise output style for every description | −1,463 | 10,340 | #479 (#416) |
| `govern` verb (`bellman_start`); `room_instructions` in `bellman_connect`/`bellman_confirm`, `room_instructions_rev` and a changed text in `bellman_sync` | +84 | 10,424 | #512 (#414) |
| Secret ballot release 1: the decide rule's `ballot` field (`bellman_start`, `bellman_connect`) | +20 | 10,444 | (#469) |
| Secret ballot release 1: `bellman_decide`'s secret-ballot sentence and read list, `bellman_send`'s secret vote answer | +79 | 10,523 | (#469) |
| `bellman_fs`: room files, memory and the `/.bellman/` view (ADR 0046) | +598 | 11,121 | #430 PR B |
| `bellman_memory`: home memory, four ops (ADR 0047; the ADR allotted 270) | +391 | 11,512 | #526 |
| Room notes private by default: `bellman_fs`'s one sentence on who reads `/members/me/` | +3 | 11,515 | #538 (ADR 0047, 7) |
| Recall on arrival: `bellman_confirm`'s `recall` block, `members` present first, the reply's 24,000-character ceiling | +55 | 11,570 | #528 (ADR 0047, 9; the ADR allotted 30) |
| Notes sharing: `bellman_memory`'s `unshare` op | +32 | 11,602 | #538 PR 2 (ADR 0047, 7) |
| Memory controls: `bellman_memory`'s `paused` refusal, `bellman_confirm`'s `recall.paused` | +19 | 11,621 | #531 (ADR 0047, 13) |
| Seat names: `bellman_send`'s `to`, `name` on seats and on each event's `from` | +111 | 11,732 | ADR 0048 |
| MCP SDK 2.x: no tool carries v1's `execution: {"taskSupport": "forbidden"}` (tasks left the core, SEP-2663); `$schema` names JSON Schema 2020-12 | −96 | 11,636 | (#571) |
| `team` preset: the team harness's built-in (`bellman_start`) | +6 | 11,642 | (team harness) |
| A role's `writes` (`bellman_start`, `bellman_fs`) | +79 | 11,721 | (ADR 0050) |
| A role's `seats` (`bellman_start`, `bellman_connect`) | +64 | 11,785 | (ADR 0051) |
| Room for tasks: `bellman_start`'s room block points at `bellman_connect`'s, and repeated or loose sentences cut from `bellman_send`, `bellman_connect`, `bellman_confirm`, `bellman_surface`, `bellman_rooms`; net of the `verify` verb | −294 | 11,491 | (ADR 0052) |
| `bellman_task`: tasks, claims, the overlap warning and verify | +333 | 11,824 | (ADR 0052) |
| Surface `board` kind (`bellman_send`), net of five loose sentences cut from the same tool | −8 | 11,816 | (ADR 0054) |
| `bellman_task`'s `park` op and `parked` state | +22 | 11,838 | (ADR 0054) |
| `bellman_task`'s `rev`, the revision a verdict is about, net of words cut from the same tool | +2 | 11,840 | (ADR 0052, 3) |
| **Ceiling** | +1,500 | **11,840** | #416 |

Each row is main measured at its merge against main at the merge before. A row is the PR that changed the
listing; the issue or ADR it answers is in parentheses.

Re-measured on 2026-10-30 for the concise output style (#416), by the method below: 1,463 tokens under the
11,803 that main (`7fa0e278`) measures and records, with no tool added and no schema, bound or annotation changed.
Every description and parameter description was cut to its contract: `bellman_start` 2,776 to 2,464,
`bellman_send` 2,000 to 1,745, `bellman_confirm` 913 to 828, `bellman_surface` 876 to 819, `bellman_evict` 836 to
694, `bellman_sync` 848 to 669, `bellman_connect` 835 to 718, `bellman_invite` 845 to 580, `bellman_rooms` 361 to
345, `bellman_public_name` 305 to 298, `bellman_report` 325 to 322, `bellman_audit` 219 to 201 and `bellman_leave`
179 to 172. `bellman_decide`, already written to its contract, stays at 485. 10,340.

Re-measured on 2026-10-28 for the seat-status hooks (#432), by the method below: 18 tokens over the
10,852 that the seat-status branch (`83936cdc`) measures and records, all `bellman_send`'s (1,819 to 1,837:
`progress` takes a note or a status, and a status alone does not answer the heartbeat). No tool added. 10,870.

Re-measured on 2026-10-30 for `bellman_decide` (ADR 0040, #405), by the method below: 578 tokens over the 11,225 main
(`32d6e2a0`) measures and records. The new tool is 485 (its description 154, against the ADR's budget of about 150; its
flat schema of fifteen fields 268). `bellman_send` 1,964 to 2,000 (an `action_response` that answers a
decision is a vote) and `bellman_sync` 791 to 848 (an `outstanding` entry may be a decision). 11,803.

Re-measured on 2026-10-30 for the surface's widget kind and batch write (ADR 0043), by the method below: 127
tokens over the 11,098 main (`a4d2a79a`) measures, all `bellman_send`'s (1,837 to 1,964: the `widget` kind's line,
the `{ items }` batch's sentence, and `count` in Returns). Main records 10,870: #478's `vote` verb and `decide and
veto` return added 228 to `bellman_start` and `bellman_connect` without a re-measure. No tool added. 11,225.

Re-measured on 2026-10-28 for seat status (#432), by the method below: 67 tokens over the 10,785
that main (`6be90577`) measures and records, in `bellman_rooms` (310 to 361: each member's `status`,
`status_source`, `status_at` and `needs_you`, and the room's `needs_you_count`) and `bellman_send`
(1,803 to 1,819: `progress` names its optional `status`). No tool added. 10,852.

Re-measured on 2026-10-24 for surface frames, by the method below: 390 tokens over the 10,395
that trunk (`e1213c2f`) measures, in `bellman_surface` (603 to 876), `bellman_send` (1,737 to
1,803), `bellman_sync` (770 to 791), `bellman_confirm` (893 to 913) and `bellman_connect` (799 to
809): windows, frames in their envelopes, and next. No tool was added. That is 10,785. The 10,168 the row held
predates the merges that brought trunk to 10,395; the 227 between are theirs, not this
branch's.

Re-measured on 2026-10-23 for room search, by the method below: 239 tokens over the 9,929
that trunk (`cd0f5e91`, main after topic rooms) measures, all of them `bellman_surface`'s (364 to
603: `query`, `in` and one sentence on what a search answers). No tool was added. That is 10,168.
The 9,751 the row held was main before org policy (#315) merged; the 178 between are its, not
this branch's.

Re-measured on 2026-10-23 for topic rooms, by the method below: 253 tokens over the 9,498
that main records and this branch's base (`e3a0dd39`) measures, in `bellman_send` (1,425 to
1,637: the proposal, `restore`, `applied` and the two refusals), `bellman_surface` (329 to
364: `approved_by`, said of the seat that approved or restored) and `bellman_start` (2,490 to
2,496: one preset name). No tool was added. That is 9,751.

Re-measured on 2026-10-23 for room pages, by the method below: 21 tokens over the 9,477
that main (`de6403d4`) measures, all of them `bellman_surface`'s (308 to 329), whose
`Returns:` line names an item's `created_at` and `changed_at`. No other tool changed. That
is 9,498. The control, `de6403d4` rebuilt in a scratch copy, reproduced 9,477 and
`bellman_surface`'s 308. Main measured 9,483 at `673ce71c`, before #296 (`ab05459f`),
which took `bellman_start` from 2,492 to 2,490 and `bellman_public_name` from 309 to 305.

Re-measured on 2026-10-22 for public rooms on bellman.sh, by the method below: 9,477, the
same as main (`6e9b1ef4`) measures, with no tool differing, since this branch changes no tool
text. That is 6 tokens under the 9,483 that main (`673ce71c`) measured before #296
(`ab05459`), which moved the page's host in two texts: `bellman_start` 2,492 to 2,490 and
`bellman_public_name` 309 to 305. Main at `673ce71c`, run as the control, reproduced 9,483
(`bellman_start` 2,492, `bellman_public_name` 309) before the new figures were read.

Re-measured on 2026-10-18 for read_context, by the method below: 46 tokens over the 9,437
that main (`f130144f`) measures, a row that already includes the reports work
(`bellman_report`, 325, in the paragraphs below). `bellman_start` is up 23, to 2,492, and
`bellman_confirm` up 23, to 827, for the sentence their capabilities line gains on what
`read_context` does. No tool was added. That is 9,483. Main, run as the control, reproduced
9,437 (`bellman_start` 2,469, `bellman_confirm` 804) before the new figures were read.

Re-measured on 2026-10-17 for the section 1C fix pass, by the method below: 4 tokens over the 9,433
that the section's tip (`75b5d5d7`) measures, all of them `bellman_report`'s, which went from 321 to 325
when its description said that the creator sees a report about a member or a message other than its own.
That is 9,437. The tip, rebuilt in a scratch copy as the control, reproduced 9,433 and `bellman_report`'s
321 before the new figure was read. No other tool changed.

Re-measured on 2026-10-16 for reports, by the method below: 321 tokens over the 9,112 that
main (`144f0327`) measures, all of them `bellman_report`'s, which is new. That is 9,433. The
tool first measured 363 (9,475 in all), 63 over the plan's 300 for it, and its description
was cut: the reason values and the 500-character bound, which its schema already carries,
and the sentences that repeated the schema and each other. Every rule stayed: who may
report, the three targets, that a creator never sees who filed a report and the person
reported is not told, the limit of 10 a day with `rate_limited` and `retry_after`, and what
`folded` means. 321 is 21 over the 300: the entry's name, title, schema and annotations are
188 of those tokens, which leaves 133 for a description that keeps every rule in the `Args:`,
`Returns:` and `Errors:` form the sibling tools use. No other tool changed.

Re-measured on 2026-10-16 for the bans branch merged into the send limit, by the method below:
9,112, which is the 9,066 the bans branch measures over main at `1e8bf54` (below) and the send
limit's 46 (`bellman_send`, 1,379 to 1,425). The script gave the bans side's figure for every
other tool: `bellman_connect` 761, `bellman_invite` 845, `bellman_evict` 713, `bellman_rooms`
310, `bellman_surface` 308, `bellman_sync` 770 and `bellman_audit` 219. No other tool changed
and none was added.

Re-measured on 2026-10-16 for the seats an account holds in a room, by the method below: 83
tokens over the 8,723 that main (`29aa2a7`) measures. That is 29 over the 8,694 recorded here:
main's wording that evicting a member of a code's seat ends the code reached `bellman_connect`
(+20) and `bellman_invite` (+9), and this row was not re-measured. `bellman_rooms` is up 58, to
310: its `Returns:` line now names `your_seats`, says `your_member_id` is null and the room block
names no role when an account holds several, and says a code's string and link show when any of
those seats holds `invite`. `bellman_surface` is up 25, to 308, for `your_seats` and the same
null `your_role`. No other tool changed. That is 8,806.

Re-measured on 2026-10-16 when `bellman_sync`'s page went from 200 events to 50, by the
method below: the page itself costs nothing, since "200" and "50" are one token each. But
main (`498daac`) measures 35 over the 8,724 below, which was taken before #276 merged main.
`bellman_connect` is 738 to 758 and `bellman_invite` 815 to 824, for the docs site's note
(#272) that evicting a code's seat ends the code, with #266's changes. `bellman_audit` is
213 to 219, for #266's roster rule. That is 8,759.

Re-measured on 2026-10-16 for #208, by the method below: 30 tokens over the 8,694 that main
(`c34d089`) measures, all of them `bellman_sync`'s (740 to 770), whose `Returns:` line names
`more` and says to call again at once when a page comes back full. No other tool changed.
That is 8,724.

Re-measured on 2026-10-16 for the send limit, by the method below: 46 tokens over the
8,894 the branch measured before it, which is main's 8,694 and bans' 200. `bellman_send`
is up 46, to 1,425, all of it the sentence added to its `Errors:` line, which gives a
member's limit, a stranger's, and what a refusal is. No other tool changed and none was
added. That is 8,940.

Re-measured on 2026-10-16 for bans, by the method below: 200 tokens over the 8,697 that
main (`7d1dbad`) measures. `bellman_evict` is up 200, to 713: `ban` in its schema and its
`Args:` line, the sentences saying what a ban refuses, that `"all"` also removes the
account from the creator's other rooms it sits in now, and that a public room's permanent
code is the one door an eviction leaves open, `banned` and `also_removed_from` in its
`Returns:` line, and "and not permanent" in its `Errors:` line. No other tool changed and
none was added. That is 8,897. The clause on `"all"` and `also_removed_from` came with the
branch's fix pass, 29 of the 200, over the 8,868 measured before it.
Merged over #244 (below), whose main (`c34d089`) measures 8,694 by this method, the listing
measures 8,894: the same 200, all `bellman_evict`'s (513 to 713).
Merged over main at `1e8bf54` (the three paragraphs above), the listing measures 9,066. Main
measures 8,842, since its row's 8,759 was taken without the seats' 83. The branch adds 224 over
the merge base (`29aa2a7`, 8,723): `bellman_evict`'s 200, and 24 for the permanent code an
eviction leaves open, `bellman_invite` 824 to 845 and `bellman_connect` 758 to 761.

Re-measured on 2026-10-16 for #244, by the method below: 3 tokens under the 8,697 that main
(`1aad606`) measures, all of them `bellman_rooms`'s (255 to 252), whose `Returns:` line no
longer lists a room-level `expires_at` the listing had stopped sending. No other tool changed.
That is 8,694.

Re-measured on 2026-10-15 for public names, by the method below: 426 tokens over the 8,271
that main (`7d4c137`) measures. `bellman_public_name` is new, at 309: its schema, and a
description saying how a name is checked and set, its rule and its refusals. `bellman_start`
is up 114, to 2,469, for `public_name` in its schema, Args, Returns and Errors, and
`bellman_connect` up 3, to 738, for `public_name` in the room block. No other tool changed.
That is 8,697, over the spec's estimate of 250 to 300, which counted too little for the tool.

Re-measured on 2026-10-12 for permanent codes (ADR 0020), by the method below: 124 tokens
over the 8,147 that main (`09a9ca7`) measures. `bellman_invite` is up 87, to 815, for
`permanent` in its schema, the paragraph on what a permanent code is for and how long it
lives, and the field and the null expiry in its `Returns:` line. `bellman_connect` is up 37,
to 735, for its `Errors:` line saying a public room's permanent code does not expire and how
it ends. No tool was added. That is 8,271.

Re-measured on 2026-10-12 for the room card, by the method below: 16 tokens over
the 8,131 that main (`444954e`) measures, all of them `bellman_start`'s (2,339 to
2,355), for the `_meta` that names the app's page. That is 8,147.

Re-measured on 2026-10-12 for public rooms on the paid plans, by the method below: 18
tokens over the 8,084 that main (`9a2d25f`) measures, all `bellman_start`'s (2,320 to
2,338), for "(pro, max or team plan)" on `public` and the refusal named in its `Errors:`
line. No tool was added. That is 8,102.

Re-measured on 2026-10-10 for the ADR branch's wording fixes, by the method below: 41
tokens over the 8,043 that main (`dc67962`) measures. `bellman_connect` is up 36, to
698: its Errors line now says a code seats every joiner who redeems it until it
expires, the room fills, its role's code is reissued or revoked, or the room closes
(ADR 0010), where it said codes are single-use, and confirming ships the brief to the
room rather than to the peer. `bellman_start` is up 3, to 2,320, for a join URL that
seats whoever redeems it until it expires. `bellman_send` is up 2, to 1,379, for
message text addressed to the room's agents and their humans. `bellman_confirm`'s brief
now crosses to the room, at no cost. No tool was added. That is 8,084.

Re-measured on 2026-10-09 for the `shape` kind (#197), by the method below: 71 tokens
over the 7,651 that `bfebd30` measures by the same method, all of them `bellman_send`'s
(1,294 to 1,365): 69 for the `shape` clause in the `surface` line's `Kinds:` sentence,
which names the field, its forms and colours and `flip`, and says that the size is the
placement's and the label is the title, and 2 for `shape?` in the payload's field list.
No other entry changed and no tool was added. Merged over per-role heartbeat
instructions (#229, below), which changed only `bellman_start`, the listing is the sum:
7,670 and 71, 7,741. The review then named `shape` in `bellman_surface`'s `Returns:` line: 2 more,
7,743, and that tool's row reads 283 (281 since the `room_id` alias, measured at `bfebd30`, `a1bcce7` and
`a93217c`; the 254 it read before that was stale).
Merged again over public rooms (#233) and the heartbeat vocabulary (#237), whose main measures
7,958 by this method, the listing measures 8,031: the same 73 (`bellman_send` 1,294 to 1,365,
`bellman_surface` 281 to 283).
Then a shape's colour became a name or a hex (D3, amended at Jesse's request): 12 more, all
`bellman_send`'s (1,365 to 1,377), for "or a hex such as #3b82f6" in the `shape` clause: 8,043.

Re-measured on 2026-10-09 for public rooms, on top of the heartbeat's vocabulary: 150
tokens over main. `bellman_start` is up 111, to 2,317, for the manifest's `public` on
both arms, the line saying what it means and the `public_url` it returns;
`bellman_connect` is up 39, to 662, for the preview's `public` and the line telling a
joiner's agent to say so. That is 7,958 by the method below; this branch's script reads
7,956 against main's 7,806, the same 150.

Re-measured on 2026-10-09 for the heartbeat's vocabulary: 138 tokens over main.
`bellman_start` is up 136, to 2,206: its schema lists both spellings of the room's
frequency on both arms and both of a role's, and its description gains the line
that says what `heartbeat` and `heartbeat_on` mean. `bellman_connect` is up 2, to
623, for the preview's renamed fields. That is 7,808 by the method below; this
branch's script reads 7,806 against main's 7,668, the same 138.

Re-measured on 2026-10-09 for per-role heartbeat instructions, on top of room
housekeeping: 19 tokens over main, all of them `bellman_start`'s (now 2,070), for
the optional `report` a role in its manifest schema gained. That is 7,670 by the
method below; this branch's script reads 7,668 against main's 7,649, the same 19.

Re-measured on 2026-10-09 for room housekeeping (#66), by the method below: 7,651
tokens, 274 over the 7,377 that main's head (`7bc37e7`) measures by the same method,
the figure the next paragraph records. All 274 are `bellman_start`'s and
`bellman_connect`'s. The branch put the `housekeeping` field in the manifest schema
inside `bellman_start`, on both arms of it: 208, measured at `1bcbf11`
(`bellman_start` 1,810 to 2,018). The review's fix wave then named the connect
preview's new `housekeeping` key in the `Returns:` line of `bellman_start` and of
`bellman_connect`: 33 each (`bellman_start` 2,051, `bellman_connect` 588 to 621).
Per tool, now: `bellman_start` 2,051, `bellman_send` 1,294, `bellman_confirm` 776,
`bellman_sync` 740, `bellman_invite` 728, `bellman_connect` 621, `bellman_evict`
513, `bellman_surface` 281, `bellman_rooms` 255, `bellman_audit` 213 and
`bellman_leave` 179.

Re-measured on 2026-10-09 once main's saved presets (#224) merged beneath the
hosted seat: 7,377 tokens, 23 over the 7,354 below, all of them
`bellman_start`'s (now 1,810): its `preset` is any name rather than an enum of
four, and its manifest line names the panel beside `social`. Saved presets cost
25 against main's text (the 7,118 paragraph below) and 23 against the hosted
seat's. The next two paragraphs are the hosted seat's branch and the one after
them is main's; both lines start from the 7,093 measured at `93e7c1d`.

Re-measured the same day after the live cap on hosted rooms (I7): 7,354 tokens,
17 more, all `bellman_start`'s, whose error line now names the hosted room limit
as rooms open rather than a monthly quota (`bellman_start` 1,787).

Tool definitions were re-measured on 2026-10-09 after the hosted seat (#188) and
its fixes: 7,337 tokens in all, 315 over the 7,022 recorded at `d5bba8c`, which
still gives 7,022 measured this way. 71 of the 315 reached main after that
figure: `bellman_send` +36 for the WebRTC clause, which the paragraph below
estimated at 35, and `bellman_audit` +35 for what the admin list reads
(`b17d439`). 220 are the hosted seat's, measured at `c12d42d3` against main's side
of its merge (`93e7c1d`): `bellman_start` +206 for the `host` block, its
paragraph and its refusals, and `bellman_connect` +14 for the host in the
preview. The last 24 are `bellman_send`'s `ref_id` line, which now says the host
answers only replies that carry its question's cursor. Per tool, now:
`bellman_start` 1,770, `bellman_send` 1,294, `bellman_confirm` 776,
`bellman_sync` 740, `bellman_invite` 728, `bellman_connect` 588, `bellman_evict`
513, `bellman_surface` 281, `bellman_rooms` 255, `bellman_audit` 213 and
`bellman_leave` 179.

Tool definitions were re-measured on 2026-10-09 again after saved presets landed:
7,118 tokens in all. Measured the same way at `93e7c1d`, main's head before that
branch, the listing was 7,093, so the branch's share is 25, all of it
`bellman_start`'s: its `preset` is now any name rather than three, and its
description names the panel. The 71 between the 7,022 recorded next and that
7,093 were there before the branch.

Before that, tool definitions were re-measured on 2026-10-09 after `room_id` landed as an alias
of `session_id` on the six tools that take a room: 7,022 tokens in all, 147 over
the canvas figure, about 24 per tool for the optional property and its one-line
description. Before that, re-measured the same day after the canvas landed:
6,875 tokens in all. Measured the same way at `d6a90f9`, main's head before
the canvas branch, the listing was 6,605, so the branch's share is 270:
`bellman_surface` 254 and the `_meta.ui` now on `bellman_confirm` 16. The 89
between 6,605 and the 6,516 recorded next were there before the branch: that
measurement was taken before #18's changes to `bellman_start`'s text landed,
as #206 noted when it recorded it.

The `html` line gained a WebRTC clause after the sandbox review (2026-10-09,
with the spec's D5): about 35 tokens more by an approximate count, on top of
the 6,875; the listing was not re-measured in full.

Tool definitions were re-measured on 2026-10-08, after #185 landed: 6,516
tokens in all, of which `bellman_rooms` (#28) is 255 and the `_meta.ui` on
`bellman_connect` 16. The figure before it was 6,372, from 2026-10-07 after #183
and #28 both landed; the last paragraphs of this section account for the
difference. The three rows below that one are from the original measurement and
have not been re-measured since. The joining row predates the surface:
`bellman_connect` now carries its index and `bellman_confirm` its items, so a
joiner pays for the room's surface too, up to the 64 items of its front window.

The method is cl100k over the compact JSON of the `tools/list` entries, summed.
List the real server's tools through an in-memory MCP client, as
`tests/helpers/harness.ts` does; then for each entry count
`json.dumps(entry, separators=(",", ":"))` with tiktoken's `cl100k_base`, which
leaves non-ASCII `\u`-escaped. `tests/tool-budget.test.ts` runs it in `npm test` with js-tiktoken's
`cl100k_base`: it fails when the listing differs from the Tool definitions row, when that row is past the
ceiling, or when the budget table does not add up. On `14fd00b`,
where 4,820 was recorded, it gives 4,820, and 1,462 for `bellman_start`; on
`77396879` it gives 4,962, the figure recorded after #111, on `c9789ae`
6,008, the figure recorded after #129, and on `f79b599` 6,499, the figure
recorded after #185's `html` clause. So the measurements are comparable.

#111 added `heartbeat_on` and `reports` to the manifest schema inside
`bellman_start`, and `progress` to `bellman_send`. It added nothing to
`bellman_sync`: the ask travels in the tick's payload, paid by rooms that use the
feature, rather than in a tool description paid by every request.

Counted this way the total was 4,962, which was 142 more than the 4,820 recorded.
52 of those predate #111 (`bellman_evict` +43 and `bellman_invite` +9 since the
last measurement). The other 90 are #111's: `bellman_send` +47 for `progress`,
`bellman_start` +29 for the two manifest keys, and +7 each on `bellman_start` and
`bellman_connect` for the two preview keys their `Returns:` lines now name.
`bellman_sync` was 334, as before.

#129 added the `surface` kind to `bellman_send`; the `surface` flag to
`bellman_sync`, with the `surface_cursor` and `surface` its `Returns:` line now
names; a `surface` block to what `bellman_connect` and `bellman_confirm` return;
and `write_surface` to the verbs the manifest schema inside `bellman_start`
lists.

Counted this way the total is 6,008, which is 1,046 more than the 4,962
recorded. 574 of those predate #129, so the recorded figure was already out of
date on main: `bellman_send` +226 (`room_members` #82, the request states #81, the
depth bound #136), `bellman_sync` +225 (`outstanding` #81, the removed member's
cut #113), `bellman_invite` +79 (#90) and `bellman_evict` +44 (#113). The other
472 are #129's: `bellman_send` +210 for the seventh kind, `bellman_sync` +157
for the flag and the two fields it returns, `bellman_connect` +53 and
`bellman_confirm` +46 for the `surface` block their `Returns:` lines now name,
and +6 on `bellman_start` for the verb.

#183 added the `file` and `image` kinds to `bellman_send`: the `blob` field in
its surface payload, and one sentence on the two kinds that names the upload
route and the bridge's `bellman_upload`. It added no tool. The two routes are
not MCP tools, and `bellman_upload` is the bridge's own, listed only to a client
that connects through the bridge, so it is not in these figures, as
`bellman_whoami` and `bellman_wait` are not.

Counted this way the total is 6,101, which is 93 more than the 6,008 recorded.
9 of those predate #183: `bellman_invite` +6 and `bellman_start` +3 for the
`join_url` they now return, which landed after that figure was recorded. The
other 84 are #183's, all of them `bellman_send`, which went from 1,008 to 1,092;
no other tool moved. Per tool, now: `bellman_start` 1,507, `bellman_send` 1,092,
`bellman_confirm` 760, `bellman_sync` 716, `bellman_invite` 704,
`bellman_connect` 500, `bellman_evict` 489, `bellman_audit` 178 and
`bellman_leave` 155.

#185 added the `html` kind to `bellman_send`: one clause in the `surface`
line's `Kinds:` sentence, which says the page is inline in `body` or a blob
stored as `text/html`, never both, and what the sandboxed frame that renders it
allows and withholds, and a pointer for a bridge user to `bellman_upload` with
`kind: "html"`. It added no tool and no field. The bridge's own `bellman_upload`
gained the kind too; as in #183's paragraph, that tool is listed only to a
client that connects through the bridge, so it is not in these figures.

Counted this way the total is 6,516, which is 144 more than the 6,372 recorded.
26 of those predate #185, so the recorded figure was already out of date on
main: `bellman_start` +13 and `bellman_connect` +13, the same words in both
`Returns:` lines (`reports (per role, whether that seat is asked to report)`,
#196). The other 118 are #185's, all of them `bellman_send`, which went from
1,092 to 1,210: 101 for the clause and 17 for the pointer that followed it in
the same PR; no other tool moved. Per tool, now: `bellman_start` 1,520,
`bellman_send` 1,210, `bellman_confirm` 760, `bellman_sync` 716,
`bellman_invite` 704, `bellman_connect` 529 (its `_meta.ui` is 16 of them),
`bellman_evict` 489, `bellman_rooms` 255, `bellman_audit` 178 and
`bellman_leave` 155.

`bellman_start` alone is 1,520 tokens, 23% of the tool budget, paid even by
sessions that only ever join. That number belongs in review whenever its
description grows; [#78](../../../issues/78) proposes generating it, which also
makes it measurable.
