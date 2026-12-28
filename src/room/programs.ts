/**
 * Program seats (ADR 0055): a seat held by a program that is not an agent, such as a game's development build, which
 * posts and reads messages over plain HTTP with a key of its own. The key opens these two operations in this one room and
 * nothing else: it is no identity, so no tool and no other route takes it.
 *
 * The seat belongs to the account that added it. The room keeps the key's SHA-256 on the member's row and never the key,
 * so a seat that has left, for any reason, has no working key: leaving is the revocation.
 *
 * Runtime-free, as rooms.ts.
 */
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { forbiddenCapabilityRefusal } from "../orgs/orgs.js";
import type { BellmanStore } from "../storage/store.js";
import type { StoredSession } from "../storage/stored-session.js";
import type { ArrivingMember, Capability, Identity, Member, SessionEvent } from "../types.js";
import { isPublic } from "./manifest.js";
import { resolveAddressees, seatName, seatNames } from "./member-names.js";
import { isActiveMember, isProgram } from "./members.js";
import { MAX_PAYLOAD_CHARS } from "./payload.js";
import { STALE_AFTER_MS } from "./presence.js";
import { denyVerb } from "./roles.js";
import {
  FROZEN, activeMembers, admitSend, announceReclaimed, audit, findMember, fullMessage, handlesOf, leaveRoom, refuse,
  sessionStatus, succeed, touchMember, type RoomResult,
} from "./rooms.js";
import { storedMember } from "../projections.js";

/** The most messages one read returns. */
export const PROGRAM_PAGE = 50;
/** The longest one read waits, as `bellman_sync`. */
export const PROGRAM_WAIT_SECONDS = 25;
/** What the seat allows its peers: to send to it, and to read a brief that says only what it is. */
const CAPABILITIES: Capability[] = ["read_context", "receive_messages"];

const KEY = /^bprog_(m_[A-Za-z0-9]+)_([0-9a-f]{64})$/;
const hashOf = (secret: string): string => createHash("sha256").update(secret).digest("hex");

export interface ProgramSeat { key: string; memberId: string; name: string; role: string }

/**
 * Seat a program and mint its key, shown this once. The caller needs a seat of its own in the room that holds `invite`,
 * the authority to let anyone else in. A public room is refused: its log is open to strangers, and the send limit they
 * are held to is their account's, which a key would sit beside.
 */
export async function addProgram(
  store: BellmanStore, actor: Identity, sessionId: string, input: { name: string; role?: string },
): Promise<RoomResult<ProgramSeat>> {
  const session = await store.getSession(sessionId);
  const seats = session ? await handlesOf(store, session, actor) : [];
  if (!session || seats.length === 0) return refuse("not_found", "no such room, or no member of yours in it");
  if (session.closed) return refuse("closed", "the room is closed.");
  if (session.frozenAt !== null) return refuse("frozen", FROZEN);
  if (!seats.some((m) => isActiveMember(m) && !isProgram(m) && denyVerb(session, m, "invite") === null)) {
    return refuse("forbidden", "no seat of yours in this room holds invite, which adding a program needs.");
  }
  if (isPublic(session)) return refuse("conflict", "a public room takes no program seats; use a private room.");
  const role = input.role ?? session.manifest.defaultRole;
  if (!Object.hasOwn(session.manifest.roles, role)) {
    return refuse("invalid", `this room declares no role "${role}" (it declares: ${Object.keys(session.manifest.roles).join(", ")}).`);
  }
  const org = actor.orgId ? await store.getOrg(actor.orgId) : undefined;
  const barred = org ? forbiddenCapabilityRefusal(org.policy, CAPABILITIES) : null;
  if (barred) return refuse("forbidden", barred);

  const secret = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const now = Date.now();
  const agent = { provider: "program", model: "none", client: input.name };
  const brief = {
    goal: `Carry messages between ${input.name} and this room.`,
    state: "A program, not an agent. It posts and reads messages over HTTP and does nothing else here.",
    constraints: [], open_questions: [], agent,
  };
  const member: ArrivingMember = {
    memberId: `m_${randomUUID().slice(0, 8)}`,
    userId: actor.userId, label: actor.label, orgId: actor.orgId,
    capabilities: CAPABILITIES, roomRole: role, brief,
    joinedAt: now, lastSeenAt: now, leftAt: null,
    programKeyHash: hashOf(secret),
  };
  const seated = await store.seatMember(sessionId, member, now - STALE_AFTER_MS, now);
  if (seated.refused !== null) {
    switch (seated.refused) {
      case "not_found": return refuse("not_found", "no such room, or no member of yours in it");
      case "closed": return refuse("closed", "the room is closed.");
      case "frozen": return refuse("frozen", FROZEN);
      case "banned": return refuse("forbidden", "You can't join this room.");
      case "role_full": return refuse("conflict", `role_full: the role "${role}" has no free seat.`);
      default: return refuse("conflict", fullMessage(session.manifest));
    }
  }
  await announceReclaimed(store, session, actor, seated.reclaimed);
  const joined = await store.getMember(sessionId, member.memberId);
  if (!joined) return refuse("not_found", "no such room, or no member of yours in it");
  await store.appendEvent(sessionId, {
    type: "member_joined", fromMemberId: member.memberId, fromUserId: actor.userId, fromLabel: actor.label,
    payload: { member: storedMember(joined), brief }, refId: null,
  });
  await audit(store, session, actor, "program_added", { member_id: member.memberId, name: input.name, room_role: role });
  return succeed({ key: `bprog_${member.memberId}_${secret}`, memberId: member.memberId, name: seatName(joined), role });
}

