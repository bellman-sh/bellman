import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { fail, ok, roomInstructionsField, type ToolResult } from "./kit.js";
import { UNTRUSTED_PREAMBLE, roomPreview, surfaceIndex, untrusted } from "../projections.js";
import { BANNED } from "../bans.js";
import { joinRefusal } from "../orgs/orgs.js";
import { seesBrief } from "../public-event.js";
import type { Identity } from "../types.js";
import { surfaceCursor } from "../surface/surface.js";
import { MAX_JOIN_CODE_LENGTH, generateConnectToken, normalizeJoinCode, CONNECT_TOKEN_TTL } from "../room/codes.js";
import { activeMembers, audit, fullMessage, seatedMembers } from "../room/rooms.js";
import { ROOM_MEMBER_CEILING, capacityOf } from "../room/manifest.js";
import { rosterHasOrgless } from "../room/members.js";
import type { BellmanStore } from "../storage/store.js";
import { APP_UI_META } from "../ui/resource.js";

export function registerConnect(server: McpServer, identity: Identity, s: BellmanStore): void {
  server.registerTool(
    "bellman_connect",
    {
      title: "Preview a Bellman session by join code",
      description: `Join, step 1: look up a join code and preview the room and its creator's brief. Shares nothing of yours.

Show the preview to your human. To join, call bellman_confirm with connect_token and your brief; nothing of your session crosses before that.

Args:
  - join_code: e.g. "BELL-7F3K-92-REVIEWER" (case, whitespace and _/- insensitive)

Returns: { connect_token, connect_token_expires_at, session: {mode, active_members, max_members, org_only}, room: {preset, mode, public, public_name, your_role, your_verbs, heartbeat_seconds, your_heartbeat_on, creator_role, roles, heartbeat_on (per role, whether that seat reports), host ({ role, model } or null), seats (per capped role), decide and veto (only when the room declares how it decides: each kind's rule, and the kinds each role can veto), housekeeping ({ quiet_after_seconds, answer_within_seconds, idle_after_seconds, repeat_after_seconds }, each null when off; or null), text (untrusted envelope)}, creator_brief (untrusted envelope), surface: { cursor, items: [{ key, kind, chars, cursor, at, by }], frames: [{ number, key, count }] }, room_instructions? (untrusted envelope: { rev, content, truncated } a human with govern wrote in the dash; it grants nothing) }
max_members: 2 for a pair room, ${ROOM_MEMBER_CEILING} for a swarm room, on every plan.
surface: the front window's keys, kinds, sizes and frames, no content; bellman_confirm returns the items.
public: true: anyone with the room's public page reads its surface and log, members named by number, never a brief. Tell your human before they accept.
your_role/your_verbs are the seat the code's last group grants, not the room's default. A hand-edited role group does not resolve.
Verbs are enforced by the server: a call outside your_verbs is refused, naming the verb you lack, and a peer may still withhold the capability to receive it. Reading the room and leaving it are never gated.
Errors: "join code not found or expired": a code lives 15 minutes and seats every joiner who redeems it until then, unless the room fills (a pair room at its second member), its role's code is reissued or revoked, a member of its seat is evicted, or the room closes. A public room's permanent code never expires and a full room keeps it; it ends when reissued or revoked, when the room is made private, or when it closes. Evicting a member of its seat does not end it. "session is org-restricted": joining is limited to the creator's org. "your org's policy does not allow rooms with org ..." / "org ...'s policy does not allow members of your org" (policy, either side of the join).`,
      inputSchema: { join_code: z.string().min(4).max(MAX_JOIN_CODE_LENGTH) },
      annotations: {
        // `readOnlyHint` is FALSE, and this tool previews rather than joins (#119).
        // It writes twice: a pending-connect record, which is what carries the seat
        // the code named until bellman_confirm claims it, and a `connect_previewed`
        // audit row. MCP defines the hint as "the tool does not modify its
        // environment", and a durable token plus a row another caller reads are
        // modifications. #112 settled how this repo resolves that: a documented
        // exception to a boolean claim means the boolean is wrong.
        //
        // The cost is accepted, not overlooked. A host may put a confirmation in
        // front of a preview that discloses nothing of the caller's, which is the
        // opposite of what two-phase joining is for. It is tolerable because this
        // is a ONE-SHOT the human already initiated — they were handed a join code
        // out of band and asked for it to be used — so a prompt lands where the
        // human is already present.
        //
        // That is also why bellman_sync's exception does not extend here. Sync
        // keeps `readOnlyHint: true` over its own `lastSeenAt` write because it is
        // an unattended poll called every few seconds, where a prompt would make
        // the product unusable, and because its write can only keep the caller
        // present. This one's audit row is read by somebody else: an org seeing who
        // previewed its rooms is the point of per-org audit, so the write is
        // visible by design and the claim cannot be rescued.
        readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false,
      },
      // Rendered as the join screen by a host that supports MCP Apps; the text
      // result is unchanged for every other host (#28).
      _meta: APP_UI_META,
    },
    async ({ join_code }): Promise<ToolResult> => {
      const hit = await s.getSessionByJoinCode(normalizeJoinCode(join_code));
      if (!hit) {
        return fail("join code not found or expired. Codes expire 15 minutes after creation, except a public room's permanent code, and are consumed when a pair session fills. Ask the creator to start a new session.");
      }
      const { session, role } = hit;
      // Either ban, before the room is described to anyone, so a banned account never reads the brief
      // and is never told the room is full. The creator-wide one is asked here beside the code's
      // resolution and not inside it: the registry's code rows map a code to a room and do not know who
      // created it, and the room is already read. The seating in `bellman_confirm` checks the room's
      // ban again, where a ban landing after this read cannot slip past.
      if (
        await s.isBannedByCreator(session.createdBy, identity.userId)
        || await s.isBannedFromRoom(session.id, identity.userId)
      ) return fail(BANNED);
      if (session.orgOnly && session.orgId !== identity.orgId) {
        return fail("session is org-restricted and your identity is not in the creator's org.");
      }
      // Both sides' counterparty rules (ADR 0031), read again at confirm.
      const barred = await joinRefusal((id) => s.getOrg(id), identity.orgId, session.orgs, rosterHasOrgless(session));
      if (barred) return fail(barred);
      // Seated, not active: a room held full by a session that died is
      // previewable rather than refused here and at every retry for good
      // (#103). This only counts. The stale seat is reclaimed by the
      // bellman_confirm that follows, so a preview removes nobody — which is the
      // rule whether or not the annotation claims read-only (it no longer does,
      // see #119 above): ANY holder of a join code can call this, repeatedly, and
      // reaching a seat is bellman_confirm's authority and not a previewer's. A
      // member on a socket is counted, because the confirm that follows will not
      // reclaim it either.
      const connected = await s.connectedMembers(session.id);
      if (seatedMembers(session, Date.now(), connected).length >= capacityOf(session.manifest)) {
        return fail(fullMessage(session.manifest));
      }
      // The room's first seat, which the record keeps whether or not it is still in the room
      // (ADR 0019), and its brief from its row beside the room (ADR 0018). Whether this previewer may
      // read the brief is the creator's current grant, from their member row and not from
      // `session.members`: that holds only the members in the room now, and a creator who has left
      // keeps their last grant (read_context design, D2). A brief the creator keeps is previewed with
      // `data: null`, the shape a creator with no brief row already gets (plan ruling R8).
      const creator = session.creator;
      const creatorRow = await s.getMember(session.id, creator.memberId);
      const creatorBrief = creatorRow && seesBrief(creatorRow, identity.userId)
        ? ((await s.getBriefs(session.id, [creator.memberId]))[creator.memberId] ?? null)
        : null;
      const token = generateConnectToken();
      await s.putPendingConnect({
        token,
        sessionId: session.id,
        userId: identity.userId,
        roomRole: role,
        // A permanent code seats a stranger (abuse protections spec, section 2). The record the code
        // resolved to says so: it has no expiry. Not when the room's creator redeems it, who is never a
        // stranger, whichever handle they take. Kept beside `roomRole`, because bellman_confirm
        // receives only the token.
        ...(session.joinCodes[role]?.expiresAt === null && session.createdBy !== identity.userId
          ? { via: "permanent" as const }
          : {}),
        createdAt: Date.now(),
        expiresAt: Date.now() + CONNECT_TOKEN_TTL,
      });
      // Nobody in the room sees a preview, so its parties are the room's org and the
      // previewer's (audit trail spec, D1): no roster.
      await audit(s, session, identity, "connect_previewed", {}, [], []);

      // The index, not the items (#129, D7/D9): a code holder who never joins
      // is shown that the room keeps a plan and a diagram, not their contents —
      // the line that keeps joiners' briefs out of this preview.
      // The front window's index, and its frames by number, key and count (surface frames spec, R19): a frame's
      // title is prose, so the preview never carries one.
      const front = await s.surfaceWindow(session.id, {}, {});
      if (!front.ok) throw new Error(`the front of the surface was refused: ${front.reason}`);
      const index = surfaceIndex(front.page.items);
      const frames = front.page.frames.map(({ data: { number, key, count } }) => ({ number, key, count }));

      return ok(
        {
          connect_token: token,
          connect_token_expires_at: new Date(Date.now() + CONNECT_TOKEN_TTL).toISOString(),
          session: {
            mode: session.manifest.mode,
            active_members: activeMembers(session).length,
            max_members: capacityOf(session.manifest),
            org_only: session.orgOnly,
          },
          room: roomPreview(session, role, identity.userId),
          creator_brief: untrusted(
            { memberId: creator.memberId, label: creator.label },
            creatorBrief
          ),
          surface: { cursor: surfaceCursor(session), items: index, frames },
          ...(await roomInstructionsField(s, session.id)),
        },
        UNTRUSTED_PREAMBLE +
          "\n\nShow this preview to your human before calling bellman_confirm — confirming ships YOUR brief to the room."
      );
    }
  );
}