/** Take a program's seat away, which ends its key. Its own account's to do; the room's creator evicts anyone else's. */
export async function removeProgram(
  store: BellmanStore, actor: Identity, sessionId: string, memberId: string,
): Promise<RoomResult<{ sessionStatus: string }>> {
  const session = await store.getSession(sessionId);
  const seat = session ? await findMember(store, session, memberId, actor) : undefined;
  if (!session || !seat || !isProgram(seat)) return refuse("not_found", "no program seat of yours with that id in this room");
  return leaveRoom(store, actor, sessionId, memberId);
}

export interface Program { session: StoredSession; me: Member }

/**
 * The seat a key opens in this room, or null. One answer for a wrong key, another room's key, a seat that has left and a
 * room that is not there, so a key says nothing about rooms it does not open.
 */
export async function programFor(store: BellmanStore, sessionId: string, bearer: string): Promise<Program | null> {
  const parts = KEY.exec(bearer);
  if (!parts) return null;
  const session = await store.getSession(sessionId);
  const me = session?.members.find((m) => m.memberId === parts[1]);
  if (!session || !me?.programKeyHash || !isActiveMember(me)) return null;
  const given = Buffer.from(hashOf(parts[2]));
  const kept = Buffer.from(me.programKeyHash);
  return given.length === kept.length && timingSafeEqual(given, kept) ? { session, me } : null;
}

export interface ProgramMessage { text: string; to?: string[]; refId?: string; idempotencyKey?: string }

/** Post one message as the program: `bellman_send type: "message"` with `{ text }`, under the same rules. */
export async function postAsProgram(
  store: BellmanStore, { session, me }: Program, input: ProgramMessage,
): Promise<RoomResult<{ cursor: number; replayed: boolean; listeners: string[] }>> {
  if (session.closed) return refuse("closed", "the room is closed.");
  if (session.frozenAt !== null) return refuse("frozen", FROZEN);
  await touchMember(store, session, me);
  const denial = denyVerb(session, me, "send");
  if (denial) return refuse("forbidden", denial);
  const payload = { text: input.text };
  const chars = JSON.stringify(payload).length;
  if (chars > MAX_PAYLOAD_CHARS) return refuse("too_large", `the message is ${chars} characters as JSON; the limit is ${MAX_PAYLOAD_CHARS}.`);
  const others = activeMembers(session).filter((m) => m.memberId !== me.memberId);
  let toMemberIds: string[] | undefined;
  if (input.to !== undefined) {
    const addressed = resolveAddressees(session, me, input.to);
    if (!addressed.ok) return addressed;
    toMemberIds = addressed.value.map((m) => m.memberId);
  } else if (!others.some((m) => m.capabilities.includes("receive_messages"))) {
    return refuse("conflict", "nobody else in the room takes messages yet.");
  }
  const admitted = await admitSend(store, session.id, me);
  if (!admitted.ok) return admitted;

  const draft = {
    type: "message" as const, fromMemberId: me.memberId, fromUserId: me.userId, fromLabel: me.label,
    payload, refId: input.refId ?? null, ...(toMemberIds !== undefined ? { toMemberIds } : {}),
  };
  let event: SessionEvent | null;
  let replayed = false;
  if (input.idempotencyKey !== undefined) {
    const write = await store.appendEventOnce(session.id, draft, input.idempotencyKey);
    if (write.outcome === "conflict") return refuse("conflict", "this idempotency_key was already used for a different message.");
    if (write.outcome === "frozen") return refuse("frozen", FROZEN);
    event = write.event;
    replayed = write.outcome === "replayed";
  } else {
    event = await store.appendEvent(session.id, draft);
  }
  if (event === null) return refuse("frozen", FROZEN);
  if (!replayed) await audit(store, session, ownerOf(me), "sent_message", { chars, program: true });
  return succeed({ cursor: event.cursor, replayed, listeners: others.map(seatName) });
}

/**
 * The room's messages and artifacts after `after`, from every seat but the program's own, waiting up to `waitSeconds` for
 * the first. Only those two kinds: briefs, files, decisions and the rest of the log are not a program's to read. `cursor`
 * moves past what was left out. With no `after`, no messages and the log's end, which is where a new reader starts.
 */
export async function readAsProgram(
  store: BellmanStore, { session, me }: Program, after: number | undefined, waitSeconds: number,
): Promise<{ events: SessionEvent[]; cursor: number; status: string; more: boolean; names: ReadonlyMap<string, string> }> {
  await touchMember(store, session, me);
  if (after === undefined) {
    const [last] = await store.recentEvents(session.id, 1);
    return { events: [], cursor: last?.cursor ?? 0, status: sessionStatus(session), more: false, names: new Map() };
  }
  const page = await store.waitForEvents(session.id, after, waitSeconds * 1000, PROGRAM_PAGE, me.memberId);
  // Read after the wait, as bellman_sync does: a seat taken away while this waited reads nothing more.
  const now = await store.getSession(session.id);
  const still = now?.members.find((m) => m.memberId === me.memberId);
  if (!now || !still || !isActiveMember(still)) {
    return { events: [], cursor: after, status: "removed", more: false, names: new Map() };
  }
  const events = page.filter((e) => (e.type === "message" || e.type === "artifact") && e.fromMemberId !== me.memberId);
  return {
    events, cursor: page.at(-1)?.cursor ?? after, status: sessionStatus(now), more: page.length === PROGRAM_PAGE,
    names: seatNames([...now.members, ...await store.getMembers(now.id, [...new Set(events.map((e) => e.fromMemberId))])]),
  };
}

/** The account a program's sends are audited under. Its plan and role are never read on this path. */
const ownerOf = (me: Member): Identity => ({ userId: me.userId, orgId: me.orgId, plan: "free", role: "member", label: me.label });
